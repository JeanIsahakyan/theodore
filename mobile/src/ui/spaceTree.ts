/**
 * The right drawer's tree (docs/mobile.md "Sub-space drawer"): the top-level
 * space and all its sub-spaces, any depth, the open one marked. Pure, so the
 * tests read it.
 *
 * ```text
 * ● Retry on 429               root      Running
 *   ● Split the grouping crate  depth 1   Running · Opus 5.5 · Edit
 *       ● Move the eval types   depth 2   Merged · Haiku 4.5 · Edit   ◀ current
 *   ● Cache the grammars        depth 1   Waiting for you · Plan
 * ```
 */
import type { MirroredSubSpace } from '../gen/fleet';
import { MODE_LABEL, type Tone } from './logic';
import {
  SUB_STATE_LABEL,
  SUB_STATE_TONE,
  shortModel,
  subSpaceRows,
  subSpaceState,
  type SubSpaceState,
} from './subSpaceTree';

/** What a screen tells the drawer about the tree it sits in. */
export interface TreeSource {
  /** What the root's children name as their `parent`. */
  root: string;
  rootTitle: string;
  rootState: SubSpaceState;
  /** The id the open screen is: `root` or a sub-space's local id. */
  current: string;
  /** What a sub-space's route is opened under (`/sub-space/<openFrom>/<id>`):
   *  the followed space's `rs_` id, or the computer's `dev_…`. */
  openFrom: string;
  /** The root's own route (`/space/<id>`, `/computer/<dev>/<id>`). */
  rootPath: string;
  subs: Readonly<Record<string, MirroredSubSpace>>;
}

export interface TreeRow {
  id: string;
  title: string;
  /** 0: the root. */
  depth: number;
  state: SubSpaceState;
  tone: Tone;
  /** "Running · Opus 5.5 · Edit"; the root: its state only. */
  detail: string;
  current: boolean;
}

/** Deeper levels share the last indent: a phone has no room for more. */
export const MAX_DEPTH = 4;

export function treeRows(src: TreeSource): TreeRow[] {
  const root: TreeRow = {
    id: src.root,
    title: src.rootTitle || 'Space',
    depth: 0,
    state: src.rootState,
    tone: SUB_STATE_TONE[src.rootState],
    detail: SUB_STATE_LABEL[src.rootState],
    current: src.current === src.root,
  };
  const rest = subSpaceRows(src.root, src.subs).map((r): TreeRow => {
    const model = shortModel(r.sub.model);
    return {
      id: r.sub.space,
      title: r.sub.title || r.sub.space,
      depth: Math.min(r.depth + 1, MAX_DEPTH),
      state: r.state,
      tone: SUB_STATE_TONE[r.state],
      detail: [SUB_STATE_LABEL[r.state], model, MODE_LABEL[r.sub.mode]]
        .filter(Boolean)
        .join(' · '),
      current: r.sub.space === src.current,
    };
  });
  return [root, ...rest];
}

/** A tree with something to show: at least one live sub-space row. */
export function hasSubSpaces(
  subs: Readonly<Record<string, MirroredSubSpace>> | undefined,
): boolean {
  return Object.values(subs ?? {}).some((s) => s.status !== 'archived');
}

/** The row one step up from the open one (the root's has none). */
export function parentRow(src: TreeSource): TreeRow | null {
  if (src.current === src.root) return null;
  const up = src.subs[src.current]?.parent ?? src.root;
  const rows = treeRows(src);
  return rows.find((r) => r.id === up) ?? rows[0] ?? null;
}

/** The root's state from a followed space's status word. */
export function rootState(status: string): SubSpaceState {
  return subSpaceState({
    status: status === 'stopped' ? 'idle' : status,
    done: false,
  });
}

/**
 * Where a tap goes:
 *
 * ```text
 * the open one          ─▶ stay
 * the root, from below  ─▶ back to it
 * a sub-space, from the root     ─▶ push (Back returns to the root)
 * a sub-space, from a sub-space  ─▶ replace (the stack stays one deep)
 * ```
 */
export type TreeMove =
  | { kind: 'stay' }
  | { kind: 'root'; path: string }
  | { kind: 'push' | 'replace'; openFrom: string; id: string };

export function treeMove(src: TreeSource, id: string): TreeMove {
  if (id === src.current) return { kind: 'stay' };
  if (id === src.root) return { kind: 'root', path: src.rootPath };
  return {
    kind: src.current === src.root ? 'push' : 'replace',
    openFrom: src.openFrom,
    id,
  };
}
