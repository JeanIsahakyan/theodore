import { describe, expect, it } from 'vitest';
import type { DiffLine, FileDiff, Hunk } from '../../gen/contract';
import { diffFiles, hunksInScope } from './hunks';
import {
  hiddenWhitespaceCount,
  hideWhitespace,
  hideWhitespaceHunk,
  whitespaceMask,
} from './whitespace';

const del = (old_no: number, text = ''): DiffLine => ({
  kind: 'del',
  text,
  old_no,
  new_no: null,
});
const add = (new_no: number, text = ''): DiffLine => ({
  kind: 'add',
  text,
  old_no: null,
  new_no,
});
const ctx = (old_no: number, new_no: number): DiffLine => ({
  kind: 'ctx',
  text: '',
  old_no,
  new_no,
});

function hunk(id: string, lines: DiffLine[], path = 'a.ts'): Hunk {
  return {
    id,
    path,
    old_start: 1,
    old_lines: 0,
    new_start: 1,
    new_lines: 0,
    header: '',
    lines,
  };
}

function file(path: string, hunks: Hunk[]): FileDiff {
  return {
    path,
    old_path: null,
    status: 'modified',
    similarity: null,
    old_mode: null,
    new_mode: null,
    flags: [],
    additions: 0,
    deletions: 0,
    hunks,
  };
}

// `mixed`: line 2 re-indented (whitespace), line 3 really changed.
const mixed = hunk('mixed', [
  ctx(1, 1),
  del(2, 'a'),
  add(2, '  a'),
  del(3, 'b'),
  add(3, 'c'),
]);
const reindent = hunk('reindent', [del(9, 'x'), add(9, '\tx')]);
const real = hunk('real', [add(20, 'new')]);
const mask = whitespaceMask([
  { hunk: 'mixed', lines: [1, 2], whole: false },
  { hunk: 'reindent', lines: [0, 1], whole: true },
]);

describe('hideWhitespaceHunk', () => {
  it('drops the removed side, keeps the added side as context, same id', () => {
    const shown = hideWhitespaceHunk(mixed, mask.get('mixed'))!;
    expect(shown.id).toBe('mixed');
    expect(shown.lines).toEqual([
      ctx(1, 1),
      { kind: 'ctx', text: '  a', old_no: 2, new_no: 2 },
      del(3, 'b'),
      add(3, 'c'),
    ]);
  });

  it('a hunk of nothing but whitespace is gone', () => {
    expect(hideWhitespaceHunk(reindent, mask.get('reindent'))).toBeNull();
  });

  it('a commented whitespace line stays, and keeps its hunk', () => {
    const pinned = (_: string, side: string, line: number) =>
      side === 'new' && line === 9;
    const shown = hideWhitespaceHunk(reindent, mask.get('reindent'), pinned)!;
    expect(shown.lines).toEqual([add(9, '\tx')]);
  });
});

describe('hideWhitespace', () => {
  it('drops files left with no hunks, keeps the rest untouched', () => {
    const files = [
      file('a.ts', [mixed, real]),
      file('fmt.ts', [reindent]),
      file('b.ts', [hunk('b', [add(1)], 'b.ts')]),
    ];
    const out = hideWhitespace(files, mask);
    expect(out.map((f) => f.path)).toEqual(['a.ts', 'b.ts']);
    expect(out[0]!.hunks.map((h) => h.id)).toEqual(['mixed', 'real']);
    expect(out[1]).toBe(files[2]);
    expect(hiddenWhitespaceCount(files, mask)).toBe(4);
  });

  it('is diffFiles’ last filter, so J/K skips what it hides', () => {
    const rev = {
      files: [file('a.ts', [mixed, real]), file('f.ts', [reindent])],
    };
    const filters = { since: null, allEdits: false, hiddenShown: false };
    const view = { mode: 'groups' as const, group: null, file: null };
    expect(hunksInScope(rev, view, null, filters).map((h) => h.id)).toEqual([
      'mixed',
      'real',
      'reindent',
    ]);
    expect(
      hunksInScope(rev, view, null, { ...filters, whitespace: { mask } }).map(
        (h) => h.id,
      ),
    ).toEqual(['mixed', 'real']);
    expect(diffFiles(rev, view, null, { ...filters, whitespace: null })).toBe(
      rev.files,
    );
  });
});
