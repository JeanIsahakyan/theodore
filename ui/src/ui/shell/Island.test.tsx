import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { click, mount, type Mounted } from '../../test/dom';
import { setTransport } from '../../core/transport';
import { RootStore } from '../../stores/RootStore';
import { RootStoreProvider } from '../../stores/context';
import { FakeTransport } from '../../test/fakeTransport';
import {
  AVOID_GAP,
  EXIT_MS,
  HOVER_CLOSE_MS,
  Island,
  PULSE_MS,
  liftOver,
} from './Island';
import {
  RESTART_POLL_MS,
  pauseWarning,
  runningAgents,
  waitingText,
} from './islandUpdate';
import type { Space } from '../../gen/contract';
import { NOTICES_KEY } from '../commands';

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
const setMode = (value: 'hover' | 'always') =>
  store.sync.pool.put('setting', `user:${NOTICES_KEY}`, {
    key: NOTICES_KEY,
    scope: 'user',
    value,
  });

beforeEach(() => {
  transport = new FakeTransport();
  setTransport(transport);
  // Busy: `install_update` answers without restarting.
  transport.onCall('install_update', () => null);
  store = new RootStore();
  // The update suite reads the popup: it stays open.
  setMode('always');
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

const region = () => m!.host.querySelector('.island');
const dot = () => m!.host.querySelector<HTMLButtonElement>('.island-dot');
const pop = () => m!.host.querySelector('.island-pop');
const rows = () => [...m!.host.querySelectorAll('.island-row')];
const advance = (ms: number) =>
  act(async () => {
    vi.advanceTimersByTime(ms);
  });
const mouse = (type: 'mouseover' | 'mouseout') =>
  act(async () => {
    region()!.dispatchEvent(
      new MouseEvent(type, {
        bubbles: true,
        relatedTarget: type === 'mouseout' ? document.body : null,
      }),
    );
  });
const esc = () =>
  act(async () => {
    region()!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
  });
const mountIsland = async () => {
  m = await mount(
    <RootStoreProvider store={store}>
      <Island />
    </RootStoreProvider>,
  );
};

describe('the dot', () => {
  beforeEach(() => {
    setMode('hover');
    setUpdate(store, false);
    vi.useFakeTimers();
  });

  it('shows nothing with no notices and no update', async () => {
    await mountIsland();
    expect(region()).toBeNull();
  });

  it('is only a dot once there is something: no pill, no list', async () => {
    await mountIsland();
    await act(async () => {
      store.notify({ kind: 'done', space: 'a', title: 'A · replied' });
    });
    expect(dot()).not.toBeNull();
    expect(dot()!.getAttribute('aria-label')).toBe('Notifications (1)');
    expect(pop()).toBeNull();
    expect(m!.host.textContent).not.toContain('replied');
    expect(m!.host.querySelector('.island-pill, .island-summary')).toBeNull();
  });

  it('goes with the last notice', async () => {
    await mountIsland();
    await act(async () => {
      store.notify({ kind: 'error', title: 'boom' });
    });
    expect(dot()).not.toBeNull();
    await act(async () => {
      store.island.clear();
    });
    await advance(EXIT_MS);
    expect(region()).toBeNull();
  });

  it('an update alone is a dot too, its row in the popup', async () => {
    setUpdate(store, true);
    await mountIsland();
    expect(dot()).not.toBeNull();
    expect(pop()).toBeNull();
    await mouse('mouseover');
    expect(pop()?.textContent).toContain('0.1.7');
    expect(button(/restart to update/i)).toBeDefined();
  });

  it('a new notification pulses it, then it settles', async () => {
    await mountIsland();
    await act(async () => {
      store.notify({ kind: 'done', space: 'a', title: 'A · replied' });
    });
    await act(async () => {
      store.notify({ kind: 'done', space: 'b', title: 'B · replied' });
    });
    expect(dot()!.hasAttribute('data-pulse')).toBe(true);
    await advance(PULSE_MS);
    expect(dot()!.hasAttribute('data-pulse')).toBe(false);
  });
});

describe('the popup', () => {
  beforeEach(async () => {
    setMode('hover');
    setUpdate(store, false);
    vi.useFakeTimers();
    await mountIsland();
  });
  const several = () =>
    act(async () => {
      store.notify({ kind: 'done', space: 'a', title: 'A · changes ready' });
      store.notify({ kind: 'done', space: 'b', title: 'B · replied' });
      store.notify({
        kind: 'question',
        space: 'c',
        title: 'C needs an answer',
      });
    });

  it('hover lists everything at once, the most important first', async () => {
    await several();
    expect(pop()).toBeNull();
    await mouse('mouseover');
    // No delay, no step in between.
    expect(region()?.hasAttribute('data-open')).toBe(true);
    expect(rows().map((r) => r.getAttribute('data-kind'))).toEqual([
      'question',
      'done',
      'done',
    ]);
    expect(m!.host.querySelector('.island-pill')).toBeNull();
  });

  it('a single notice opens its popup too', async () => {
    await act(async () => {
      store.notify({ kind: 'done', space: 'a', title: 'A · replied' });
    });
    await mouse('mouseover');
    expect(rows()).toHaveLength(1);
    expect(rows()[0]?.textContent).toContain('A · replied');
  });

  it('stays while the pointer is over it, closes after a short grace', async () => {
    await several();
    await mouse('mouseover');
    await mouse('mouseout');
    await advance(HOVER_CLOSE_MS - 1);
    expect(region()?.hasAttribute('data-open')).toBe(true);
    // Back over it: the close is cancelled.
    await mouse('mouseover');
    await advance(HOVER_CLOSE_MS * 2);
    expect(region()?.hasAttribute('data-open')).toBe(true);
    await mouse('mouseout');
    await advance(HOVER_CLOSE_MS);
    expect(region()?.hasAttribute('data-open')).toBe(false);
    await advance(EXIT_MS);
    expect(pop()).toBeNull();
    expect(dot()).not.toBeNull();
  });

  it('a click pins it until a click outside', async () => {
    await several();
    await click(dot());
    expect(region()?.hasAttribute('data-open')).toBe(true);
    await mouse('mouseout');
    await advance(HOVER_CLOSE_MS * 2);
    expect(region()?.hasAttribute('data-open')).toBe(true);
    // A click inside keeps it.
    await act(async () => {
      rows()[0]!.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true }),
      );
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

  it('keyboard: focus opens, Esc closes', async () => {
    await several();
    expect(dot()!.tabIndex).toBe(0);
    await act(async () => {
      dot()!.focus();
    });
    expect(region()?.hasAttribute('data-open')).toBe(true);
    await esc();
    expect(region()?.hasAttribute('data-open')).toBe(false);
  });

  it('Esc closes a hover-opened popup too, focus elsewhere', async () => {
    await several();
    await mouse('mouseover');
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    expect(region()?.hasAttribute('data-open')).toBe(false);
  });

  it('× dismisses one item, Clear all every one', async () => {
    await act(async () => {
      store.notify({ kind: 'error', title: 'boom' });
      store.notify({ kind: 'error', title: 'bang' });
      store.notify({ kind: 'error', title: 'crash' });
    });
    await mouse('mouseover');
    await click(m!.host.querySelector('[aria-label="Dismiss: bang"]'));
    expect(store.island.items.map((i) => i.title)).toEqual(['boom', 'crash']);
    await click(button(/clear all/i));
    expect(store.island.items).toHaveLength(0);
  });

  it('actions run and close their item', async () => {
    const undo = vi.fn();
    await act(async () => {
      store.notify({
        kind: 'info',
        title: 'Marked 2 done',
        action: { label: 'Undo', onAction: undo },
      });
    });
    await mouse('mouseover');
    await click(button(/^undo$/i));
    expect(undo).toHaveBeenCalledOnce();
    expect(store.island.items).toHaveLength(0);
  });

  it('an item of a space opens it on click', async () => {
    await act(async () => {
      store.notify({ kind: 'error', space: 's9', title: 'S9: turn failed' });
    });
    await mouse('mouseover');
    await click(m!.host.querySelector('.island-open'));
    expect(store.ui.route).toEqual({ name: 'space', id: 's9' });
    expect(store.island.items).toHaveLength(0);
  });

  it('the update is a row next to the notices', async () => {
    setUpdate(store, true);
    await act(async () => {
      store.notify({ kind: 'error', title: 'boom' });
    });
    expect(dot()!.getAttribute('aria-label')).toBe('Notifications (2)');
    await mouse('mouseover');
    expect(rows().map((r) => r.getAttribute('data-kind'))).toEqual([
      'error',
      'info',
    ]);
    const row = m!.host.querySelector('.island-row.update-ready');
    expect(row?.textContent).toContain('Restart to update');
  });

  it('holds the clocks while open: done items do not expire under the pointer', async () => {
    await act(async () => {
      store.notify({ kind: 'done', space: 'a', title: 'A · replied' });
    });
    await mouse('mouseover');
    await advance(60_000);
    expect(store.island.items).toHaveLength(1);
  });
});

describe('"always"', () => {
  it('keeps the popup open with everything, and has no dot', async () => {
    setMode('always');
    setUpdate(store, false);
    vi.useFakeTimers();
    await mountIsland();
    await act(async () => {
      store.notify({ kind: 'error', title: 'boom' });
    });
    expect(pop()?.textContent).toContain('boom');
    expect(dot()).toBeNull();
    await advance(60_000);
    expect(pop()).not.toBeNull();
  });
});

describe('bottom right', () => {
  const rule = (sel: string) =>
    css.match(new RegExp(`\\n${sel.replace('.', '\\.')} \\{([^}]*)\\}`))?.[1] ??
    '';

  it('sits at the bottom right and opens upward, over the page', () => {
    expect(rule('.island')).toMatch(/bottom:/);
    expect(rule('.island')).toMatch(/safe-area-inset-bottom/);
    expect(rule('.island')).toMatch(/right:/);
    expect(rule('.island')).not.toMatch(/\btop:|\bleft:|translateX/);
    expect(rule('.island-pop')).toMatch(/bottom: 100%/);
    expect(rule('.island-pop')).toMatch(/position: absolute/);
    expect(rule('.island-pop')).toMatch(/right: 0/);
    expect(rule('.island-pop-card')).toMatch(/transform-origin: bottom right/);
  });

  it('the dot is red', () => {
    expect(rule('.island-dot-core')).toMatch(/background: var\(--danger\)/);
  });

  it('lifts above the composer and the hints bar docked under it', () => {
    const band = { left: 1060, right: 1080 };
    const vh = 800;
    // Nothing docked: the CSS minimum.
    expect(liftOver([], band, vh)).toBe(0);
    // The hints bar (32 px) and the composer above it, under the dot.
    const hints = { top: 768, bottom: 800, left: 0, right: 1100 };
    const composer = { top: 680, bottom: 760, left: 700, right: 1100 };
    expect(liftOver([hints], band, vh)).toBe(32 + AVOID_GAP);
    expect(liftOver([hints, composer], band, vh)).toBe(120 + AVOID_GAP);
    // Off to the side, hidden (no height), or mid-page: ignored.
    expect(
      liftOver(
        [
          { top: 680, bottom: 760, left: 0, right: 300 },
          { top: 0, bottom: 0, left: 0, right: 1100 },
          { top: 200, bottom: 300, left: 700, right: 1100 },
        ],
        band,
        vh,
      ),
    ).toBe(0);
  });
});
