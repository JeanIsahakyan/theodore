/** What an AI question about diff lines is about (issue #309): the lines an
 *  anchor covers, the anchor of a whole hunk, and the anchor of a text
 *  selection made with the mouse in the diff. Core puts the same lines in
 *  the agent's prompt (`crates/app/src/usecases/ask_context.rs`); the
 *  composer shows them as a quoted snippet so you see what the AI gets. */
import type {
  Anchor,
  DiffLine,
  FileDiff,
  Hunk,
  Revision,
} from '../gen/contract';

type Side = Anchor['side'];

const lineNo = (l: DiffLine, side: Side) =>
  side === 'old' ? l.old_no : l.new_no;

/** The lines of `rev` that `a` covers, in diff order — across hunks and
 *  from one side to the other, as core reads them. `null` when either end
 *  isn't a line of the diff. */
export function selectedLines(rev: Revision, a: Anchor): DiffLine[] | null {
  const file = rev.files.find((f) => f.path === a.path);
  return file ? selectedLinesIn(file, a) : null;
}

/** `selectedLines` in one file's diff. A range over a gap between hunks
 *  holds the diff's lines only — core adds a `@@` header there, and the
 *  lines the gap hides aren't in it. Lines hidden as whitespace-only are
 *  in it: the range is the real one, not what the view shows. */
export function selectedLinesIn(file: FileDiff, a: Anchor): DiffLine[] | null {
  if (file.path !== a.path) return null;
  const flat = file.hunks.flatMap((h) => h.lines);
  const startSide = a.start_side ?? a.side;
  const startNo = a.start_line ?? a.line;
  const i = flat.findIndex((l) => lineNo(l, startSide) === startNo);
  const j = flat.findIndex((l) => lineNo(l, a.side) === a.line);
  if (i < 0 || j < 0) return null;
  return flat.slice(Math.min(i, j), Math.max(i, j) + 1);
}

/** One whole hunk as an anchor: its first to its last line, each on the
 *  side it has (a deletions-only hunk is all old side). */
export function hunkAnchor(
  rev: Revision['head'],
  path: string,
  h: Hunk,
): Anchor | null {
  const end = (l: DiffLine) =>
    l.kind === 'del'
      ? l.old_no != null
        ? { side: 'old' as const, no: l.old_no }
        : null
      : l.new_no != null
        ? { side: 'new' as const, no: l.new_no }
        : null;
  const first = h.lines.map(end).find((e) => e != null);
  const last = [...h.lines]
    .reverse()
    .map(end)
    .find((e) => e != null);
  if (!first || !last) return null;
  const one = first.side === last.side && first.no === last.no;
  return {
    rev,
    path,
    side: last.side,
    line: last.no,
    start_line: one ? null : first.no,
    start_side: one ? null : first.side,
  };
}

/** The anchor of a diff line element (`data-file`, `data-old`, `data-new`
 *  on `.ln`): a deleted line is on the old side, any other on the new. */
export function elementEnd(
  el: Element | null,
): { path: string; side: Side; no: number } | null {
  const ln = el?.closest<HTMLElement>('.ln[data-file]');
  if (!ln) return null;
  const path = ln.dataset.file!;
  const oldNo = ln.dataset.old ? Number(ln.dataset.old) : null;
  const newNo = ln.dataset.new ? Number(ln.dataset.new) : null;
  if (newNo != null && !ln.classList.contains('t-del'))
    return { path, side: 'new', no: newNo };
  if (oldNo != null) return { path, side: 'old', no: oldNo };
  return null;
}

const elementOf = (n: Node | null): Element | null =>
  n == null ? null : n.nodeType === 1 ? (n as Element) : n.parentElement;

/** The diff lines a mouse selection spans, as an anchor: both ends must be
 *  lines of the same file. `null` for a selection anywhere else. */
export function selectionAnchor(
  sel: Selection | null,
  rev: Revision['head'],
): Anchor | null {
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
  const a = elementEnd(elementOf(sel.anchorNode));
  const b = elementEnd(elementOf(sel.focusNode));
  if (!a || !b || a.path !== b.path) return null;
  // Document order: the earlier node starts the range.
  const before =
    sel.anchorNode === sel.focusNode
      ? sel.anchorOffset <= sel.focusOffset
      : !!(
          sel.anchorNode!.compareDocumentPosition(sel.focusNode!) &
          Node.DOCUMENT_POSITION_FOLLOWING
        );
  const [start, end] = before ? [a, b] : [b, a];
  const one = start.side === end.side && start.no === end.no;
  return {
    rev,
    path: a.path,
    side: end.side,
    line: end.no,
    start_line: one ? null : start.no,
    start_side: one ? null : start.side,
  };
}

/** The lines as the AI gets them: `+`/`-`/` ` and the text. */
export function snippetText(lines: readonly DiffLine[]): string {
  return lines
    .map(
      (l) =>
        `${l.kind === 'add' ? '+' : l.kind === 'del' ? '-' : ' '}${l.text}`,
    )
    .join('\n');
}

/** The lines of `file` inside any of the ranges attached to the AI panel's
 *  question, to highlight; `null` when none is. */
export function refLines(
  file: FileDiff,
  refs: readonly Anchor[] | undefined,
): ReadonlySet<DiffLine> | null {
  let out: Set<DiffLine> | null = null;
  for (const a of refs ?? []) {
    for (const l of selectedLinesIn(file, a) ?? []) (out ??= new Set()).add(l);
  }
  return out;
}
