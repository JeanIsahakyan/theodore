/**
 * The rules of the secure card and the composer's paste warning
 * (docs/spaces.md "Secrets", docs/fleet.md "Secrets"). Pure: the value is
 * only ever an argument here, never kept, logged or put in an error.
 *
 * ```text
 * host: secret_request ─▶ one question, options [], text "NAME: reason"
 * card: NAME + reason, masked field, [Save to project] [Use once]
 *       ─▶ fleet.answerSecret(space, askId, value, save)   sealed for the host
 * composer: a pasted key-like string ─▶ warning ─▶ "Store as secret instead"
 *       ─▶ sealed for the host: to the waiting card (`answer_secret`), else
 *          `put_secret` into its project's keychain; only then the value
 *          leaves the text for $NAME (never kept on the phone)
 * ```
 */
import { validSecretName, type SecretHit } from './secrets';

export const SAVE_TO_PROJECT = 'Save to project';
export const USE_ONCE = 'Use once';

/** The warning's way on: the message is sent and the computer takes the key
 *  out (it stores it, `$NAME` goes in its place) before the history or the
 *  model sees it. A phone has no "send raw": that is the desktop's, behind a
 *  second confirmation. */
export const SEND_REDACTED = 'Send with the key redacted';

export interface SecretAsk {
  name: string;
  reason: string;
}

/** A `secret_request` as it reaches this device: one question, no options,
 *  `NAME: reason`. `null` for anything else (or a name that isn't one). */
export function secretAskOf(
  questions: readonly { question: string; options: readonly string[] }[],
): SecretAsk | null {
  if (questions.length !== 1 || questions[0]!.options.length !== 0) return null;
  const text = questions[0]!.question;
  const at = text.indexOf(': ');
  if (at <= 0) return null;
  const name = text.slice(0, at);
  if (!validSecretName(name)) return null;
  return { name, reason: text.slice(at + 2) };
}

/** What "Store as secret instead" does with the composer's `text`. */
export interface StorePlan {
  /** The composer's new text: each value replaced by `$NAME`. */
  text: string;
  /** The value to seal for the waiting card, when one waits and the text
   *  holds exactly one key-like string. */
  send: { name: string; value: string } | null;
  /** Every other value, each stored under its name in the host's project
   *  keychain (`put_secret`). */
  puts: { name: string; value: string }[];
}

export function planStore(
  text: string,
  hits: readonly SecretHit[],
  names: readonly string[],
  waiting: SecretAsk | null,
): StorePlan {
  const single = waiting !== null && hits.length === 1;
  const use = single ? [waiting.name] : [...names];
  let out = '';
  let at = 0;
  hits.forEach((h, i) => {
    out += text.slice(at, h.start) + `$${use[i]}`;
    at = h.end;
  });
  out += text.slice(at);
  return {
    text: out,
    send: single
      ? { name: waiting.name, value: text.slice(hits[0]!.start, hits[0]!.end) }
      : null,
    puts: single
      ? []
      : hits.map((h, i) => ({
          name: use[i]!,
          value: text.slice(h.start, h.end),
        })),
  };
}
