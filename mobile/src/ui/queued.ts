/**
 * A message of yours waiting in the host's queue (docs/spaces.md §8), as
 * the bubble says it and acts on it (`SpaceChat.tsx` `QueuedRow`): plain
 * rules, no React.
 *
 * ```text
 * queued, waiting its turn ─▶ "Queued"
 * held by the host (its turn couldn't start, a usage limit left to you)
 *                          ─▶ "Held · hold to send or remove"
 * long press ─▶ Send now (runs it now, or back in line while a turn runs)
 *             · Remove (dropped from the queue)      both `queued_message`
 * ```
 */
import type { ChatMessage } from '../fleet/contract';
import type { MenuAction } from './messageMenu';

/** Over a queued bubble: waiting its turn, or held for your Send. */
export function queuedLabel(m: Pick<ChatMessage, 'queued'>): string {
  return m.queued?.held ? 'Held · hold to send or remove' : 'Queued';
}

export const QUEUED_HINT = 'Long-press for Send now and Remove';

/** What Send now does, for its accessibility hint: steered into the running
 *  turn when the agent takes it, else the turn stops at a safe point and
 *  this runs next (the host decides: docs/spaces.md §8). */
export const SEND_NOW_HINT =
  'Delivers it to the running agent now if it takes messages mid-turn; otherwise stops the turn at a safe point and runs this next';

/** Over a queued bubble or a sent one: who wrote it, when not you. */
export function senderLabel(m: Pick<ChatMessage, 'from_space'>): string | null {
  if (!m.from_space) return null;
  return m.from_space.parent
    ? 'From parent space'
    : `From ${m.from_space.title}`;
}

/** A queued bubble's own long-press actions (`src/ui/messageMenu.ts`). */
export const SEND_NOW: MenuAction = { id: 'send_now', label: 'Send now' };
export const REMOVE: MenuAction = {
  id: 'remove',
  label: 'Remove',
  destructive: true,
};
export const QUEUED_ACTIONS: readonly MenuAction[] = [SEND_NOW, REMOVE];
