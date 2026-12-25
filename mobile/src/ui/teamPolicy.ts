/**
 * A Team org's policy on this device (docs/team.md "Policies",
 * docs/mobile.md "Team"): what the new-space pickers offer and whether a
 * start or a send would be refused. The host computer checks it too
 * (`team_policy::check`): this is the picker's courtesy, not the boundary.
 *
 * ```text
 * host's agents ─▶ policyAgents() ─▶ only allowed agents / models / efforts
 *                                    (defaults no longer allowed dropped)
 * host's modes  ─▶ policyModes()  ─▶ only allowed modes
 * pick          ─▶ policyPicks()  ─▶ names what the host's own default
 *                                    would get wrong
 * start / send  ─▶ checkPolicy()  ─▶ null, or Blocked: its message instead
 *                                    of the send
 * ```
 *
 * Effort: low < medium < high < xhigh < max; a level outside that scale
 * (Ultra, Ultracode) counts above max, so any `max_effort` drops it.
 * Models: exact ids, or a family alias (`opus`, `sonnet`, `haiku`,
 * `fable`) allowing every id of the family. `null` anywhere: any.
 */
import type { FleetMode } from '../gen/fleet';
import type {
  AgentPicks,
  FleetAgentView,
  FleetModelView,
} from '../fleet/types';
import type { Blocked, EffortLevel, Policy } from '../team/types';
import {
  NO_PICK,
  effortLabel,
  listedModel,
  running,
  type Pick,
} from './agents';
import { MODE_LABEL } from './logic';

export const EFFORT_ORDER: readonly EffortLevel[] = [
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
];

/** Model family aliases a policy may name. */
export const MODEL_ALIASES = ['opus', 'sonnet', 'haiku', 'fable'] as const;

const AGENT_LABEL: Record<string, string> = {
  claude: 'Claude',
  codex: 'Codex',
  gemini: 'Gemini',
};

/** "claude" → "Claude"; an unknown id capitalized. */
export function agentName(id: string): string {
  return AGENT_LABEL[id] ?? id.charAt(0).toUpperCase() + id.slice(1);
}

/** A model id or alias as people read it: "opus" → "Opus". */
export function modelName(id: string): string {
  return (MODEL_ALIASES as readonly string[]).includes(id)
    ? id.charAt(0).toUpperCase() + id.slice(1)
    : id;
}

/** Rank on the policy's scale; a level outside it ranks above max. */
export function effortRank(effort: string): number {
  const i = EFFORT_ORDER.indexOf(effort as EffortLevel);
  return i === -1 ? EFFORT_ORDER.length : i;
}

/** `effort` is within the policy's max (`null` effort: the CLI's own, allowed). */
export function effortAllowed(
  policy: Policy | null,
  effort: string | null,
): boolean {
  if (!policy?.max_effort || !effort) return true;
  return effortRank(effort) <= effortRank(policy.max_effort);
}

export function agentAllowed(policy: Policy | null, agent: string): boolean {
  return !policy?.agents || policy.agents.includes(agent);
}

export function modeAllowed(policy: Policy | null, mode: FleetMode): boolean {
  return !policy?.modes || policy.modes.includes(mode);
}

/** The family alias an id belongs to (`claude-opus-4-1` → `opus`), if any. */
export function modelFamily(id: string): string | null {
  const parts = id.toLowerCase().split(/[^a-z0-9]+/);
  return MODEL_ALIASES.find((a) => parts.includes(a)) ?? null;
}

/** `model` is an allowed id, or of an allowed family (`null`: allowed). */
export function modelAllowed(
  policy: Policy | null,
  model: string | null,
): boolean {
  if (!policy?.models || !model) return true;
  if (policy.models.includes(model)) return true;
  const family = modelFamily(model);
  return (
    family !== null &&
    policy.models.some(
      (m) => (MODEL_ALIASES as readonly string[]).includes(m) && m === family,
    )
  );
}

/** Does the policy restrict anything the pickers offer? */
export function restricts(policy: Policy | null): boolean {
  return !!(
    policy &&
    (policy.agents || policy.models || policy.modes || policy.max_effort)
  );
}

function capModel(policy: Policy, m: FleetModelView): FleetModelView {
  const efforts = m.efforts.filter((e) => effortAllowed(policy, e));
  return {
    ...m,
    efforts,
    defaultEffort:
      m.defaultEffort && efforts.includes(m.defaultEffort)
        ? m.defaultEffort
        : null,
  };
}

/**
 * The host's agents as the policy allows them: disallowed agents and
 * models gone, efforts above the max gone (Ultracode with them), a default
 * no longer allowed dropped (the next allowed runs). An agent whose every
 * listed model is disallowed goes too.
 */
export function policyAgents(
  agents: readonly FleetAgentView[],
  policy: Policy | null,
): FleetAgentView[] {
  if (!restricts(policy) || !policy) return [...agents];
  const out: FleetAgentView[] = [];
  for (const a of agents) {
    if (!agentAllowed(policy, a.id)) continue;
    const models = a.models
      .filter((m) => modelAllowed(policy, m.id))
      .map((m) => capModel(policy, m));
    if (a.models.length > 0 && models.length === 0) continue;
    const defaultModel =
      a.defaultModel &&
      modelAllowed(policy, a.defaultModel) &&
      (a.models.length === 0 || listedModel(models, a.defaultModel))
        ? a.defaultModel
        : null;
    out.push({
      ...a,
      models,
      defaultModel,
      defaultEffort: effortAllowed(policy, a.defaultEffort)
        ? a.defaultEffort
        : null,
      ...(policy.max_effort ? { effortCapped: true } : {}),
    });
  }
  return out;
}

/**
 * A space's own agent, model and effort with what the policy disallows
 * dropped, so the pickers show (and a send names) an allowed one.
 */
export function policyCurrent(current: Pick, policy: Policy | null): Pick {
  if (!restricts(policy) || !policy) return current;
  if (current.agent && !agentAllowed(policy, current.agent)) return NO_PICK;
  return {
    agent: current.agent,
    model: modelAllowed(policy, current.model) ? current.model : null,
    effort: effortAllowed(policy, current.effort) ? current.effort : null,
  };
}

/** The modes offered (the host's cap applied already) that the policy allows. */
export function policyModes(
  modes: readonly FleetMode[],
  policy: Policy | null,
): FleetMode[] {
  return modes.filter((m) => modeAllowed(policy, m));
}

/** An agent, model or effort the host offers is hidden by the policy. */
export function policyHides(
  agents: readonly FleetAgentView[],
  policy: Policy | null,
): boolean {
  if (!restricts(policy)) return false;
  const kept = policyAgents(agents, policy);
  const count = (xs: readonly FleetAgentView[]) =>
    xs.reduce(
      (n, a) => n + 1 + a.models.reduce((k, m) => k + 1 + m.efforts.length, 0),
      0,
    );
  return (
    count(kept) < count(agents) ||
    // Ultracode is offered by the app, not listed by the host.
    (!!policy?.max_effort &&
      agents.some(
        (a) => a.id === 'claude' && a.models.some((m) => m.efforts.length > 0),
      ))
  );
}

/** A mode the host offers is hidden by the policy. */
export function policyHidesModes(
  modes: readonly FleetMode[],
  policy: Policy | null,
): boolean {
  return policyModes(modes, policy).length < modes.length;
}

/** "Set by Acme": under the pickers when the policy hides something. */
export function setByNote(org: string | null): string {
  return `Set by ${org || 'your organization'}`;
}

/**
 * What a start or send should name so the host runs what the pickers show:
 * `base` (startPicks / sendPicks on the allowed agents), plus each part
 * where the host's own default (on everything it lists) would differ from
 * the allowed one.
 */
export function policyPicks(
  policy: Policy | null,
  hostAgents: readonly FleetAgentView[],
  pick: Pick,
  current: Pick,
  base: AgentPicks,
): AgentPicks {
  if (!restricts(policy)) return base;
  const allowed = policyAgents(hostAgents, policy);
  const shown = running(allowed, pick, policyCurrent(current, policy));
  if (!shown) return base;
  const asPick: Pick = {
    agent: base.agent ?? null,
    model: base.model ?? null,
    effort: base.effort ?? null,
  };
  const host = running(hostAgents, asPick, current);
  const out: AgentPicks = { ...base };
  if (!host || host.agent.id !== shown.agent.id) out.agent = shown.agent.id;
  if (shown.modelId && host?.modelId !== shown.modelId)
    out.model = shown.modelId;
  if (shown.effort && host?.effort !== shown.effort) out.effort = shown.effort;
  return out;
}

/** What a start or send would run, for checkPolicy. */
export interface RunFacts {
  agent: string | null;
  model: string | null;
  mode: FleetMode | null;
  effort: string | null;
}

/** What the host runs given `picks` sent (its defaults, or the space's own). */
export function runFacts(
  hostAgents: readonly FleetAgentView[],
  picks: AgentPicks,
  current: Pick = NO_PICK,
  mode: FleetMode | null,
): RunFacts {
  const r = running(
    hostAgents,
    {
      agent: picks.agent ?? null,
      model: picks.model ?? null,
      effort: picks.effort ?? null,
    },
    current,
  );
  return {
    agent: r?.agent.id ?? null,
    model: r?.modelId ?? null,
    mode,
    effort: r?.effort ?? null,
  };
}

/** "Claude and Codex"; "Ask, Plan and Edit". */
export function listText(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? '';
  return `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
}

/**
 * Whether the policy refuses a run, worded as the host words it ("Acme
 * allows only Claude and Codex."). `null`: allowed (or nothing known).
 */
export function checkPolicy(
  policy: Policy | null,
  org: string | null,
  run: RunFacts,
): Blocked | null {
  if (!policy) return null;
  const who = org || 'Your organization';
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
  if (run.agent && policy.agents && !agentAllowed(policy, run.agent))
    return blocked(
      'agent',
      `${who} allows only ${listText(policy.agents.map(agentName))}.`,
      policy.agents,
    );
  if (run.model && policy.models && !modelAllowed(policy, run.model))
    return blocked(
      'model',
      `${who} allows only ${listText(policy.models.map(modelName))}.`,
      policy.models,
    );
  if (run.mode && policy.modes && !modeAllowed(policy, run.mode))
    return blocked(
      'mode',
      `${who} allows only ${listText(policy.modes.map((m) => MODE_LABEL[m]))}.`,
      policy.modes,
    );
  if (run.effort && policy.max_effort && !effortAllowed(policy, run.effort))
    return blocked(
      'effort',
      `${who} allows effort up to ${effortLabel(policy.max_effort)}.`,
      EFFORT_ORDER.slice(0, effortRank(policy.max_effort) + 1),
    );
  return null;
}

/** Cloud hours a member gets: their override, else the org's. */
export function cloudHoursFor(
  policy: Policy,
  userId: string | null,
): number | null {
  const own = userId ? policy.member_overrides[userId] : undefined;
  if (own && own.cloud_hours !== undefined) return own.cloud_hours;
  return policy.cloud_hours_per_member;
}

/**
 * "Agents: Claude, Codex · Max effort: high · Cloud hours: 20 / member";
 * "No limits" when the policy sets none.
 */
export function policySummary(policy: Policy): string {
  const parts: string[] = [];
  if (policy.agents)
    parts.push(`Agents: ${policy.agents.map(agentName).join(', ')}`);
  if (policy.models)
    parts.push(`Models: ${policy.models.map(modelName).join(', ')}`);
  if (policy.modes)
    parts.push(`Modes: ${policy.modes.map((m) => MODE_LABEL[m]).join(', ')}`);
  if (policy.max_effort) parts.push(`Max effort: ${policy.max_effort}`);
  if (policy.cloud_hours_per_member !== null)
    parts.push(`Cloud hours: ${policy.cloud_hours_per_member} / member`);
  return parts.length ? parts.join(' · ') : 'No limits';
}
