/** The one command table: the hints bars read it (only with "Show keyboard
 *  hints" on, off by default) and ⌘/ opens the sheet that lists all of it. */
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setTransport } from '../core/transport';
import { RootStore } from '../stores/RootStore';
import { RootStoreProvider } from '../stores/context';
import { mount, settle, type Mounted } from '../test/dom';
import { FakeTransport } from '../test/fakeTransport';
import { NO_ACCOUNT } from '../core/accountGate';
import { COMMANDS, CommandHints, HINTS_KEY, command } from './commands';
import { Modals } from './Modals';
import { useGlobalKeys } from './Palette';

// jsdom has no `CSS.escape`; an open react-aria modal calls it.
(globalThis as { CSS?: { escape?: (s: string) => string } }).CSS ??= {};
globalThis.CSS.escape ??= (s: string) =>
  s.replace(/[^a-zA-Z0-9_-]/g, (c) => `\\${c}`);

let store: RootStore;
let m: Mounted | null = null;

const setting = (key: string, value: unknown) =>
  store.sync.pool.put('setting', `user:${key}`, { key, scope: 'user', value });

beforeEach(() => {
  setTransport(new FakeTransport());
  store = new RootStore();
});

afterEach(() => {
  m?.unmount();
  m = null;
});

describe('the command table', () => {
  it('has unique ids, and every hint names a command of it', () => {
    const ids = COMMANDS.flatMap((s) => s.commands.map((c) => c.id));
    expect(new Set(ids).size).toBe(ids.length);
    expect(command('space.message').hint).toBe('message the agent');
    expect(() => command('nope')).toThrow();
  });
});

describe('the hints bar', () => {
  const bar = () =>
    mount(
      <RootStoreProvider store={store}>
        <CommandHints
          ids={['space.message', 'space.mode', ['space.ship', 'push'], false]}
        />
      </RootStoreProvider>,
    );

  it('is hidden by default: no bar, no room taken', async () => {
    m = await bar();
    expect(m.host.querySelector('.hints')).toBeNull();
    expect(m.host.textContent).toBe('');
  });

  it('shows the page’s commands from the table once the setting is on', async () => {
    setting(HINTS_KEY, true);
    m = await bar();
    const hints = m.host.querySelector('.hints');
    expect(hints).not.toBeNull();
    const labels = [...hints!.querySelectorAll('.hint-label')].map(
      (l) => l.textContent,
    );
    expect(labels).toEqual(['message the agent', 'mode', 'push']);
    expect(hints!.textContent).toContain('C');
    // Off again: gone.
    await act(async () => setting(HINTS_KEY, false));
    expect(m.host.querySelector('.hints')).toBeNull();
  });
});

describe('the shortcuts sheet', () => {
  function Harness() {
    useGlobalKeys();
    return <Modals />;
  }

  it('⌘/ opens it, listing every command of the table', async () => {
    // Spaces on: their section is listed too.
    setting('labs.build_mode', true);
    store.ephemeral.setAccount(NO_ACCOUNT);
    m = await mount(
      <RootStoreProvider store={store}>
        <Harness />
      </RootStoreProvider>,
    );
    expect(store.ui.modal).toBeNull();
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: '/',
          code: 'Slash',
          metaKey: true,
          bubbles: true,
        }),
      );
    });
    await settle();
    expect(store.ui.modal).toBe('help');
    const rows = [...document.querySelectorAll('[data-command]')].map((r) =>
      r.getAttribute('data-command'),
    );
    expect(rows).toEqual(COMMANDS.flatMap((s) => s.commands.map((c) => c.id)));
    const text = document.body.textContent ?? '';
    for (const s of COMMANDS) {
      for (const c of s.commands) expect(text).toContain(c.does);
    }
    // Again: closes.
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: '/',
          code: 'Slash',
          metaKey: true,
          bubbles: true,
        }),
      );
    });
    expect(store.ui.modal).toBeNull();
  });

  it('leaves spaces’ section out with spaces off', async () => {
    setting('labs.build_mode', false);
    store.ui.openModal('help');
    m = await mount(
      <RootStoreProvider store={store}>
        <Modals />
      </RootStoreProvider>,
    );
    await settle();
    expect(document.querySelector('[data-command="space.message"]')).toBeNull();
    expect(document.querySelector('[data-command="palette"]')).not.toBeNull();
  });
});
