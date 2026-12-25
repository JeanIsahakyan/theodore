import { describe, expect, it } from 'vitest';
import type { MirroredSubSpace } from '../src/gen/fleet';
import {
  hasSubSpaces,
  parentRow,
  rootState,
  treeMove,
  treeRows,
  type TreeSource,
} from '../src/ui/spaceTree';
import { contextMeter, ringMessage } from '../src/ui/contextMeter';

const sub = (
  space: string,
  parent: string,
  over: Partial<MirroredSubSpace> = {},
): MirroredSubSpace => ({
  space,
  parent,
  title: `T ${space}`,
  status: 'running',
  mode: 'edit',
  done: false,
  model: 'claude-opus-5-5',
  ...over,
});

const subs = {
  a: sub('a', 'rs_1'),
  b: sub('b', 'a', { status: 'idle', done: true, model: null }),
  c: sub('c', 'rs_1', { status: 'question', mode: 'plan' }),
  gone: sub('gone', 'rs_1', { status: 'archived' }),
};

const src = (current: string): TreeSource => ({
  root: 'rs_1',
  rootTitle: 'Retry on 429',
  rootState: rootState('running'),
  current,
  openFrom: 'rs_1',
  rootPath: '/space/rs_1',
  subs,
});

describe('treeRows', () => {
  it('lists the root, then its sub-spaces nested, archived ones left out', () => {
    const rows = treeRows(src('rs_1'));
    expect(rows.map((r) => [r.id, r.depth])).toEqual([
      ['rs_1', 0],
      ['a', 1],
      ['b', 2],
      ['c', 1],
    ]);
    expect(rows[1].detail).toBe('Running · Opus 5.5 · Edit');
    expect(rows[2].detail).toBe('Merged · Edit');
    expect(rows[3].detail).toBe('Waiting for you · Opus 5.5 · Plan');
  });

  it('marks exactly the open one', () => {
    expect(
      treeRows(src('b'))
        .filter((r) => r.current)
        .map((r) => r.id),
    ).toEqual(['b']);
    expect(
      treeRows(src('rs_1'))
        .filter((r) => r.current)
        .map((r) => r.id),
    ).toEqual(['rs_1']);
  });

  it('caps the indent', () => {
    const deep: Record<string, MirroredSubSpace> = {};
    let up = 'rs_1';
    for (let i = 0; i < 8; i++) {
      deep[`n${i}`] = sub(`n${i}`, up);
      up = `n${i}`;
    }
    const rows = treeRows({ ...src('rs_1'), subs: deep });
    expect(Math.max(...rows.map((r) => r.depth))).toBe(4);
  });
});

describe('up and across', () => {
  it('a sub-space goes up to its parent, a child of the root to the root', () => {
    expect(parentRow(src('b'))?.id).toBe('a');
    expect(parentRow(src('a'))?.id).toBe('rs_1');
    expect(parentRow(src('rs_1'))).toBeNull();
  });

  it('moves: push from the root, replace between sub-spaces, back to the root', () => {
    expect(treeMove(src('rs_1'), 'a')).toEqual({
      kind: 'push',
      openFrom: 'rs_1',
      id: 'a',
    });
    expect(treeMove(src('a'), 'c')).toEqual({
      kind: 'replace',
      openFrom: 'rs_1',
      id: 'c',
    });
    expect(treeMove(src('a'), 'rs_1')).toEqual({
      kind: 'root',
      path: '/space/rs_1',
    });
    expect(treeMove(src('a'), 'a')).toEqual({ kind: 'stay' });
  });
});

describe('hasSubSpaces', () => {
  it('is false without rows or with archived ones only', () => {
    expect(hasSubSpaces(undefined)).toBe(false);
    expect(hasSubSpaces({})).toBe(false);
    expect(hasSubSpaces({ g: subs.gone })).toBe(false);
    expect(hasSubSpaces(subs)).toBe(true);
  });
});

describe('the ring', () => {
  it('says the numbers, and the hint near the limit', () => {
    const ok = contextMeter({ used: 100_000, window: 200_000 })!;
    expect(ringMessage(ok)).toBe('Context: 100k / 200k tokens (50%)');
    const hot = contextMeter({ used: 190_000, window: 200_000 })!;
    expect(ringMessage(hot)).toBe(
      'Context: 190k / 200k tokens (95%) · The agent will compact soon',
    );
  });

  it('hides without a context', () => {
    expect(contextMeter(null)).toBeNull();
    expect(contextMeter(undefined)).toBeNull();
  });
});
