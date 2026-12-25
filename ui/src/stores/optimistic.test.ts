import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ObjectPool } from '../sync/ObjectPool';
import type { NotifyInput } from './IslandStore';
import { OptimisticStore, SETTLE_MS } from './optimistic';

const space = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  status: 'idle',
  pinned: false,
  ...over,
});

function deferred<T = null>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}

const archived = (id: string) => ({
  model: 'space' as const,
  id,
  patch: { status: 'archived' },
});

describe('OptimisticStore', () => {
  let pool: ObjectPool;
  let notes: NotifyInput[];
  let opt: OptimisticStore;
  const status = (id: string) =>
    (pool.get('space', id) as { status: string } | undefined)?.status;

  beforeEach(() => {
    vi.useFakeTimers();
    pool = new ObjectPool();
    notes = [];
    opt = new OptimisticStore(pool, (n) => notes.push(n));
    pool.put('space', 'a', space('a'));
    pool.put('space', 'b', space('b'));
  });
  afterEach(() => vi.useRealTimers());

  it('flips the row before the call resolves', async () => {
    const d = deferred();
    const run = opt.run({
      key: 'archive:a',
      patches: [archived('a'), archived('b')],
      call: () => d.promise,
    });
    expect(status('a')).toBe('archived');
    expect(status('b')).toBe('archived');
    expect(opt.isPending('archive:a')).toBe(true);
    d.resolve(null);
    await run;
    expect(opt.isPending('archive:a')).toBe(false);
    expect(notes).toEqual([]);
  });

  it('rolls back and offers Retry when the call fails', async () => {
    const calls = [deferred(), deferred()];
    let n = 0;
    const r = {
      key: 'archive:a',
      patches: [archived('a')],
      call: () => calls[n++]!.promise,
      failure: 'Couldn’t archive the space',
    };
    const run = opt.run(r);
    calls[0]!.reject(new Error('busy'));
    await run;
    expect(status('a')).toBe('idle');
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({
      kind: 'error',
      title: 'Couldn’t archive the space',
      detail: 'busy',
      action: { label: 'Retry' },
    });
    // Retry runs the same action again, flipping the row once more.
    notes[0]!.action!.onAction();
    expect(status('a')).toBe('archived');
    calls[1]!.resolve(null);
    await vi.advanceTimersByTimeAsync(0);
    expect(opt.isPending('archive:a')).toBe(false);
  });

  it('ignores a double action while pending, and any other on the row', async () => {
    const d = deferred();
    const call = vi.fn(() => d.promise);
    void opt.run({ key: 'archive:a', patches: [archived('a')], call });
    expect(
      await opt.run({ key: 'archive:a', patches: [archived('a')], call }),
    ).toBe(false);
    expect(
      await opt.run({
        key: 'pin:a',
        patches: [{ model: 'space', id: 'a', patch: { pinned: true } }],
        call,
      }),
    ).toBe(false);
    expect(call).toHaveBeenCalledTimes(1);
    expect(opt.isBusy('space', 'a')).toBe(true);
    expect(opt.isBusy('space', 'b')).toBe(false);
  });

  it('keeps the patch over a sync frame that arrives meanwhile', async () => {
    const d = deferred();
    const run = opt.run({
      key: 'pin:a',
      patches: [{ model: 'space', id: 'a', patch: { pinned: true } }],
      call: () => d.promise,
    });
    // A frame still carrying the old row, with a new field from the core.
    pool.put('space', 'a', space('a', { turns: 3 }));
    expect(pool.get('space', 'a')).toMatchObject({ pinned: true, turns: 3 });
    d.resolve(null);
    await run;
    // Answered, but the frame with the change hasn't come yet: no flicker.
    pool.put('space', 'a', space('a', { turns: 4 }));
    expect(pool.get('space', 'a')).toMatchObject({ pinned: true, turns: 4 });
    // The core's row catches up: the patch ends, the core's row stands.
    pool.put('space', 'a', space('a', { pinned: true, turns: 5 }));
    expect(pool.get('space', 'a')).toMatchObject({ pinned: true, turns: 5 });
    pool.put('space', 'a', space('a', { pinned: false, turns: 6 }));
    expect(pool.get('space', 'a')).toMatchObject({ pinned: false });
  });

  it('lets the core win once the settle window ends', async () => {
    const run = opt.run({
      key: 'pin:a',
      patches: [{ model: 'space', id: 'a', patch: { pinned: true } }],
      call: async () => null,
    });
    await run;
    expect(pool.get('space', 'a')).toMatchObject({ pinned: true });
    await vi.advanceTimersByTimeAsync(SETTLE_MS + 1);
    // The core never confirmed: its row is what shows.
    expect(pool.get('space', 'a')).toMatchObject({ pinned: false });
  });

  it('rolls back to the row the core sent meanwhile', async () => {
    const d = deferred();
    const run = opt.run({
      key: 'archive:a',
      patches: [archived('a')],
      call: () => d.promise,
    });
    pool.put('space', 'a', space('a', { status: 'running', turns: 9 }));
    expect(status('a')).toBe('archived');
    d.reject(new Error('turn running'));
    await run;
    expect(pool.get('space', 'a')).toMatchObject({
      status: 'running',
      turns: 9,
    });
  });

  it('undoes custom changes on failure', async () => {
    let flag = false;
    const run = opt.run({
      key: 'stop:a',
      apply: () => {
        flag = true;
        return () => {
          flag = false;
        };
      },
      call: () => Promise.reject(new Error('no')),
    });
    expect(flag).toBe(true);
    await run;
    expect(flag).toBe(false);
  });
});
