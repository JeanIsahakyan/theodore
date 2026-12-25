/**
 * Sending while a space's agent works (docs/spaces.md §8): pure rules for
 * the queue under the running turn and for "Send now".
 */
import type {
  AgentId,
  ChatMessage,
  Space,
  SpaceMode,
} from '../../gen/contract';

/** The transcript by time, and the queue in the order it sends. */
export function splitQueue(messages: readonly ChatMessage[]): {
  sent: ChatMessage[];
  queued: ChatMessage[];
} {
  const sent = messages.filter((m) => !m.queued).sort((a, b) => a.at - b.at);
  const queued = messages
    .filter((m) => !!m.queued)
    .sort((a, b) => a.queued!.seq - b.queued!.seq);
  return { sent, queued };
}

/** Why the queue waits for you, or `null` while it sends on its own: a
 *  held message is one whose turn couldn't start, or one a usage limit left
 *  to you (docs/spaces.md §8); Stop, a failed turn or a restart don't hold
 *  the queue any more. */
export function heldReason(
  space: Pick<Space, 'status'>,
  queued: readonly ChatMessage[],
): string | null {
  if (!queued.some((m) => m.queued?.held)) return null;
  if (space.status === 'archived') return 'Unarchive the space to send these.';
  return "Held: a turn couldn't start, or a usage limit left this to you. Send or drop each held one; the rest go on by themselves.";
}

/** "Send now" can go into the running turn: a Claude turn, and the message
 *  changes nothing a running agent can't take (agent, mode, files). */
export function canSendNow(
  space: Pick<Space, 'status' | 'agent' | 'mode'>,
  next: { agent: AgentId; mode: SpaceMode; files: number },
): boolean {
  return (
    space.status === 'running' &&
    space.agent === 'claude' &&
    next.agent === space.agent &&
    next.mode === space.mode &&
    next.files === 0
  );
}

/** What "Send now" on a queued message does, for its tooltip: it steers
 *  into the running turn when the agent takes messages mid-run and the
 *  message changes nothing the run can't (docs/spaces.md §8); otherwise the
 *  turn stops at a safe point and this message runs next. */
export function sendNowKind(
  space: Pick<Space, 'agent' | 'mode'>,
  m: Pick<ChatMessage, 'queued' | 'attachments' | 'mentions'>,
): 'steer' | 'restart' {
  const q = m.queued;
  const steer =
    space.agent === 'claude' &&
    (!q?.agent || q.agent === space.agent) &&
    (!q?.mode || q.mode === space.mode) &&
    !m.attachments?.length &&
    !m.mentions?.length;
  return steer ? 'steer' : 'restart';
}

export const SEND_NOW_STEER_TIP =
  'Delivers this to the running agent now; it reads it at its next step. Nothing is stopped.';
export const SEND_NOW_RESTART_TIP =
  'This agent can’t take messages mid-turn: the current turn stops at a safe point (its work is kept) and this message runs next.';

/** "from parent space": a message another space's agent sent, when that
 *  space is this one's parent. */
export function fromParent(m: Pick<ChatMessage, 'from_space'>): boolean {
  return !!m.from_space?.parent;
}
