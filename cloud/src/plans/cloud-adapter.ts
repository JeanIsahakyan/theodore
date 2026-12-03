/**
 * The plans side of cloud spaces: `createPlans(env)` implements the
 * cloud-spaces coordinator's `CloudPlans` (cloud/src/cloud/contract.ts on
 * its branch) over `plansClient`. The types are restated here structurally
 * so this file builds without that branch; once both land, `cloudPorts`
 * wires `createPlans(env)` in.
 *
 * ```text
 * canStart{user, org, machine, running, space?}
 *   space given ─▶ Plans canStart (org-pooled parallel lease + minutes + machine)
 *   no space    ─▶ machine and minutes from entitlements; parallel from `running`
 *                  (the user's own count: exact for a personal org, under-counts
 *                  a Team org's pool ─▶ pass `space`)
 *   refusal ─▶ { ok: false, code: 'fleet.quota_exceeded', reason }
 * usage{segment, final?} ─▶ Plans usage (idempotent per space + started_ms;
 *   final releases the lease, else it refreshes it) ─▶ { continue: !stop }
 * offer ─▶ entitlements ─▶ plan, minutes used / included, parallel, machines
 * ```
 */
import { plansClient, type PlansBindings } from './client';
import type { CanStartResult, LimitName, Machine, PlanId } from './contract';

export type QuotaReason = 'hours' | 'parallel' | 'machine';

export type StartVerdict =
  | { ok: true }
  | { ok: false; code: 'fleet.quota_exceeded'; reason: QuotaReason };

export interface CloudUsageRecord {
  user: string;
  org: string;
  space: string;
  machine: Machine;
  started_ms: number;
  stopped_ms: number;
  /** The run's last segment (on stop): releases the parallel slot at once. */
  final?: boolean;
}

export interface PlanOffer {
  plan: PlanId;
  minutes_used: number;
  minutes_included: number;
  parallel_limit: number;
  machines: readonly Machine[];
  default_machine: Machine;
}

export interface CloudPlans {
  canStart(q: {
    user: string;
    org: string;
    machine: Machine;
    running: number;
    /** The fleet id: with it the slot is reserved and pooled per org. */
    space?: string;
  }): Promise<StartVerdict>;
  usage(r: CloudUsageRecord): Promise<{ continue: boolean }>;
  offer(q: { user: string; org: string; running: number }): Promise<PlanOffer>;
}

const REASON: Partial<Record<LimitName, QuotaReason>> = {
  cloud_hours: 'hours',
  parallel_cloud_spaces: 'parallel',
  machine: 'machine',
};

const refused = (reason: QuotaReason): StartVerdict => ({
  ok: false,
  code: 'fleet.quota_exceeded',
  reason,
});

function verdict(r: CanStartResult): StartVerdict {
  if (r.ok) return { ok: true };
  return refused(REASON[r.limit] ?? 'hours');
}

/** The best machine a plan allows that isn't `large` (a 2× hour). */
function defaultMachine(machines: readonly Machine[]): Machine {
  if (machines.includes('standard')) return 'standard';
  return machines[0] ?? 'small';
}

export function createPlans(
  env: PlansBindings,
  now: () => number = Date.now,
): CloudPlans {
  return {
    async canStart(q) {
      const plans = plansClient(env, q.org);
      const nowMs = now();
      if (q.space) {
        return verdict(
          await plans.canStart({
            orgId: q.org,
            userId: q.user,
            spaceId: q.space,
            machine: q.machine,
            nowMs,
          }),
        );
      }
      const e = await plans.entitlements(q.org, nowMs);
      if (!e.limits.machines.includes(q.machine)) return refused('machine');
      if (q.running >= e.limits.parallelCloudSpaces) return refused('parallel');
      const left = e.limits.cloudMinutesPerMonth - e.usage.cloudMinutes;
      if (left <= 0 && !e.limits.overage) return refused('hours');
      return { ok: true };
    },
    async usage(r) {
      const res = await plansClient(env, r.org).usage({
        orgId: r.org,
        userId: r.user,
        spaceId: r.space,
        startedMs: r.started_ms,
        stoppedMs: r.stopped_ms,
        machine: r.machine,
        final: r.final ?? false,
      });
      return { continue: !res.stop };
    },
    async offer(q) {
      const e = await plansClient(env, q.org).entitlements(q.org, now());
      return {
        plan: e.plan,
        minutes_used: e.usage.cloudMinutes,
        minutes_included: e.limits.cloudMinutesPerMonth,
        parallel_limit: e.limits.parallelCloudSpaces,
        machines: e.limits.machines,
        default_machine: defaultMachine(e.limits.machines),
      };
    },
  };
}
