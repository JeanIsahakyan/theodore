/**
 * The context meter, compaction dividers and "Compact now" (docs/spaces.md
 * "Context"): the pure rules the space screen draws. Pure, so the tests read
 * it.
 *
 * ```text
 * space.context {used, window|null, at} | null
 *   null            ─▶ no meter
 *   window null     ─▶ "158k tokens", level ok
 *   used / window   ─▶ % clamped 0..100:  <70 ok · 70..<90 warn · ≥90 danger
 *
 * message.notice {kind:'compacted', trigger, pre_tokens, summary}
 *   ─▶ ──── Context compacted … ────   (tap: the summary, when there is one)
 *
 * Compact now = the plain message `/compact`, through the normal send path.
 * ```
 */
import type { ChatMessage, ChatNotice, SpaceContext } from '../fleet/contract';

export type ContextLevel = 'ok' | 'warn' | 'danger';

export const WARN_AT = 70;
export const DANGER_AT = 90;

/** `158000` → `158k`, `1250000` → `1.3M`, `900` → `900`. */
export function formatTokens(n: number): string {
  const v = Number.isFinite(n) ? Math.max(0, Math.round(n)) : 0;
  if (v < 1000) return String(v);
  if (v < 1_000_000) {
    const k = v / 1000;
    return `${k >= 100 ? Math.round(k) : trim(k)}k`;
  }
  return `${trim(v / 1_000_000)}M`;
}

/** One decimal, none when it is `.0`: `12.5`, `3`. */
function trim(x: number): string {
  const r = Math.round(x * 10) / 10;
  return Number.isInteger(r) ? String(r) : r.toFixed(1);
}

export interface ContextMeter {
  used: number;
  window: number | null;
  /** 0..100, whole; `null` while the window is unknown. */
  percent: number | null;
  level: ContextLevel;
  /** "158k / 200k" or, without a window, "158k". */
  short: string;
  /** "Context: 158k / 200k tokens (79%)". */
  detail: string;
  /** Only at warn / danger. */
  hint: string | null;
}

export const COMPACT_SOON = 'The agent will compact soon';

/** The meter for a space's `context`; `null` hides it. */
export function contextMeter(
  c: Pick<SpaceContext, 'used' | 'window'> | null | undefined,
): ContextMeter | null {
  if (!c || !Number.isFinite(c.used)) return null;
  const used = Math.max(0, c.used);
  const w = c.window != null && c.window > 0 ? c.window : null;
  if (w == null) {
    return {
      used,
      window: null,
      percent: null,
      level: 'ok',
      short: `${formatTokens(used)}`,
      detail: `Context: ${formatTokens(used)} tokens`,
      hint: null,
    };
  }
  const raw = (used / w) * 100;
  const percent = Math.min(100, Math.max(0, Math.round(raw)));
  // Thresholds read the unrounded value: 69.6% is still ok.
  const level: ContextLevel =
    raw >= DANGER_AT ? 'danger' : raw >= WARN_AT ? 'warn' : 'ok';
  const short = `${formatTokens(used)} / ${formatTokens(w)}`;
  return {
    used,
    window: w,
    percent,
    level,
    short,
    detail: `Context: ${short} tokens (${percent}%)`,
    hint: level === 'ok' ? null : COMPACT_SOON,
  };
}

/** What a tap on the header's ring says: the numbers, and the hint at warn / danger. */
export const ringMessage = (m: ContextMeter): string =>
  m.hint ? `${m.detail} · ${m.hint}` : m.detail;

/** Message tokens, estimated as chars / 4. */
export const estimateTokens = (text: string): number =>
  Math.ceil(text.length / 4);

/**
 * Warn, inline and never blocking, while composing a long message near the
 * limit: it would push the context past 90% of the window, or it is over
 * 10% of the window while the meter is at warn or danger.
 */
export function longMessageWarning(
  text: string,
  meter: ContextMeter | null,
): string | null {
  if (!meter || meter.window == null || !text.trim()) return null;
  const est = estimateTokens(text);
  const w = meter.window;
  const pushes = meter.used + est > w * 0.9;
  const big = est > w * 0.1 && meter.level !== 'ok';
  if (!pushes && !big) return null;
  return `This message is about ${formatTokens(est)} tokens; the context is ${meter.short}. The agent may compact or lose detail.`;
}

// ── Compaction divider ──────────────────────────────────────────────────

export interface CompactionDivider {
  label: string;
  /** "was 159k tokens"; `null` when the host didn't say. */
  was: string | null;
  summary: string | null;
}

/** The divider a row renders as; `null`: an ordinary message (unknown notice
 *  kinds and rows without one stay as before). */
export function compactionDivider(
  m: Pick<ChatMessage, 'text' | 'notice'>,
): CompactionDivider | null {
  const n = m.notice;
  if (!n || n.kind !== 'compacted') return null;
  const summary = n.summary?.trim() ? n.summary : null;
  return {
    label: m.text.trim() || 'Context compacted',
    was:
      n.pre_tokens != null ? `was ${formatTokens(n.pre_tokens)} tokens` : null,
    summary,
  };
}

/** A notice as it crosses the wire, kept only when it is a known kind. */
export function cleanNotice(
  v: unknown,
  cap: (s: string) => string,
): ChatNotice | null {
  if (typeof v !== 'object' || v === null) return null;
  const o = v as Record<string, unknown>;
  if (o.kind !== 'compacted') return null;
  return {
    kind: 'compacted',
    trigger: typeof o.trigger === 'string' ? o.trigger.slice(0, 40) : null,
    pre_tokens:
      typeof o.pre_tokens === 'number' && Number.isFinite(o.pre_tokens)
        ? o.pre_tokens
        : null,
    summary: typeof o.summary === 'string' ? cap(o.summary) : null,
  };
}

/** The mirrored `context`, shape-checked. */
export function cleanContext(v: unknown): SpaceContext | null {
  if (typeof v !== 'object' || v === null) return null;
  const o = v as Record<string, unknown>;
  const fin = (x: unknown): x is number =>
    typeof x === 'number' && Number.isFinite(x);
  if (!fin(o.used)) return null;
  return {
    used: o.used,
    window: fin(o.window) ? o.window : null,
    at: fin(o.at) ? o.at : 0,
  };
}

// ── Compact now ─────────────────────────────────────────────────────────

/** The message "Compact now" sends. */
export const COMPACT_MESSAGE = '/compact';

/** Enabled only for Claude while the space can take a message: not
 *  running, not archived (nor starting / failed to start). */
export function canCompactNow(facts: {
  agent: string | null | undefined;
  status: 'starting' | 'running' | 'idle' | 'waiting' | 'stopped' | 'failed';
  archived?: boolean;
}): boolean {
  if (facts.archived) return false;
  if ((facts.agent ?? '').toLowerCase() !== 'claude') return false;
  return facts.status === 'idle' || facts.status === 'waiting';
}
