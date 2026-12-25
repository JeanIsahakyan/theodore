import { beforeEach, describe, expect, it } from 'vitest';
import { setTransport } from './core/transport';
import { FakeTransport } from './test/fakeTransport';
import { modelAccessors } from './sync';
import { SyncClient } from './sync/SyncClient';
import { IslandStore, type NotifyInput } from './stores/IslandStore';
import { EphemeralStore } from './stores/EphemeralStore';
import type { RootStore } from './stores/RootStore';
import {
  assignTask,
  loadAppInfo,
  loadViewer,
  markDone,
  snoozePrs,
  updateNotes,
  unsnooze,
} from './actions';

/** Just the two members every action under test touches — `models` reads
 *  straight through `sync.pool`, so it is wired up the same way `RootStore`
 *  wires it, not re-implemented. */
function fakeStore(): RootStore {
  const sync = new SyncClient();
  const island = new IslandStore();
  const ephemeral = new EphemeralStore(island);
  const models = modelAccessors(sync.pool);
  const notify = (n: NotifyInput) => island.notify(n);
  return { sync, ephemeral, island, notify, models } as unknown as RootStore;
}

let transport: FakeTransport;

beforeEach(() => {
  transport = new FakeTransport();
  setTransport(transport);
  transport.onCall('transact', () => ({ status: 'ok', last_sync_id: 1 }));
});

describe('markDone', () => {
  it('marks every id done, pushes one undo step, and toasts an Undo action', () => {
    const store = fakeStore();
    markDone(store, ['pr-1', 'pr-2']);

    expect(store.models.inboxStates.get('pr-1')).toMatchObject({
      done: true,
      snooze: null,
    });
    expect(store.models.inboxStates.get('pr-2')).toMatchObject({
      done: true,
    });
    expect(store.sync.undo.canUndo).toBe(true);

    const toast = store.island.items.at(-1);
    expect(toast?.title).toBe('Marked 2 done');
    expect(toast?.action?.label).toBe('Undo');
  });

  it('undo reverses it through the undo queue, not a local rollback', async () => {
    const store = fakeStore();
    markDone(store, ['pr-1']);
    expect(store.models.inboxStates.get('pr-1')?.done).toBe(true);

    const toast = store.island.items.at(-1)!;
    toast.action!.onAction();
    await Promise.resolve();
    await Promise.resolve();

    // It did not exist before `markDone` created it — undo deletes it again.
    expect(store.models.inboxStates.get('pr-1')).toBeUndefined();
  });
});

describe('snoozePrs', () => {
  it('snoozes and offers Undo', () => {
    const store = fakeStore();
    snoozePrs(store, ['pr-1'], { kind: 'next_push' });

    expect(store.models.inboxStates.get('pr-1')).toMatchObject({
      done: false,
      snooze: { kind: 'next_push' },
    });
    expect(store.sync.undo.canUndo).toBe(true);
    expect(store.island.items.at(-1)?.title).toBe('Snoozed');
  });
});

describe('unsnooze', () => {
  it('clears the snooze and offers Undo', () => {
    const store = fakeStore();
    snoozePrs(store, ['pr-1'], { kind: 'next_push' });
    unsnooze(store, 'pr-1');

    expect(store.models.inboxStates.get('pr-1')?.snooze).toBeNull();
    expect(store.island.items.at(-1)?.title).toBe('Unsnoozed');
  });
});

describe('assignTask', () => {
  it('assigns and offers Undo', () => {
    const store = fakeStore();
    store.sync.pool.put('task', 't1', {
      id: 't1',
      assignee: { kind: 'human', id: 'nobody' },
      status: 'todo',
    });

    assignTask(store, 't1', { kind: 'agent', id: 'claude' });

    expect(store.models.tasks.get('t1')).toMatchObject({
      assignee: { kind: 'agent', id: 'claude' },
      status: 'progress',
    });
    expect(store.sync.undo.canUndo).toBe(true);
    expect(store.island.items.at(-1)?.title).toBe('Assigned to claude');
  });
});

describe('loadViewer', () => {
  // Signing in isn't required here: the gate is open.
  const open = (store: RootStore) => {
    store.ephemeral.setAccount({
      available: false,
      required: false,
      user: null,
      session_ended: false,
      accounts: [],
    } as never);
    return store;
  };

  it('keeps the last known login when the host is unreachable', async () => {
    localStorage.clear();
    const online = open(fakeStore());
    transport.queueResult('viewer', {
      login: 'sam',
      name: 'Sam',
      avatar_url: null,
    });
    await loadViewer(online);
    expect(online.ephemeral.viewer?.login).toBe('sam');

    const offline = open(fakeStore());
    transport.queueResult('viewer', new Error('network'));
    await loadViewer(offline);
    expect(offline.ephemeral.viewer?.login).toBe('sam');
  });

  it('stays signed out when nothing was ever known', async () => {
    localStorage.clear();
    const store = open(fakeStore());
    transport.queueResult('viewer', new Error('network'));
    await loadViewer(store);
    expect(store.ephemeral.viewer).toBeNull();
  });
});

describe('announcing an update', () => {
  const info = (version: string, build_env = 'production') => ({
    version,
    channel: 'stable',
    update: null,
    commit: 'abc',
    build_env,
    built_at: 0,
  });

  it('links the release notes only on the first launch of a new version', () => {
    expect(updateNotes(null, info('0.1.3'))).toBeNull();
    expect(updateNotes('0.1.3', info('0.1.3'))).toBeNull();
    expect(updateNotes('0.1.2', info('0.1.3'))).toBe(
      'https://github.com/JeanIsahakyan/theodore/releases/tag/v0.1.3',
    );
    expect(updateNotes('0.1.2', info('0.1.3-staging.4', 'staging'))).toBe(
      'https://github.com/JeanIsahakyan/theodore/releases/tag/channel-staging',
    );
    expect(updateNotes('0.1.2', info('0.1.3', 'dev'))).toBeNull();
  });

  it('toasts once after an update, then stays quiet', async () => {
    localStorage.clear();
    const first = fakeStore();
    transport.queueResult('app_info', info('0.1.2'));
    await loadAppInfo(first);
    expect(first.island.items).toHaveLength(0);

    const updated = fakeStore();
    transport.queueResult('app_info', info('0.1.3'));
    await loadAppInfo(updated);
    expect(updated.island.items.map((t) => t.title)).toEqual([
      'Updated to 0.1.3',
    ]);
    expect(updated.island.items[0]?.action?.label).toBe("What's new");

    const again = fakeStore();
    transport.queueResult('app_info', info('0.1.3'));
    await loadAppInfo(again);
    expect(again.island.items).toHaveLength(0);
  });
});
