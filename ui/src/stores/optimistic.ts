/**
 * Optimistic actions: change the UI now, call the core in the background,
 * undo the change if the call fails (docs/spaces.md "Optimistic actions").
 *
 * ```text
 * run({key, patches, call})
 *   │ a pending run touches the same row ─▶ ignored (no double action)
 *   ▼
 * apply   rows get the patch now (pool.put); the row as the core last
 *   │     sent it is kept aside as `server`
 *   ▼
 * call ──ok──▶ settling: sync frames that still carry the old row are
 *   │          shaped by the patch until one matches it (or SETTLE_MS)
 *   └─fail─▶ rollback: `server` (minus other pending patches) goes back,
 *            error toast with Retry
 * ```
 */
import { makeAutoObservable, runInAction } from 'mobx';
import type { ObjectPool } from '../sync/ObjectPool';
import type { ModelName } from '../sync/types';
import type { NotifyInput } from './IslandStore';

/** How long after a successful call a row keeps its patch while sync frames
 *  still show the old one. */
export const SETTLE_MS = 4000;

export interface Patch {
  model: ModelName;
  id: string;
  patch: Record<string, unknown>;
}

export interface OptimisticRun<T = unknown> {
  /** One action on one thing, e.g. `archive:<space>`. */
  key: string;
  /** Row fields to flip now. */
  patches?: Patch[];
  /** Anything else to flip now (a local flag); returns how to undo it. */
  apply?: () => () => void;
  /** The core call. It should not toast on its own: a failure toasts here. */
  call: () => Promise<T>;
  /** What the error toast says first; the failure's message follows. */
  failure?: string;
  /** Runs once the call succeeded. */
  onDone?: (result: T) => void;
}

interface Entry {
  key: string;
  patches: Patch[];
  state: 'pending' | 'settling';
  timer?: ReturnType<typeof setTimeout>;
}

const at = (model: string, id: string) => `${model}:${id}`;

const matches = (row: unknown, patch: Record<string, unknown>) =>
  Object.entries(patch).every(
    ([k, v]) => (row as Record<string, unknown> | undefined)?.[k] === v,
  );

export class OptimisticStore {
  private readonly entries = new Map<string, Entry>();
  /** The rows under a patch, as the core last sent them. */
  private readonly server = new Map<string, unknown>();
  /** Keys with a call in flight: what the UI disables. */
  pending = new Set<string>();
  private shaping = false;

  constructor(
    private readonly pool: ObjectPool,
    private readonly notify: (n: NotifyInput) => void,
  ) {
    makeAutoObservable<OptimisticStore, 'entries' | 'server' | 'shaping'>(
      this,
      { entries: false, server: false, shaping: false },
      { autoBind: true },
    );
    pool.shape = (model, id, row) => this.shapeRow(model, id, row);
  }

  /** A call for `key`, or for a row it patches, is in flight. */
  isPending(key: string): boolean {
    return this.pending.has(key);
  }

  /** A row some action is changing right now: its own buttons wait. */
  isBusy(model: ModelName, id: string): boolean {
    const k = at(model, id);
    for (const e of this.entries.values())
      if (
        e.state === 'pending' &&
        e.patches.some((p) => at(p.model, p.id) === k)
      )
        return true;
    return false;
  }

  /** Runs one action; `false` when it was ignored as a double. */
  async run<T>(r: OptimisticRun<T>): Promise<boolean> {
    const patches = r.patches ?? [];
    if (this.pending.has(r.key)) return false;
    if (patches.some((p) => this.isBusy(p.model, p.id))) return false;
    const entry: Entry = { key: r.key, patches, state: 'pending' };
    this.entries.set(r.key, entry);
    this.pending.add(r.key);
    for (const p of patches) this.writeThrough(p.model, p.id);
    const undo = r.apply?.();
    try {
      const result = await r.call();
      runInAction(() => this.pending.delete(r.key));
      this.settle(entry);
      r.onDone?.(result);
      return true;
    } catch (e) {
      runInAction(() => this.pending.delete(r.key));
      this.drop(entry);
      undo?.();
      const msg = e instanceof Error ? e.message : String(e);
      this.notify({
        kind: 'error',
        title: r.failure ?? msg,
        detail: r.failure ? msg : undefined,
        action: { label: 'Retry', onAction: () => void this.run(r) },
      });
      return true;
    }
  }

  /** Puts the row with every live patch on it; remembers the row under it. */
  private writeThrough(model: ModelName, id: string): void {
    const base = this.pool.get(model, id);
    if (!base) return;
    const k = at(model, id);
    if (!this.server.has(k)) this.server.set(k, base);
    this.put(model, id, this.server.get(k));
  }

  private put(model: ModelName, id: string, row: unknown): void {
    this.shaping = true;
    try {
      this.pool.put(
        model,
        id,
        this.shapeRow(model, id, row, true),
        this.pool.isArchived(model, id),
      );
    } finally {
      this.shaping = false;
    }
  }

  private patchesFor(model: ModelName, id: string): Patch[] {
    const out: Patch[] = [];
    for (const e of this.entries.values())
      for (const p of e.patches)
        if (p.model === model && p.id === id) out.push(p);
    return out;
  }

  /** Called by the pool for every row put: a core row under a patch keeps
   *  the patch, and a core row that already carries it ends the patch. */
  private shapeRow(model: ModelName, id: string, row: unknown, mine = false) {
    const live = this.patchesFor(model, id);
    if (live.length === 0) return row;
    const k = at(model, id);
    if (!mine && !this.shaping) {
      this.server.set(k, row);
      // Settled patches the core caught up with are done.
      for (const e of this.entries.values())
        if (
          e.state === 'settling' &&
          e.patches.every(
            (p) => p.model !== model || p.id !== id || matches(row, p.patch),
          )
        )
          this.settledCheck(e);
    }
    const left = this.patchesFor(model, id);
    if (left.length === 0) return row;
    return Object.assign({}, row, ...left.map((p) => p.patch));
  }

  private settledCheck(e: Entry): void {
    const done = e.patches.every((p) =>
      matches(this.server.get(at(p.model, p.id)), p.patch),
    );
    if (done) this.drop(e);
  }

  private settle(e: Entry): void {
    e.state = 'settling';
    // The core may have answered before the frame that carries the change.
    if (
      e.patches.every((p) =>
        matches(this.server.get(at(p.model, p.id)), p.patch),
      )
    )
      return this.drop(e);
    e.timer = setTimeout(() => this.drop(e), SETTLE_MS);
  }

  /** Ends an entry; rows no other patch holds get the core's row back. */
  private drop(e: Entry): void {
    if (this.entries.get(e.key) !== e) return;
    if (e.timer) clearTimeout(e.timer);
    this.entries.delete(e.key);
    for (const p of e.patches) {
      const k = at(p.model, p.id);
      const server = this.server.get(k);
      if (server === undefined) continue;
      if (this.patchesFor(p.model, p.id).length === 0) this.server.delete(k);
      if (this.pool.get(p.model, p.id)) this.put(p.model, p.id, server);
    }
  }
}
