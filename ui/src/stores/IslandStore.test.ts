import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GROUP_WINDOW_MS,
  IslandStore,
  LIFETIME_MS,
  MAX_ITEMS,
  summary,
} from './IslandStore';

let island: IslandStore;
let now: number;

beforeEach(() => {
  vi.useFakeTimers();
  now = 1_000_000;
  island = new IslandStore();
  island.configure({ now: () => now });
});

afterEach(() => vi.useRealTimers());

/** Moves the clock and the timers together. */
const advance = (ms: number) => {
  now += ms;
  vi.advanceTimersByTime(ms);
};
const titles = () => island.items.map((i) => i.title);

describe('priority', () => {
  it('orders question > error > done > info, newest first within a kind', () => {
    island.notify({ kind: 'info', title: 'copied' });
    island.notify({ kind: 'done', space: 'a', title: 'A done' });
    island.notify({ kind: 'error', title: 'boom' });
    now += 1;
    island.notify({ kind: 'done', space: 'b', title: 'B done' });
    island.notify({ kind: 'question', space: 'c', title: 'C asks' });
    expect(island.ordered.map((i) => i.title)).toEqual([
      'C asks',
      'boom',
      'B done',
      'A done',
      'copied',
    ]);
  });

  it('the collapsed line leads with the most important kind', () => {
    expect(summary([])).toBeNull();
    expect(summary([{ kind: 'done', title: 'A · replied', at: 1 }])).toEqual({
      kind: 'done',
      text: 'A · replied',
      single: { kind: 'done', title: 'A · replied', at: 1 },
    });
    const s = summary([
      { kind: 'done', title: 'a', space: 'a', at: 1 },
      { kind: 'done', title: 'b', space: 'b', at: 2 },
      { kind: 'done', title: 'c', space: 'c', at: 3 },
      { kind: 'question', title: 'q', space: 'q', at: 4 },
    ]);
    expect(s).toMatchObject({
      kind: 'question',
      text: '1 needs an answer · 3 spaces finished',
      single: null,
    });
    expect(
      summary([
        { kind: 'error', title: 'x', at: 1 },
        { kind: 'question', title: 'q1', at: 2 },
        { kind: 'question', title: 'q2', at: 3 },
        { kind: 'info', title: 'i', at: 4 },
        { kind: 'done', title: 'pushed', at: 5 },
      ])?.text,
    ).toBe('2 need an answer · 1 error · 1 done · 1 note');
  });
});

describe('grouping', () => {
  it("a space's newer event replaces its older one", () => {
    island.notify({ kind: 'question', space: 'a', title: 'A asks' });
    island.notify({ kind: 'done', space: 'a', title: 'A · changes ready' });
    island.notify({ kind: 'done', space: 'b', title: 'B · replied' });
    expect(titles()).toEqual(['A · changes ready', 'B · replied']);
  });

  it('the same notice twice is one item, counted', () => {
    island.notify({ kind: 'error', title: 'host error: 502' });
    island.notify({ kind: 'error', title: 'host error: 502' });
    expect(island.items).toHaveLength(1);
    expect(island.items[0]!.count).toBe(2);
    expect(summary(island.items)?.text).toBe('host error: 502 ×2');
  });

  it('a key replaces in place (a progress line)', () => {
    island.notify({ kind: 'info', title: 'first' });
    island.notify({ kind: 'info', key: 'k', title: 'Checking…', busy: true });
    island.notify({ kind: 'info', title: 'last' });
    island.notify({ kind: 'done', key: 'k', title: 'Up to date' });
    expect(titles()).toEqual(['first', 'Up to date', 'last']);
  });

  it('same kind within 30 s leaves together; later ones do not join', () => {
    island.notify({ kind: 'done', space: 'a', title: 'A' });
    advance(4000);
    island.notify({ kind: 'done', space: 'b', title: 'B' });
    // A would have gone at 5 s; B restarted the clock of both.
    advance(2000);
    expect(titles()).toEqual(['A', 'B']);
    advance(LIFETIME_MS - 2000);
    expect(titles()).toEqual([]);
    // Outside the window: its own clock only.
    island.notify({ kind: 'done', space: 'c', title: 'C', sticky: true });
    advance(GROUP_WINDOW_MS + 1);
    island.notify({ kind: 'done', space: 'd', title: 'D' });
    advance(LIFETIME_MS);
    expect(titles()).toEqual(['C']);
  });

  it('keeps at most MAX_ITEMS, dropping the oldest least important', () => {
    island.notify({ kind: 'question', space: 'q', title: 'Q' });
    for (let i = 0; i < MAX_ITEMS + 5; i++) {
      island.notify({ kind: 'error', title: `e${i}` });
    }
    expect(island.items).toHaveLength(MAX_ITEMS);
    expect(titles()).toContain('Q');
    expect(titles()).not.toContain('e0');
  });
});

describe('lifetimes', () => {
  it('info and done go after 5 s; questions and errors stay', () => {
    island.notify({ kind: 'info', title: 'copied' });
    island.notify({ kind: 'done', space: 'a', title: 'A' });
    island.notify({ kind: 'error', title: 'boom' });
    island.notify({ kind: 'question', space: 'b', title: 'B asks' });
    advance(LIFETIME_MS - 1);
    expect(island.items).toHaveLength(4);
    advance(1);
    expect(titles()).toEqual(['boom', 'B asks']);
    advance(60_000);
    expect(titles()).toEqual(['boom', 'B asks']);
  });

  it('a sticky info stays', () => {
    island.notify({ kind: 'info', title: 'Download clangd?', sticky: true });
    advance(60_000);
    expect(island.items).toHaveLength(1);
  });

  it('holding pauses the clock with the time it had left', () => {
    island.notify({ kind: 'info', title: 'copied' });
    advance(3000);
    island.hold(true);
    advance(60_000);
    expect(island.items).toHaveLength(1);
    // Arrived while held: its whole lifetime once let go.
    island.notify({ kind: 'done', space: 'a', title: 'A' });
    island.hold(false);
    // The 2 s it had left.
    advance(1999);
    expect(titles()).toEqual(['copied', 'A']);
    advance(1);
    expect(titles()).toEqual(['A']);
    advance(LIFETIME_MS - 2000);
    expect(island.items).toHaveLength(0);
  });

  it('dismiss, dismissSpace, clear', () => {
    island.notify({ kind: 'error', title: 'boom' });
    island.notify({ kind: 'question', space: 'a', title: 'A asks' });
    island.notify({ kind: 'error', space: 'b', title: 'B failed' });
    island.dismissSpace('a', 'done');
    expect(island.items).toHaveLength(3);
    island.dismissSpace('a');
    expect(titles()).toEqual(['boom', 'B failed']);
    island.dismiss(island.items[0]!.id);
    expect(titles()).toEqual(['B failed']);
    island.clear();
    expect(island.items).toHaveLength(0);
  });

  it('running an action answers the item', () => {
    const fn = vi.fn();
    const id = island.notify({
      kind: 'question',
      space: 'a',
      title: 'A asks',
      action: { label: 'Answer', onAction: fn },
    })!;
    island.run(id);
    expect(fn).toHaveBeenCalledOnce();
    expect(island.items).toHaveLength(0);
  });
});

describe('quiet rule', () => {
  it('adds nothing for the space you are looking at; opening a space clears it', () => {
    const open = vi.fn();
    island.configure({ quiet: (s) => s === 'here', openSpace: open });
    expect(
      island.notify({ kind: 'question', space: 'here', title: 'Here asks' }),
    ).toBeNull();
    expect(island.items).toHaveLength(0);
    // Not about a space: always shown.
    island.notify({ kind: 'info', title: 'copied' });
    const id = island.notify({ kind: 'done', space: 'there', title: 'There' })!;
    island.open(id);
    expect(open).toHaveBeenCalledWith('there');
    expect(titles()).toEqual(['copied']);
  });
});
