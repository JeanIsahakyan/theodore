/** The lines an AI question is about (issue #309): what the composer
 *  quotes, the same lines core puts in the agent's prompt. */
import { describe, expect, it } from 'vitest';
import type { Anchor, DiffLine, Hunk, Revision } from '../gen/contract';
import {
  hunkAnchor,
  selectedLines,
  selectionAnchor,
  snippetText,
} from './diffSelection';

const l = (
  kind: DiffLine['kind'],
  text: string,
  old_no: number | null,
  new_no: number | null,
): DiffLine => ({ kind, text, old_no, new_no });

const h0: Hunk = {
  id: 'h0',
  path: 'src/lib.rs',
  old_start: 1,
  old_lines: 3,
  new_start: 1,
  new_lines: 3,
  header: '',
  lines: [
    l('ctx', 'a', 1, 1),
    l('del', 'b', 2, null),
    l('add', 'B', null, 2),
    l('ctx', 'c', 3, 3),
  ],
};
const h1: Hunk = {
  ...h0,
  id: 'h1',
  old_start: 20,
  new_start: 20,
  lines: [
    l('ctx', 'x', 20, 20),
    l('del', 'y', 21, null),
    l('add', 'Y', null, 21),
  ],
};
const rev: Revision = {
  base: 'b',
  head: 'h',
  files: [
    {
      path: 'src/lib.rs',
      old_path: null,
      status: 'modified',
      similarity: null,
      old_mode: null,
      new_mode: null,
      flags: [],
      additions: 2,
      deletions: 2,
      hunks: [h0, h1],
    },
  ],
};

const at = (
  side: Anchor['side'],
  line: number,
  start?: [Anchor['side'], number],
): Anchor => ({
  rev: 'h',
  path: 'src/lib.rs',
  side,
  line,
  start_line: start?.[1] ?? null,
  start_side: start?.[0] ?? null,
});

describe('selectedLines', () => {
  it('a range keeps the deleted lines between its ends', () => {
    expect(snippetText(selectedLines(rev, at('new', 3, ['new', 1]))!)).toBe(
      ' a\n-b\n+B\n c',
    );
  });

  it('a range may start on the old side', () => {
    expect(snippetText(selectedLines(rev, at('new', 2, ['old', 2]))!)).toBe(
      '-b\n+B',
    );
  });

  it('a range may span hunks', () => {
    expect(snippetText(selectedLines(rev, at('new', 21, ['new', 3]))!)).toBe(
      ' c\n x\n-y\n+Y',
    );
  });

  it('a line outside the diff is no selection', () => {
    expect(selectedLines(rev, at('new', 10))).toBeNull();
  });
});

describe('hunkAnchor', () => {
  it('spans the hunk from its first to its last line', () => {
    expect(hunkAnchor('h', 'src/lib.rs', h0)).toEqual(at('new', 3, ['new', 1]));
  });

  it('a deletions-only hunk is on the old side', () => {
    const dels: Hunk = {
      ...h0,
      lines: [l('del', 'p', 5, null), l('del', 'q', 6, null)],
    };
    expect(hunkAnchor('h', 'src/lib.rs', dels)).toEqual(
      at('old', 6, ['old', 5]),
    );
  });
});

describe('selectionAnchor', () => {
  const row = (kind: string, old: number | null, nw: number | null) => {
    const el = document.createElement('div');
    el.className = `ln t-${kind}`;
    el.dataset.file = 'src/lib.rs';
    if (old != null) el.dataset.old = String(old);
    if (nw != null) el.dataset.new = String(nw);
    const code = document.createElement('code');
    code.textContent = 'text';
    el.appendChild(code);
    return el;
  };

  it('maps a mouse selection over diff lines to their range', () => {
    const host = document.createElement('div');
    const del = row('del', 2, null);
    const add = row('add', null, 2);
    const ctx = row('ctx', 3, 3);
    host.append(del, add, ctx);
    document.body.appendChild(host);
    const sel = document.getSelection()!;
    sel.removeAllRanges();
    sel.setBaseAndExtent(
      del.firstChild!.firstChild!,
      0,
      ctx.firstChild!.firstChild!,
      2,
    );
    expect(selectionAnchor(sel, 'h')).toEqual(at('new', 3, ['old', 2]));
    // Dragged upwards: the same range.
    sel.setBaseAndExtent(
      ctx.firstChild!.firstChild!,
      2,
      del.firstChild!.firstChild!,
      0,
    );
    expect(selectionAnchor(sel, 'h')).toEqual(at('new', 3, ['old', 2]));
    host.remove();
  });

  it('is null for a selection outside the diff', () => {
    const p = document.createElement('p');
    p.textContent = 'PR description';
    document.body.appendChild(p);
    const sel = document.getSelection()!;
    sel.setBaseAndExtent(p.firstChild!, 0, p.firstChild!, 4);
    expect(selectionAnchor(sel, 'h')).toBeNull();
    p.remove();
  });
});
