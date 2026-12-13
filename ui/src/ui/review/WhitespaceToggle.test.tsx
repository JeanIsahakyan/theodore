import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mount, type Mounted } from '../../test/dom';
import { RootStore } from '../../stores/RootStore';
import { RootStoreProvider } from '../../stores/context';
import { UiStore } from '../../stores/UiStore';
import { WhitespaceToggle } from './WhitespaceToggle';

let m: Mounted | null = null;
beforeEach(() => localStorage.clear());
afterEach(() => {
  m?.unmount();
  m = null;
});

describe('WhitespaceToggle', () => {
  it('flips the setting, and the setting survives a restart', async () => {
    const store = new RootStore();
    m = await mount(
      <RootStoreProvider store={store}>
        <WhitespaceToggle />
      </RootStoreProvider>,
    );
    const btn = m.host.querySelector<HTMLButtonElement>(
      'button[aria-label="Hide whitespace"]',
    )!;
    expect(btn.getAttribute('aria-pressed')).toBe('false');
    expect(store.ui.hideWhitespace).toBe(false);

    await act(async () => btn.click());
    expect(store.ui.hideWhitespace).toBe(true);
    expect(btn.getAttribute('aria-pressed')).toBe('true');
    // A new store (the next launch) reads it back.
    expect(new UiStore().hideWhitespace).toBe(true);

    await act(async () => btn.click());
    expect(store.ui.hideWhitespace).toBe(false);
    expect(new UiStore().hideWhitespace).toBe(false);
  });
});
