/**
 * The org's policy as the pickers apply it: a mirror of the core's
 * `team_policy::check` (crates/app/src/usecases/team_policy.rs), rule for
 * rule and message for message, so what a picker hides is exactly what the
 * core would refuse. The core still checks every start and turn; this only
 * keeps a refused choice from being offered.
 */
import type { TeamPolicy } from '../../gen/contract';

/** Low to high; an effort not listed can't be compared. */
export const POLICY_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
export const POLICY_MODES = ['ask', 'plan', 'edit', 'run'];
export const POLICY_AGENTS = ['claude', 'codex', 'gemini'];

export type PolicyRule = 'agent' | 'model' | 'mode' | 'effort';

export type PolicyBlock = { rule: PolicyRule; message: string };

const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** An effort outside low…max (`ultracode`, Codex's `minimal`) has no rank:
 *  any cap refuses it, as the core and the cloud do. */
export function effortRank(e: string): number | null {
  const i = POLICY_EFFORTS.indexOf(e);
  return i < 0 ? null : i;
}

/** Family aliases: each allows every id it is a whole dash-separated part of. */
export const MODEL_ALIASES = ['opus', 'sonnet', 'haiku', 'fable'];

export function agentLabel(a: string): string {
  return a === 'claude'
    ? 'Claude'
    : a === 'codex'
      ? 'Codex'
      : a === 'gemini'
        ? 'Gemini'
        : a;
}

export function modeLabel(m: string): string {
  return m ? m[0]!.toUpperCase() + m.slice(1) : '';
}

/** "A", "A and B", "A, B and C". */
export function andList(items: readonly string[]): string {
  if (items.length === 0) return '';
  if (items.length === 1) return items[0]!;
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

/** Whether `pattern` (an exact id or a family alias, `opus`) allows
 *  `model`: the id itself, or the alias as a whole part of it. */
export function modelAllowed(pattern: string, model: string): boolean {
  const p = pattern.trim();
  const m = model.trim();
  if (!p) return false;
  if (eq(p, m)) return true;
  return (
    MODEL_ALIASES.some((a) => eq(a, p)) &&
    m.split('-').some((part) => eq(part, p))
  );
}

export function agentBlock(
  org: string,
  policy: TeamPolicy,
  agent: string,
): PolicyBlock | null {
  const agents = policy.agents;
  if (agents == null || agents.some((a) => eq(a, agent))) return null;
  return {
    rule: 'agent',
    message: agents.length
      ? `${org} allows only ${andList(agents.map(agentLabel))}.`
      : `${org} allows no agents.`,
  };
}

/** `model: null` is the agent's own default, unknown here: refused when
 *  models are limited. */
export function modelBlock(
  org: string,
  policy: TeamPolicy,
  model: string | null,
): PolicyBlock | null {
  const models = policy.models;
  if (models == null) return null;
  if (model != null && models.some((p) => modelAllowed(p, model))) return null;
  const list = andList(models);
  return {
    rule: 'model',
    message: !models.length
      ? `${org} allows no models.`
      : model != null
        ? `${org} doesn't allow the model ${model}: it allows ${list}.`
        : `${org} allows only the models ${list}: pick one.`,
  };
}

export function modeBlock(
  org: string,
  policy: TeamPolicy,
  mode: string,
): PolicyBlock | null {
  const modes = policy.modes;
  if (modes == null || modes.some((m) => eq(m, mode))) return null;
  return {
    rule: 'mode',
    message: modes.length
      ? `${org} allows only ${andList(modes.map(modeLabel))} mode.`
      : `${org} allows no modes.`,
  };
}

/** `effort: null` (the default, unknown) always passes; a cap this build
 *  doesn't know limits nothing; an effort it doesn't know is refused. */
export function effortBlock(
  org: string,
  policy: TeamPolicy,
  effort: string | null,
): PolicyBlock | null {
  const max = policy.max_effort;
  if (max == null || effort == null) return null;
  const cap = effortRank(max);
  if (cap == null) return null;
  const r = effortRank(effort);
  if (r != null && r <= cap) return null;
  return { rule: 'effort', message: `${org} allows effort up to ${max}.` };
}

/** Whether `policy` allows a run of `agent` on `model` in `mode` at
 *  `effort`; the first rule broken (agent, model, mode, effort), else
 *  null. Cloud hours are the cloud's to count. */
export function policyCheck(
  orgName: string,
  policy: TeamPolicy,
  agent: string,
  model: string | null,
  mode: string,
  effort: string | null,
): PolicyBlock | null {
  return (
    agentBlock(orgName, policy, agent) ??
    modelBlock(orgName, policy, model) ??
    modeBlock(orgName, policy, mode) ??
    effortBlock(orgName, policy, effort)
  );
}

/** The hint next to a choice the org's policy takes away. */
export const setBy = (org: string) => `Set by ${org}`;

/** A picker's items with what the policy refuses disabled, hinted
 *  "Set by <org>". No policy: the items as they are. */
export function policedItems<T extends string>(
  items: readonly { id: T; label: string; hint?: string }[],
  blocked: ((id: T) => PolicyBlock | null) | null,
  org: string,
): { id: T; label: string; hint?: string; disabled?: boolean }[] {
  if (!blocked) return [...items];
  return items.map((it) =>
    blocked(it.id) ? { ...it, hint: setBy(org), disabled: true } : it,
  );
}

/** `current` while it is offered and allowed, else the first allowed. */
export function allowedOr<T extends string>(
  current: T,
  items: readonly { id: T; disabled?: boolean }[],
): T {
  const ok = items.filter((i) => !i.disabled);
  return ok.some((i) => i.id === current) ? current : (ok[0]?.id ?? current);
}
