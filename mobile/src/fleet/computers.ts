/**
 * The list's "On your computers" rows from each computer's `list_spaces`
 * (docs/mobile.md "The list comes from the cloud"). Pure, so the tests read
 * it.
 *
 * ```text
 * listed on mac-A (live only: no archived, no done)
 *   A                  no parent      ─▶ a row          "2 sub-spaces, 1 running"
 *   ├ A1               parent A       ─▶ in A's screen, not a row
 *   │ └ A11            parent A1      ─▶ in A's screen, one step in
 *   B (fleet_space rs_1, tracked here) ─▶ no row: the phone's own row is it
 *   C1                 parent C (done, not listed) ─▶ no row
 * ```
 *
 * A space with a parent is never a row of its own, whether its parent is
 * listed or not: sub-spaces are browsed inside their parent's screen. A space
 * this device started or follows is on its host under a local id: the host
 * names its `rs_` id (`fleet_space`); an older host doesn't, and then its
 * name for it (the signed `started` name, the mirrored row's) matches it.
 */
import type { MirroredSubSpace } from '../gen/fleet';
import { subTreeUnder } from '../ui/subSpaceTree';
import type { ListedSpace } from './rules';
import type { ComputerSpaceView } from './types';

/** How deep a computer's sub-space tree is walked. */
const DEPTH_MAX = 10;

export interface ComputerListing {
  hostDevice: string;
  hostName: string;
  online: boolean;
  spaces: readonly ListedSpace[];
}

export interface TrackedHere {
  /** The `rs_` ids tracked here. */
  ids: ReadonlySet<string>;
  /** `<host>\n<name>` of each tracked space's names on its host. */
  names: ReadonlySet<string>;
}

/** Its live sub-spaces as listed, any depth, parents before children. */
export function listedSubSpaces(
  root: string,
  spaces: readonly ListedSpace[],
): MirroredSubSpace[] {
  const children = new Map<string, ListedSpace[]>();
  for (const s of spaces) {
    if (!s.parent) continue;
    const kids = children.get(s.parent);
    if (kids) kids.push(s);
    else children.set(s.parent, [s]);
  }
  const out: MirroredSubSpace[] = [];
  const seen = new Set<string>([root]);
  const walk = (parent: string, depth: number) => {
    if (depth >= DEPTH_MAX) return;
    for (const s of children.get(parent) ?? []) {
      if (seen.has(s.space)) continue;
      seen.add(s.space);
      out.push({
        space: s.space,
        parent,
        title: s.title,
        status: s.status,
        // `spaces_list` always says it; an odd row reads as the default.
        mode: s.mode ?? 'edit',
        done: false,
        model: null,
      });
      walk(s.space, depth + 1);
    }
  };
  walk(root, 0);
  return out;
}

/**
 * The sub-spaces under `space` on `hostDevice`, as the list knows them: its
 * row's tree when it is a row, the part of a row's tree under it when it is
 * a sub-space itself. Keyed by local id, for `SubSpaces` (root `space`).
 */
export function computerSubTree(
  rows: readonly ComputerSpaceView[],
  hostDevice: string,
  space: string,
): Record<string, MirroredSubSpace> {
  const row = rows.find(
    (r) =>
      r.hostDevice === hostDevice &&
      (r.space === space || r.subSpaces.some((s) => s.space === space)),
  );
  return row ? subTreeUnder(space, row.subSpaces) : {};
}

/** The rows, online computers first, then the newest. */
export function computerRows(
  listings: readonly ComputerListing[],
  here: TrackedHere,
): ComputerSpaceView[] {
  const out: ComputerSpaceView[] = [];
  for (const c of listings) {
    const followedHere = (s: ListedSpace) =>
      (s.fleetSpace !== null && here.ids.has(s.fleetSpace)) ||
      (!!s.name && here.names.has(`${c.hostDevice}\n${s.name}`));
    for (const s of c.spaces) {
      if (s.parent) continue;
      if (followedHere(s)) continue;
      const { parent: _p, ...rest } = s;
      out.push({
        ...rest,
        hostDevice: c.hostDevice,
        hostName: c.hostName,
        online: c.online,
        subSpaces: listedSubSpaces(s.space, c.spaces),
      });
    }
  }
  return out.sort(
    (a, b) => Number(b.online) - Number(a.online) || b.activeAt - a.activeAt,
  );
}

/**
 * The `rs_` ids tracked here that a computer lists as a sub-space (it names
 * the fleet id and a parent): shown in the parent's screen, not as a row
 * of the list.
 */
export function nestedFleetSpaces(
  listings: readonly ComputerListing[],
): Set<string> {
  const out = new Set<string>();
  for (const c of listings)
    for (const s of c.spaces)
      if (s.parent && s.fleetSpace) out.add(s.fleetSpace);
  return out;
}

/**
 * `rows` with the sub-spaces under `space` replaced by `tree` (a
 * `read_space` of it, parents first): what a paging host's list doesn't
 * name. Unchanged when `space` isn't listed.
 */
export function withSubTree(
  rows: readonly ListedSpace[],
  space: string,
  tree: readonly ListedSpace[],
): ListedSpace[] {
  if (!rows.some((r) => r.space === space)) return [...rows];
  const under = new Set(listedSubSpaces(space, rows).map((s) => s.space));
  const fresh = new Set(tree.map((s) => s.space));
  return [
    ...rows.filter((r) => !under.has(r.space) && !fresh.has(r.space)),
    ...tree.filter((s) => s.space !== space),
  ];
}

/**
 * A computer's new listing, its rows kept stable: from a paging host
 * (no sub-space rows in it), the sub-space trees read before stay under
 * the spaces still listed; an older host's own rows are the whole word.
 */
export function carriedListing(
  prev: readonly ListedSpace[],
  next: readonly ListedSpace[],
): ListedSpace[] {
  if (next.some((s) => s.parent)) return [...next];
  const listed = new Set(next.map((s) => s.space));
  const kept: ListedSpace[] = [];
  // Parents before children (as read), so one pass keeps whole branches.
  for (const s of prev) {
    if (!s.parent || listed.has(s.space) || !listed.has(s.parent)) continue;
    kept.push(s);
    listed.add(s.space);
  }
  return [...next, ...kept];
}

/**
 * Every page of one computer's listing, merged in order, each row once:
 * `page(cursor)` asks for one. Bounded by `maxSpaces` rows and `maxPages`
 * pages; a cursor that doesn't move ends it. `complete: false` when a page
 * after the first failed: what arrived, the rest unknown.
 */
export async function allPages(
  page: (cursor: string | null) => Promise<{
    spaces: ListedSpace[];
    nextCursor: string | null;
  }>,
  maxSpaces: number,
  maxPages: number,
): Promise<{ spaces: ListedSpace[]; complete: boolean }> {
  const out: ListedSpace[] = [];
  const seen = new Set<string>();
  let tops = 0;
  let cursor: string | null = null;
  for (let n = 0; n < maxPages; n++) {
    let p: Awaited<ReturnType<typeof page>>;
    try {
      p = await page(cursor);
    } catch (e) {
      if (n === 0) throw e;
      return { spaces: out, complete: false };
    }
    for (const s of p.spaces) {
      if (seen.has(s.space)) continue;
      // Sub-space rows (an older host's) don't count against the bound.
      if (!s.parent && tops >= maxSpaces) continue;
      seen.add(s.space);
      out.push(s);
      if (!s.parent) tops++;
    }
    if (!p.nextCursor || p.nextCursor === cursor || tops >= maxSpaces) break;
    cursor = p.nextCursor;
  }
  return { spaces: out, complete: true };
}
