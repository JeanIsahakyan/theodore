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
      const { parent: _p, fleetSpace: _f, ...rest } = s;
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
