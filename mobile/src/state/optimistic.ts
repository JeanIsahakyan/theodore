/**
 * Optimistic space actions (zustand): a small overlay of pending patches
 * over the fleet snapshot. The fleet store (`./fleet.ts`) stays the host's
 * word; screens read it through `overlay*` / the hooks below, so a patch
 * shows at once and no incoming snapshot flickers it back.
 *
 * ```text
 * run(key, patch, call)
 *   key pending already ─▶ ignored (no double action)
 *   apply patch ─▶ UI flips now ─▶ call() in the background
 *     ok   ─▶ patch settles: kept until a snapshot reflects it, or SETTLE_MS
 *     fail ─▶ patch dropped (the true state shows) ─▶ toast "<why> · Retry"
 *   a snapshot arriving meanwhile ─▶ patch still applied over it
 * ```
 */
import { useMemo } from 'react';
import { create } from 'zustand';
import type { MirroredSubSpace } from '../gen/fleet';
import type {
  ConfirmView,
  FleetSnapshot,
  QuestionView,
  SpaceStatus,
  SpaceView,
} from '../fleet/types';
import { canStop, errorText } from '../ui/logic';
import { useFleetState } from './fleet';
import { showToast } from './toast';

/** A settled patch is dropped after this when no snapshot reflects it. */
export const SETTLE_MS = 8_000;
/** A pending patch is dropped after this, whatever the call does. */
export const PENDING_MAX_MS = 60_000;

export interface Patch {
  /** Spaces (and sub-spaces) left out of the lists. */
  hideSpaces?: string[];
  /** Spaces put back (Undo), until the snapshot lists them. */
  showSpaces?: SpaceView[];
  hideQuestions?: string[];
  hideConfirms?: string[];
  /** Status shown for a space. */
  status?: Record<string, SpaceStatus>;
}

export interface Entry {
  key: string;
  patch: Patch;
  state: 'pending' | 'settled';
  /** When it was applied, or settled. */
  at: number;
}

export interface OptimisticState {
  entries: Record<string, Entry>;
}

export const useOptimistic = create<OptimisticState>(() => ({ entries: {} }));

const put = (e: Entry) =>
  useOptimistic.setState((s) => ({ entries: { ...s.entries, [e.key]: e } }));
const drop = (key: string, only?: Entry) =>
  useOptimistic.setState((s) => {
    const cur = s.entries[key];
    if (!cur || (only && cur !== only)) return s;
    const { [key]: _gone, ...rest } = s.entries;
    return { entries: rest };
  });

/** Drops `e` after `ms` if it is still the key's patch. */
function expireLater(e: Entry, ms: number): void {
  const t = setTimeout(() => drop(e.key, e), ms);
  (t as { unref?: () => void }).unref?.();
}

/** Forgets every patch (sign-out, tests). */
export function resetOptimistic(): void {
  useOptimistic.setState({ entries: {} });
}

/** Whether `key` has a call in flight. */
export const isPending = (key: string): boolean =>
  useOptimistic.getState().entries[key]?.state === 'pending';

/** Whether the snapshot already says what `patch` says. */
export function reflects(snap: FleetSnapshot, p: Patch): boolean {
  const spaces = new Map(snap.spaces.map((s) => [s.space, s]));
  const subs = new Set<string>();
  for (const m of Object.values(snap.mirrors))
    for (const [id, s] of Object.entries(m.subSpaces))
      if (s.status !== 'archived') subs.add(id);
  if (p.hideSpaces?.some((id) => spaces.has(id) || subs.has(id))) return false;
  if (p.showSpaces?.some((s) => !spaces.has(s.space))) return false;
  if (p.hideQuestions?.some((id) => snap.questions.some((q) => q.askId === id)))
    return false;
  if (
    p.hideConfirms?.some((id) => snap.confirms.some((c) => c.confirmId === id))
  )
    return false;
  for (const [id, st] of Object.entries(p.status ?? {})) {
    const s = spaces.get(id);
    // A stop is done once the space no longer runs, whatever it settles on.
    if (s && (st === 'stopped' ? canStop(s.status) : s.status !== st))
      return false;
  }
  return true;
}

/** Entries still in force at `now`, reconciled against `snap`. */
export function live(
  entries: Record<string, Entry>,
  snap: FleetSnapshot,
  now?: number,
): Entry[] {
  // Without `now` (a render) expiry is the store's timer (`expireLater`).
  return Object.values(entries).filter((e) =>
    e.state === 'pending'
      ? now === undefined || now - e.at < PENDING_MAX_MS
      : (now === undefined || now - e.at < SETTLE_MS) &&
        !reflects(snap, e.patch),
  );
}

/** Drops settled patches the snapshot reflects, and expired ones. */
export function reconcile(snap: FleetSnapshot, now = Date.now()): void {
  const { entries } = useOptimistic.getState();
  const keep = new Set(live(entries, snap, now).map((e) => e.key));
  for (const k of Object.keys(entries)) if (!keep.has(k)) drop(k);
}

const hidden = (list: Entry[], f: (p: Patch) => string[] | undefined) =>
  new Set(list.flatMap((e) => f(e.patch) ?? []));

/** The snapshot's spaces with the patches over them. */
export function overlaySpaces(spaces: SpaceView[], list: Entry[]): SpaceView[] {
  if (list.length === 0) return spaces;
  const gone = hidden(list, (p) => p.hideSpaces);
  const status = Object.assign({}, ...list.map((e) => e.patch.status));
  const have = new Set(spaces.map((s) => s.space));
  const back = list
    .flatMap((e) => e.patch.showSpaces ?? [])
    .filter((s) => !have.has(s.space) && !gone.has(s.space))
    .map((s) => ({ ...s, archived: undefined }));
  const out = [...spaces, ...back]
    .filter((s) => !gone.has(s.space))
    .map((s) => (status[s.space] ? { ...s, status: status[s.space] } : s));
  return out;
}

export function overlayQuestions(
  qs: QuestionView[],
  list: Entry[],
): QuestionView[] {
  const gone = hidden(list, (p) => p.hideQuestions);
  return gone.size ? qs.filter((q) => !gone.has(q.askId)) : qs;
}

export function overlayConfirms(
  cs: ConfirmView[],
  list: Entry[],
): ConfirmView[] {
  const gone = hidden(list, (p) => p.hideConfirms);
  return gone.size ? cs.filter((c) => !gone.has(c.confirmId)) : cs;
}

/** A space's mirrored sub-spaces without the ones a patch hides. */
export function overlaySubs(
  subs: Record<string, MirroredSubSpace> | undefined,
  list: Entry[],
): Record<string, MirroredSubSpace> | undefined {
  if (!subs) return subs;
  const gone = hidden(list, (p) => p.hideSpaces);
  if (gone.size === 0) return subs;
  return Object.fromEntries(
    Object.entries(subs).filter(([id]) => !gone.has(id)),
  );
}

/** Patches in force for the current snapshot (a stable list per change). */
export function useLive(): Entry[] {
  const entries = useOptimistic((s) => s.entries);
  const snap = useFleetState();
  return useMemo(
    () => live(entries, snap),
    // `snap` changes with every incoming snapshot: that is the reconcile.
    [entries, snap],
  );
}

export function useVisibleSpaces(): SpaceView[] {
  const spaces = useFleetState((s) => s.spaces);
  const list = useLive();
  return useMemo(() => overlaySpaces(spaces, list), [spaces, list]);
}

export function useVisibleQuestions(): QuestionView[] {
  const qs = useFleetState((s) => s.questions);
  const list = useLive();
  return useMemo(() => overlayQuestions(qs, list), [qs, list]);
}

export function useVisibleConfirms(): ConfirmView[] {
  const cs = useFleetState((s) => s.confirms);
  const list = useLive();
  return useMemo(() => overlayConfirms(cs, list), [cs, list]);
}

export function useVisibleSubs(
  space: string,
): Record<string, MirroredSubSpace> | undefined {
  const subs = useFleetState((s) => s.mirrors[space]?.subSpaces);
  const list = useLive();
  return useMemo(() => overlaySubs(subs, list), [subs, list]);
}

export interface RunOptions<T> {
  /** One in-flight action per key (e.g. `space:rs_1`); a second is ignored. */
  key: string;
  patch: Patch;
  /** The backend call; runs in the background. */
  call: () => Promise<T>;
  /** The toast text of a failure (default: the error's text). */
  failText?: (e: unknown) => string;
  /** The call went through. */
  onOk?: (value: T) => void;
  /** The call failed, after the rollback. */
  onFail?: (e: unknown) => void;
  /** Where the failure toast goes (default: the app's toast). */
  toast?: typeof showToast;
  /** Retry's own run; default: this same action once more. */
  retry?: () => void;
}

/**
 * Applies `patch` now, calls in the background, rolls back on failure with
 * a toast whose Retry runs the action again. Resolves with how it ended;
 * callers needn't await it. `ignored`: the key was already pending.
 */
export function runOptimistic<T>(
  o: RunOptions<T>,
): Promise<'ok' | 'failed' | 'ignored'> {
  if (isPending(o.key)) return Promise.resolve('ignored');
  const entry: Entry = {
    key: o.key,
    patch: o.patch,
    state: 'pending',
    at: Date.now(),
  };
  put(entry);
  expireLater(entry, PENDING_MAX_MS);
  return o.call().then(
    (value) => {
      // Superseded meanwhile (an Undo took the key): leave that one be.
      if (useOptimistic.getState().entries[o.key] === entry) {
        const settled: Entry = { ...entry, state: 'settled', at: Date.now() };
        put(settled);
        expireLater(settled, SETTLE_MS);
      }
      o.onOk?.(value);
      return 'ok' as const;
    },
    (e: unknown) => {
      drop(o.key, entry);
      o.onFail?.(e);
      (o.toast ?? showToast)({
        text: (o.failText ?? errorText)(e),
        action: {
          label: 'Retry',
          onPress: () => (o.retry ? o.retry() : void runOptimistic(o)),
        },
      });
      return 'failed' as const;
    },
  );
}

/** Replaces a settled patch of `key` right away (Undo shows at once). */
export function supersede(key: string): void {
  if (!isPending(key)) drop(key);
}
