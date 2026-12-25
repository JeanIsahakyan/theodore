/**
 * How every slice reaches an org's plan: `plansClient(env, orgId)` over the
 * `PLANS` Durable Object (class `Plans`, `idFromName(orgId)`).
 *
 * ```text
 * plansClient(env, org) ─ env.PLANS? ─ yes ─▶ DO stub (plans-do.ts routes)
 *                                    └ no  ─▶ Free limits, zero usage,
 *                                             canStart ok (local dev)
 * entitlements() cached per isolate for 60 s (cacheMs; 0: always fresh);
 * canStart / usage / putSubscription drop the org's cached copy here
 * memoryPlans() ─▶ the same API in process, every org (other slices' tests)
 * ```
 */
import { CloudError } from '../errors';
import {
  limitsFor,
  PRICING_URL,
  type BillingStore,
  type Entitlements,
  type MemberCap,
  type PlansApi,
  type Subscription,
} from './contract';
import { calendarMonth, EntitlementsService } from './entitlements';
import { MemoryStore } from './memory-store';
import { PLANS_PATHS } from './wire';

export interface PlansBindings {
  PLANS?: DurableObjectNamespace;
}

/** What the routes, the hub, blobs, cloud spaces and billing call. */
export type PlansClient = PlansApi & BillingStore;

export const ENTITLEMENTS_CACHE_MS = 60_000;

const cache = new Map<string, { atMs: number; value: Entitlements }>();

/** Forgets every cached entitlements (tests). */
export function clearPlansCache() {
  cache.clear();
}

export function plansClient(
  env: PlansBindings,
  orgId: string,
  o: {
    cacheMs?: number;
    /**
     * A Team org's per-member cap (docs/team.md): checked before the
     * Plans DO reserves a lease; a refusal is `team.policy_blocked`.
     */
    memberCap?: MemberCap;
  } = {},
): PlansClient {
  const ns = env.PLANS;
  if (!ns) return freePlans();
  const cacheMs = o.cacheMs ?? ENTITLEMENTS_CACHE_MS;
  const stub = ns.get(ns.idFromName(orgId));
  const same = (other: string) => {
    if (other !== orgId) {
      throw new CloudError(
        500,
        'plan.wrong_org',
        'plans client of another org',
      );
    }
  };
  const call = async <T>(
    method: 'GET' | 'POST' | 'PUT',
    path: string,
    body?: unknown,
  ): Promise<T> => {
    const url = new URL(`https://plans${path}`);
    if (method === 'GET') url.searchParams.set('orgId', orgId);
    const res = await stub.fetch(url.toString(), {
      method,
      headers:
        body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const parsed = (await res.json().catch(() => null)) as unknown;
    if (!res.ok) {
      const err = (parsed as { error?: { code?: string; message?: string } })
        ?.error;
      throw new CloudError(
        res.status >= 500 ? 502 : res.status,
        err?.code ?? 'plan.unavailable',
        err?.message ?? 'plans unavailable',
      );
    }
    return parsed as T;
  };
  const changed = <T>(v: T) => {
    cache.delete(orgId);
    return v;
  };
  return {
    async entitlements(org, nowMs) {
      same(org);
      const hit = cache.get(orgId);
      if (
        cacheMs > 0 &&
        hit &&
        nowMs - hit.atMs >= 0 &&
        nowMs - hit.atMs < cacheMs
      ) {
        return hit.value;
      }
      const value = await call<Entitlements>('POST', PLANS_PATHS.entitlements, {
        orgId,
        nowMs,
      });
      if (cacheMs > 0) cache.set(orgId, { atMs: nowMs, value });
      return value;
    },
    async memberMinutes(o, userId, nowMs) {
      same(o);
      const r = await call<{ minutes: number }>(
        'POST',
        PLANS_PATHS.memberMinutes,
        { orgId: o, userId, nowMs },
      );
      return r.minutes;
    },
    async canStart(input) {
      same(input.orgId);
      if (o.memberCap) {
        const cap = await o.memberCap(input.orgId, input.userId);
        if (!cap.ok) {
          return {
            ok: false,
            code: 'team.policy_blocked',
            rule: 'cloud_hours',
            message: cap.blocked.message,
          };
        }
      }
      return changed(await call('POST', PLANS_PATHS.canStart, input));
    },
    async usage(input) {
      same(input.orgId);
      return changed(await call('POST', PLANS_PATHS.usage, input));
    },
    async subscription(org) {
      same(org);
      return call<Subscription | null>('GET', PLANS_PATHS.subscription);
    },
    async putSubscription(sub) {
      same(sub.orgId);
      changed(await call('PUT', PLANS_PATHS.subscription, sub));
    },
    async markEventSeen(eventId, nowMs) {
      const r = await call<{ first: boolean }>('POST', PLANS_PATHS.eventSeen, {
        eventId,
        nowMs,
      });
      return r.first;
    },
    async unreportedOverage(org) {
      same(org);
      return call('GET', PLANS_PATHS.overage);
    },
    async markOverageReported(org, upToMs) {
      same(org);
      await call('POST', PLANS_PATHS.overage, { orgId, upToMs });
    },
  };
}

/** No `PLANS` binding (local dev): Free, nothing used, nothing refused. */
export function freePlans(): PlansClient {
  const limits = limitsFor('free', 1);
  return {
    async entitlements(orgId, nowMs) {
      const p = calendarMonth(nowMs);
      return {
        orgId,
        plan: 'free',
        status: 'none',
        seats: 1,
        limits,
        period: { startMs: p.startMs, endMs: p.endMs },
        usage: { cloudMinutes: 0, runningCloudSpaces: 0 },
        canManageBilling: false,
        upgradeUrl: PRICING_URL,
      };
    },
    async memberMinutes() {
      return 0;
    },
    async canStart() {
      return {
        ok: true,
        remainingMinutes: limits.cloudMinutesPerMonth,
        overage: false,
      };
    },
    async usage() {
      return {
        remainingMinutes: limits.cloudMinutesPerMonth,
        overageMinutes: 0,
        stop: false,
      };
    },
    async subscription() {
      return null;
    },
    async putSubscription() {},
    async markEventSeen() {
      return true;
    },
    async unreportedOverage() {
      return { minutes: 0, upToMs: 0 };
    },
    async markOverageReported() {},
  };
}

/**
 * Every org's plans in memory, the same logic as the DO: other slices'
 * tests. `enforce` defaults to true (tests want the refusals); `now` is
 * `usage`'s clock. `store(org)` reaches an org's rows.
 */
export function memoryPlans(
  o: { enforce?: boolean; now?: () => number } = {},
): PlansClient & { store(orgId: string): MemoryStore } {
  const stores = new Map<string, MemoryStore>();
  const services = new Map<string, EntitlementsService>();
  const store = (orgId: string) => {
    let s = stores.get(orgId);
    if (!s) {
      s = new MemoryStore();
      stores.set(orgId, s);
    }
    return s;
  };
  const svc = (orgId: string) => {
    let s = services.get(orgId);
    if (!s) {
      s = new EntitlementsService(store(orgId), {
        enforce: o.enforce ?? true,
        now: o.now ?? (() => Date.now()),
      });
      services.set(orgId, s);
    }
    return s;
  };
  // Event ids are global to the Stripe account, not per org.
  const events = new MemoryStore();
  return {
    store,
    entitlements: (orgId, nowMs) => svc(orgId).entitlements(orgId, nowMs),
    canStart: (input) => svc(input.orgId).canStart(input),
    usage: (input) => svc(input.orgId).usage(input),
    memberMinutes: (orgId, userId, nowMs) =>
      svc(orgId).memberMinutes(orgId, userId, nowMs),
    subscription: (orgId) => store(orgId).subscription(orgId),
    putSubscription: (sub) => store(sub.orgId).putSubscription(sub),
    markEventSeen: (id, nowMs) => events.markEventSeen(id, nowMs),
    unreportedOverage: (orgId) => store(orgId).unreportedOverage(orgId),
    markOverageReported: (orgId, upToMs) =>
      store(orgId).markOverageReported(orgId, upToMs),
  };
}
