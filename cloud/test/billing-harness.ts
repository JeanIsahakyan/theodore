import type { Caller } from '../src/auth';
import type { BillingEnv } from '../src/billing/config';
import { FakeStripe } from '../src/billing/fake-stripe';
import { billingRoute, type BillingDeps } from '../src/billing/route';
import { signStripePayload } from '../src/billing/webhook';
import type { BillingStore, Subscription } from '../src/plans/contract';

export const ENV: Required<BillingEnv> = {
  PLANS_BILLING: '1',
  STRIPE_SECRET_KEY: 'sk_test_fake',
  STRIPE_WEBHOOK_SECRET: 'whsec_test_fake',
  STRIPE_PRICE_PRO: 'price_test_pro',
  STRIPE_PRICE_TEAM: 'price_test_team',
  STRIPE_PRICE_OVERAGE: 'price_test_overage',
  STRIPE_METER_EVENT: 'theodore_cloud_minutes',
};

/** The billing side of the Plans store, in memory, per org. */
export class MemoryBillingStore implements BillingStore {
  subs = new Map<string, Subscription>();
  seen = new Set<string>();
  /** Overage minutes recorded by usage, by time. */
  overage: { atMs: number; minutes: number }[] = [];
  reportedUpTo = 0;

  async subscription(orgId: string) {
    return this.subs.get(orgId) ?? null;
  }
  async putSubscription(sub: Subscription) {
    const cur = this.subs.get(sub.orgId);
    if (cur && cur.updatedFromEventAt >= sub.updatedFromEventAt) return;
    this.subs.set(sub.orgId, { ...sub });
  }
  async markEventSeen(eventId: string) {
    if (this.seen.has(eventId)) return false;
    this.seen.add(eventId);
    return true;
  }
  async unreportedOverage() {
    const due = this.overage.filter((o) => o.atMs > this.reportedUpTo);
    const upToMs = due.reduce((m, o) => Math.max(m, o.atMs), this.reportedUpTo);
    return { minutes: due.reduce((s, o) => s + o.minutes, 0), upToMs };
  }
  async markOverageReported(_orgId: string, upToMs: number) {
    this.reportedUpTo = Math.max(this.reportedUpTo, upToMs);
  }
}

export const NOW_MS = Date.UTC(2026, 11, 1, 12);
export const NOW_S = NOW_MS / 1000;

export const callers: Record<string, Caller> = {
  'tok-admin-personal': {
    userId: 'user_a',
    organizationId: 'org_personal_a',
    role: 'admin',
    permissions: [],
  },
  'tok-member-personal': {
    userId: 'user_a',
    organizationId: 'org_personal_a',
    role: 'member',
    permissions: [],
  },
  'tok-admin-team': {
    userId: 'user_a',
    organizationId: 'org_team',
    role: 'admin',
    permissions: [],
  },
  'tok-member-team': {
    userId: 'user_b',
    organizationId: 'org_team',
    role: 'member',
    permissions: [],
  },
  'tok-no-org': { userId: 'user_c', permissions: [] },
};

export function harness(env: BillingEnv = ENV) {
  const stripe = new FakeStripe();
  const stores = new Map<string, MemoryBillingStore>();
  const store = (orgId: string) => {
    let s = stores.get(orgId);
    if (!s) {
      s = new MemoryBillingStore();
      stores.set(orgId, s);
    }
    return s;
  };
  const clock = { ms: NOW_MS };
  const deps: BillingDeps = {
    verify: async (t) => {
      const c = callers[t];
      if (!c) throw new Error('bad token');
      return c;
    },
    store,
    personalOrgId: async (userId) =>
      userId === 'user_a' ? 'org_personal_a' : null,
    stripe,
    now: () => clock.ms,
  };
  const route = (req: Request) => billingRoute(req, env, deps);

  const post = (path: string, token: string | null, body?: unknown) =>
    route(
      new Request(`https://api.theodore.cloud${path}`, {
        method: 'POST',
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          'content-type': 'application/json',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );

  let evt = 0;
  /** A signed webhook delivery of `type` with `object`. */
  const deliver = async (
    type: string,
    object: unknown,
    o: { id?: string; created?: number; t?: number; secret?: string } = {},
  ) => {
    evt += 1;
    const event = {
      id: o.id ?? `evt_test_${evt}`,
      object: 'event',
      type,
      created: o.created ?? NOW_S,
      livemode: false,
      data: { object },
    };
    const raw = JSON.stringify(event);
    const sig = await signStripePayload(
      o.secret ?? ENV.STRIPE_WEBHOOK_SECRET,
      raw,
      o.t ?? Math.floor(clock.ms / 1000),
    );
    const res = await route(
      new Request('https://api.theodore.cloud/v1/billing/webhook', {
        method: 'POST',
        headers: { 'stripe-signature': sig },
        body: raw,
      }),
    );
    return res!;
  };

  return { stripe, store, stores, clock, deps, route, post, deliver };
}

export const body = async (res: Response | null) =>
  (await res!.json()) as Record<string, unknown> & {
    error?: { code: string; message: string };
  };
