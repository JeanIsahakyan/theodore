/**
 * "Hide whitespace" (GitHub's `?w=1`, plan §4): the core's `diff -w`
 * marks which changed lines of a revision differ only in whitespace
 * (`whitespace_changes`); this hides them from the diff the review shows.
 *
 * ```text
 * hunk  -a  +a·  -b  +c        ws = [0, 1]
 * shown      a·  -b  +c        the new side of a re-indent is context
 * hunk  -x  +x·                ws = [0, 1], whole → the hunk is gone
 * ```
 *
 * Hunk ids, line numbers and anchors stay the revision's own, so groups,
 * J/K, "viewed" and comments keep working. A whitespace-only line someone
 * commented on (or has a draft on) stays shown as it is: a comment never
 * disappears with the whitespace under it.
 */
import type {
  FileDiff,
  Hunk,
  HunkId,
  Side,
  WhitespaceHunk,
} from '../../gen/contract';

export type WhitespaceMask = ReadonlyMap<HunkId, WhitespaceHunk>;

/** Whether a line carries a comment or a draft: it stays shown. */
export type Pinned = (path: string, side: Side, line: number) => boolean;

/** "Hide whitespace" as a `diffFiles` filter. */
export interface WhitespaceFilter {
  mask: WhitespaceMask;
  pinned?: Pinned;
}

export function whitespaceMask(
  list: readonly WhitespaceHunk[],
): WhitespaceMask {
  return new Map(list.map((h) => [h.hunk, h]));
}

/** The whitespace-only lines of `h` that are hidden: indexes into its
 *  `lines`, past the ones a comment pins. */
function hiddenLines(
  h: Hunk,
  ws: WhitespaceHunk,
  pinned?: Pinned,
): Set<number> {
  const out = new Set<number>();
  for (const i of ws.lines) {
    const l = h.lines[i];
    if (!l || l.kind === 'ctx') continue;
    const side: Side = l.kind === 'del' ? 'old' : 'new';
    const no = l.kind === 'del' ? l.old_no : l.new_no;
    if (no != null && pinned?.(h.path, side, no)) continue;
    out.add(i);
  }
  return out;
}

/** `h` with its whitespace-only changes hidden; `null` when nothing else is
 *  left (every added and removed line was whitespace). A removed line goes;
 *  an added one becomes context, numbered on the old side as the removed
 *  line it replaced, in order. */
export function hideWhitespaceHunk(
  h: Hunk,
  ws: WhitespaceHunk | undefined,
  pinned?: Pinned,
): Hunk | null {
  if (!ws) return h;
  const hidden = hiddenLines(h, ws, pinned);
  if (!hidden.size) return h;
  const changedLeft = h.lines.some(
    (l, i) => l.kind !== 'ctx' && !hidden.has(i),
  );
  if (!changedLeft) return null;
  const freed: number[] = [];
  const lines = h.lines.flatMap((l, i) => {
    if (!hidden.has(i)) return [l];
    if (l.kind === 'del') {
      if (l.old_no != null) freed.push(l.old_no);
      return [];
    }
    return [{ ...l, kind: 'ctx' as const, old_no: freed.shift() ?? null }];
  });
  return { ...h, lines };
}

/** `files` with whitespace-only changes hidden. A file that had hunks and
 *  has none left is dropped, as GitHub's `?w=1` drops it. */
export function hideWhitespace(
  files: FileDiff[],
  mask: WhitespaceMask,
  pinned?: Pinned,
): FileDiff[] {
  if (!mask.size) return files;
  const out: FileDiff[] = [];
  for (const f of files) {
    if (!f.hunks.some((h) => mask.has(h.id))) {
      out.push(f);
      continue;
    }
    const hunks = f.hunks.flatMap((h) => {
      const shown = hideWhitespaceHunk(h, mask.get(h.id), pinned);
      return shown ? [shown] : [];
    });
    if (hunks.length) out.push({ ...f, hunks });
  }
  return out;
}

/** How many whitespace-only changed lines of `files` are hidden: the
 *  "N whitespace-only changes hidden" note. */
export function hiddenWhitespaceCount(
  files: readonly FileDiff[],
  mask: WhitespaceMask,
  pinned?: Pinned,
): number {
  let n = 0;
  for (const f of files)
    for (const h of f.hunks) {
      const ws = mask.get(h.id);
      if (ws) n += hiddenLines(h, ws, pinned).size;
    }
  return n;
}
