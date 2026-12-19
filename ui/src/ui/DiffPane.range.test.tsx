/** A range of diff lines for the AI panel's question (issue #384):
 *  shift-click, a drag along the gutter, Shift+↑/↓, on one file and side. */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from 'vitest';
import { setTransport } from '../core/transport';
import { RootStore } from '../stores/RootStore';
import { RootStoreProvider } from '../stores/context';
import { FakeTransport } from '../test/fakeTransport';
import { Harness, PR, revision, seed } from '../test/bigPr';
import { installChatLayout, uninstallChatLayout } from '../test/chatLayout';
import { SidePanel } from './SidePanel';

// jsdom lays nothing out: the chat's scroll-to-bottom has nowhere to go.
Element.prototype.scrollIntoView ??= function () {};

// The log is virtual: it needs a view to know which rows to mount.
beforeAll(installChatLayout);
afterAll(uninstallChatLayout);

let transport: FakeTransport;
let store: RootStore;
let host: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  transport = new FakeTransport();
  transport.onCall('detect_agents', () => []);
  transport.onCall('list_skills', () => []);
  transport.onCall('ask', () => new Promise<string>(() => {}));
  setTransport(transport);
  const rev = revision();
  store = new RootStore();
  seed(store, rev);
  // Warm, as the review page leaves it: the chip's snippet reads it.
  store.revisions.get(`${PR}@${rev.head}`, async () => rev);
  await new Promise((r) => setTimeout(r, 0));
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () =>
    root.render(
      <RootStoreProvider store={store}>
        <Harness rev={rev} onReady={() => {}} />
        <SidePanel pr={PR} />
      </RootStoreProvider>,
    ),
  );
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const lines = () => [...host.querySelectorAll<HTMLElement>('#H-f0h0 .ln')];
const lineAi = (i: number) =>
  lines()[i]!.querySelector<HTMLButtonElement>(
    'button[aria-label="ask AI about this line"]',
  )!;
const chips = () => [
  ...host.querySelectorAll<HTMLElement>('.chat-input .line-ref .ref'),
];
const refs = () => store.ephemeral.lineRefs.get(PR) ?? [];
const asks = () => transport.calls.filter((c) => c.cmd === 'ask');

async function click(el: HTMLElement, shiftKey = false) {
  await act(async () => {
    el.dispatchEvent(
      new MouseEvent('click', { bubbles: true, shiftKey, detail: 0 }),
    );
  });
}

describe('selecting a range of diff lines', () => {
  it('shift-click extends the click before it to a range, highlighted', async () => {
    await click(lineAi(2));
    await click(lineAi(5), true);
    expect(refs()).toHaveLength(1);
    expect(refs()[0]).toMatchObject({
      side: 'new',
      start_line: 2,
      start_side: 'new',
      line: 5,
    });
    expect(chips()).toHaveLength(1);
    expect(chips()[0]!.textContent).toContain('file0.ts:L2–L5 (new)');
    // New lines 2..5, and the deleted line (old 2) between 1 and 2 isn't.
    const hl = lines()
      .map((l, i) => (l.classList.contains('ln-ref') ? i : -1))
      .filter((i) => i >= 0);
    expect(hl).toEqual([2, 3, 4, 5]);
  });

  it('shift-click upwards is the same range, and a third click re-picks it', async () => {
    await click(lineAi(5));
    await click(lineAi(3), true);
    expect(refs()[0]).toMatchObject({ start_line: 3, line: 5 });
    await click(lineAi(4), true);
    expect(refs()).toHaveLength(1);
    expect(refs()[0]).toMatchObject({ start_line: 4, line: 5 });
  });

  it('the old side takes a range of its own', async () => {
    // Line 1 is old 2, line 6 is old 6 (deleted lines, old side).
    await click(lineAi(1));
    await click(lineAi(6), true);
    expect(refs()).toHaveLength(1);
    expect(refs()[0]).toMatchObject({
      side: 'old',
      start_side: 'old',
      start_line: 2,
      line: 6,
    });
    expect(chips()[0]!.textContent).toContain('file0.ts:L2–L6 (old)');
  });

  it('never joins the two sides: the other side starts a range of its own', async () => {
    await click(lineAi(3));
    await click(lineAi(6), true);
    expect(refs()).toHaveLength(2);
    expect(refs()[0]).toMatchObject({ side: 'new', line: 3, start_line: null });
    expect(refs()[1]).toMatchObject({ side: 'old', line: 6, start_line: null });
  });

  it('separate ranges are all attached, each with its chip', async () => {
    await click(lineAi(2));
    await click(lineAi(3), true);
    await click(lineAi(9));
    await click(lineAi(12), true);
    expect(refs()).toHaveLength(2);
    expect(chips().map((c) => c.textContent)).toEqual([
      expect.stringContaining('file0.ts:L2–L3 (new)'),
      expect.stringContaining('file0.ts:L8–L10 (new)'),
    ]);
  });

  it('the question goes with every range: `about` and `also`', async () => {
    await click(lineAi(2));
    await click(lineAi(3), true);
    await click(lineAi(9));
    const [first, second] = refs();
    const box = host.querySelector<HTMLTextAreaElement>(
      '.chat-input textarea',
    )!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )!.set!.call(box, 'why?');
      box.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      box.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    expect(asks()).toHaveLength(1);
    expect(asks()[0]).toMatchObject({
      args: { req: { about: first, also: [second] } },
    });
  });

  it('a drag along the gutter picks the lines it passes over', async () => {
    const at = lines();
    const gutter = (i: number) => at[i]!.querySelector<HTMLElement>('.no')!;
    let under: Element = gutter(3);
    document.elementFromPoint = () => under;
    await act(async () => {
      gutter(3).dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, button: 0 }),
      );
    });
    for (const i of [4, 5]) {
      under = gutter(i);
      await act(async () => {
        window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
      });
    }
    // Over the deleted line (the other side) and out of the diff: ignored.
    under = gutter(6);
    await act(async () => {
      window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
    });
    await act(async () => {
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });
    expect(refs()).toHaveLength(1);
    expect(refs()[0]).toMatchObject({ side: 'new', start_line: 3, line: 5 });
    // Moving after the mouse is up changes nothing.
    under = gutter(8);
    await act(async () => {
      window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
    });
    expect(refs()[0]).toMatchObject({ start_line: 3, line: 5 });
  });

  it('a gutter press without a drag selects nothing', async () => {
    const gutter = lines()[3]!.querySelector<HTMLElement>('.no')!;
    await act(async () => {
      gutter.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, button: 0 }),
      );
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });
    expect(refs()).toHaveLength(0);
  });

  it('Shift+↓ on a focused line grows the range, Shift+↑ shrinks it', async () => {
    const press = async (key: string) =>
      act(async () => {
        (document.activeElement as HTMLElement).dispatchEvent(
          new KeyboardEvent('keydown', { key, shiftKey: true, bubbles: true }),
        );
      });
    await act(async () => lines()[3]!.focus());
    await press('ArrowDown');
    expect(refs()[0]).toMatchObject({ start_line: 3, line: 4 });
    expect(document.activeElement).toBe(lines()[4]);
    await press('ArrowDown');
    expect(refs()[0]).toMatchObject({ start_line: 3, line: 5 });
    await press('ArrowUp');
    expect(refs()[0]).toMatchObject({ start_line: 3, line: 4 });
    expect(refs()).toHaveLength(1);
  });
});
