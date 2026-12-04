/**
 * Pure helpers for group ordering and the hidden/mechanical-group collapse —
 * no React, no store, easy to unit test. `hidden` groups (lockfiles,
 * generated code — see `GroupKind` in the contract) are always listed, but
 * collapsed in the diff by default and skipped by `N`/`P` navigation; the
 * user can still open one with "show anyway".
 */
import type { FileDiff, Group, HunkId } from '../../gen/contract';

/** Ids of preview groups start with this (`PREVIEW_GROUP_PREFIX` in the
 *  domain crate): a first cut by file, shown the moment a grouping run
 *  starts and replaced as the agent's groups arrive (issue #162). */
export const PREVIEW_GROUP_PREFIX = 'preview:';

export const isPreviewGroup = (g: Pick<Group, 'id'>) =>
  g.id.startsWith(PREVIEW_GROUP_PREFIX);

/** "Grouping 107 changes…", while a run has shown nothing yet. */
export function groupingStartText(changes: number): string {
  if (changes <= 0) return 'Grouping changes by meaning…';
  const what = changes === 1 ? '1 change' : `${changes} changes`;
  return `Grouping ${what}… first groups in a moment`;
}

/** The running row under a grouping still in progress: how many of the
 *  changes the agent's own groups hold so far. */
export function groupingMoreText(groups: Group[], changes: number): string {
  if (!groups.some(isPreviewGroup) || changes <= 0) return 'Grouping…';
  const placed = groups
    .filter((g) => !isPreviewGroup(g))
    .reduce((n, g) => n + g.hunks.length, 0);
  return `Grouping… ${Math.min(placed, changes)} of ${changes} changes placed`;
}

/** Groups restricted to this revision, in reading order: each group keeps
 *  only the hunks the revision has (an older grouping can name hunks a push
 *  removed), and a group left with none is dropped. A group with every hunk
 *  present is returned as is. Includes hidden groups — `GroupsPane` still
 *  lists them (collapsed). */
export function groupsInRevision(
  groups: Group[],
  hunkIds: ReadonlySet<HunkId>,
): Group[] {
  const out: Group[] = [];
  for (const g of groups) {
    const hunks = g.hunks.filter((h) => hunkIds.has(h));
    if (!hunks.length) continue;
    if (hunks.length === g.hunks.length) {
      out.push(g);
      continue;
    }
    out.push({
      ...g,
      hunks,
      outliers: g.outliers.filter((h) => hunkIds.has(h)),
    });
  }
  return out;
}

/** A group's files in the order the groups pane lists them and the diff
 *  shows them: files with an off-pattern hunk first, then the rest, each
 *  placed by its first hunk in `hunks` — the group's own order, as the
 *  agent wrote it, not the diff's file order. */
export function groupFileOrder(
  hunks: readonly HunkId[],
  outliers: readonly HunkId[],
  fileOf: (h: HunkId) => string | undefined,
): string[] {
  const off = new Set(outliers);
  const files = new Set<string>();
  const offFiles = new Set<string>();
  for (const h of hunks) {
    const f = fileOf(h);
    if (f === undefined) continue;
    files.add(f);
    if (off.has(h)) offFiles.add(f);
  }
  return [...files].sort(
    (a, b) => Number(offFiles.has(b)) - Number(offFiles.has(a)),
  );
}

/** A group's part of the diff: `groupFileOrder`'s files in that order, each
 *  with only the group's hunks, still in diff order within the file. */
export function groupDiff(
  files: readonly FileDiff[],
  hunks: readonly HunkId[],
  outliers: readonly HunkId[],
): FileDiff[] {
  const keep = new Set(hunks);
  const byPath = new Map<string, FileDiff>();
  const fileOf = new Map<HunkId, string>();
  for (const f of files) {
    const own = f.hunks.filter((h) => keep.has(h.id));
    if (!own.length) continue;
    byPath.set(f.path, { ...f, hunks: own });
    for (const h of own) fileOf.set(h.id, f.path);
  }
  return groupFileOrder(hunks, outliers, (h) => fileOf.get(h)).map((path) =>
    byPath.get(path)!,
  );
}

/** The subset `N`/`P` navigation (and the groups-pane progress line) step
 *  through — mechanical/hidden groups are nothing to review, so they're
 *  skipped unless opened by hand. */
export function reviewableGroups(groups: Group[]): Group[] {
  return groups.filter((g) => g.kind !== 'hidden');
}

/** The next reviewable group after `currentId`, skipping any hidden ones in
 *  between — used by the diff pane's "Next: …" button. `null` past the end. */
export function nextReviewableGroup(
  groups: Group[],
  currentId: string | null,
): Group | null {
  const i = groups.findIndex((g) => g.id === currentId);
  for (let j = i + 1; j < groups.length; j++) {
    if (groups[j]!.kind !== 'hidden') return groups[j]!;
  }
  return null;
}

/** The previous reviewable group before `currentId`, mirroring
 *  `nextReviewableGroup`. */
export function prevReviewableGroup(
  groups: Group[],
  currentId: string | null,
): Group | null {
  const i = groups.findIndex((g) => g.id === currentId);
  for (let j = i - 1; j >= 0; j--) {
    if (groups[j]!.kind !== 'hidden') return groups[j]!;
  }
  return null;
}

/** The next reviewable group after `currentId` that still has an unread
 *  hunk — what the `R` shortcut steps to once the current group is marked
 *  read. Unlike `nextReviewableGroup`, a fully-read group is skipped too. */
export function nextUnreadGroup(
  groups: Group[],
  currentId: string | null,
  readHunks: ReadonlySet<HunkId>,
): Group | null {
  const i = groups.findIndex((g) => g.id === currentId);
  for (let j = i + 1; j < groups.length; j++) {
    const g = groups[j]!;
    if (g.kind === 'hidden') continue;
    if (g.hunks.some((h) => !readHunks.has(h))) return g;
  }
  return null;
}

/** "3 of 5 groups read" for the groups pane's always-visible progress line —
 *  counts reviewable (non-hidden) groups only, each "read" once every one of
 *  its hunks is (the same read-state the group checkmarks use). While the
 *  grouping is still being written (`complete` false) more groups are
 *  coming: it is never "all read" then. */
export function groupsProgress(
  groups: Group[],
  readHunks: ReadonlySet<HunkId>,
  complete = true,
): { read: number; total: number; all: boolean; label: string } {
  const reviewable = reviewableGroups(groups);
  const total = reviewable.length;
  const read = reviewable.filter((g) =>
    g.hunks.every((h) => readHunks.has(h)),
  ).length;
  const all = complete && total > 0 && read === total;
  const label = all
    ? 'All groups read'
    : `${read} of ${total} group${total === 1 ? '' : 's'} read${complete ? '' : ' so far'}`;
  return { read, total, all, label };
}

/** Reading order that doesn't move what the user is on. Streamed grouping
 *  replaces the whole row as groups arrive and the final pass may reorder
 *  them; a group in `anchored` (opened, or partly read) keeps the slot it
 *  had in `prev` — the order last shown — and every other group fills the
 *  free slots in `next`'s order. Returns `next` itself when nothing has to
 *  stay put.
 *
 *  ```text
 *  prev  [A* B]          A* opened
 *  next  [C A D B]       final order
 *  out   [A C D B]       A keeps slot 0, the rest in next's order
 *  ```
 */
export function stableOrder(
  prev: readonly string[],
  next: Group[],
  anchored: ReadonlySet<string>,
): Group[] {
  const byId = new Map(next.map((g) => [g.id, g]));
  const pins: [number, Group][] = [];
  prev.forEach((id, i) => {
    const g = byId.get(id);
    if (g && anchored.has(id)) pins.push([i, g]);
  });
  if (!pins.length) return next;
  const out: (Group | undefined)[] = new Array(next.length);
  for (const [i, g] of pins) {
    let at = Math.min(i, next.length - 1);
    while (at < next.length && out[at]) at++;
    if (at === next.length) at = out.findIndex((x) => !x);
    out[at] = g;
  }
  const pinned = new Set(pins.map(([, g]) => g.id));
  const rest = next.filter((g) => !pinned.has(g.id));
  let k = 0;
  for (let i = 0; i < out.length; i++) if (!out[i]) out[i] = rest[k++];
  const result = out as Group[];
  return result.every((g, i) => g === next[i]) ? next : result;
}
