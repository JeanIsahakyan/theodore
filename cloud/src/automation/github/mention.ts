/**
 * `@theodore` mentions in a GitHub comment (Markdown).
 *
 * ```text
 * body ─▶ mask fenced code, inline code, quote lines, HTML comments
 *      ─▶ first `@theodore` / `@theodore-cloud` on a word boundary
 *      ─▶ after it just "stop"?  ─▶ stop
 *         else                    ─▶ start, task = body without the mention
 * ```
 *
 * Masking keeps offsets: masked spans turn into spaces, so the mention found
 * in the masked text is cut out of the original (the task keeps its code
 * blocks and quotes as context).
 */

/** The longest task text the provider hands the core. */
export const MAX_TASK = 20_000;

export type Mention = { kind: 'start'; task: string } | { kind: 'stop' } | null;

// `@theodore` or the App's own handle; not `@theodore-x`, `@theodores`,
// `a@theodore`, `/@theodore`. A trailing `.`/`,`/`:` is punctuation.
const MENTION = /(?<![\w@/.-])@theodore(?:-cloud)?(?![\w-])/i;

function blank(s: string): string {
  return s.replace(/[^\n]/g, ' ');
}

/** The body with code, quotes and HTML comments turned into spaces. */
export function mask(body: string): string {
  let out = body.replace(/\r\n?/g, (m) => ' '.repeat(m.length - 1) + '\n');
  // Fenced blocks: ``` or ~~~ (3+), up to the same fence or the end.
  out = out.replace(
    /^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^ {0,3}\1[`~]*[ \t]*$|(?![\s\S]))/gm,
    blank,
  );
  out = out.replace(/<!--[\s\S]*?(?:-->|$)/g, blank);
  // Quote lines (`> …`, nested too).
  out = out.replace(/^ {0,3}>[^\n]*/gm, blank);
  // Inline code: a run of backticks up to the same run.
  out = out.replace(/(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g, blank);
  // Indented code needs a blank line before it; rare in comments, skipped.
  return out;
}

export function parseMention(body: string): Mention {
  const masked = mask(body);
  const m = MENTION.exec(masked);
  if (!m) return null;
  const at = m.index;
  const end = at + m[0].length;
  const after = masked
    .slice(end)
    .trim()
    .replace(/^[,:]\s*/, '');
  if (/^stop[.!]*$/i.test(after)) return { kind: 'stop' };
  const task = (body.slice(0, at) + body.slice(end))
    .replace(/^\s*[,:]\s*/, '')
    .trim();
  // Only punctuation left (`@theodore.`): no task of its own.
  return { kind: 'start', task: /[\p{L}\p{N}]/u.test(task) ? cut(task) : '' };
}

/** Cut to `MAX_TASK` characters, never mid surrogate pair. */
export function cut(s: string, max = MAX_TASK): string {
  if (s.length <= max) return s;
  let end = max;
  const c = s.charCodeAt(end - 1);
  if (c >= 0xd800 && c <= 0xdbff) end -= 1;
  return s.slice(0, end);
}
