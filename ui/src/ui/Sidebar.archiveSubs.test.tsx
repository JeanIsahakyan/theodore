/** Archiving a space that has sub-spaces asks first and says how many go
 *  with it (docs/spaces.md §7 "Archive takes the sub-spaces along"). */
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Space } from '../gen/contract';
import { setTransport } from '../core/transport';
import { RootStore } from '../stores/RootStore';
import { RootStoreProvider } from '../stores/context';
import { FakeTransport } from '../test/fakeTransport';
import { mount, settle, type Mounted } from '../test/dom';
import { Modals } from './Modals';
import { Sidebar } from './Sidebar';

// jsdom has no `CSS.escape`; an open react-aria modal calls it.
(globalThis as { CSS?: { escape?: (s: string) => string } }).CSS ??= {};
globalThis.CSS.escape ??= (s: string) => s;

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

describe('archive with sub-spaces', () => {
  let transport: FakeTransport;
  let store: RootStore;
  let view: Mounted;

  const mountWith = async (spaces: Space[]) => {
    localStorage.clear();
    transport = new FakeTransport();
    transport.onCall('archive_space', () => null);
    setTransport(transport);
    store = new RootStore();
    for (const s of spaces) store.sync.pool.put('space', s.id, s);
    view = await mount(
      <RootStoreProvider store={store}>
        <Sidebar />
        <Modals />
      </RootStoreProvider>,
    );
  };
  const archiveBtns = () => [
    ...view.host.querySelectorAll<HTMLButtonElement>(
      'button[aria-label="Archive space"]',
    ),
  ];
  const calls = () => transport.calls.filter((c) => c.cmd === 'archive_space');
  const dialog = () => document.querySelector('[role=dialog]');
  const button = (text: string) =>
    [
      ...document.querySelectorAll<HTMLButtonElement>('[role=dialog] button'),
    ].find((b) => b.textContent === text)!;

  afterEach(() => view.unmount());

  describe('a space with a child and a grandchild', () => {
    beforeEach(async () => {
      await mountWith([
        space({ id: 'p', updated_at: 9 }),
        space({
          id: 'c',
          updated_at: 8,
          parent: { space: 'p', depth: 1 },
        }),
        space({
          id: 'g',
          updated_at: 7,
          parent: { space: 'c', depth: 2 },
        }),
        space({ id: 'solo', updated_at: 1 }),
      ]);
    });

    it('asks, counting the whole subtree, before archiving anything', async () => {
      await act(async () => archiveBtns()[0]!.click());
      await settle();
      expect(calls()).toEqual([]);
      expect(dialog()?.getAttribute('aria-label')).toBe(
        'Archive this space and its 2 sub-spaces?',
      );
    });

    it('archives only once confirmed; Cancel archives nothing', async () => {
      await act(async () => archiveBtns()[0]!.click());
      await settle();
      await act(async () => button('Cancel').click());
      await settle();
      expect(calls()).toEqual([]);
      expect(dialog()).toBeNull();
      await act(async () => archiveBtns()[0]!.click());
      await settle();
      await act(async () => button('Archive').click());
      await settle();
      expect(calls().map((c) => c.args)).toEqual([{ space: 'p' }]);
    });

    it('a space without sub-spaces archives at once, as before', async () => {
      const last = archiveBtns().at(-1)!;
      await act(async () => last.click());
      await settle();
      expect(calls().map((c) => c.args)).toEqual([{ space: 'solo' }]);
      expect(dialog()).toBeNull();
    });
  });

  it('says "1 sub-space" for one', async () => {
    await mountWith([
      space({ id: 'p', updated_at: 9 }),
      space({ id: 'c', updated_at: 8, parent: { space: 'p', depth: 1 } }),
    ]);
    await act(async () => archiveBtns()[0]!.click());
    await settle();
    expect(dialog()?.getAttribute('aria-label')).toBe(
      'Archive this space and its 1 sub-space?',
    );
  });
});
