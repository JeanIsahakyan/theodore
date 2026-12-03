/**
 * The entitlements logic: pure over a `PlansStore` and the clock. The
 * Plans Durable Object runs it, one org per object, so a `canStart` counts
 * and reserves in one call (atomic per org).
 *
 * ```text
 * subscription ─▶ planState: active / trialing ─▶ its plan
 *                            past_due ─▶ its plan until period end + 7 days, then Free
 *                            none / canceled / no row ─▶ Free
 *              ─▶ limitsFor(plan, seats)       (Team pools over seats)
 *              ─▶ periodAt: the Stripe period (rolled forward / back by its
 *                 length when `ms` is outside it), else the UTC month
 *
 * canStart ─▶ lease for this space already? ─▶ ok (refreshed)
 *          ─▶ machine in limits.machines?          no ─▶ machine
 *          ─▶ live leases (seen < 20 min) < parallel? no ─▶ parallel_cloud_spaces
 *          ─▶ included minutes left, or overage?   no ─▶ cloud_hours
 *          ─▶ lease reserved ─▶ ok
 *   (enforce off — the DO always enforces; `memoryPlans({enforce:false})`
 *    only: a refusal is logged `plan would refuse` and granted)
 *
 * usage (spaceId, startedMs) ─▶ split [started, stopped] at period boundaries
 *   ─▶ each part: ceil(minutes) × MACHINE_WEIGHT ─▶ replace the run's parts
 *      (an older record than the stored one is ignored: idempotent)
 *   ─▶ final: lease released; else (not older) lease refreshed or re-made
 *   ─▶ the touched periods' used minutes ─▶ { remaining, overage, stop }
 * ```
 */
import {
  LIMIT_REACHED,
  limitsFor,
  MACHINE_WEIGHT,
  PRICING_URL,
  type CanStartInput,
  type PlanCanStartResult,
  type Entitlements,
  type LimitName,
  type LimitReached,
  type Limits,
  type PlanId,
  type PlansApi,
  type Subscription,
  type SubscriptionStatus,
  type UsageInput,
  type UsageResult,
} from './contract';
import type { LedgerRow, PlansStore } from './store';
import type { Logger } from '../telemetry/log';

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/** past_due keeps the plan this long past the period's end, then Free. */
export const PAST_DUE_GRACE_MS = 7 * DAY_MS;
/** A lease with no usage record for this long no longer holds a slot. */
/** Above cloud spaces' 15 min usage segments, with room for a retry. */
export const LEASE_TTL_MS = 20 * MINUTE_MS;

export interface Period {
  startMs: number;
  endMs: number;
}

export interface PlanState {
  plan: PlanId;
  status: SubscriptionStatus;
  seats: number;
  limits: Limits;
}

/** The plan a subscription gives at `nowMs`. */
export function planState(sub: Subscription | null, nowMs: number): PlanState {
  const status = sub?.status ?? 'none';
  let paid = false;
  if (sub && (status === 'active' || status === 'trialing')) paid = true;
  if (sub && status === 'past_due') {
    paid =
      sub.periodEndMs === null || nowMs <= sub.periodEndMs + PAST_DUE_GRACE_MS;
  }
  const plan: PlanId = paid && sub ? sub.plan : 'free';
  const seats = plan === 'team' && sub ? Math.max(1, Math.floor(sub.seats)) : 1;
  return { plan, status, seats, limits: limitsFor(plan, seats) };
}

/** The UTC calendar month holding `ms`. */
export function calendarMonth(ms: number): Period {
  const d = new Date(ms);
  return {
    startMs: Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1),
    endMs: Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1),
  };
}

/**
 * The billing period holding `ms`: the Stripe period of a paid plan (moved
 * by whole period lengths when `ms` falls outside it, until the webhook
 * brings the next one), else the UTC calendar month.
 */
export function periodAt(
  sub: Subscription | null,
  plan: PlanId,
  ms: number,
): Period {
  const start = sub?.periodStartMs ?? null;
  const end = sub?.periodEndMs ?? null;
  if (plan === 'free' || start === null || end === null || end <= start) {
    return calendarMonth(ms);
  }
  const len = end - start;
  const k = Math.floor((ms - start) / len);
  return { startMs: start + k * len, endMs: start + (k + 1) * len };
}

/** `[startedMs, stoppedMs]` cut at period boundaries (at least one part). */
export function splitRun(
  startedMs: number,
  stoppedMs: number,
  periodOf: (ms: number) => Period,
): { period: Period; fromMs: number; toMs: number }[] {
  const parts = [];
  let at = startedMs;
  do {
    const period = periodOf(at);
    const toMs = Math.min(stoppedMs, period.endMs);
    parts.push({ period, fromMs: at, toMs });
    at = toMs;
  } while (at < stoppedMs);
  return parts;
}

const minutesBetween = (fromMs: number, toMs: number) =>
  Math.ceil(Math.max(0, toMs - fromMs) / MINUTE_MS);

const TEXT: Record<LimitName, string> = {
  devices: 'the plan allows no more devices',
  history: 'the plan keeps no older history',
  file_size: 'the file is over the plan’s size limit',
  cloud_hours: 'the plan’s cloud hours for this month are used up',
  parallel_cloud_spaces: 'the plan runs no more cloud spaces at once',
  machine: 'the plan doesn’t include this machine size',
  automation: 'automation isn’t in the plan',
  team: 'team features aren’t in the plan',
};

/** A `plan.limit_reached` refusal for `limit`. */
export function limitReached(
  limit: LimitName,
  text = TEXT[limit],
): LimitReached {
  return {
    code: LIMIT_REACHED,
    limit,
    message: text,
    upgradeUrl: PRICING_URL,
  };
}

export interface ServiceOptions {
  /** `PLANS_ENFORCE = "on"`: refuse. Otherwise log and allow. */
  enforce: boolean;
  /** The clock for `usage` (its input has no time). */
  now: () => number;
  log?: Logger;
}

/** The entitlements of one org's store (`PlansApi`). */
export class EntitlementsService implements PlansApi {
  constructor(
    private store: PlansStore,
    private o: ServiceOptions,
  ) {}

  private async state(orgId: string, nowMs: number) {
    const sub = await this.store.subscription(orgId);
    const state = planState(sub, nowMs);
    const periodOf = (ms: number) => periodAt(sub, state.plan, ms);
    return { sub, state, periodOf, period: periodOf(nowMs) };
  }

  private async liveLeases(nowMs: number) {
    await this.store.expireLeases(nowMs - LEASE_TTL_MS);
    return this.store.leases();
  }

  async entitlements(
    orgId: string,
    nowMs: number,
    canManageBilling = false,
  ): Promise<Entitlements> {
    const { state, period } = await this.state(orgId, nowMs);
    const used = await this.store.usedMinutes(period.startMs, period.endMs);
    const running = (await this.liveLeases(nowMs)).length;
    return {
      orgId,
      plan: state.plan,
      status: state.status,
      seats: state.seats,
      limits: state.limits,
      period: { startMs: period.startMs, endMs: period.endMs },
      usage: { cloudMinutes: used, runningCloudSpaces: running },
      canManageBilling,
      upgradeUrl: PRICING_URL,
    };
  }

  async memberMinutes(
    orgId: string,
    userId: string,
    nowMs: number,
  ): Promise<number> {
    const { period } = await this.state(orgId, nowMs);
    let sum = 0;
    for (const r of await this.store.ledger()) {
      if (r.userId === userId && r.periodStartMs === period.startMs) {
        sum += r.weightedMinutes;
      }
    }
    return sum;
  }

  async canStart(input: CanStartInput): Promise<PlanCanStartResult> {
    const { state, period } = await this.state(input.orgId, input.nowMs);
    const { limits } = state;
    const used = await this.store.usedMinutes(period.startMs, period.endMs);
    const remainingMinutes = Math.max(0, limits.cloudMinutesPerMonth - used);
    const granted: PlanCanStartResult = {
      ok: true,
      remainingMinutes,
      overage: remainingMinutes <= 0 && limits.overage,
    };
    const leases = await this.liveLeases(input.nowMs);
    const mine = leases.find((l) => l.spaceId === input.spaceId);
    if (mine) {
      await this.store.putLease({ ...mine, lastSeenMs: input.nowMs });
      return granted;
    }
    let refusal: LimitName | null = null;
    if (!limits.machines.includes(input.machine)) refusal = 'machine';
    else if (leases.length >= limits.parallelCloudSpaces) {
      refusal = 'parallel_cloud_spaces';
    } else if (remainingMinutes <= 0 && !limits.overage) {
      refusal = 'cloud_hours';
    }
    if (refusal !== null) {
      if (this.o.enforce) return { ok: false, ...limitReached(refusal) };
      this.o.log?.info('plan would refuse', {
        limit: refusal,
        plan: state.plan,
        op: 'can_start',
      });
    }
    await this.store.putLease({
      spaceId: input.spaceId,
      userId: input.userId,
      machine: input.machine,
      grantedMs: input.nowMs,
      lastSeenMs: input.nowMs,
    });
    return granted;
  }

  async usage(input: UsageInput): Promise<UsageResult> {
    const nowMs = this.o.now();
    const { state, periodOf, period } = await this.state(input.orgId, nowMs);
    const stored = await this.store.run(input.spaceId, input.startedMs);
    const storedStop = Math.max(-Infinity, ...stored.map((r) => r.stoppedMs));
    const touched = new Map<number, number>([[period.startMs, period.endMs]]);
    // An older record than the one stored (a retried interim) changes nothing.
    const fresh = input.stoppedMs >= storedStop;
    if (fresh) {
      const weight = MACHINE_WEIGHT[input.machine];
      const rows: LedgerRow[] = splitRun(
        input.startedMs,
        input.stoppedMs,
        periodOf,
      ).map((p) => {
        const minutes = minutesBetween(p.fromMs, p.toMs);
        return {
          spaceId: input.spaceId,
          startedMs: input.startedMs,
          periodStartMs: p.period.startMs,
          segStartMs: p.fromMs,
          stoppedMs: p.toMs,
          userId: input.userId,
          machine: input.machine,
          minutes,
          weightedMinutes: minutes * weight,
        };
      });
      for (const r of [...stored, ...rows]) {
        touched.set(r.periodStartMs, periodOf(r.segStartMs).endMs);
      }
      await this.store.replaceRun(input.spaceId, input.startedMs, rows);
    }
    if (input.final) {
      await this.store.deleteLease(input.spaceId);
    } else if (fresh) {
      const lease = (await this.store.leases()).find(
        (l) => l.spaceId === input.spaceId,
      );
      await this.store.putLease({
        spaceId: input.spaceId,
        userId: lease?.userId ?? input.userId,
        machine: lease?.machine ?? input.machine,
        grantedMs: lease?.grantedMs ?? input.startedMs,
        lastSeenMs: nowMs,
      });
    }
    let current = 0;
    for (const [startMs, endMs] of touched) {
      const used = await this.store.usedMinutes(startMs, endMs);
      if (startMs === period.startMs) current = used;
      // A past period keeps what it was sold with; the current one follows the plan.
      const old = await this.store.period(startMs);
      const keep = old && startMs !== period.startMs;
      await this.store.putPeriod(
        {
          startMs,
          endMs,
          includedMinutes: keep
            ? old.includedMinutes
            : state.limits.cloudMinutesPerMonth,
          usedMinutes: used,
          overage: keep ? old.overage : state.limits.overage,
        },
        nowMs,
      );
    }
    const included = state.limits.cloudMinutesPerMonth;
    const remainingMinutes = Math.max(0, included - current);
    const overageMinutes = Math.max(0, current - included);
    let stop = !state.limits.overage && remainingMinutes <= 0;
    if (stop && !this.o.enforce) {
      this.o.log?.info('plan would refuse', {
        limit: 'cloud_hours',
        plan: state.plan,
        op: 'usage',
      });
      stop = false;
    }
    return { remainingMinutes, overageMinutes, stop };
  }
}
