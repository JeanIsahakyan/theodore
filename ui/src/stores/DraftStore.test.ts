import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FleetDraftPut } from '../gen/contract';
import {
  DRAFT_TTL_MS,
  DraftStore,
  LS_DRAFTS,
  NEW_SPACE,
  PUSH_MS,
  SAVE_MS,
} from './DraftStore';

let now = 1_000_000;
let puts: FleetDraftPut[];
let answer: boolean;

const make = () =>
  new DraftStore({
    now: () => now,
    deviceId: () => 'dev_me',
    put: async (req) => {
      puts.push(req);
      return answer;
    },
  });

const draft = (
  space: string,
  text: string | null,
  updated_ms: number,
  device_id = 'dev_phone',
) => ({
  space,
  text,
  updated_ms,
  device_id,
  device_name: 'iPhone',
});

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  now = 1_000_000;
  puts = [];
  answer = true;
});

afterEach(() => {
  vi.useRealTimers();
});

describe('DraftStore', () => {
  it('keeps a draft per space and puts it a second after the last edit', async () => {
    const d = make();
    d.edit('a', 'hel');
    d.edit('a', 'hello');
    d.edit('b', 'other');
    expect(d.text('a')).toBe('hello');
    expect(d.text('b')).toBe('other');
    await vi.advanceTimersByTimeAsync(PUSH_MS - 10);
    expect(puts).toEqual([]);
    await vi.advanceTimersByTimeAsync(20);
    expect(puts.map((p) => [p.space, p.text])).toEqual([
      ['a', 'hello'],
      ['b', 'other'],
    ]);
    expect(d.records.get('a')!.synced).toBe(true);
  });

  it('stamps an edit past the newest stamp seen', () => {
    const d = make();
    d.receive(draft('a', 'from the phone', now + 60_000));
    d.edit('a', 'mine');
    expect(d.records.get('a')!.updatedMs).toBe(now + 60_001);
    expect(d.records.get('a')!.deviceId).toBe('dev_me');
  });

  it('send clears it here and on the hub at once', async () => {
    const d = make();
    d.edit('a', 'hello');
    d.clear('a');
    await vi.advanceTimersByTimeAsync(0);
    expect(puts).toEqual([
      { space: 'a', text: null, updated_ms: d.records.get('a')!.updatedMs },
    ]);
    expect(d.text('a')).toBe('');
    // The debounced put of "hello" never goes.
    await vi.advanceTimersByTimeAsync(PUSH_MS * 2);
    expect(puts).toHaveLength(1);
  });

  it('takes a newer draft and ignores an older or equal one', () => {
    const d = make();
    d.edit('a', 'mine');
    const mine = d.records.get('a')!.updatedMs;
    d.receive(draft('a', 'old', mine - 1));
    expect(d.text('a')).toBe('mine');
    // Same ms: the greater device id wins ("dev_me" > "dev_a").
    d.receive(draft('a', 'tie', mine, 'dev_a'));
    expect(d.text('a')).toBe('mine');
    d.receive(draft('a', 'newer', mine + 5));
    expect(d.text('a')).toBe('newer');
    expect(d.records.get('a')!.synced).toBe(true);
    d.receive(draft('a', null, mine + 6));
    expect(d.text('a')).toBe('');
  });

  it('while the box has focus, a newer draft waits behind a hint', () => {
    const d = make();
    d.edit('a', 'typing');
    d.setFocused('a');
    d.receive(draft('a', 'from the phone', now + 10));
    expect(d.text('a')).toBe('typing');
    expect(d.hint('a')).toEqual({
      text: 'from the phone',
      deviceName: 'iPhone',
    });
    d.useHint('a');
    expect(d.text('a')).toBe('from the phone');
    expect(d.hint('a')).toBeUndefined();
    // Another box's draft lands at once.
    d.receive(draft('b', 'elsewhere', now + 10));
    expect(d.text('b')).toBe('elsewhere');
  });

  it('keeps an unsent draft unsynced and puts it again on retry', async () => {
    answer = false;
    const d = make();
    d.edit('a', 'offline');
    await vi.advanceTimersByTimeAsync(PUSH_MS);
    expect(d.records.get('a')!.synced).toBe(false);
    answer = true;
    d.retryUnsynced();
    await vi.advanceTimersByTimeAsync(0);
    expect(puts.map((p) => p.text)).toEqual(['offline', 'offline']);
    expect(d.records.get('a')!.synced).toBe(true);
  });

  it('keeps a draft over 16 KB on this device', async () => {
    const d = make();
    d.edit('a', 'x'.repeat(16 * 1024 + 1));
    await vi.advanceTimersByTimeAsync(PUSH_MS);
    d.retryUnsynced();
    await vi.advanceTimersByTimeAsync(0);
    expect(puts).toEqual([]);
  });

  it('never syncs the New space box', async () => {
    const d = make();
    d.edit(NEW_SPACE, 'a new idea');
    d.clear(NEW_SPACE);
    d.edit(NEW_SPACE, 'again');
    await vi.advanceTimersByTimeAsync(PUSH_MS);
    d.retryUnsynced();
    await vi.advanceTimersByTimeAsync(0);
    expect(puts).toEqual([]);
    expect(d.text(NEW_SPACE)).toBe('again');
  });

  it('survives a restart, and drops what is older than 30 days', async () => {
    const d = make();
    d.edit('a', 'kept');
    d.edit(NEW_SPACE, 'idea');
    await vi.advanceTimersByTimeAsync(SAVE_MS);
    expect(localStorage.getItem(LS_DRAFTS)).toContain('kept');
    d.dispose();
    expect(make().text('a')).toBe('kept');
    expect(make().text(NEW_SPACE)).toBe('idea');
    now += DRAFT_TTL_MS + 1;
    expect(make().text('a')).toBe('');
  });

  it('forgets an archived space with its files', () => {
    const d = make();
    d.edit('a', 'x');
    d.keepFiles('a', [{ key: 'f' }]);
    d.forget('a');
    expect(d.text('a')).toBe('');
    expect(d.keptFiles('a')).toEqual([]);
  });
});
