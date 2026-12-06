/** "Hide whitespace": with the setting on, the diff asks the core which
 *  lines are whitespace-only (`whitespace_changes`) and hides them — a
 *  hunk of nothing else disappears, the rest keep their ids — and says
 *  how many it hid. */
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setTransport } from '../core/transport';
import { FakeTransport } from '../test/fakeTransport';
import { mountBigPr } from '../test/bigPr';

describe('DiffPane: hide whitespace', () => {
  let view: Awaited<ReturnType<typeof mountBigPr>>;
  let asked = 0;

  beforeEach(async () => {
    localStorage.clear();
    asked = 0;
    const transport = new FakeTransport();
    transport.onCall('whitespace_changes', () => {
      asked++;
      return [
        // f0h0: every change (lines 1,2 6,7 11,12) is whitespace.
        { hunk: 'f0h0', lines: [1, 2, 6, 7, 11, 12], whole: true },
        // f1h0: only its first removed/added pair.
        { hunk: 'f1h0', lines: [1, 2], whole: false },
      ];
    });
    setTransport(transport);
    view = await mountBigPr();
  });

  afterEach(() => view.unmount());

  const flush = () => act(async () => new Promise((r) => setTimeout(r, 0)));
  const note = () => view.host.querySelector('.whitespace-note');
  const rows = (id: string) =>
    view.host.querySelector(`#H-${id}`)!.querySelectorAll('.t-add, .t-del')
      .length;

  it('shows everything, and asks nothing, while off', async () => {
    await flush();
    expect(asked).toBe(0);
    expect(view.host.querySelector('#H-f0h0')).not.toBeNull();
    expect(note()).toBeNull();
  });

  it('hides whitespace-only hunks and lines once on, and shows them again', async () => {
    const before = rows('f1h0');
    await act(async () => view.store.ui.toggleHideWhitespace(true));
    await flush();
    expect(asked).toBe(1);
    expect(view.host.querySelector('#H-f0h0')).toBeNull();
    expect(view.host.querySelector('#H-f0h1')).not.toBeNull();
    expect(rows('f1h0')).toBe(before - 2);
    expect(note()?.textContent).toContain('8 whitespace-only changes hidden');

    // "Show" in the note turns it off again.
    await act(async () => note()!.querySelector('button')!.click());
    expect(view.store.ui.hideWhitespace).toBe(false);
    expect(view.host.querySelector('#H-f0h0')).not.toBeNull();
    expect(note()).toBeNull();
  });
});
