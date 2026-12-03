/**
 * A followed space's sub-spaces as a tree (docs/fleet.md "What a hosted
 * space's agent may do"): the rows the host mirrors (`mirror{sub_space}`),
 * flattened for the space screen, counted for the drawer. Pure, so the
 * tests read it. An archived sub-space is gone from the tree: the host
 * deletes its row; a row still saying `archived` (an older host) is
 * skipped.
 *
 * ```text
 * rs_root
 *   ├ child A           depth 0   Running · Edit
 *   │   └ grandchild    depth 1   Merged · Edit
 *   └ child B           depth 0   Waiting for you · Plan
 * orphan (parent gone)  depth 0, after the tree
 *
 * drawer: "2 sub-spaces, 1 running, 1 waiting"   live ones only: A and B
 *         (merged / shipped / archived ones aren't counted)
 * ```
 */
import type { MirroredSubSpace } from '../gen/fleet';
import type { Tone } from './logic';

export type SubSpaceState =
  'running' | 'waiting' | 'done' | 'merged' | 'failed';

export const SUB_STATE_LABEL: Record<SubSpaceState, string> = {
  running: 'Running',
  waiting: 'Waiting for you',
  done: 'Done',
  merged: 'Merged',
  failed: 'Failed',
};

export const SUB_STATE_TONE: Record<SubSpaceState, Tone> = {
  running: 'accent',
  waiting: 'warning',
  done: 'neutral',
  merged: 'success',
  failed: 'danger',
};

/**
 * What a sub-space is doing, as its chip says it. `done` (merged into its
 * parent, or shipped) wins; the host's words otherwise (`spaces_list`'s):
 * `running` / `setting_up` run, `question` / `waiting` wait for a person,
 * `failed` failed, the rest (`idle`, unknown) are done. An `archived` row
 * never gets here: the tree and the counts skip it.
 */
export function subSpaceState(
  s: Pick<MirroredSubSpace, 'status' | 'done'>,
): SubSpaceState {
  if (s.done) return 'merged';
  switch (s.status) {
    case 'running':
    case 'setting_up':
      return 'running';
    case 'question':
    case 'waiting':
      return 'waiting';
    case 'failed':
      return 'failed';
    default:
      return 'done';
  }
}

/** Archived on the host: not shown, not counted. */
const shown = (s: MirroredSubSpace) => s.status !== 'archived';

export interface SubSpaceRow {
  sub: MirroredSubSpace;
  /** 0: a child of the space; 1: a grandchild; and so on. */
  depth: number;
  state: SubSpaceState;
}

/**
 * The sub-spaces of `root`, parents before their children, siblings in the
 * order first seen. A row whose parent isn't in the tree (gone, or not
 * arrived yet) is shown at the top level after it, never hidden; a loop
 * of parents is cut where it closes. Archived rows are left out; a row
 * under one is placed as if its parent were gone.
 */
export function subSpaceRows(
  root: string,
  subs: Readonly<Record<string, MirroredSubSpace>>,
): SubSpaceRow[] {
  const list = Object.values(subs).filter(shown);
  const children = new Map<string, MirroredSubSpace[]>();
  for (const s of list) {
    const kids = children.get(s.parent);
    if (kids) kids.push(s);
    else children.set(s.parent, [s]);
  }
  const out: SubSpaceRow[] = [];
  const seen = new Set<string>();
  const walk = (parent: string, depth: number) => {
    for (const sub of children.get(parent) ?? []) {
      if (seen.has(sub.space)) continue;
      seen.add(sub.space);
      out.push({ sub, depth, state: subSpaceState(sub) });
      walk(sub.space, depth + 1);
    }
  };
  walk(root, 0);
  for (const s of list) {
    if (seen.has(s.space)) continue;
    // The top of what's left: walk up while the parent is still unplaced.
    let top = s;
    const path = new Set<string>([top.space]);
    for (;;) {
      const up = subs[top.parent];
      if (!up || !shown(up) || seen.has(up.space) || path.has(up.space)) {
        break;
      }
      path.add(up.space);
      top = up;
    }
    seen.add(top.space);
    out.push({ sub: top, depth: 0, state: subSpaceState(top) });
    walk(top.space, 1);
  }
  return out;
}

/**
 * The rows of `subs` under `root` (children, theirs, …), nothing else: the
 * tree a sub-space's own screen shows. A loop of parents is cut.
 */
export function subTreeUnder(
  root: string,
  subs:
    Readonly<Record<string, MirroredSubSpace>> | readonly MirroredSubSpace[],
): Record<string, MirroredSubSpace> {
  const list = Object.values(subs);
  const under = new Set<string>([root]);
  const out: Record<string, MirroredSubSpace> = {};
  for (let grew = true; grew;) {
    grew = false;
    for (const s of list) {
      if (under.has(s.space) || !under.has(s.parent)) continue;
      under.add(s.space);
      out[s.space] = s;
      grew = true;
    }
  }
  return out;
}

export interface SubSpaceCounts {
  total: number;
  running: number;
  waiting: number;
}

/** Still going on its host: not archived, not merged or shipped. */
export const liveSubSpace = (s: MirroredSubSpace): boolean =>
  shown(s) && !s.done;

/**
 * The live sub-spaces (`liveSubSpace`), with those running or waiting: what
 * the drawer says under a space. Merged, shipped and archived ones are in
 * the tree inside the space, never in the count.
 */
export function subSpaceCounts(
  subs:
    | Readonly<Record<string, MirroredSubSpace>>
    | readonly MirroredSubSpace[]
    | undefined,
): SubSpaceCounts {
  const c: SubSpaceCounts = { total: 0, running: 0, waiting: 0 };
  for (const s of Object.values(subs ?? {})) {
    if (!liveSubSpace(s)) continue;
    c.total += 1;
    const state = subSpaceState(s);
    if (state === 'running') c.running += 1;
    else if (state === 'waiting') c.waiting += 1;
  }
  return c;
}

/** "3 sub-spaces, 1 running, 1 waiting" (live ones); `null` with none. */
export function subSpaceSummary(
  subs: Parameters<typeof subSpaceCounts>[0],
): string | null {
  return countsSummary(subSpaceCounts(subs));
}

/** Counts as `subSpaceSummary` says them; `null` with none. */
export function countsSummary(c: SubSpaceCounts): string | null {
  if (c.total === 0) return null;
  const parts = [`${c.total} sub-space${c.total === 1 ? '' : 's'}`];
  if (c.running > 0) parts.push(`${c.running} running`);
  if (c.waiting > 0) parts.push(`${c.waiting} waiting`);
  return parts.join(', ');
}

/**
 * A model id as a row says it, short: `claude-opus-5-5` → `Opus 5.5`,
 * `claude-haiku-4-5-20251001` → `Haiku 4.5`, `opus` → `Opus`; any other
 * id (`gpt-5.5`) as it is. `null` without one (an older host).
 */
export function shortModel(id: string | null | undefined): string | null {
  if (!id) return null;
  const m =
    /^claude-([a-z]+)((?:-\d+)*?)(?:-\d{8})?$/.exec(id) ??
    /^()([a-z]+)$/.exec(id);
  if (!m) return id;
  const family = m[1] || m[2];
  const version = m[1]
    ? m[2].slice(1).split('-').filter(Boolean).join('.')
    : '';
  const name = family.charAt(0).toUpperCase() + family.slice(1);
  return version ? `${name} ${version}` : name;
}
