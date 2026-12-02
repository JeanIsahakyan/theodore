/**
 * Composer drafts (docs/fleet.md "Drafts"): what is typed in each space's
 * box, kept per space so leaving a space and coming back finds it there,
 * after a restart too, and on your other devices through the fleet hub
 * (end-to-end encrypted by the core).
 *
 * ```text
 * type ─▶ record {text, updatedMs, deviceId, synced: false}
 *          ├─ ≤ 300 ms ─▶ localStorage
 *          └─ 1 s after the last keystroke ─▶ fleet_draft_put ─▶ true: synced
 * send ─▶ cleared ─▶ fleet_draft_put{text: null} at once
 * fleet_draft ─▶ newer (updated_ms, device_id)? ─▶ box not focused: replaced
 *                                               └─ focused: "Newer draft from …"
 * fleet connected ─▶ every unsynced record put again
 * ```
 *
 * The New space box keeps its draft here too, under `NEW_SPACE`, never
 * synced. Files picked for a box stay on this device, in memory only.
 */
import { action, makeObservable, observable, observableRef } from 'mobx';
import type { FleetDraft, FleetDraftPut } from '../gen/contract';
import { STORAGE_NS } from './UiStore';

/** The New space box's draft key: on this device only. */
export const NEW_SPACE = 'new-space';
/** `localStorage` key of every draft. */
export const LS_DRAFTS = `${STORAGE_NS}theodore-drafts`;
/** A draft not written for this long is dropped. */
export const DRAFT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** A longer draft (UTF-8 bytes) stays on this device. */
export const MAX_SYNC_BYTES = 16 * 1024;
export const SAVE_MS = 300;
export const PUSH_MS = 1000;

export type DraftRecord = {
  text: string;
  /** Unix ms of the edit at its writer; with `deviceId`, the order. */
  updatedMs: number;
  /** The writer; empty for an edit made here before the fleet said this
   *  device's id. */
  deviceId: string;
  /** Put on the hub (or never to be: the New space box). */
  synced: boolean;
};

/** A newer draft from another device while you type in that box. */
export type DraftHint = { text: string; deviceName: string };

/** Last writer wins: `a` is newer than `b` (docs/fleet.md "Drafts"). */
export const draftNewer = (
  a: { updatedMs: number; deviceId: string },
  b: { updatedMs: number; deviceId: string },
): boolean =>
  a.updatedMs > b.updatedMs ||
  (a.updatedMs === b.updatedMs && a.deviceId > b.deviceId);

const bytes = (s: string): number => new TextEncoder().encode(s).length;

export type DraftDeps = {
  now: () => number;
  /** This device's fleet id; `''` while unknown. */
  deviceId: () => string;
  /** `fleet_draft_put`: `true` once it reached the hub. */
  put: (req: FleetDraftPut) => Promise<boolean>;
};

export class DraftStore {
  readonly records = observable.map<string, DraftRecord>({}, { deep: false });
  /** By space: a newer draft that came while its box had focus. */
  readonly hints = observable.map<string, DraftHint>({}, { deep: false });
  /** The space whose box has focus. */
  focused: string | null = null;
  /** Files in each box, by space: this device only, memory only. */
  private readonly files = new Map<string, unknown[]>();
  /** Newest stamp seen per space, applied or not. */
  private readonly seen = new Map<string, number>();
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly pushTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();

  constructor(private readonly deps: DraftDeps) {
    makeObservable<DraftStore, 'set'>(this, {
      focused: observableRef,
      set: action,
      edit: action,
      clear: action,
      receive: action,
      useHint: action,
      forget: action,
      setFocused: action,
      prune: action,
    });
    this.load();
  }

  text(space: string): string {
    return this.records.get(space)?.text ?? '';
  }

  hint(space: string): DraftHint | undefined {
    return this.hints.get(space);
  }

  /** What was typed: stamped past anything seen for the space, saved
   *  soon, put on the hub a second after the last keystroke. */
  edit(space: string, text: string): void {
    this.hints.delete(space);
    if (text === this.text(space)) return;
    this.set(space, text);
    if (space === NEW_SPACE) return;
    this.schedulePush(space);
  }

  /** Sent (or emptied on purpose): cleared here and on the hub at once. */
  clear(space: string): void {
    this.hints.delete(space);
    if (!this.records.has(space)) return;
    this.set(space, '');
    if (space === NEW_SPACE) return;
    this.cancelPush(space);
    void this.push(space);
  }

  /** A draft from the hub: kept only if newer than ours. */
  receive(d: FleetDraft): void {
    if (d.space === NEW_SPACE) return;
    const incoming = { updatedMs: d.updated_ms, deviceId: d.device_id };
    this.seen.set(d.space, Math.max(this.seen.get(d.space) ?? 0, d.updated_ms));
    const mine = this.records.get(d.space);
    if (mine && !draftNewer(incoming, mine)) return;
    const text = d.text ?? '';
    if (
      this.focused === d.space &&
      mine &&
      mine.text !== text &&
      mine.text !== ''
    ) {
      // Never pulled from under your fingers.
      this.hints.set(d.space, { text, deviceName: d.device_name });
      return;
    }
    this.hints.delete(d.space);
    this.cancelPush(d.space);
    this.records.set(d.space, { text, ...incoming, synced: true });
    this.scheduleSave();
  }

  /** "Use" on the hint: its text replaces the box's. */
  useHint(space: string): void {
    const h = this.hints.get(space);
    if (!h) return;
    this.edit(space, h.text);
  }

  setFocused(space: string | null): void {
    this.focused = space;
  }

  /** The space was archived: its draft and files go. */
  forget(space: string): void {
    this.cancelPush(space);
    this.records.delete(space);
    this.hints.delete(space);
    this.files.delete(space);
    this.scheduleSave();
  }

  /** Files kept for a box (`useAttachments`). */
  keptFiles<T>(space: string): T[] {
    return (this.files.get(space) as T[] | undefined) ?? [];
  }

  keepFiles<T>(space: string, items: T[]): void {
    if (items.length) this.files.set(space, items);
    else this.files.delete(space);
  }

  /** Every draft not on the hub yet goes again (the fleet connected). */
  retryUnsynced(): void {
    for (const [space, r] of this.records) {
      if (!r.synced && space !== NEW_SPACE) void this.push(space);
    }
  }

  /** Drops drafts older than `DRAFT_TTL_MS`. */
  prune(): void {
    const before = this.deps.now() - DRAFT_TTL_MS;
    let gone = false;
    for (const [space, r] of [...this.records]) {
      if (r.updatedMs < before) {
        this.records.delete(space);
        gone = true;
      }
    }
    if (gone) this.scheduleSave();
  }

  /** Writes what's pending now (tests, unload). */
  flush(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    this.save();
  }

  dispose(): void {
    this.flush();
    for (const t of this.pushTimers.values()) clearTimeout(t);
    this.pushTimers.clear();
  }

  private set(space: string, text: string): void {
    const prev = this.records.get(space);
    const newest = Math.max(prev?.updatedMs ?? 0, this.seen.get(space) ?? 0);
    const updatedMs = Math.max(this.deps.now(), newest + 1);
    this.seen.set(space, updatedMs);
    this.records.set(space, {
      text,
      updatedMs,
      deviceId: this.deps.deviceId(),
      synced: space === NEW_SPACE,
    });
    this.scheduleSave();
  }

  private schedulePush(space: string): void {
    this.cancelPush(space);
    this.pushTimers.set(
      space,
      setTimeout(() => {
        this.pushTimers.delete(space);
        void this.push(space);
      }, PUSH_MS),
    );
  }

  private cancelPush(space: string): void {
    const t = this.pushTimers.get(space);
    if (t) clearTimeout(t);
    this.pushTimers.delete(space);
  }

  private async push(space: string): Promise<void> {
    const r = this.records.get(space);
    if (!r || r.synced) return;
    // Over 16 KB: stays here (unsynced, so it goes once it's shorter).
    if (bytes(r.text) > MAX_SYNC_BYTES) return;
    let sent = false;
    try {
      sent = await this.deps.put({
        space,
        text: r.text === '' ? null : r.text,
        updated_ms: r.updatedMs,
      });
    } catch {
      sent = false;
    }
    if (!sent) return;
    const now = this.records.get(space);
    // Still the record that went (not edited meanwhile).
    if (now && now.updatedMs === r.updatedMs && now.text === r.text) {
      this.markSynced(space, now);
    }
  }

  private markSynced(space: string, r: DraftRecord): void {
    action(() => {
      this.records.set(space, { ...r, synced: true });
      this.scheduleSave();
    })();
  }

  private scheduleSave(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.save();
    }, SAVE_MS);
  }

  private save(): void {
    try {
      localStorage.setItem(
        LS_DRAFTS,
        JSON.stringify(Object.fromEntries(this.records)),
      );
    } catch {
      // Storage full or gone: the drafts stay in memory.
    }
  }

  private load(): void {
    let raw: unknown = null;
    try {
      raw = JSON.parse(localStorage.getItem(LS_DRAFTS) ?? 'null');
    } catch {
      raw = null;
    }
    if (!raw || typeof raw !== 'object') return;
    const before = this.deps.now() - DRAFT_TTL_MS;
    for (const [space, v] of Object.entries(raw as Record<string, unknown>)) {
      const r = v as Partial<DraftRecord> | null;
      if (
        !r ||
        typeof r.text !== 'string' ||
        typeof r.updatedMs !== 'number' ||
        r.updatedMs < before
      ) {
        continue;
      }
      this.records.set(space, {
        text: r.text,
        updatedMs: r.updatedMs,
        deviceId: typeof r.deviceId === 'string' ? r.deviceId : '',
        synced: r.synced === true,
      });
      this.seen.set(space, r.updatedMs);
    }
  }
}
