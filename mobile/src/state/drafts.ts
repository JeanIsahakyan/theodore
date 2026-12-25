/**
 * The composers' drafts (zustand), per account and organization
 * (docs/mobile.md "Drafts"): what is typed in each space's composer, kept
 * when you switch spaces, across restarts, and synced through the fleet
 * client to your other devices. Rules: `src/fleet/drafts.ts`.
 *
 * ```text
 * records[key]   a followed space: its rs_ id; a computer's own space: its rs_ id when
 *                the computer names one, else <computer id>/<local id>; Home: HOME_DRAFT
 *                (kept here only, never synced)
 * pending[key]   a newer draft from another device while that composer is focused
 *
 * type ─▶ setDraftText ─▶ record (synced: false) ─▶ saved 300 ms later
 *                                               ─▶ the fleet client puts it 1 s later
 * send ─▶ clearDraft ─▶ emptied ─▶ the client puts the clearing at once
 * blur with a pending one ─▶ taken if still newer, else dropped
 * scope (account + org) changes ─▶ emptied ─▶ the scope's book read back
 * app to the background ─▶ saved now
 * ```
 */
import { create } from 'zustand';
import { createDataStorage } from '../fleet/data';
import { draftKeyOk } from '../fleet/draft';
import {
  EMPTY_BOOK,
  draftsStore,
  localClear,
  localEdit,
  mergeRemote,
  pruneDrafts,
  settlePending,
  unsyncedKeys,
  type DraftRecord,
  type DraftsStore,
  type PendingDraft,
  type RemoteDraft,
} from '../fleet/drafts';
import { useFleetState } from './fleet';

/** Home's new-space draft: kept on this device only (not a draft key). */
export const HOME_DRAFT = '#home';

export interface DraftsState {
  /** `<user>.<org>` the drafts belong to; `null`: none (signed out). */
  scope: string | null;
  /** The scope's book was read back (or there was none). */
  restored: boolean;
  records: Record<string, DraftRecord>;
  sinceMs: number;
  pending: Record<string, PendingDraft>;
  /** The key whose composer has the keyboard. */
  focused: string | null;
}

const initial: DraftsState = {
  scope: null,
  restored: false,
  records: {},
  sinceMs: 0,
  pending: {},
  focused: null,
};

export const useDrafts = create<DraftsState>(() => initial);

/** Nothing kept (tests). */
export function resetDrafts(): void {
  useDrafts.setState(initial, true);
}

/** The clock and this device's id (tests replace them). */
export const draftEnv = {
  now: (): number => Date.now(),
  me: (): string | null => useFleetState.getState().deviceId,
};

// ── the fleet client's side ────────────────────────────────────────────────

/** `key` changed here (`now`: put it at once); `null`: a scope was read back. */
type LocalListener = (key: string | null, now: boolean) => void;
const listeners = new Set<LocalListener>();
const emit = (key: string | null, now: boolean) => {
  if (key !== null && !draftKeyOk(key)) return;
  for (const l of listeners) l(key, now);
};

/** What the fleet client syncs through (src/fleet/client.ts). */
export interface DraftSync {
  scope(): string | null;
  sinceMs(): number;
  unsynced(): string[];
  get(key: string): DraftRecord | undefined;
  /** Put as `{updatedMs}` by `deviceId`: synced, if still that record. */
  synced(key: string, updatedMs: number, deviceId: string): void;
  /** A record from the cloud, verified and opened. */
  remote(key: string, d: RemoteDraft): void;
  /** A record taken from the cloud that this device can't read. */
  taken(updatedMs: number): void;
  onLocal(l: LocalListener): () => void;
}

export const appDraftSync: DraftSync = {
  scope: () => {
    const s = useDrafts.getState();
    return s.restored ? s.scope : null;
  },
  sinceMs: () => useDrafts.getState().sinceMs,
  unsynced: () => unsyncedKeys(useDrafts.getState().records),
  get: (key) => useDrafts.getState().records[key],
  synced(key, updatedMs, deviceId) {
    useDrafts.setState((s) => {
      const r = s.records[key];
      if (!r || r.updatedMs !== updatedMs || r.synced) return {};
      return {
        records: { ...s.records, [key]: { ...r, deviceId, synced: true } },
      };
    });
  },
  remote(key, d) {
    useDrafts.setState((s) => {
      const m = mergeRemote(
        s.records[key],
        s.pending[key],
        d,
        s.focused === key,
        draftEnv.me(),
      );
      const records = { ...s.records };
      if (m.record) records[key] = m.record;
      else delete records[key];
      const pending = { ...s.pending };
      if (m.pending) pending[key] = m.pending;
      else delete pending[key];
      return {
        records,
        pending,
        sinceMs: Math.max(s.sinceMs, d.updatedMs),
      };
    });
  },
  taken(updatedMs) {
    useDrafts.setState((s) =>
      updatedMs > s.sinceMs ? { sinceMs: updatedMs } : {},
    );
  },
  onLocal(l) {
    listeners.add(l);
    return () => listeners.delete(l);
  },
};

// ── the composers' side ────────────────────────────────────────────────────

/** The text of `key`'s draft (empty: none). */
export const selectDraftText =
  (key: string) =>
  (s: DraftsState): string =>
    s.records[key]?.text ?? '';

export const selectPendingDraft =
  (key: string) =>
  (s: DraftsState): PendingDraft | null =>
    s.pending[key] ?? null;

/** Typed into `key`'s composer. */
export function setDraftText(key: string, text: string): void {
  const before = useDrafts.getState().records;
  const records = localEdit(before, key, text, draftEnv.now(), draftEnv.me());
  if (records === before) return;
  useDrafts.setState({ records });
  emit(key, false);
}

/** Sent (or Stop and clear, or archived from here): emptied, the clearing put at once. */
export function clearDraft(key: string): void {
  const s = useDrafts.getState();
  const records = localClear(s.records, key, draftEnv.now(), draftEnv.me());
  const hadPending = key in s.pending;
  if (records === s.records && !hadPending) return;
  const pending = { ...s.pending };
  delete pending[key];
  useDrafts.setState({ records, pending });
  if (records !== s.records) emit(key, true);
}

/** `key`'s composer took the keyboard (`true`) or let it go. */
export function focusDraft(key: string, focused: boolean): void {
  const s = useDrafts.getState();
  if (focused) {
    if (s.focused !== key) useDrafts.setState({ focused: key });
    return;
  }
  if (s.focused !== key && !(key in s.pending)) return;
  settle(key, s.focused === key ? null : s.focused);
}

/** "Use" on the hint: the newer draft replaces the text. */
export function acceptPendingDraft(key: string): void {
  const s = useDrafts.getState();
  const p = s.pending[key];
  if (!p) return;
  const pending = { ...s.pending };
  delete pending[key];
  const taken = settlePending(s.records[key], p, draftEnv.me());
  if (taken && taken !== s.records[key]) {
    useDrafts.setState({ records: { ...s.records, [key]: taken }, pending });
    return;
  }
  // What is here is newer by now (typed after it came): Use is an edit.
  useDrafts.setState({ pending });
  setDraftText(key, p.text);
}

/** Lets go of `key`'s keyboard: its pending draft taken if still newer. */
function settle(key: string, focused: string | null): void {
  const s = useDrafts.getState();
  const p = s.pending[key];
  if (!p) {
    useDrafts.setState({ focused });
    return;
  }
  const pending = { ...s.pending };
  delete pending[key];
  const taken = settlePending(s.records[key], p, draftEnv.me());
  const records =
    taken && taken !== s.records[key]
      ? { ...s.records, [key]: taken }
      : s.records;
  useDrafts.setState({ focused, pending, records });
}

// ── kept across restarts ───────────────────────────────────────────────────

let defaultStore: DraftsStore | null = null;
/** The app's drafts storage (the platform's data storage). */
export function draftsStorage(): DraftsStore {
  defaultStore ??= draftsStore(createDataStorage());
  return defaultStore;
}

/**
 * Switches to `scope`'s drafts: empties what is shown, then reads its book
 * back. A draft typed while reading wins over the stored one when newer.
 */
export async function restoreDrafts(
  store: DraftsStore,
  scope: string | null,
): Promise<void> {
  if (useDrafts.getState().scope === scope) return;
  useDrafts.setState({
    ...initial,
    scope,
    restored: scope === null,
  });
  if (scope === null) return;
  const book = await store.load(scope).catch(() => EMPTY_BOOK);
  const now = useDrafts.getState();
  if (now.scope !== scope) return;
  const records = { ...book.records };
  for (const [k, r] of Object.entries(now.records)) {
    const was = records[k];
    if (!was || r.updatedMs >= was.updatedMs) records[k] = r;
  }
  useDrafts.setState({
    records: pruneDrafts(records, draftEnv.now()),
    sinceMs: Math.max(book.sinceMs, now.sinceMs),
    restored: true,
  });
  emit(null, false);
}

let flushNow: (() => void) | null = null;

/**
 * Writes the scope's drafts `delayMs` after they change; returns the
 * unsubscribe. `flushDrafts` writes at once (the app going to the background).
 */
export function persistDrafts(store: DraftsStore, delayMs = 300): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let dirty: string | null = null;
  const write = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    const scope = dirty;
    dirty = null;
    const s = useDrafts.getState();
    if (!scope || s.scope !== scope || !s.restored) return;
    void store
      .save(scope, { records: s.records, sinceMs: s.sinceMs })
      .catch((e: unknown) => console.warn('[drafts] not saved', e));
  };
  const off = useDrafts.subscribe((s, prev) => {
    if (!s.restored || !s.scope || s.scope !== prev.scope) return;
    if (s.records === prev.records && s.sinceMs === prev.sinceMs) return;
    dirty = s.scope;
    if (timer) clearTimeout(timer);
    timer = setTimeout(write, delayMs);
  });
  flushNow = write;
  return () => {
    if (timer) clearTimeout(timer);
    if (flushNow === write) flushNow = null;
    off();
  };
}

/** Saves what changed now (the app going to the background). */
export function flushDrafts(): void {
  flushNow?.();
}
