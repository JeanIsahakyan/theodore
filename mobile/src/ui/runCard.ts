/**
 * What Home's run card shows (docs/mobile.md "New space"): one line per
 * choice, its current value readable without opening anything.
 *
 * ```text
 * Runs on   ● mac-A            Edit  ›
 * Project     theodore               ›    one project: no ›, nothing to open
 * Model       Opus 4.1       Claude · High ›
 * ```
 */
import type { FleetMode } from '../gen/fleet';
import { runningParts, type Running } from './agents';
import { MODE_LABEL } from './logic';

/** The computer row's muted end: the mode a start goes in. */
export function computerDetail(mode: FleetMode): string {
  return MODE_LABEL[mode];
}

/** The model row: the model, and "Claude · High" muted after it (the
 *  agent only when the host lists several). */
export function modelRow(
  now: Running,
  agentCount: number,
): { value: string; detail: string | null } {
  const { model, effort } = runningParts(now);
  const parts = [agentCount > 1 ? now.agent.label : null, effort].filter(
    (x): x is string => !!x,
  );
  return { value: model, detail: parts.length ? parts.join(' · ') : null };
}
