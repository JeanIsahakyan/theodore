/**
 * The sub-space screen's words (docs/mobile.md "Sub-spaces"), without React:
 * the line under its title, how a read message is drawn, the question card's
 * view, what an error line says.
 *
 * ```text
 * Fix the flaky test
 * sub-space of Retry on 429 · on mac-A · Waiting for you
 * ```
 */
import type {
  QuestionView,
  SubSpaceMessage,
  SubSpaceRead,
} from '../fleet/types';
import { SUB_STATE_LABEL, subSpaceState } from './subSpaceTree';

/** "sub-space of <parent> · on <host> · <state>". */
export function subSpaceSubtitle(input: {
  /** `null`: a computer's own space, no parent (the list's "On your computers"). */
  parentTitle: string | null;
  hostName: string;
  status: string;
  done: boolean;
}): string {
  const state = SUB_STATE_LABEL[subSpaceState(input)];
  return [
    input.parentTitle === null
      ? null
      : input.parentTitle
        ? `sub-space of ${input.parentTitle}`
        : 'sub-space',
    `on ${input.hostName}`,
    state,
  ]
    .filter((x): x is string => x !== null)
    .join(' · ');
}

/** Whose message: yours (or its parent agent's) as a bubble, the agent's
 *  full width. */
export const messageSide = (
  m: Pick<SubSpaceMessage, 'from'>,
): 'user' | 'assistant' =>
  m.from === 'user' || m.from.startsWith('space:') ? 'user' : 'assistant';

/** A small muted line over a message from another space's agent. */
export function messageFrom(m: Pick<SubSpaceMessage, 'from'>): string | null {
  return m.from.startsWith('space:') ? 'From its parent space' : null;
}

/** A stable key per message (the host sends none). */
export const messageKey = (m: SubSpaceMessage, i: number): string =>
  `${i}:${m.at}:${m.from}`;

/** The read's question as the card takes it; `null` without one. */
export function subSpaceQuestion(
  read: Pick<SubSpaceRead, 'space' | 'question'>,
): QuestionView | null {
  if (!read.question) return null;
  return {
    askId: read.question.ask,
    space: read.space,
    from: '',
    questions: read.question.questions,
  };
}

/** The sub-space takes a message: not while it fails to exist or is gone. */
export const subSpaceSendable = (status: string): boolean =>
  status !== 'archived' && status !== 'unknown';

/**
 * What the screen's body shows: the chat once a read landed (a later
 * failing read keeps it, with the error in the dock), else a loading line,
 * else the error with Retry. Never an empty screen.
 *
 * ```text
 * read ─────────────────────▶ chat         (error, if any: one line in the dock)
 * no read, no error ────────▶ loading      "Connecting…" / "Loading … from mac-A…"
 * no read, error ───────────▶ failed       "Couldn't open this space" + why + Retry
 * ```
 */
export function openView(input: {
  read: SubSpaceRead | null;
  error: string | null;
}): 'chat' | 'loading' | 'failed' {
  if (input.read) return 'chat';
  return input.error ? 'failed' : 'loading';
}

/** The loading line: the link first, then the computer. */
export function loadingText(hostName: string, connected: boolean): string {
  return connected
    ? `Loading its chat from ${hostName}…`
    : 'Connecting to the Theodore cloud…';
}

/** "Can't reach mac-A" only for a host the cloud says is offline (or a link
 *  that is down); a host that is online but didn't answer in time is busy:
 *  "mac-A is slow to respond", and a retry may well work. Else the refusal
 *  as `errorText` says it. */
export function readErrorText(hostName: string, text: string): string {
  if (/fleet\.offline|not connected/.test(text))
    return `Can't reach ${hostName}`;
  if (/in time/.test(text) || /fleet\.busy/.test(text))
    return `${hostName} is slow to respond. Try again in a moment.`;
  return text;
}
