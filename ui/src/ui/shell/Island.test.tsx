import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { click, mount, type Mounted } from '../../test/dom';
import { setTransport } from '../../core/transport';
import { RootStore } from '../../stores/RootStore';
import { RootStoreProvider } from '../../stores/context';
import { FakeTransport } from '../../test/fakeTransport';
import {
  AVOID_GAP,
  HOVER_CLOSE_MS,
  HOVER_OPEN_MS,
  Island,
  liftOver,
} from './Island';
import {
  RESTART_POLL_MS,
  pauseWarning,
  runningAgents,
  waitingText,
} from './islandUpdate';
import type { Space } from '../../gen/contract';

// Node's fs, typed here: the ui's tsconfig has no node types.
const fs = (await import('node' + ':fs')) as {
  readFileSync(path: string, encoding: 'utf8'): string;
};
const css = fs.readFileSync('src/styles.css', 'utf8');

const space = (over: Partial<Space>): Space => ({
  id: 's1',
  project: 'local:app',
  name: 's1',
  goal: '',
  branch: 'theo/s1',
  base: 'main',
  base_sha: 'b',
  head_sha: 'h',
  worktree: '/tmp/s1',
  status: 'running',
  agent: 'claude',
  model: null,
  mode: 'edit',
  review_pr: null,
  pr: null,
  turns: 1,
  run: 'space:s1:m1',
  error: null,
  created_at: 0,
  updated_at: 0,
  ...over,
});

let m: Mounted | null = null;
let transport: FakeTransport;
let store: RootStore;

beforeEach(() => {
  transport = new FakeTransport();
  setTransport(transport);
  // Busy: `install_update` answers without restarting.
  transport.onCall('install_update', () => null);
  store = new RootStore();
  store.ephemeral.setAppInfo({
    version: '0.1.6',
    commit: 'abc',
    build_env: 'production',
    built_at: 0,
    channel: 'stable',
    update: { version: '0.1.7', notes: '', downloaded: true },
  });
});

afterEach(() => {
  m?.unmount();
  m = null;
  vi.useRealTimers();
});

const button = (label: RegExp) =>
  [...m!.host.querySelectorAll('button')].find((b) =>
    label.test(b.textContent ?? ''),
  );
const installs = () =>
  transport.calls.filter((c) => c.cmd === 'install_update').length;

describe('the update item', () => {
  it('says why a busy app did not restart, and asks again until cancelled', async () => {
    m = await mount(
      <RootStoreProvider store={store}>
        <Island />
      </RootStoreProvider>,
    );
    expect(m.host.textContent).toContain('0.1.7');
    vi.useFakeTimers();
    await click(button(/restart to update/i));
    await act(async () => {
      await Promise.resolve();
    });
    expect(installs()).toBe(1);
    expect(m.host.textContent).toContain(
      'Restarts once pending GitHub actions finish',
    );
    await act(async () => {
      vi.advanceTimersByTime(RESTART_POLL_MS * 2);
    });
    expect(installs()).toBe(3);

    await click(button(/cancel/i));
    await act(async () => {
      vi.advanceTimersByTime(RESTART_POLL_MS * 2);
    });
    expect(installs()).toBe(3);
    expect(button(/restart to update/i)).toBeDefined();
  });

  it('warns how many agents will pause and resume, local ones only', async () => {
    store.sync.pool.put('space', 'a', space({ id: 'a' }));
    store.sync.pool.put('space', 'b', space({ id: 'b', status: 'idle' }));
    store.sync.pool.put(
      'space',
      'rs_1',
      space({
        id: 'rs_1',
        remote: {
          space: 'rs_1',
          host_device: 'd2',
          host_name: 'Studio Mac',
          project_name: 'api',
          started_here: true,
        },
      }),
    );
    m = await mount(
      <RootStoreProvider store={store}>
        <Island />
      </RootStoreProvider>,
    );
    expect(m.host.textContent).toContain(
      '1 agent will pause and resume after the update',
    );
    await click(button(/restart to update/i));
    await act(async () => {
      await Promise.resolve();
    });
    expect(m.host.textContent).toContain(
      'Pausing 1 agent… they resume after the update',
    );
  });

  it('counts and words the warning', () => {
    expect(
      runningAgents([space({ id: 'a' }), space({ id: 'b', status: 'idle' })]),
    ).toBe(1);
    expect(pauseWarning(0)).toBeNull();
    expect(pauseWarning(2)).toBe(
      '2 agents will pause and resume after the update',
    );
    expect(waitingText(0)).toBe('Restarts once pending GitHub actions finish');
    expect(waitingText(3)).toBe(
      'Pausing 3 agents… they resume after the update',
    );
  });
});

const setUpdate = (s: RootStore, on: boolean) =>
  s.ephemeral.setAppInfo({
    version: '0.1.6',
    commit: 'abc',
    build_env: 'production',
    built_at: 0,
    channel: 'stable',
    update: on ? { version: '0.1.7', notes: '', downloaded: true } : null,
  });

const pill = () => m!.host.querySelector('.island-summary');
const region = () => m!.host.querySelector('.island');

describe('the island', () => {
  const mountIsland = async () => {
    m = await mount(
      <RootStoreProvider store={store}>
        <Island />
      </RootStoreProvider>,
    );
  };

  it('shows nothing without notices', async () => {
    setUpdate(store, false);
    await mountIsland();
    expect(region()).toBeNull();
  });

  it('one notice is its own line, with its action inline', async () => {
    setUpdate(store, false);
    await mountIsland();
    const undo = vi.fn();
    await act(async () => {
      store.notify({
        kind: 'info',
        title: 'Marked 2 done',
        action: { label: 'Undo', onAction: undo },
      });
    });
    expect(pill()?.textContent).toContain('Marked 2 done');
    await click(button(/^undo$/i));
    expect(undo).toHaveBeenCalledOnce();
    expect(store.island.items).toHaveLength(0);
  });

  it('several group into one line; a click expands, Esc collapses', async () => {
    setUpdate(store, false);
    await mountIsland();
    await act(async () => {
      store.notify({ kind: 'done', space: 'a', title: 'A · changes ready' });
      store.notify({ kind: 'done', space: 'b', title: 'B · replied' });
      store.notify({
        kind: 'question',
        space: 'c',
        title: 'C needs an answer',
      });
    });
    expect(pill()?.textContent).toContain(
      '1 needs an answer · 2 spaces finished',
    );
    expect(region()?.hasAttribute('data-open')).toBe(false);
    await click(pill());
    expect(region()?.hasAttribute('data-open')).toBe(true);
    expect(pill()?.getAttribute('aria-expanded')).toBe('true');
    // The question first.
    const rows = [...m!.host.querySelectorAll('.island-row')];
    expect(rows.map((r) => r.getAttribute('data-kind'))).toEqual([
      'question',
      'done',
      'done',
    ]);
    await act(async () => {
      region()!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    expect(region()?.hasAttribute('data-open')).toBe(false);
  });

  it('× dismisses one item, Clear all every one', async () => {
    setUpdate(store, false);
    await mountIsland();
    await act(async () => {
      store.notify({ kind: 'error', title: 'boom' });
      store.notify({ kind: 'error', title: 'bang' });
      store.notify({ kind: 'error', title: 'crash' });
    });
    await click(pill());
    await click(m!.host.querySelector('[aria-label="Dismiss: bang"]'));
    expect(store.island.items.map((i) => i.title)).toEqual(['boom', 'crash']);
    await click(button(/clear all/i));
    expect(store.island.items).toHaveLength(0);
  });

  it('the update joins the summary and keeps Restart in the list', async () => {
    await mountIsland();
    // Alone: the pill is the update itself.
    expect(button(/restart to update/i)).toBeDefined();
    await act(async () => {
      store.notify({ kind: 'error', title: 'boom' });
    });
    expect(pill()?.textContent).toContain('1 error · 1 note');
    await click(pill());
    const row = m!.host.querySelector('.island-row.update-ready');
    expect(row?.textContent).toContain('0.1.7');
    expect(row?.textContent).toContain('Restart to update');
  });

  it('an item of a space opens it on click', async () => {
    setUpdate(store, false);
    await mountIsland();
    await act(async () => {
      store.notify({ kind: 'error', space: 's9', title: 'S9: turn failed' });
    });
    await click(pill());
    await click(m!.host.querySelector('.island-open'));
    expect(store.ui.route).toEqual({ name: 'space', id: 's9' });
    expect(store.island.items).toHaveLength(0);
  });

  it('hover opens after a beat and closes after a grace', async () => {
    setUpdate(store, false);
    await mountIsland();
    await act(async () => {
      store.notify({ kind: 'error', title: 'boom' });
      store.notify({ kind: 'error', title: 'bang' });
    });
    vi.useFakeTimers();
    const over = (type: 'mouseover' | 'mouseout') =>
      act(async () => {
        region()!.dispatchEvent(
          new MouseEvent(type, { bubbles: true, relatedTarget: document.body }),
        );
      });
    await over('mouseover');
    expect(region()?.hasAttribute('data-open')).toBe(false);
    await act(async () => {
      vi.advanceTimersByTime(HOVER_OPEN_MS);
    });
    expect(region()?.hasAttribute('data-open')).toBe(true);
    await over('mouseout');
    await act(async () => {
      vi.advanceTimersByTime(HOVER_CLOSE_MS - 1);
    });
    // Still open: time to reach the card.
    expect(region()?.hasAttribute('data-open')).toBe(true);
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(region()?.hasAttribute('data-open')).toBe(false);
  });

  it('a click pins the card until a click outside', async () => {
    setUpdate(store, false);
    await mountIsland();
    await act(async () => {
      store.notify({ kind: 'error', title: 'boom' });
      store.notify({ kind: 'error', title: 'bang' });
    });
    await click(pill());
    expect(region()?.hasAttribute('data-open')).toBe(true);
    // A click inside the card keeps it.
    await act(async () => {
      m!.host
        .querySelector('.island-row')!
        .dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    });
    expect(region()?.hasAttribute('data-open')).toBe(true);
    (document.activeElement as HTMLElement | null)?.blur();
    await act(async () => {
      document.body.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true }),
      );
    });
    expect(region()?.hasAttribute('data-open')).toBe(false);
  });

  it('a single notice has no card; × on the pill dismisses it', async () => {
    setUpdate(store, false);
    await mountIsland();
    vi.useFakeTimers();
    await act(async () => {
      store.notify({ kind: 'done', space: 'a', title: 'A · replied' });
    });
    expect(m!.host.querySelector('.island-pop')).toBeNull();
    await act(async () => {
      region()!.dispatchEvent(
        new MouseEvent('mouseover', {
          bubbles: true,
          relatedTarget: document.body,
        }),
      );
      vi.advanceTimersByTime(HOVER_OPEN_MS);
    });
    expect(region()?.hasAttribute('data-open')).toBe(false);
    expect(m!.host.querySelector('.island-pop')).toBeNull();
    await click(
      m!.host.querySelector('.island-pill [aria-label="Dismiss: A · replied"]'),
    );
    expect(store.island.items).toHaveLength(0);
  });

  it('two notices still open the card on hover', async () => {
    setUpdate(store, false);
    await mountIsland();
    vi.useFakeTimers();
    await act(async () => {
      store.notify({ kind: 'done', space: 'a', title: 'A · replied' });
      store.notify({ kind: 'done', space: 'b', title: 'B · replied' });
    });
    await act(async () => {
      region()!.dispatchEvent(
        new MouseEvent('mouseover', {
          bubbles: true,
          relatedTarget: document.body,
        }),
      );
      vi.advanceTimersByTime(HOVER_OPEN_MS);
    });
    expect(region()?.hasAttribute('data-open')).toBe(true);
    expect(m!.host.querySelector('.island-pop')).not.toBeNull();
  });
});

describe('one bottom pill', () => {
  const mountIsland = async () => {
    m = await mount(
      <RootStoreProvider store={store}>
        <Island />
      </RootStoreProvider>,
    );
  };
  const downloading = () =>
    store.ephemeral.setAppInfo({
      version: '0.1.6',
      commit: 'abc',
      build_env: 'production',
      built_at: 0,
      channel: 'stable',
      update: { version: '0.1.7', notes: '', downloaded: false },
    });

  it('a found update is the pill: available, downloading, no restart yet', async () => {
    downloading();
    await mountIsland();
    const p = m!.host.querySelector('.island-pill.update-downloading');
    expect(p?.textContent).toContain('0.1.7');
    expect(p?.textContent).toContain('Downloading…');
    expect(button(/restart to update/i)).toBeUndefined();
    // Installed: the same pill offers the restart.
    await act(async () => {
      store.ephemeral.setUpdate({
        version: '0.1.7',
        notes: '',
        downloaded: true,
      });
    });
    expect(m!.host.querySelector('.island-pill.update-ready')).not.toBeNull();
    expect(button(/restart to update/i)).toBeDefined();
  });

  it('merges the update with notices into one pill, the update a row of its card', async () => {
    downloading();
    await mountIsland();
    await act(async () => {
      store.notify({
        kind: 'question',
        space: 'q',
        title: 'Q needs an answer',
      });
    });
    // One island, one pill: the update counts as a note.
    expect(m!.host.querySelectorAll('.island')).toHaveLength(1);
    expect(m!.host.querySelectorAll('.island-pill')).toHaveLength(1);
    expect(pill()?.textContent).toContain('1 needs an answer · 1 note');
    await click(pill());
    const rows = [...m!.host.querySelectorAll('.island-row')];
    expect(rows.map((r) => r.getAttribute('data-kind'))).toEqual([
      'question',
      'info',
    ]);
    expect(rows[1]?.classList.contains('update-downloading')).toBe(true);
  });

  it('sits at the bottom and opens its card upward, over the page', () => {
    const rule = (sel: string) =>
      css.match(
        new RegExp(`\\n${sel.replace('.', '\\.')} \\{([^}]*)\\}`),
      )?.[1] ?? '';
    expect(rule('.island')).toMatch(/bottom:/);
    expect(rule('.island')).toMatch(/safe-area-inset-bottom/);
    expect(rule('.island')).not.toMatch(/\btop:/);
    expect(rule('.island-pop')).toMatch(/bottom: 100%/);
    expect(rule('.island-pop')).toMatch(/position: absolute/);
    expect(rule('.island-pop-card')).toMatch(/transform-origin: bottom left/);
    // Bottom-left corner, 16 px in (clear of the sidebar); the card grows
    // up and to the right.
    expect(rule('.island')).toMatch(/left:[^;]*--island-left, 16px/);
    expect(rule('.island')).not.toMatch(/right:|translateX/);
    expect(rule('.island-pop')).toMatch(/left: 0/);
  });

  it('lifts above the composer and the hints bar docked under it', () => {
    const band = { left: 400, right: 700 };
    const vh = 800;
    // Nothing docked: the CSS minimum.
    expect(liftOver([], band, vh)).toBe(0);
    // The hints bar (32 px) and the composer above it, under the pill.
    const hints = { top: 768, bottom: 800, left: 0, right: 1100 };
    const composer = { top: 680, bottom: 760, left: 300, right: 800 };
    expect(liftOver([hints], band, vh)).toBe(32 + AVOID_GAP);
    expect(liftOver([hints, composer], band, vh)).toBe(120 + AVOID_GAP);
    // Off to the side, hidden (no height), or mid-page: ignored.
    expect(
      liftOver(
        [
          { top: 680, bottom: 760, left: 0, right: 300 },
          { top: 0, bottom: 0, left: 0, right: 1100 },
          { top: 200, bottom: 300, left: 300, right: 800 },
        ],
        band,
        vh,
      ),
    ).toBe(0);
  });
});
