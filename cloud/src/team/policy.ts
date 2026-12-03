/**
 * The org's policy against what a member is about to run. Messages are
 * plain English naming the org ("Acme allows only Claude and Codex.").
 *
 * ```text
 * agent ─▶ model ─▶ mode ─▶ effort ─▶ (where=cloud) cloud hours used < cap
 *   first rule that refuses ─▶ Blocked; none ─▶ ok
 * ```
 */
import { EFFORTS, type Blocked, type Effort, type Policy } from './types';

export interface PolicyAsk {
  agent: string | null;
  model: string | null;
  mode: string | null;
  effort: Effort | null;
}

const AGENT_NAMES: Record<string, string> = {
  claude: 'Claude',
  codex: 'Codex',
  gemini: 'Gemini',
};

/** "A", "A and B", "A, B and C". */
export function listed(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? 'nothing';
  return `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
}

const blocked = (
  rule: Blocked['rule'],
  message: string,
  allowed?: string[],
): Blocked => ({
  code: 'team.policy_blocked',
  rule,
  message,
  ...(allowed ? { allowed } : {}),
});

/** The first rule `ask` breaks, or null. A missing field isn't checked. */
export function checkPolicy(
  policy: Policy,
  org: string,
  ask: PolicyAsk,
): Blocked | null {
  if (
    policy.agents &&
    ask.agent !== null &&
    !policy.agents.includes(ask.agent)
  ) {
    const names = policy.agents.map((a) => AGENT_NAMES[a] ?? a);
    return blocked(
      'agent',
      policy.agents.length === 0
        ? `${org} allows no agents.`
        : `${org} allows only ${listed(names)}.`,
      policy.agents,
    );
  }
  if (
    policy.models &&
    ask.model !== null &&
    !policy.models.includes(ask.model)
  ) {
    return blocked(
      'model',
      policy.models.length === 0
        ? `${org} allows no models.`
        : `${org} allows only the model${policy.models.length > 1 ? 's' : ''} ${listed(policy.models)}.`,
      policy.models,
    );
  }
  if (
    policy.modes &&
    ask.mode !== null &&
    !(policy.modes as string[]).includes(ask.mode)
  ) {
    return blocked(
      'mode',
      policy.modes.length === 0
        ? `${org} allows no modes.`
        : `${org} allows only ${listed(policy.modes)} mode${policy.modes.length > 1 ? 's' : ''}.`,
      policy.modes,
    );
  }
  if (policy.max_effort && ask.effort !== null) {
    const max = EFFORTS.indexOf(policy.max_effort);
    if (EFFORTS.indexOf(ask.effort) > max) {
      return blocked(
        'effort',
        `${org} allows effort up to ${policy.max_effort}.`,
        EFFORTS.slice(0, max + 1),
      );
    }
  }
  return null;
}

/** The member's cap in hours: their override if set, else the org's. */
export function cloudHoursCap(policy: Policy, userId: string): number | null {
  const own = policy.member_overrides[userId];
  if (own && own.cloud_hours !== undefined) return own.cloud_hours;
  return policy.cloud_hours_per_member;
}

/** Over the cap: `usedMinutes` at or past it. */
export function checkCloudHours(
  policy: Policy,
  org: string,
  userId: string,
  usedMinutes: number,
): Blocked | null {
  const cap = cloudHoursCap(policy, userId);
  if (cap === null || usedMinutes < cap * 60) return null;
  const h = `${cap} cloud hour${cap === 1 ? '' : 's'}`;
  return blocked('cloud_hours', `You've used the ${h} ${org} allows you.`);
}
