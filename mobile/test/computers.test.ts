// The list's "On your computers" rows (src/fleet/computers.ts).
import { describe, expect, it } from 'vitest';
import {
  allPages,
  carriedListing,
  computerRows,
  computerSubTree,
  listedSubSpaces,
  nestedFleetSpaces,
  withSubTree,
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
  subCounts: null,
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

describe('paging (a host that lists top-level spaces only)', () => {
  const tops = (n: number, from = 0) =>
    Array.from({ length: n }, (_, i) => listed(`t${from + i}`));

  it('merges the pages of an 80+ space computer: every top-level one, once', async () => {
    const all = tops(85);
    const asked: (string | null)[] = [];
    const { spaces, complete } = await allPages(
      async (cursor) => {
        asked.push(cursor);
        const at = cursor ? Number(cursor) : 0;
        // Pages overlap by one: a row seen twice is listed once.
        const page = all.slice(Math.max(0, at - 1), at + 30);
        const next = at + 30 < all.length ? String(at + 30) : null;
        return { spaces: page, nextCursor: next };
      },
      500,
      20,
    );
    expect(complete).toBe(true);
    expect(asked).toEqual([null, '30', '60']);
    expect(spaces.map((s) => s.space)).toEqual(all.map((s) => s.space));
    const rows = computerRows([mac(spaces)], nobody);
    expect(rows).toHaveLength(85);
  });

  it('is bounded by rows and pages, and ends on a cursor that does not move', async () => {
    let pages = 0;
    const r = await allPages(
      async () => {
        pages++;
        return { spaces: tops(50, pages * 50), nextCursor: 'same' };
      },
      500,
      20,
    );
    expect(pages).toBe(2);
    expect(r.spaces).toHaveLength(100);
    pages = 0;
    const capped = await allPages(
      async (c) => {
        pages++;
        return { spaces: tops(200, pages * 200), nextCursor: `c${pages}${c}` };
      },
      500,
      20,
    );
    expect(capped.spaces).toHaveLength(500);
    expect(pages).toBe(3);
  });

  it('keeps what arrived when a later page fails; a first that fails throws', async () => {
    const r = await allPages(
      async (c) => {
        if (c) throw new Error('away');
        return { spaces: tops(3), nextCursor: 'next' };
      },
      500,
      20,
    );
    expect(r).toMatchObject({ complete: false });
    expect(r.spaces).toHaveLength(3);
    await expect(
      allPages(
        async () => {
          throw new Error('away');
        },
        500,
        20,
      ),
    ).rejects.toThrow('away');
  });

  it('keeps sub-space trees read before under spaces still listed', () => {
    const prev = [
      listed('a'),
      listed('a1', { parent: 'a' }),
      listed('a11', { parent: 'a1' }),
      listed('b'),
      listed('b1', { parent: 'b' }),
    ];
    // b is gone: its tree goes with it.
    const next = carriedListing(prev, [listed('a', { activeAt: 9 })]);
    expect(next.map((s) => s.space)).toEqual(['a', 'a1', 'a11']);
    expect(next[0]!.activeAt).toBe(9);
    // An older host lists sub-spaces itself: its word is the whole list.
    expect(
      carriedListing(prev, [listed('a'), listed('a2', { parent: 'a' })]).map(
        (s) => s.space,
      ),
    ).toEqual(['a', 'a2']);
  });

  it('puts a read tree under its space, replacing the one before', () => {
    const rows = [listed('a'), listed('a1', { parent: 'a' }), listed('b')];
    const next = withSubTree(rows, 'a', [
      listed('a2', { parent: 'a' }),
      listed('a21', { parent: 'a2' }),
    ]);
    expect(next.map((s) => s.space)).toEqual(['a', 'b', 'a2', 'a21']);
    expect(withSubTree(rows, 'zz', [listed('x', { parent: 'zz' })])).toEqual(
      rows,
    );
  });
});
