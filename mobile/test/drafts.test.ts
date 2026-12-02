import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DRAFT_TTL_MS } from '../src/fleet/draft';
import {
  computerDraftKey,
  draftsKey,
  draftsStore,
  editStamp,
  mergeRemote,
  parseDrafts,
  pruneDrafts,
  spaceDraftKey,
  type DraftRecord,
} from '../src/fleet/drafts';
import { memoryStorage } from '../src/keys/storage-types';
import {
  addAttachment,
  clearAttachments,
  resetAttachments,
  useAttachments,
} from '../src/state/attachments';
import {
  HOME_DRAFT,
  acceptPendingDraft,
  appDraftSync,
  clearDraft,
  draftEnv,
  flushDrafts,
  focusDraft,
  persistDrafts,
  resetDrafts,
  restoreDrafts,
  setDraftText,
  useDrafts,
} from '../src/state/drafts';

const ME = 'dev_me';
const MAC = 'dev_mac';
const SCOPE = 'user_1.org_1';
let clock = 1_000_000;

const rec = (over: Partial<DraftRecord> = {}): DraftRecord => ({
  text: 'hello',
  updatedMs: 100,
  deviceId: ME,
  synced: true,
  seenMs: 100,
  ...over,
});
const text = (key: string) => useDrafts.getState().records[key]?.text ?? '';

beforeEach(() => {
  resetDrafts();
  clock = 1_000_000;
  draftEnv.now = () => clock;
  draftEnv.me = () => ME;
});

afterEach(() => {
  draftEnv.now = () => Date.now();
});

describe('merge rules (last writer wins)', () => {
  it('applies a newer remote when the composer is not focused', () => {
    const m = mergeRemote(
      rec(),
      undefined,
      { text: 'from mac', updatedMs: 200, deviceId: MAC, from: 'Mac' },
      false,
      ME,
    );
    expect(m.outcome).toBe('applied');
    expect(m.record).toEqual({
      text: 'from mac',
      updatedMs: 200,
      deviceId: MAC,
      synced: true,
      seenMs: 200,
    });
  });

  it('holds a newer remote as pending while focused, unless the text is the same', () => {
    const m = mergeRemote(
      rec(),
      undefined,
      { text: 'from mac', updatedMs: 200, deviceId: MAC, from: 'Mac' },
      true,
      ME,
    );
    expect(m.outcome).toBe('pending');
    expect(m.record?.text).toBe('hello');
    expect(m.record?.seenMs).toBe(200);
    expect(m.pending).toMatchObject({ text: 'from mac', from: 'Mac' });
    const same = mergeRemote(
      rec(),
      undefined,
      { text: 'hello', updatedMs: 200, deviceId: MAC, from: 'Mac' },
      true,
      ME,
    );
    expect(same.outcome).toBe('applied');
    expect(same.record?.deviceId).toBe(MAC);
  });

  it('ignores an older remote and breaks a tie by device id', () => {
    expect(
      mergeRemote(
        rec(),
        undefined,
        { text: 'old', updatedMs: 99, deviceId: MAC, from: 'Mac' },
        false,
        ME,
      ).outcome,
    ).toBe('ignored');
    // Same ms: the greater device id wins ('dev_me' > 'dev_mac').
    expect(
      mergeRemote(
        rec(),
        undefined,
        { text: 'tie', updatedMs: 100, deviceId: MAC, from: 'Mac' },
        false,
        ME,
      ).outcome,
    ).toBe('ignored');
    expect(
      mergeRemote(
        rec({ deviceId: MAC }),
        undefined,
        { text: 'tie', updatedMs: 100, deviceId: 'dev_zz', from: 'Z' },
        false,
        ME,
      ).outcome,
    ).toBe('applied');
  });

  it('applies a clearing as an empty draft', () => {
    const m = mergeRemote(
      rec(),
      undefined,
      { text: null, updatedMs: 200, deviceId: MAC, from: 'Mac' },
      false,
      ME,
    );
    expect(m.record).toMatchObject({ text: '', synced: true });
  });

  it('stamps a local edit after anything seen, whatever the clock', () => {
    // The Mac's clock runs an hour ahead: its draft is seen here, then edited.
    appDraftSync.remote('rs_a', {
      text: 'mac',
      updatedMs: clock + 3_600_000,
      deviceId: MAC,
      from: 'Mac',
    });
    setDraftText('rs_a', 'mac, then me');
    const r = useDrafts.getState().records.rs_a!;
    expect(r.updatedMs).toBe(clock + 3_600_001);
    expect(r.synced).toBe(false);
    // The Mac's copy of the old draft comes back: it loses.
    appDraftSync.remote('rs_a', {
      text: 'mac',
      updatedMs: clock + 3_600_000,
      deviceId: MAC,
      from: 'Mac',
    });
    expect(text('rs_a')).toBe('mac, then me');
    expect(editStamp(undefined, 5)).toBe(5);
    expect(editStamp(rec({ seenMs: 900 }), 5)).toBe(901);
  });
});

describe('drafts store', () => {
  it('keeps each space its own text when switching', () => {
    setDraftText('rs_a', 'one');
    setDraftText('rs_b', 'two');
    expect(text('rs_a')).toBe('one');
    expect(text('rs_b')).toBe('two');
  });

  it('keeps attachments per composer when switching spaces', () => {
    resetAttachments();
    addAttachment('rs_a', {
      name: 'a.png',
      mime: 'image/png',
      size: 1,
      uri: null,
    });
    addAttachment('rs_b', {
      name: 'b.txt',
      mime: 'text/plain',
      size: 1,
      uri: null,
    });
    clearAttachments('rs_b');
    expect(useAttachments.getState().lists.rs_a).toHaveLength(1);
  });

  it('emits a delayed put on typing and an immediate clearing on send', () => {
    const seen: [string | null, boolean][] = [];
    const off = appDraftSync.onLocal((k, now) => seen.push([k, now]));
    setDraftText('rs_a', 'hi');
    setDraftText('rs_a', 'hi'); // unchanged: nothing
    clearDraft('rs_a');
    setDraftText(HOME_DRAFT, 'home only');
    off();
    expect(seen).toEqual([
      ['rs_a', false],
      ['rs_a', true],
    ]);
    expect(useDrafts.getState().records.rs_a).toMatchObject({
      text: '',
      synced: false,
    });
    expect(appDraftSync.unsynced()).toEqual(['rs_a']);
  });

  it('shows the hint while focused, takes the draft on Use or on blur', () => {
    setDraftText('rs_a', 'mine');
    focusDraft('rs_a', true);
    appDraftSync.remote('rs_a', {
      text: 'theirs',
      updatedMs: clock + 10,
      deviceId: MAC,
      from: 'Mac',
    });
    expect(text('rs_a')).toBe('mine');
    expect(useDrafts.getState().pending.rs_a?.from).toBe('Mac');
    acceptPendingDraft('rs_a');
    expect(text('rs_a')).toBe('theirs');
    expect(useDrafts.getState().pending.rs_a).toBeUndefined();

    appDraftSync.remote('rs_a', {
      text: 'newer',
      updatedMs: clock + 20,
      deviceId: MAC,
      from: 'Mac',
    });
    expect(text('rs_a')).toBe('theirs');
    focusDraft('rs_a', false);
    expect(text('rs_a')).toBe('newer');
    expect(useDrafts.getState().focused).toBeNull();
  });

  it('drops the pending draft on blur once typed over', () => {
    setDraftText('rs_a', 'mine');
    focusDraft('rs_a', true);
    appDraftSync.remote('rs_a', {
      text: 'theirs',
      updatedMs: clock + 10,
      deviceId: MAC,
      from: 'Mac',
    });
    setDraftText('rs_a', 'mine, more');
    focusDraft('rs_a', false);
    expect(text('rs_a')).toBe('mine, more');
    expect(useDrafts.getState().pending.rs_a).toBeUndefined();
  });

  it('marks a put synced only if the record is unchanged', () => {
    setDraftText('rs_a', 'one');
    const at = useDrafts.getState().records.rs_a!.updatedMs;
    clock += 5;
    setDraftText('rs_a', 'two');
    appDraftSync.synced('rs_a', at, ME);
    expect(useDrafts.getState().records.rs_a!.synced).toBe(false);
    appDraftSync.synced(
      'rs_a',
      useDrafts.getState().records.rs_a!.updatedMs,
      ME,
    );
    expect(useDrafts.getState().records.rs_a!.synced).toBe(true);
  });

  it('survives a restart, per account, and debounces writes', async () => {
    const storage = memoryStorage();
    const store = draftsStore(storage, () => clock);
    await restoreDrafts(store, SCOPE);
    const off = persistDrafts(store, 5);
    setDraftText('rs_a', 'kept');
    setDraftText(HOME_DRAFT, 'next space');
    appDraftSync.taken(42);
    expect(await storage.get(draftsKey(SCOPE))).toBeNull();
    flushDrafts();
    await new Promise((r) => setTimeout(r, 0));
    expect(await storage.get(draftsKey(SCOPE))).not.toBeNull();
    off();

    resetDrafts();
    await restoreDrafts(store, 'user_2.org_1');
    expect(text('rs_a')).toBe('');
    resetDrafts();
    await restoreDrafts(store, SCOPE);
    expect(text('rs_a')).toBe('kept');
    expect(text(HOME_DRAFT)).toBe('next space');
    expect(useDrafts.getState().sinceMs).toBe(42);
    expect(appDraftSync.scope()).toBe(SCOPE);
  });

  it('drops drafts after 30 days without a write', () => {
    const now = 10 * DRAFT_TTL_MS;
    const kept = pruneDrafts(
      {
        old: rec({ updatedMs: now - DRAFT_TTL_MS - 1 }),
        fresh: rec({ updatedMs: now - 1000 }),
      },
      now,
    );
    expect(Object.keys(kept)).toEqual(['fresh']);
    const text = JSON.stringify({
      v: 1,
      sinceMs: 3,
      drafts: {
        old: rec({ updatedMs: now - DRAFT_TTL_MS - 1 }),
        fresh: rec({ updatedMs: now - 1000 }),
        bad: { text: 5 },
      },
    });
    expect(Object.keys(parseDrafts(text, now).records)).toEqual(['fresh']);
    expect(parseDrafts('nope', now).records).toEqual({});
  });

  it('names draft keys as the spec says', () => {
    expect(spaceDraftKey('rs_abc')).toBe('rs_abc');
    expect(spaceDraftKey('pending_1')).toBe('#space/pending_1');
    expect(computerDraftKey('dev_m', 'abc123', 'rs_x')).toBe('rs_x');
    expect(computerDraftKey('dev_m', 'abc123', null)).toBe('dev_m/abc123');
    expect(computerDraftKey(null, 'abc123', null)).toBe('#sub//abc123');
  });
});
