/**
 * `POST /v1/billing/webhook`: Stripe tells the cloud what was paid. No
 * bearer; the `Stripe-Signature` header is the credential.
 *
 * ```text
 * raw body (≤ 512 KiB) ─▶ Stripe-Signature t=…,v1=…
 *   HMAC-SHA256(whsec, `${t}.${body}`), constant time, |now − t| ≤ 5 min
 *   └─ no match / stale ─▶ 400 billing.bad_signature
 * event ─▶ org = metadata.org_id (never the customer's email)
 *   └─ none, or a type not handled ─▶ 200, nothing stored
 * checkout.session.completed      ─▶ retrieve subscription ─┐
 * invoice.paid / payment_failed   ─▶ retrieve subscription ─┼─▶ Subscription
 * customer.subscription.created / updated (the object)     ─┤   putSubscription
 * customer.subscription.deleted ─▶ free, canceled          ─┘   (newer event wins)
 *   ├─ applied ─▶ store(org).markEventSeen(event.id) ─▶ 200
 *   └─ failed  ─▶ 5xx, not marked ─▶ Stripe redelivers ─▶ applied then
 * ```
 *
 * Applying twice is harmless: `putSubscription` keeps the newer event and
 * an equal `created` changes nothing, so a redelivery of a completed event
 * only re-applies the same row (`duplicate: true` in the answer).
 */
import { CloudError, json } from '../errors';
import type {
  BillingStore,
  Subscription,
  SubscriptionStatus,
} from '../plans/contract';
import type { Logger } from '../telemetry/log';
import { planOfPrice, type BillingConfig } from './config';
import type { StripeApi, StripeSubscription } from './stripe';

/** Stripe's default tolerance for the signature timestamp. */
export const SIGNATURE_TOLERANCE_S = 5 * 60;
const MAX_WEBHOOK_BYTES = 512 * 1024;

const badSignature = (why: string) =>
  new CloudError(400, 'billing.bad_signature', why);

const enc = new TextEncoder();

async function hmacHex(secret: string, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = new Uint8Array(
    await crypto.subtle.sign('HMAC', key, enc.encode(payload)),
  );
  return Array.from(sig, (b) => b.toString(16).padStart(2, '0')).join('');
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** A `Stripe-Signature` header value for `body` (tests, the fake). */
export async function signStripePayload(
  secret: string,
  body: string,
  t: number,
): Promise<string> {
  return `t=${t},v1=${await hmacHex(secret, `${t}.${body}`)}`;
}

/** Throws `billing.bad_signature` unless one `v1` signs `${t}.${body}`. */
export async function verifyStripeSignature(
  secret: string,
  body: string,
  header: string | null,
  nowMs: number,
): Promise<void> {
  if (!header) throw badSignature('missing Stripe-Signature');
  let t: number | null = null;
  const v1: string[] = [];
  for (const part of header.split(',')) {
    const at = part.indexOf('=');
    if (at < 0) continue;
    const k = part.slice(0, at).trim();
    const v = part.slice(at + 1).trim();
    if (k === 't' && /^\d+$/.test(v)) t = Number(v);
    else if (k === 'v1') v1.push(v.toLowerCase());
  }
  if (t === null || v1.length === 0) {
    throw badSignature('malformed Stripe-Signature');
  }
  if (Math.abs(nowMs / 1000 - t) > SIGNATURE_TOLERANCE_S) {
    throw badSignature('stale Stripe-Signature');
  }
  const expected = await hmacHex(secret, `${t}.${body}`);
  // Compare every candidate: no early exit on a match either.
  let ok = false;
  for (const s of v1) ok = timingSafeEqual(s, expected) || ok;
  if (!ok) throw badSignature('signature does not match');
}

async function readText(request: Request, max: number): Promise<string> {
  const reader = request.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      throw new CloudError(413, 'cloud.too_large', 'request body too large');
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    bytes.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

export interface StripeEvent {
  id: string;
  type: string;
  /** Unix seconds. */
  created: number;
  data: { object: Record<string, unknown> };
}

export const HANDLED_EVENTS = [
  'checkout.session.completed',
  'customer.subscription.created',
  'customer.subscription.updated',
  'customer.subscription.deleted',
  'invoice.paid',
  'invoice.payment_failed',
] as const;

const handled = new Set<string>(HANDLED_EVENTS);

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | null =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : null;
const str = (v: unknown): string | null =>
  typeof v === 'string' && v !== '' ? v : null;
const idOf = (v: unknown): string | null => str(v) ?? str(obj(v)?.id);

/** Where an invoice names its subscription (old and new API shapes). */
function invoiceSubscription(inv: Obj): {
  id: string | null;
  meta: Obj | null;
} {
  const details =
    obj(obj(inv.parent)?.subscription_details) ?? obj(inv.subscription_details);
  return {
    id: idOf(inv.subscription) ?? idOf(details?.subscription),
    meta: obj(details?.metadata),
  };
}

/** The org an event is for: only ever our own `metadata.org_id`. */
export function orgOfEvent(event: StripeEvent): string | null {
  const o = event.data.object;
  if (event.type === 'checkout.session.completed') {
    return str(obj(o.metadata)?.org_id) ?? str(o.client_reference_id);
  }
  if (event.type.startsWith('invoice.')) {
    return str(invoiceSubscription(o).meta?.org_id);
  }
  return str(obj(o.metadata)?.org_id);
}

export function statusOf(stripe: string): SubscriptionStatus {
  switch (stripe) {
    case 'active':
    case 'trialing':
    case 'past_due':
    case 'canceled':
      return stripe;
    case 'unpaid':
      return 'past_due';
    case 'incomplete_expired':
    case 'paused':
      return 'canceled';
    default:
      // incomplete: the first payment hasn't gone through yet.
      return 'none';
  }
}

const SERVING: ReadonlySet<SubscriptionStatus> = new Set([
  'active',
  'trialing',
  'past_due',
]);

/** True while a subscription gives its plan. */
export const serving = (s: SubscriptionStatus) => SERVING.has(s);

/**
 * A Stripe subscription as the org's row, or null when no item sells one of
 * our plans (not ours to record).
 */
export function toSubscription(
  cfg: Pick<BillingConfig, 'prices'>,
  orgId: string,
  sub: StripeSubscription,
  eventCreated: number,
): Subscription | null {
  let plan: 'pro' | 'team' | null = null;
  let item: StripeSubscription['items']['data'][number] | undefined;
  for (const i of sub.items?.data ?? []) {
    plan = planOfPrice(cfg, i.price.id);
    if (plan) {
      item = i;
      break;
    }
  }
  if (!plan || !item) return null;
  const status = statusOf(sub.status);
  const start = item.current_period_start ?? sub.current_period_start;
  const end = item.current_period_end ?? sub.current_period_end;
  const live = serving(status);
  return {
    orgId,
    plan: live ? plan : 'free',
    status,
    seats: live && plan === 'team' ? Math.max(1, item.quantity ?? 1) : 1,
    stripeCustomerId: idOf(sub.customer),
    stripeSubscriptionId: sub.id,
    periodStartMs: live && start ? start * 1000 : null,
    periodEndMs: live && end ? end * 1000 : null,
    updatedFromEventAt: eventCreated,
  };
}

export interface WebhookDeps {
  store: (orgId: string) => BillingStore;
  stripe: StripeApi;
  now: () => number;
  log?: Logger;
}

const received = (extra: Record<string, unknown> = {}) =>
  json({ received: true, ...extra });

export async function handleWebhook(
  request: Request,
  cfg: BillingConfig,
  deps: WebhookDeps,
): Promise<Response> {
  const raw = await readText(request, MAX_WEBHOOK_BYTES);
  await verifyStripeSignature(
    cfg.webhookSecret,
    raw,
    request.headers.get('stripe-signature'),
    deps.now(),
  );
  let event: StripeEvent;
  try {
    const e = JSON.parse(raw) as Partial<StripeEvent>;
    if (
      typeof e.id !== 'string' ||
      typeof e.type !== 'string' ||
      typeof e.created !== 'number' ||
      !obj(obj(e.data)?.object)
    ) {
      throw new Error('shape');
    }
    event = e as StripeEvent;
  } catch {
    throw new CloudError(400, 'cloud.bad_request', 'not a Stripe event');
  }
  if (!handled.has(event.type)) return received({ ignored: 'type' });
  const orgId = orgOfEvent(event);
  if (!orgId) {
    deps.log?.warn('billing event without org', {
      'billing.event': event.type,
    });
    return received({ ignored: 'no_org' });
  }
  const store = deps.store(orgId);
  let applied: boolean;
  try {
    applied = await apply(event, orgId, store, cfg, deps);
  } catch (e) {
    // Not marked seen: Stripe redelivers on any non-2xx.
    deps.log?.exception('billing event failed', e, {
      'billing.event': event.type,
    });
    if (e instanceof CloudError) throw e;
    throw new CloudError(500, 'billing.webhook_failed', 'event not applied');
  }
  const first = await store.markEventSeen(event.id, deps.now());
  deps.log?.info('billing event', {
    'billing.event': event.type,
    'billing.applied': applied,
  });
  return received(first ? { applied } : { applied, duplicate: true });
}

async function apply(
  event: StripeEvent,
  orgId: string,
  store: BillingStore,
  cfg: BillingConfig,
  deps: WebhookDeps,
): Promise<boolean> {
  const o = event.data.object;
  let next: Subscription | null = null;
  switch (event.type) {
    case 'checkout.session.completed': {
      const id = o.mode === 'subscription' ? idOf(o.subscription) : null;
      if (!id) return false;
      next = await fetched(id);
      break;
    }
    case 'invoice.paid':
    case 'invoice.payment_failed': {
      const id = invoiceSubscription(o).id;
      if (!id) return false;
      next = await fetched(id);
      break;
    }
    case 'customer.subscription.created':
    case 'customer.subscription.updated':
      next = ownSubscription(o as unknown as StripeSubscription);
      break;
    case 'customer.subscription.deleted': {
      const s = o as unknown as StripeSubscription;
      if (!ownSubscription(s)) return false;
      next = {
        orgId,
        plan: 'free',
        status: 'canceled',
        seats: 1,
        stripeCustomerId: idOf(s.customer),
        stripeSubscriptionId: s.id,
        periodStartMs: null,
        periodEndMs: null,
        updatedFromEventAt: event.created,
      };
      break;
    }
  }
  if (!next) return false;

  const current = await store.subscription(orgId);
  // An old subscription ending must not undo a newer one that serves.
  if (
    current &&
    serving(current.status) &&
    current.stripeSubscriptionId !== null &&
    current.stripeSubscriptionId !== next.stripeSubscriptionId &&
    !serving(next.status)
  ) {
    return false;
  }
  await store.putSubscription(next);
  return true;

  async function fetched(id: string): Promise<Subscription | null> {
    return ownSubscription(await deps.stripe.retrieveSubscription(id));
  }

  // The subscription carries the org too (subscription_data.metadata): a
  // different one means the event isn't this org's to apply.
  function ownSubscription(s: StripeSubscription): Subscription | null {
    const meta = str(obj(s.metadata)?.org_id);
    if (meta !== null && meta !== orgId) {
      deps.log?.warn('billing org mismatch', { 'billing.event': event.type });
      return null;
    }
    return toSubscription(cfg, orgId, s, event.created);
  }
}
