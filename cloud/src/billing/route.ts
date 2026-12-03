/**
 * The billing routes, for the Worker's dispatch to call first:
 *
 * | Route | Auth | Answers |
 * | --- | --- | --- |
 * | `POST /v1/billing/checkout {plan, seats?}` | bearer JWT, org admin | `{ url }` (Stripe Checkout) |
 * | `POST /v1/billing/portal` | bearer JWT, org admin | `{ url }` (customer portal) |
 * | `POST /v1/billing/webhook` | `Stripe-Signature` | `{ received: true, … }` |
 *
 * `null`: not a billing path. Not configured (`billingConfig`): `503
 * billing.unavailable` on every billing path. CORS: `BILLING_CORS_PATHS`
 * (checkout, portal; never the webhook) go in the Worker's CORS list.
 */
import { bearer, type Caller } from '../auth';
import { readJson } from '../body';
import { CloudError, errorResponse } from '../errors';
import type { BillingStore } from '../plans/contract';
import type { Logger } from '../telemetry/log';
import { billingConfig, unavailable, type BillingEnv } from './config';
import { billingAdmin, parseCheckout, startCheckout } from './checkout';
import { openPortal } from './portal';
import { StripeClient, type StripeApi } from './stripe';
import { handleWebhook } from './webhook';

export const CHECKOUT_PATH = '/v1/billing/checkout';
export const PORTAL_PATH = '/v1/billing/portal';
export const WEBHOOK_PATH = '/v1/billing/webhook';

/** The billing routes the web app calls from the browser. */
export const BILLING_CORS_PATHS: readonly string[] = [
  CHECKOUT_PATH,
  PORTAL_PATH,
];

const PATHS = new Set([CHECKOUT_PATH, PORTAL_PATH, WEBHOOK_PATH]);

export interface BillingDeps {
  /** The caller from a bearer access JWT. */
  verify: (token: string) => Promise<Caller>;
  /** The org's billing store (the Plans DO). */
  store: (orgId: string) => BillingStore;
  /** The caller's personal org id (`personal:<user>`), or null. */
  personalOrgId: (userId: string) => Promise<string | null>;
  /** Absent: a `StripeClient` with `STRIPE_SECRET_KEY`. */
  stripe?: StripeApi;
  /** Absent: `Date.now`. */
  now?: () => number;
  log?: Logger;
}

const CHECKOUT_BODY_BYTES = 4 * 1024;

export async function billingRoute(
  request: Request,
  env: BillingEnv,
  deps: BillingDeps,
): Promise<Response | null> {
  const path = new URL(request.url).pathname;
  if (!PATHS.has(path)) return null;
  try {
    if (request.method !== 'POST') {
      throw new CloudError(
        405,
        'cloud.method',
        `${request.method} not allowed`,
      );
    }
    const cfg = billingConfig(env);
    if (!cfg) throw unavailable();
    const stripe = deps.stripe ?? new StripeClient(cfg.secretKey);
    const now = deps.now ?? (() => Date.now());

    if (path === WEBHOOK_PATH) {
      return await handleWebhook(request, cfg, {
        store: deps.store,
        stripe,
        now,
        log: deps.log,
      });
    }
    const who = billingAdmin(await deps.verify(bearer(request)));
    const store = deps.store(who.orgId);
    if (path === PORTAL_PATH) return await openPortal(who, { store, stripe });

    const req = parseCheckout(await readJson(request, CHECKOUT_BODY_BYTES));
    const personal = (await deps.personalOrgId(who.userId)) === who.orgId;
    return await startCheckout(who, req, cfg, { store, stripe, personal });
  } catch (e) {
    if (e instanceof CloudError) return errorResponse(e);
    throw e;
  }
}
