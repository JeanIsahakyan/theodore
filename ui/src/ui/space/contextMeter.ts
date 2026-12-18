/**
 * The context meter (docs/spaces.md "Context"): how full the agent's context
 * window is, as a ring by the composer, plus the long-message warning and the
 * space menu's compaction controls. Pure rules, no React.
 */
import type { AgentId, Space, SpaceContext } from '../../gen/contract';

export type ContextLevel = 'ok' | 'warn' | 'danger';

/** `ok` under 70%, `warn` from 70%, `danger` from 90%. */
export function contextLevel(pct: number): ContextLevel {
  if (pct >= 90) return 'danger';
  if (pct >= 70) return 'warn';
  return 'ok';
}

/** `158000` → `158k`, `1_200_000` → `1.2M`, `950` → `950`. */
export function formatTokens(n: number): string {
  const v = Math.max(0, Math.round(n));
  if (v >= 1_000_000) return `${trim(v / 1_000_000)}M`;
  if (v >= 1000) return `${trim(v / 1000)}k`;
  return String(v);
}

/** One decimal under 10, none above; `1.0` → `1`. */
function trim(x: number): string {
  return x >= 10 ? String(Math.round(x)) : String(Math.round(x * 10) / 10);
}

export type ContextMeter = {
  /** 0..100, rounded; `null` while the window is unknown. */
  pct: number | null;
  level: ContextLevel;
  /** `158k / 200k`, or `158k` with no window. */
  amount: string;
  label: string;
  /** The hover text. */
  tooltip: string;
};

/** What to show for `context`; `null`: no meter at all. */
export function contextMeter(
  context: SpaceContext | null | undefined,
): ContextMeter | null {
  if (!context) return null;
  const used = Math.max(0, context.used);
  const window = context.window && context.window > 0 ? context.window : null;
  if (window == null) {
    const amount = formatTokens(used);
    const label = `Context: ${amount} tokens`;
    return { pct: null, level: 'ok', amount, label, tooltip: label };
  }
  const pct = Math.min(100, Math.max(0, Math.round((used / window) * 100)));
  const level = contextLevel(pct);
  const amount = `${formatTokens(used)} / ${formatTokens(window)}`;
  const label = `Context: ${amount} tokens (${pct}%)`;
  return {
    pct,
    level,
    amount,
    label,
    tooltip: level === 'ok' ? label : `${label}\nThe agent will compact soon`,
  };
}

/** A rough token count of `text`. */
export const estimateTokens = (text: string): number =>
  Math.ceil(text.length / 4);

export const LONG_MESSAGE_WARNING =
  'This message is long and the context is nearly full — the agent will compact first';

/** Whether to warn under the composer that `draft` meets a nearly full
 *  context. Never blocks sending. */
export function longMessageWarning(
  context: SpaceContext | null | undefined,
  draft: string,
): boolean {
  const m = contextMeter(context);
  if (!m || !context || m.level === 'ok' || !context.window) return false;
  const est = estimateTokens(draft);
  return (
    context.used + est > context.window * 0.9 || est > context.window * 0.1
  );
}

type MenuSpace = Pick<Space, 'agent' | 'status'> & { remote?: unknown };

export type MenuRule = { ok: boolean; reason?: string };

const refusal = (s: MenuSpace): string | null => {
  if (s.status === 'archived') return 'Archived';
  if (s.status === 'running') return 'The agent is still working';
  return null;
};

/** "Compact now": `/compact` through the normal send, Claude only. */
export function compactNowRule(s: MenuSpace): MenuRule {
  const agent: AgentId = s.agent;
  if (agent !== 'claude') return { ok: false, reason: 'Claude only' };
  const r = refusal(s);
  return r ? { ok: false, reason: r } : { ok: true };
}

/** "Start fresh with summary": the core refuses a running, archived or
 *  remote space. */
export function freshSessionRule(s: MenuSpace): MenuRule {
  if (s.remote) return { ok: false, reason: 'On another device' };
  const r = refusal(s);
  return r ? { ok: false, reason: r } : { ok: true };
}
