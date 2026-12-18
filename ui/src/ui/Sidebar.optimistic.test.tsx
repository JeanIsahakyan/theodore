/** Archive from the sidebar is optimistic: the row (and its sub-spaces) go
 *  before the core answers, and come back with a Retry toast if it refuses. */
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Space } from '../gen/contract';
import { setTransport } from '../core/transport';
import { RootStore } from '../stores/RootStore';
import { RootStoreProvider } from '../stores/context';
import { FakeTransport } from '../test/fakeTransport';
import { mount, settle, type Mounted } from '../test/dom';
import { Sidebar } from './Sidebar';
import { archiveSpaceNow } from './space/optimisticActions';

const space = (over: Partial<Space> & { id: string }): Space => ({
  project: 'local:app',
  name: over.id,
  goal: '',
  branch: `theo/${over.id}`,
  base: 'main',
  base_sha: 'b',
  head_sha: 'h',
  worktree: `/tmp/${over.id}`,
  status: 'idle',
  agent: 'claude',
  model: null,
  mode: 'edit',
  review_pr: null,
  pr: null,
  turns: 0,
  run: null,
  error: null,
  created_at: 0,
  updated_at: 0,
  ...over,
});

describe('optimistic sidebar archive', () => {
  let transport: FakeTransport;
  let store: RootStore;
  let view: Mounted;
  let answer: { ok: () => void; fail: (e: unknown) => void };

  beforeEach(async () => {
    localStorage.clear();
    transport = new FakeTransport();
    transport.onCall(
      'archive_space',
      () =>
        new Promise((resolve, reject) => {
          answer = { ok: () => resolve(null), fail: reject };
        }),
    );
    setTransport(transport);
    store = new RootStore();
    const put = (s: Space) => store.sync.pool.put('space', s.id, s);
    put(space({ id: 'a', updated_at: 3 }));
    put(space({ id: 'b', updated_at: 2 }));
    view = await mount(
      <RootStoreProvider store={store}>
        <Sidebar />
      </RootStoreProvider>,
    );
  });

  afterEach(() => view.unmount());

  const labels = () =>
    [...view.host.querySelectorAll<HTMLElement>('[role=option]')]
      .filter((r) => !r.hasAttribute('data-exiting'))
      .map((r) => r.textContent);
  const has = (t: string) => labels().some((l) => l?.includes(t));
  const press = async (label: string) => {
    const row = [
      ...view.host.querySelectorAll<HTMLElement>('[role=option]'),
    ].find((r) => r.textContent === label)!;
    const btn = row.querySelector<HTMLButtonElement>(
      'button[aria-label="Archive space"]',
    )!;
    await act(async () => btn.click());
  };

  it('hides the row before the core answers, and keeps it hidden on success', async () => {
    expect(labels()).toContain('a');
    await press('a');
    // The call is still open, the row is already gone.
    expect(transport.calls.some((c) => c.cmd === 'archive_space')).toBe(true);
    expect(labels()).not.toContain('a');
    expect(labels()).toContain('b');
    await act(async () => answer.ok());
    await settle();
    expect(labels()).not.toContain('a');
    expect(store.island.items).toHaveLength(0);
  });

  it('puts the row back with a Retry toast when the core refuses', async () => {
    await press('a');
    expect(labels()).not.toContain('a');
    await act(async () =>
      answer.fail({ code: 'busy', message: 'A turn is running' }),
    );
    await settle();
    expect(labels()).toContain('a');
    const toast = store.island.items.find((n) => n.kind === 'error');
    expect(toast?.action?.label).toBe('Retry');
    expect(toast?.detail).toBe('A turn is running');
    // Retry archives again, instantly.
    await act(async () => toast!.action!.onAction());
    expect(labels()).not.toContain('a');
  });

  it('hides the whole subtree at once', async () => {
    store.sync.pool.put(
      'space',
      'kid',
      space({ id: 'kid', parent: { space: 'a', depth: 1 } }),
    );
    store.sync.pool.put(
      'space',
      'grandkid',
      space({
        id: 'grandkid',
        parent: { space: 'kid', depth: 2 },
      }),
    );
    await settle();
    expect(has('kid')).toBe(true);
    // With sub-spaces the button asks first; the confirm runs this.
    await act(async () => {
      void archiveSpaceNow(store, store.models.spaces.get('a')!);
    });
    await settle();
    expect(labels()).not.toContain('a');
    expect(has('kid')).toBe(false);
    expect(has('grandkid')).toBe(false);
    expect(labels()).toContain('b');
    await act(async () => answer.fail({ code: 'busy', message: 'no' }));
    await settle();
    expect(has('kid') && has('grandkid')).toBe(true);
  });
});
