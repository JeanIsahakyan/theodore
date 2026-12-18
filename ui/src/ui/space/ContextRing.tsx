import type { SpaceContext } from '../../gen/contract';
import { contextMeter, type ContextLevel } from './contextMeter';

const TONE: Record<ContextLevel, string> = {
  ok: 'text-muted',
  warn: 'text-warning',
  danger: 'text-danger',
};

/** How full the agent's context is: a small ring and its percent (tokens
 *  alone while the window is unknown); nothing without a reading. */
export function ContextMeter({
  context,
}: {
  context: SpaceContext | null | undefined;
}) {
  const m = contextMeter(context);
  if (!m) return null;
  const r = 7;
  const c = 2 * Math.PI * r;
  return (
    <span
      role="meter"
      aria-label={m.label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={m.pct ?? undefined}
      aria-valuetext={m.label}
      data-level={m.level}
      title={m.tooltip}
      className={`context-meter flex items-center gap-1 px-1 text-xs ${TONE[m.level]}`}
    >
      {m.pct != null && (
        <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden>
          <circle
            cx="9"
            cy="9"
            r={r}
            fill="none"
            stroke="currentColor"
            strokeOpacity="0.25"
            strokeWidth="2"
          />
          <circle
            cx="9"
            cy="9"
            r={r}
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeDasharray={c}
            strokeDashoffset={c * (1 - m.pct / 100)}
            transform="rotate(-90 9 9)"
          />
        </svg>
      )}
      <span>{m.pct != null ? `${m.pct}%` : m.amount}</span>
    </span>
  );
}
