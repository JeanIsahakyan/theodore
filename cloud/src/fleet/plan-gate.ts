/**
 * The relay's side of the plan limits (docs/cloud.md "Plan limits"): which
 * plan an org is on, cached, and what a refusal over one says. The limits
 * come in through `planLimits` (the org hub plugs the Plans client there);
 * the catalog itself lives in `src/plans/contract.ts` only.
 *
 * ```text
 * hello (new device) ─┐
 * history prune      ─┼─▶ PlanGate.get(org) ─ cache 60 s ─▶ planLimits(org)
 * blob chunk (DO)    ─┘        │ none, or it failed: null ─▶ today's limits
 *                              ▼
 *              over a plan limit? enforce: refuse `plan.limit_reached`
 *                                 off:     log `plan would refuse`, go on
 * ```
 */
import {
  LIMIT_REACHED,
  PLANS,
  PRICING_URL,
  type LimitName,
  type Limits,
  type PlanId,
} from '../plans/contract';
import type { Logger } from '../telemetry/log';
import { MAX_DEVICES_PER_USER } from './limits';

/** An org's plan and its (seat-scaled) limits. */
export interface OrgPlan {
  plan: PlanId;
  limits: Limits;
}

/** Where the limits come from; absent: unknown, today's limits apply. */
export type PlanLimitsFn = (orgId: string) => Promise<OrgPlan>;

/** How long an org's plan is kept in memory. */
export const PLAN_CACHE_MS = 60_000;
/** `plan would refuse` is logged at most this often per limit. */
const WOULD_LOG_MS = 3_600_000;

export interface PlanGateDeps {
  planLimits?: PlanLimitsFn;
  /** The Worker var `PLANS_ENFORCE === 'on'`; off: only logs. */
  enforce: boolean;
  now(): number;
  log?: Logger;
}

/** `"<limit>: <text> <upgrade_url>"`, the message every fleet refusal carries. */
export function limitMessage(limit: LimitName, text: string): string {
  return `${limit}: ${text} ${PRICING_URL}`;
}

/** A plan's display name (`Free`, `Pro`, `Team`). */
export const planName = (plan: PlanId): string => PLANS[plan].name;

/** Devices a user may register on `limits`: never above the relay's own cap. */
export const deviceCap = (limits: Limits): number =>
  Math.min(limits.devices, MAX_DEVICES_PER_USER);

const MiB = 1024 * 1024;

/** `25 MiB`, `500 MiB`, `1.5 GiB`. */
export function sizeText(bytes: number): string {
  if (bytes >= 1024 * MiB) {
    return `${Math.round((bytes / (1024 * MiB)) * 10) / 10} GiB`;
  }
  return `${Math.round((bytes / MiB) * 10) / 10} MiB`;
}

export class PlanGate {
  private cache = new Map<string, { at: number; plan: OrgPlan | null }>();
  private wouldLogged = new Map<string, number>();

  constructor(private readonly deps: PlanGateDeps) {}

  get enforce(): boolean {
    return this.deps.enforce && this.deps.planLimits !== undefined;
  }

  /**
   * The org's plan, from memory when fetched in the last 60 s. Null: no
   * source, or it failed (logged): today's limits apply, nothing refused.
   */
  async get(orgId: string): Promise<OrgPlan | null> {
    const source = this.deps.planLimits;
    if (!source) return null;
    const now = this.deps.now();
    const hit = this.cache.get(orgId);
    if (hit && now - hit.at < PLAN_CACHE_MS) return hit.plan;
    let plan: OrgPlan | null;
    try {
      plan = await source(orgId);
    } catch (e) {
      // Fail open: a Plans outage never takes the relay down with it.
      this.deps.log?.exception('plan lookup failed', e, {
        code: 'plan.lookup_failed',
      });
      plan = null;
    }
    this.cache.set(orgId, { at: now, plan });
    return plan;
  }

  /** The last plan fetched for the org, however old; null: none yet. */
  cached(orgId: string): OrgPlan | null {
    return this.cache.get(orgId)?.plan ?? null;
  }

  /**
   * A plan would refuse: true when it does (enforce on); else logs
   * `plan would refuse` (at most once an hour per org and limit), false.
   */
  refuses(orgId: string, limit: LimitName, plan: OrgPlan): boolean {
    if (this.enforce) {
      this.deps.log?.info('plan refused', {
        code: LIMIT_REACHED,
        limit,
        plan: plan.plan,
      });
      return true;
    }
    const key = `${orgId} ${limit}`;
    const now = this.deps.now();
    const last = this.wouldLogged.get(key);
    if (last === undefined || now - last >= WOULD_LOG_MS) {
      this.wouldLogged.set(key, now);
      this.deps.log?.info('plan would refuse', {
        code: LIMIT_REACHED,
        limit,
        plan: plan.plan,
      });
    }
    return false;
  }
}
