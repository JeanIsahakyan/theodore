import { describe, expect, it } from 'vitest';
import type { MirroredSubSpace } from '../src/gen/fleet';
import {
  shortModel,
  subSpaceCounts,
  subSpaceRows,
  subSpaceState,
  subSpaceSummary,
  subTreeUnder,
} from '../src/ui/subSpaceTree';

const ROOT = 'rs_root';

const sub = (
  space: string,
  parent = ROOT,
  over: Partial<MirroredSubSpace> = {},
): MirroredSubSpace => ({
  space,
  parent,
  title: space,
  status: 'running',
  mode: 'edit',
  done: false,
  ...over,
});

const byId = (...list: MirroredSubSpace[]) =>
  Object.fromEntries(list.map((s) => [s.space, s]));

/** The rows as an indented outline. */
const shape = (subs: Record<string, MirroredSubSpace>) =>
  subSpaceRows(ROOT, subs).map((r) => `${'  '.repeat(r.depth)}${r.sub.space}`);

describe('subSpaceState', () => {
  it("reads the host's words, done first", () => {
    const state = (status: string, done = false) =>
      subSpaceState({ status, done });
    expect(state('running')).toBe('running');
    expect(state('setting_up')).toBe('running');
    expect(state('question')).toBe('waiting');
    expect(state('waiting')).toBe('waiting');
    expect(state('failed')).toBe('failed');
    expect(state('idle')).toBe('done');
    expect(state('archived')).toBe('done');
    expect(state('what')).toBe('done');
    expect(state('running', true)).toBe('merged');
  });
});

describe('subSpaceRows', () => {
  it('puts children under their parent, siblings in the order first seen', () => {
    const subs = byId(
      sub('b'),
      sub('a1', 'a'),
      sub('a'),
      sub('b1', 'b'),
      sub('a2', 'a'),
    );
    expect(shape(subs)).toEqual(['b', '  b1', 'a', '  a1', '  a2']);
  });

  it('shows rows whose parent is missing at the top, after the tree', () => {
    const subs = byId(sub('lost', 'gone'), sub('lost1', 'lost'), sub('a'));
    expect(shape(subs)).toEqual(['a', 'lost', '  lost1']);
  });

  it('cuts a loop of parents instead of hiding or repeating it', () => {
    const rows = shape(byId(sub('x', 'y'), sub('y', 'x'), sub('a')));
    expect(rows).toHaveLength(3);
    expect(rows[0]).toBe('a');
    expect(rows.map((r) => r.trim()).sort()).toEqual(['a', 'x', 'y']);
  });

  it('carries each row its state', () => {
    const rows = subSpaceRows(
      ROOT,
      byId(
        sub('a', ROOT, { done: true }),
        sub('b', ROOT, { status: 'question' }),
      ),
    );
    expect(rows.map((r) => r.state)).toEqual(['merged', 'waiting']);
  });

  it('is empty with none', () => {
    expect(subSpaceRows(ROOT, {})).toEqual([]);
  });

  it('leaves archived rows out, their children at the top', () => {
    const subs = byId(
      sub('a'),
      sub('old', ROOT, { status: 'archived' }),
      sub('old1', 'old'),
      sub('a1', 'a', { status: 'archived', done: true }),
    );
    expect(shape(subs)).toEqual(['a', 'old1']);
  });
});

describe('subSpaceSummary', () => {
  it('counts every live level, running and waiting apart', () => {
    const subs = byId(
      sub('a'),
      sub('a1', 'a', { status: 'idle', done: true }),
      sub('b', ROOT, { status: 'question' }),
      sub('c', ROOT, { status: 'setting_up' }),
      sub('d', ROOT, { status: 'failed' }),
    );
    // a1 is merged: in the tree, not in the count.
    expect(subSpaceCounts(subs)).toEqual({ total: 4, running: 2, waiting: 1 });
    expect(subSpaceSummary(subs)).toBe('4 sub-spaces, 2 running, 1 waiting');
  });

  it('counts none of the merged or shipped ones (the "28 sub-spaces")', () => {
    const merged = Array.from({ length: 27 }, (_, i) =>
      sub(`m${i}`, ROOT, { status: 'idle', done: true }),
    );
    const subs = byId(sub('live', ROOT, { status: 'idle' }), ...merged);
    expect(subSpaceSummary(subs)).toBe('1 sub-space');
    expect(subSpaceSummary(byId(...merged))).toBeNull();
    // An array (a computer's listed tree) counts the same.
    expect(subSpaceCounts([sub('a'), sub('b', ROOT, { done: true })])).toEqual({
      total: 1,
      running: 1,
      waiting: 0,
    });
  });

  it('does not count archived rows', () => {
    const subs = byId(
      sub('a'),
      sub('old', ROOT, { status: 'archived' }),
      sub('old1', 'old', { status: 'archived', done: true }),
    );
    expect(subSpaceCounts(subs)).toEqual({ total: 1, running: 1, waiting: 0 });
    expect(subSpaceSummary(subs)).toBe('1 sub-space, 1 running');
    expect(
      subSpaceSummary(byId(sub('old', ROOT, { status: 'archived' }))),
    ).toBeNull();
  });

  it('says only what there is', () => {
    expect(subSpaceSummary(undefined)).toBeNull();
    expect(subSpaceSummary({})).toBeNull();
    expect(subSpaceSummary(byId(sub('a', ROOT, { status: 'idle' })))).toBe(
      '1 sub-space',
    );
    expect(subSpaceSummary(byId(sub('a'), sub('b'), sub('c', 'a')))).toBe(
      '3 sub-spaces, 3 running',
    );
  });
});

describe('subTreeUnder', () => {
  it('keeps what is under the root, at any depth, nothing else', () => {
    const subs = byId(
      sub('a'),
      sub('a1', 'a'),
      sub('a11', 'a1'),
      sub('b'),
      sub('x', 'y'),
      sub('y', 'x'),
    );
    expect(Object.keys(subTreeUnder('a', subs)).sort()).toEqual(['a1', 'a11']);
    expect(Object.keys(subTreeUnder('a11', subs))).toEqual([]);
    expect(Object.keys(subTreeUnder(ROOT, Object.values(subs))).sort()).toEqual(
      ['a', 'a1', 'a11', 'b'],
    );
  });
});

describe('shortModel', () => {
  it('names a Claude model short and leaves others as they are', () => {
    expect(shortModel('claude-opus-5-5')).toBe('Opus 5.5');
    expect(shortModel('claude-haiku-4-5-20251001')).toBe('Haiku 4.5');
    expect(shortModel('claude-fable-5')).toBe('Fable 5');
    expect(shortModel('opus')).toBe('Opus');
    expect(shortModel('gpt-5.5')).toBe('gpt-5.5');
    expect(shortModel(null)).toBeNull();
    expect(shortModel(undefined)).toBeNull();
  });
});
