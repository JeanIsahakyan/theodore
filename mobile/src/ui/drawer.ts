/**
 * The drawer's list of spaces ("chats"): one list for the phone's own
 * spaces and the ones its trusted computers run, newest activity first,
 * grouped by day, filtered by the search field. Pure, so the tests read it.
 *
 * ```text
 * Today            activeAt since local midnight
 * Yesterday        the local day before
 * Previous 7 days  the 7 days before that
 * Older            the rest, and spaces with no activity time
 *
 * tracked here (started / followed) ─┐
 * listed by a computer (list_spaces) ─┼─▶ one row each ─▶ by activeAt ─▶ days
 *   … naming a tracked rs_ id ─▶ dropped (the tracked row is it)
 * ```
 *
 * Top-level spaces only; a row with sub-spaces says how many are live
 * ("2 sub-spaces, 1 running"), and they are browsed in its screen's tree.
 * Every row says its computer under its title.
 */
import type {
  ComputerSpaceView,
  ConnectionState,
  SpaceView,
} from '../fleet/types';
import {
  isComputerSpacePath,
  isSheetPath,
  spaceIdFromPath,
} from '../shell/paths';
import { spaceTitle } from './logic';
import { countsSummary, subSpaceSummary } from './subSpaceTree';

/**
 * Whether a swipe on the content at `path` opens the drawer: on the
 * top-level screens, Home and a space, its own or a computer's (the header
 * has ☰, no Back, no system back swipe). Pushed screens (Devices, Settings
 * and its pages, a sub-space) keep their left edge for the system's back
 * swipe.
 */
export function swipeOpensOn(path: string): boolean {
  return (
    path === '/' || spaceIdFromPath(path) !== null || isComputerSpacePath(path)
  );
}

/**
 * Whether a route change `from` ─▶ `to` closes an open drawer. A pick in the
 * drawer (a space, Devices, Settings) opens a page: the drawer closes. A
 * sheet opened from it (the Accounts sheet; iOS: a formSheet route) shows
 * over the open drawer, and coming back from one leaves it as it was: only
 * a pick that switches account closes it then (`useAccountsSheet`), or a
 * tap outside / a swipe.
 *
 * ```text
 * /  ─▶ /space/rs_1      closes       /  ─▶ /accounts-sheet   stays open
 * /accounts-sheet ─▶ /   stays open   /  ─▶ /                 nothing
 * ```
 */
export function drawerClosesOn(from: string, to: string): boolean {
  if (from === to) return false;
  return !isSheetPath(to) && !isSheetPath(from);
}

export type DayGroup = 'Today' | 'Yesterday' | 'Previous 7 days' | 'Older';

export const DAY_GROUPS: readonly DayGroup[] = [
  'Today',
  'Yesterday',
  'Previous 7 days',
  'Older',
];

const DAY = 24 * 60 * 60 * 1000;

/** Local midnight of `now`'s day. */
function startOfDay(now: number): number {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function dayGroup(at: number | undefined, now: number): DayGroup {
  if (!at) return 'Older';
  const today = startOfDay(now);
  if (at >= today) return 'Today';
  if (at >= today - DAY) return 'Yesterday';
  if (at >= today - 8 * DAY) return 'Previous 7 days';
  return 'Older';
}

/** Matches the title, project or host, case-insensitively. */
export function matchesQuery(s: SpaceView, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return [spaceTitle(s), s.projectName, s.hostName].some((x) =>
    x.toLowerCase().includes(q),
  );
}

/** The small dot after a row's title; `null`: none. */
export type SpaceDot = 'running' | 'waiting' | 'failed';

export function spaceDot(s: SpaceView): SpaceDot | null {
  if (s.question || s.status === 'waiting') return 'waiting';
  if (s.status === 'running' || s.status === 'starting') return 'running';
  if (s.status === 'failed') return 'failed';
  return null;
}

/** "Jean Isahakyan" → "JI"; an email's first letter; "?" for nothing. */
export function initials(name: string | null | undefined, email = ''): string {
  const words = (name ?? '').trim().split(/\s+/).filter(Boolean);
  if (words.length >= 2)
    return (words[0][0] + words[words.length - 1][0]).toUpperCase();
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return (email.trim()[0] ?? '?').toUpperCase();
}

/** A computer's own space matches on its title, name, project or computer. */
export function matchesComputerQuery(
  s: ComputerSpaceView,
  query: string,
): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return [s.title, s.name, s.project, s.hostName].some((x) =>
    x.toLowerCase().includes(q),
  );
}

/** A row of the list: a space tracked here, or one a computer lists. */
export type DrawerRow = SpaceView | ComputerSpaceView;

/** The row is a space tracked here (started or followed from this phone). */
export const isTracked = (x: DrawerRow): x is SpaceView => 'startedHere' in x;

/** A row's key, unique across both kinds. */
export const rowKey = (x: DrawerRow): string =>
  isTracked(x) ? x.space : `${x.hostDevice}/${x.space}`;

export interface DrawerSection {
  title: DayGroup;
  data: DrawerRow[];
}

/**
 * One list: the spaces tracked here and the computers' own, each once,
 * newest activity first (tracked first on ties, then the given order), in
 * non-empty day sections. A computer's row naming a tracked space
 * (`fleetSpace`) is that space: the tracked row stays. Sub-spaces
 * (`nested`, or listed with a parent) are no rows.
 */
export function drawerSections(
  spaces: readonly SpaceView[],
  computers: readonly ComputerSpaceView[],
  now: number,
  query = '',
): DrawerSection[] {
  const tracked = new Set(spaces.map((s) => s.space));
  const seen = new Set<string>();
  const rows: DrawerRow[] = [];
  for (const s of spaces) {
    if (s.nested || seen.has(s.space)) continue;
    seen.add(s.space);
    if (matchesQuery(s, query)) rows.push(s);
  }
  for (const c of computers) {
    if (c.fleetSpace && tracked.has(c.fleetSpace)) continue;
    const key = rowKey(c);
    if (seen.has(key)) continue;
    seen.add(key);
    if (matchesComputerQuery(c, query)) rows.push(c);
  }
  const sorted = rows
    .map((r, i) => ({ r, i, at: r.activeAt ?? 0 }))
    .sort((a, b) => b.at - a.at || a.i - b.i)
    .map(({ r }) => r);
  const by = new Map<DayGroup, DrawerRow[]>();
  for (const r of sorted) {
    const g = dayGroup(r.activeAt, now);
    const list = by.get(g);
    if (list) list.push(r);
    else by.set(g, [r]);
  }
  return DAY_GROUPS.filter((g) => by.has(g)).map((g) => ({
    title: g,
    data: by.get(g)!,
  }));
}

/**
 * The small line under a row's title: its computer ("mac-A", "mac-A,
 * offline") and its live sub-spaces ("2 sub-spaces, 1 running").
 */
export function rowDetail(
  hostName: string,
  online: boolean,
  subs: string | null,
): string {
  return [online ? hostName : `${hostName}, offline`, subs]
    .filter(Boolean)
    .join(' · ');
}

/** The dot of a computer's own space, from its listed status. */
export function computerSpaceDot(s: ComputerSpaceView): SpaceDot | null {
  if (s.status === 'question' || s.status === 'waiting') return 'waiting';
  if (s.status === 'running' || s.status === 'setting_up') return 'running';
  if (s.status === 'failed') return 'failed';
  return null;
}

/** "2 sub-spaces, 1 running" under a computer's own space (its live
 *  sub-spaces: as its computer counts them, else as listed); `null`: none. */
export function computerSubSummary(s: ComputerSpaceView): string | null {
  return s.subCounts
    ? countsSummary(s.subCounts)
    : subSpaceSummary(s.subSpaces);
}

/**
 * The line under the search field after a pull; `null`: none. "Not
 * connected" only while the link is down: connected again, it is stale.
 */
export function refreshNote(input: {
  refreshError: string | null;
  refreshing: boolean;
  connection: ConnectionState;
  offlineText: string;
}): string | null {
  const { refreshError, refreshing, connection, offlineText } = input;
  if (!refreshError || refreshing) return null;
  if (refreshError === offlineText && connection === 'connected') return null;
  return refreshError;
}

/** While the list shows, the computers are asked again this often. */
export const COMPUTERS_REFRESH_MS = 60_000;
