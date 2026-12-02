// The list's "On your computers" rows (src/fleet/computers.ts).
import { describe, expect, it } from 'vitest';
import {
  computerRows,
  computerSubTree,
  listedSubSpaces,
  nestedFleetSpaces,
  type ComputerListing,
} from '../src/fleet/computers';
import type { ListedSpace } from '../src/fleet/rules';

const listed = (
  space: string,
  over: Partial<ListedSpace> = {},
): ListedSpace => ({
  space,
  name: space,
  title: `Title ${space}`,
  project: 'theodore',
  status: 'idle',
  mode: 'edit',
  activeAt: 1,
  parent: null,
  fleetSpace: null,
  ...over,
});

const mac = (
  spaces: ListedSpace[],
  over: Partial<ComputerListing> = {},
): ComputerListing => ({
  hostDevice: 'dev_mac',
  hostName: 'mac-A',
  online: true,
  spaces,
  ...over,
});

const nobody = { ids: new Set<string>(), names: new Set<string>() };

describe('computerRows', () => {
  it('lists top-level spaces only, their live tree inside', () => {
    const rows = computerRows(
      [
        mac([
          listed('a'),
          listed('a1', { parent: 'a', status: 'running' }),
          listed('a11', { parent: 'a1' }),
          listed('orphan', { parent: 'done-parent' }),
          listed('b', { activeAt: 5 }),
        ]),
      ],
      nobody,
    );
    expect(rows.map((r) => r.space)).toEqual(['b', 'a']);
    const a = rows.find((r) => r.space === 'a')!;
    expect(a.subSpaces.map((s) => [s.space, s.parent, s.done])).toEqual([
      ['a1', 'a', false],
      ['a11', 'a1', false],
    ]);
    expect(rows.find((r) => r.space === 'b')!.subSpaces).toEqual([]);
  });

  it('leaves out a space followed here, by its fleet id or its name', () => {
    const rows = computerRows(
      [
        mac([
          listed('a', { fleetSpace: 'rs_1' }),
          listed('b', { name: 'started-here' }),
          listed('c'),
        ]),
      ],
      { ids: new Set(['rs_1']), names: new Set(['dev_mac\nstarted-here']) },
    );
    expect(rows.map((r) => r.space)).toEqual(['c']);
  });

  it('puts online computers first, then the newest', () => {
    const rows = computerRows(
      [
        mac([listed('off', { activeAt: 9 })], {
          hostDevice: 'dev_off',
          online: false,
        }),
        mac([listed('old', { activeAt: 1 }), listed('new', { activeAt: 3 })]),
      ],
      nobody,
    );
    expect(rows.map((r) => [r.space, r.online])).toEqual([
      ['new', true],
      ['old', true],
      ['off', false],
    ]);
  });

  it('cuts a loop of parents', () => {
    expect(
      listedSubSpaces('a', [
        listed('a'),
        listed('x', { parent: 'a' }),
        listed('a', { parent: 'x' }),
      ]).map((s) => s.space),
    ).toEqual(['x']);
  });
});

describe('computerSubTree', () => {
  const rows = computerRows(
    [
      mac([
        listed('a'),
        listed('a1', { parent: 'a' }),
        listed('a11', { parent: 'a1' }),
        listed('a2', { parent: 'a' }),
      ]),
    ],
    nobody,
  );
  it("is a row's tree, or the part under one of its sub-spaces", () => {
    expect(Object.keys(computerSubTree(rows, 'dev_mac', 'a')).sort()).toEqual([
      'a1',
      'a11',
      'a2',
    ]);
    expect(Object.keys(computerSubTree(rows, 'dev_mac', 'a1'))).toEqual([
      'a11',
    ]);
    expect(computerSubTree(rows, 'dev_mac', 'zzz')).toEqual({});
    expect(computerSubTree(rows, 'dev_other', 'a')).toEqual({});
  });
});

describe('nestedFleetSpaces', () => {
  it('names the fleet ids a computer lists with a parent', () => {
    expect([
      ...nestedFleetSpaces([
        mac([
          listed('a', { fleetSpace: 'rs_top' }),
          listed('b', { parent: 'a', fleetSpace: 'rs_child' }),
          listed('c', { parent: 'a' }),
        ]),
      ]),
    ]).toEqual(['rs_child']);
  });
});
