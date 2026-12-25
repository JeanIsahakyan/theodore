/**
 * The plans side of cloud spaces: `createPlans(env)` is the `CloudPlans`
 * (src/cloud/contract.ts) `cloudPorts` wires in, over `plansClient`.
 *
 * ```text
 * canStart{user, org, machine, running, space?}
 *   team org with ORG_TEAM ─▶ memberCapCheck: the member's own hours cap
 *                             ─▶ refused team.policy_blocked (its own code)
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
import { flagOn } from '../features';
import type {
  CloudPlans,
  MachineSize,
  QuotaReason,
  StartVerdict,
} from '../cloud/contract';
import { memberCapCheck } from '../team/plans';
import { plansClient, type PlansBindings } from './client';
import type { CanStartResult, LimitName, MemberCap } from './contract';

/** What `createPlans` reads: the Plans DO and, for Team caps, the OrgTeam DO. */
export interface CloudPlansEnv extends PlansBindings {
  ORG_TEAM?: DurableObjectNamespace;
  /** The TEAM flag (src/features.ts): off ─▶ no member cap. */
  TEAM?: string;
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

const blocked: StartVerdict = {
  ok: false,
  code: 'team.policy_blocked',
  reason: 'policy',
};

function verdict(r: CanStartResult): StartVerdict {
  if (r.ok) return { ok: true };
  if (r.code === 'team.policy_blocked') return blocked;
  return refused(REASON[r.limit] ?? 'hours');
}

/** The best machine a plan allows that isn't `large` (a 2× hour). */
function defaultMachine(machines: readonly MachineSize[]): MachineSize {
  if (machines.includes('standard')) return 'standard';
  return machines[0] ?? 'small';
}

/** The org's OrgTeam cap check, when the Worker has the binding. */
function teamCap(env: CloudPlansEnv): MemberCap | undefined {
  const ns = env.ORG_TEAM;
  if (!ns || !flagOn(env.TEAM)) return undefined;
  return memberCapCheck((orgId) => ns.get(ns.idFromName(orgId)));
}

export function createPlans(
  env: CloudPlansEnv,
  now: () => number = Date.now,
): CloudPlans {
  const memberCap = teamCap(env);
  return {
    async canStart(q) {
      const plans = plansClient(env, q.org, { memberCap });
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
      if (memberCap) {
        const cap = await memberCap(q.org, q.user);
        if (!cap.ok) return blocked;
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
