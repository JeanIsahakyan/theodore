/**
 * The composer drafts this device keeps (docs/mobile.md "Drafts",
 * docs/fleet.md "Drafts"): one record per draft key, per account and
 * organization, in the app's data storage; the rules that merge a draft
 * from another device into it. No React, no socket: `src/state/drafts.ts`
 * holds them for the screens, `src/fleet/client.ts` syncs them.
 *
 * ```text
 * <data storage>
 *   theodore.fleet.drafts.<user>.<org>   {v, sinceMs, drafts: {key: {text, updatedMs, deviceId, synced, seenMs}}}
 *
 * edit   ─▶ stamp = max(now, newest stamp seen for the key + 1), synced: false
 * remote ─▶ not newer (updated_ms, device_id) ─▶ ignored
 *           newer, composer not focused        ─▶ the text replaced, synced
 *           newer, focused, another text       ─▶ pending: "Newer draft from X · Use"
 *           newer, focused, same text          ─▶ its stamp taken, synced
 * load   ─▶ shape-checked; older than 30 days ─▶ dropped; at most 500, newest first
 * ```
 */
import type { DataStorage } from './data';
import { DRAFT_TTL_MS, draftKeyOk, draftNewer, localDraftKey } from './draft';

/** Records kept per account and organization, at most (newest first). */
export const DRAFTS_KEPT = 500;
/** A draft's text kept here, at most (characters): the composer's own cap. */
export const DRAFT_TEXT_KEPT = 20_000;

const VERSION = 1;

/** One space's draft as this device has it. */
export interface DraftRecord {
  text: string;
  /** The writer's stamp: with `deviceId`, the order (last writer wins). */
  updatedMs: number;
  /** The writer; `''`: this device, before it knew its fleet id. */
  deviceId: string;
  /** The cloud has it (put from here, or taken from there). */
  synced: boolean;
  /** The newest stamp seen for the key (a pending one included). */
  seenMs: number;
}

/** A newer draft from another device, held while its composer is focused. */
export interface PendingDraft {
  text: string;
  updatedMs: number;
  deviceId: string;
  /** The writer's name as pinned here. */
  from: string;
}

/** A remote record as opened: `text` `null` is a clearing. */
export interface RemoteDraft {
  text: string | null;
  updatedMs: number;
  deviceId: string;
  from: string;
}

export interface DraftBook {
  records: Record<string, DraftRecord>;
  /** The newest `updated_ms` taken from the cloud (`drafts_sync{since_ms}`). */
  sinceMs: number;
}

export const EMPTY_BOOK: DraftBook = { records: {}, sinceMs: 0 };

/** Who wrote `r`: its device id, else this device's. */
export const writerOf = (r: DraftRecord, me: string | null): string =>
  r.deviceId || me || '';

/** The stamp of a local edit: after anything seen for the key, whatever the clock. */
export const editStamp = (r: DraftRecord | undefined, now: number): number =>
  Math.max(now, (r ? Math.max(r.seenMs, r.updatedMs) : 0) + 1);

/** `records` after typing `text` under `key`; the same object when nothing changed. */
export function localEdit(
  records: Record<string, DraftRecord>,
  key: string,
  text: string,
  now: number,
  me: string | null,
): Record<string, DraftRecord> {
  const r = records[key];
  if ((r?.text ?? '') === text) return records;
  const stamp = editStamp(r, now);
  return {
    ...records,
    [key]: {
      text,
      updatedMs: stamp,
      deviceId: me ?? '',
      synced: false,
      seenMs: stamp,
    },
  };
}

/** Sent, or Stop and clear: emptied with a new stamp (a clearing to put). */
export function localClear(
  records: Record<string, DraftRecord>,
  key: string,
  now: number,
  me: string | null,
): Record<string, DraftRecord> {
  const r = records[key];
  if (!r) return records;
  if (r.text === '' && r.synced) return records;
  const stamp = editStamp(r, now);
  return {
    ...records,
    [key]: {
      text: '',
      updatedMs: stamp,
      deviceId: me ?? '',
      synced: false,
      seenMs: stamp,
    },
  };
}

export type MergeOutcome = 'applied' | 'pending' | 'ignored';

export interface Merged {
  outcome: MergeOutcome;
  record: DraftRecord | undefined;
  /** What is pending for the key now (`undefined`: nothing). */
  pending: PendingDraft | undefined;
}

/**
 * A remote record against what is here (last writer wins). `focused`: the
 * key's composer has the keyboard, so a different text waits as pending.
 */
export function mergeRemote(
  local: DraftRecord | undefined,
  pending: PendingDraft | undefined,
  remote: RemoteDraft,
  focused: boolean,
  me: string | null,
): Merged {
  const seenMs = Math.max(local?.seenMs ?? 0, remote.updatedMs);
  const newer =
    !local ||
    draftNewer(
      remote.updatedMs,
      remote.deviceId,
      local.updatedMs,
      writerOf(local, me),
    );
  if (!newer) {
    return {
      outcome: 'ignored',
      record: local && { ...local, seenMs },
      pending,
    };
  }
  const text = remote.text ?? '';
  const taken: DraftRecord = {
    text,
    updatedMs: remote.updatedMs,
    deviceId: remote.deviceId,
    synced: true,
    seenMs,
  };
  if (focused && text !== (local?.text ?? '')) {
    const keep =
      pending &&
      !draftNewer(
        remote.updatedMs,
        remote.deviceId,
        pending.updatedMs,
        pending.deviceId,
      );
    return {
      outcome: 'pending',
      record: local && { ...local, seenMs },
      pending: keep
        ? pending
        : {
            text,
            updatedMs: remote.updatedMs,
            deviceId: remote.deviceId,
            from: remote.from,
          },
    };
  }
  return { outcome: 'applied', record: taken, pending: undefined };
}

/**
 * The pending draft once its composer lets go of the keyboard (or Use):
 * taken when it is still newer than what is here, else dropped.
 */
export function settlePending(
  local: DraftRecord | undefined,
  p: PendingDraft,
  me: string | null,
): DraftRecord | undefined {
  const newer =
    !local ||
    draftNewer(p.updatedMs, p.deviceId, local.updatedMs, writerOf(local, me));
  if (!newer) return local;
  return {
    text: p.text,
    updatedMs: p.updatedMs,
    deviceId: p.deviceId,
    synced: true,
    seenMs: Math.max(local?.seenMs ?? 0, p.updatedMs),
  };
}

/** Without records older than the TTL; at most DRAFTS_KEPT, newest first. */
export function pruneDrafts(
  records: Record<string, DraftRecord>,
  now: number,
): Record<string, DraftRecord> {
  const live = Object.entries(records)
    .filter(([, r]) => now - r.updatedMs <= DRAFT_TTL_MS)
    .sort(([, a], [, b]) => b.updatedMs - a.updatedMs)
    .slice(0, DRAFTS_KEPT);
  if (live.length === Object.keys(records).length) return records;
  return Object.fromEntries(live);
}

/** Records the cloud should get: synced keys only, not on the cloud yet. */
export const unsyncedKeys = (records: Record<string, DraftRecord>): string[] =>
  Object.entries(records)
    .filter(([k, r]) => !r.synced && draftKeyOk(k))
    .map(([k]) => k);

// ── keys ────────────────────────────────────────────────────────────────────

/**
 * A followed space's draft key: its `rs_` id. Anything else (a start not
 * answered yet) is kept here only: a key starting with `#` is never synced.
 */
export const spaceDraftKey = (id: string): string =>
  id.startsWith('rs_') && draftKeyOk(id) ? id : `#space/${id}`;

/**
 * A space read on its computer (the sub-space screen): its `rs_` id when
 * the computer names one, else `<computer id>/<local id>`; kept here only
 * while the computer isn't known.
 */
export function computerDraftKey(
  hostDevice: string | null,
  local: string,
  fleetSpace: string | null,
): string {
  if (fleetSpace && fleetSpace.startsWith('rs_') && draftKeyOk(fleetSpace))
    return fleetSpace;
  if (hostDevice) {
    const k = localDraftKey(hostDevice, local);
    if (draftKeyOk(k)) return k;
  }
  return `#sub/${hostDevice ?? ''}/${local}`;
}

// ── storage ─────────────────────────────────────────────────────────────────

export const draftsKey = (scope: string): string =>
  `theodore.fleet.drafts.${scope}`;

const isObj = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
const ms = (v: unknown): number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : 0;

/** A stored book read back: shape-checked, pruned. */
export function parseDrafts(text: string | null, now: number): DraftBook {
  if (!text) return EMPTY_BOOK;
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return EMPTY_BOOK;
  }
  if (!isObj(v) || v.v !== VERSION || !isObj(v.drafts)) return EMPTY_BOOK;
  const records: Record<string, DraftRecord> = {};
  for (const [k, r] of Object.entries(v.drafts)) {
    if (!k || k.length > 300 || !isObj(r) || typeof r.text !== 'string')
      continue;
    const updatedMs = ms(r.updatedMs);
    if (!updatedMs) continue;
    records[k] = {
      text: r.text.slice(0, DRAFT_TEXT_KEPT),
      updatedMs,
      deviceId:
        typeof r.deviceId === 'string' && r.deviceId.length <= 64
          ? r.deviceId
          : '',
      synced: r.synced === true,
      seenMs: Math.max(updatedMs, ms(r.seenMs)),
    };
  }
  return { records: pruneDrafts(records, now), sinceMs: ms(v.sinceMs) };
}

export const draftsText = (book: DraftBook): string =>
  JSON.stringify({ v: VERSION, sinceMs: book.sinceMs, drafts: book.records });

export interface DraftsStore {
  load(scope: string): Promise<DraftBook>;
  save(scope: string, book: DraftBook): Promise<void>;
  /** Everything of `scope` (an account left this device). */
  clear(scope: string): Promise<void>;
}

export function draftsStore(
  storage: DataStorage,
  now: () => number = Date.now,
): DraftsStore {
  return {
    async load(scope) {
      return parseDrafts(
        await storage.get(draftsKey(scope)).catch(() => null),
        now(),
      );
    },
    save: (scope, book) =>
      storage.set(
        draftsKey(scope),
        draftsText({ ...book, records: pruneDrafts(book.records, now()) }),
      ),
    clear: (scope) => storage.remove(draftsKey(scope)),
  };
}
