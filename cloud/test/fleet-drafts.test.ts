// Protocol 14: composer drafts, one sealed record per (user, space), last
// writer wins, passed to the user's other devices (docs/fleet.md "Drafts").
// The cloud checks shape and signature and never reads the ciphertext.
import { describe, expect, it } from 'vitest';
import type { DraftBody, SignedEnvelope } from '../src/gen/fleet';
import vectors from '../src/gen/fleet-vectors.json';
import {
  DRAFT_TTL_MS,
  MAX_DRAFT_ENVELOPE_BYTES,
  MAX_DRAFTS_PER_USER,
} from '../src/fleet/limits';
import {
  BadMessage,
  parseClient,
  peekDraft,
  verifyEnvelope,
} from '../src/fleet/wire';
import { Harness, startSpace, type Device } from './fleet-harness';

const SPACE = 'rs_00000000-0000-4000-8000-0000000000aa';
/** A real sealed part (the Rust vectors'): the cloud only bounds it. */
const SEALED = (JSON.parse(vectors.drafts.envelope.body) as DraftBody).sealed!;

async function draft(
  d: Device,
  o: {
    space?: string;
    ms?: number;
    sealed?: DraftBody['sealed'];
    as?: string;
    domain?: 'draft' | 'event';
  } = {},
): Promise<SignedEnvelope> {
  const body: DraftBody = {
    space: o.space ?? SPACE,
    device_id: o.as ?? d.id!,
    updated_ms: o.ms ?? d.h.now,
    sealed: o.sealed === undefined ? SEALED : o.sealed,
  };
  return d.seal(o.domain ?? 'draft', body, o.as);
}

async function put(d: Device, env: SignedEnvelope) {
  await d.send({ type: 'draft_put', envelope: env });
}

const lists = (d: Device) => d.take('drafts').map((m) => m.list);
const errors = (d: Device) => d.take('error').map((e) => e.code);

function rows(h: Harness) {
  return h.db.prepare('SELECT * FROM drafts ORDER BY user_id, space').all() as {
    user_id: string;
    space: string;
    updated_ms: number;
    device_id: string;
    envelope: string;
  }[];
}

async function setup() {
  const h = new Harness();
  const mac = await h.device('user_1', 'mac');
  const phone = await h.phone('user_1');
  const web = await h.phone('user_1', 'web');
  web.infoOver = { ...web.infoOver, kind: 'web' };
  for (const d of [mac, phone, web]) await d.connect();
  for (const d of [mac, phone, web]) d.clear();
  return { h, mac, phone, web };
}

describe('wire', () => {
  it('verifies the Rust vector under the draft domain only', async () => {
    const env = vectors.drafts.envelope;
    const pk = vectors.drafts.writer.public_key;
    expect(await verifyEnvelope(pk, env, 'draft')).toBe(true);
    expect(await verifyEnvelope(pk, env, 'event')).toBe(false);
    expect(peekDraft(env.body)).toEqual({
      space: SPACE,
      device_id: vectors.drafts.writer.device_id,
      updated_ms: vectors.drafts.updated_ms,
    });
    expect(await verifyEnvelope(pk, vectors.drafts.cleared, 'draft')).toBe(
      true,
    );
  });

  it('bounds the body as DraftBody::validate does', () => {
    const body = (over: Record<string, unknown>) =>
      JSON.stringify({
        space: SPACE,
        device_id: 'dev_1',
        updated_ms: 1,
        sealed: SEALED,
        ...over,
      });
    const code = (b: string) => {
      try {
        peekDraft(b);
        return 'ok';
      } catch (e) {
        return (e as BadMessage).code;
      }
    };
    expect(code(body({}))).toBe('ok');
    expect(code(body({ sealed: null }))).toBe('ok');
    expect(code(body({ space: 'a/b:c.d-e_f' }))).toBe('ok');
    expect(code(body({ space: '' }))).toBe('fleet.invalid');
    expect(code(body({ space: 'has space' }))).toBe('fleet.invalid');
    expect(code(body({ space: 'x'.repeat(161) }))).toBe('fleet.invalid');
    expect(code(body({ updated_ms: 0 }))).toBe('fleet.invalid');
    expect(code(body({ device_id: '' }))).toBe('fleet.invalid');
    expect(code(body({ sealed: { ...SEALED, eph_pk: 'AAAA' } }))).toBe(
      'fleet.invalid',
    );
    expect(code(body({ sealed: { ...SEALED, nonce: '!!' } }))).toBe(
      'fleet.invalid',
    );
    expect(code(body({ sealed: { ...SEALED, keys: [] } }))).toBe(
      'fleet.invalid',
    );
    const key = SEALED.keys[0]!;
    expect(code(body({ sealed: { ...SEALED, keys: [key, key] } }))).toBe(
      'fleet.invalid',
    );
    const many = Array.from({ length: 21 }, (_, i) => ({
      ...key,
      device_id: `dev_${i}`,
    }));
    expect(code(body({ sealed: { ...SEALED, keys: many } }))).toBe(
      'fleet.invalid',
    );
    expect(code(body({ sealed: { ...SEALED, keys: many.slice(0, 20) } }))).toBe(
      'ok',
    );
    expect(
      code(
        body({ sealed: { ...SEALED, keys: [{ ...key, wrapped: 'AAAA' }] } }),
      ),
    ).toBe('fleet.invalid');
    expect(code('not json')).toBe('fleet.invalid');
  });

  it('takes draft frames from 14 only', () => {
    const env = vectors.drafts.envelope;
    const putFrame = JSON.stringify({ type: 'draft_put', envelope: env });
    const syncFrame = JSON.stringify({ type: 'drafts_sync', since_ms: 0 });
    expect(parseClient(putFrame, 14).type).toBe('draft_put');
    expect(parseClient(syncFrame, 14)).toEqual({
      type: 'drafts_sync',
      since_ms: 0,
    });
    for (const f of [putFrame, syncFrame]) {
      expect(() => parseClient(f, 13)).toThrow(BadMessage);
    }
  });
});

describe('draft_put', () => {
  it('keeps the record and passes it, byte for byte, to the other devices', async () => {
    const { h, mac, phone, web } = await setup();
    const env = await draft(mac);
    await put(mac, env);
    expect(lists(mac)).toEqual([]);
    expect(errors(mac)).toEqual([]);
    expect(lists(phone)).toEqual([[env]]);
    expect(lists(web)).toEqual([[env]]);
    const [row] = rows(h);
    expect(row).toMatchObject({
      user_id: 'user_1',
      space: SPACE,
      updated_ms: h.now,
      device_id: mac.id,
    });
    expect(JSON.parse(row!.envelope)).toEqual(env);
    // What's kept and sent is the envelope put: ciphertext, never text.
    const all = JSON.stringify([rows(h), env]);
    expect(all).not.toContain(vectors.drafts.text);
    expect(all).not.toContain('Fix the login');
    expect(all).toContain(SEALED.ciphertext);
  });

  it('keeps a clearing as a row: an older copy can’t come back', async () => {
    const { h, mac, phone } = await setup();
    await put(mac, await draft(mac, { ms: h.now - 10 }));
    const clear = await draft(mac, { sealed: null });
    await put(mac, clear);
    expect(rows(h)).toHaveLength(1);
    expect(JSON.parse(rows(h)[0]!.envelope)).toEqual(clear);
    phone.clear();
    const old = await draft(phone, { ms: h.now - 5 });
    await put(phone, old);
    expect(lists(phone)).toEqual([[clear]]);
    expect(JSON.parse(rows(h)[0]!.envelope)).toEqual(clear);
  });

  it('last writer wins: an older put bounces the kept one back to its sender only', async () => {
    const { h, mac, phone, web } = await setup();
    const newer = await draft(mac, { ms: h.now });
    await put(mac, newer);
    for (const d of [mac, phone, web]) d.clear();
    await put(phone, await draft(phone, { ms: h.now - 1 }));
    expect(lists(phone)).toEqual([[newer]]);
    expect(lists(mac)).toEqual([]);
    expect(lists(web)).toEqual([]);
    expect(JSON.parse(rows(h)[0]!.envelope)).toEqual(newer);
  });

  it('breaks an equal time by the device id', async () => {
    const { h, mac, phone } = await setup();
    const [lo, hi] = [mac, phone].sort((a, b) => (a.id! < b.id! ? -1 : 1));
    const fromHi = await draft(hi!, { ms: h.now });
    await put(hi!, fromHi);
    lo!.clear();
    hi!.clear();
    await put(lo!, await draft(lo!, { ms: h.now }));
    expect(lists(lo!)).toEqual([[fromHi]]);
    expect(rows(h)[0]!.device_id).toBe(hi!.id);
    // The greater id wins over the lesser at the same time.
    const { h: h2, mac: m2, phone: p2 } = await setup();
    const [lo2, hi2] = [m2, p2].sort((a, b) => (a.id! < b.id! ? -1 : 1));
    await put(lo2!, await draft(lo2!, { ms: h2.now }));
    const win = await draft(hi2!, { ms: h2.now });
    await put(hi2!, win);
    expect(rows(h2)[0]!.device_id).toBe(hi2!.id);
    expect(lists(lo2!)).toEqual([[win]]);
  });

  it('refuses an envelope over 48 KiB', async () => {
    const { h, mac, phone } = await setup();
    const env = await draft(mac);
    const big = {
      ...env,
      body: env.body + ' '.repeat(MAX_DRAFT_ENVELOPE_BYTES),
    };
    await put(mac, big);
    expect(errors(mac)).toEqual(['fleet.too_large']);
    expect(rows(h)).toEqual([]);
    expect(lists(phone)).toEqual([]);
  });

  it('refuses a bad signature, another writer, a malformed body, a future time', async () => {
    const { h, mac, phone } = await setup();
    const good = await draft(mac);
    await put(mac, {
      ...good,
      signature: (await draft(mac, { ms: 1 })).signature,
    });
    await put(mac, await draft(mac, { domain: 'event' }));
    // Signed by mac, but as the phone; then the phone putting mac's record.
    await put(mac, await draft(mac, { as: phone.id! }));
    await put(phone, good);
    await put(mac, await draft(mac, { space: 'no spaces' }));
    await put(mac, await draft(mac, { ms: h.now + 5 * 60_000 + 1 }));
    await put(mac, await draft(mac, { sealed: { ...SEALED, keys: [] } }));
    expect([...errors(mac), ...errors(phone)]).toEqual([
      'fleet.bad_signature',
      'fleet.bad_signature',
      'fleet.invalid',
      'fleet.invalid',
      'fleet.invalid',
      'fleet.invalid',
      'fleet.invalid',
    ]);
    expect(rows(h)).toEqual([]);
    expect(lists(phone)).toEqual([]);
    // Within the skew is fine.
    await put(mac, await draft(mac, { ms: h.now + 5 * 60_000 }));
    expect(rows(h)).toHaveLength(1);
  });

  it('stays within the user', async () => {
    const { h, mac, phone } = await setup();
    const other = await h.device('user_2', 'their-mac');
    await other.connect();
    other.clear();
    await put(mac, await draft(mac));
    expect(lists(other)).toEqual([]);
    await other.send({ type: 'drafts_sync', since_ms: 0 });
    expect(lists(other)).toEqual([[]]);
    // Their own put under the same key is their own row; mine stays.
    const theirs = await draft(other, { ms: h.now - 100 });
    await put(other, theirs);
    expect(lists(other)).toEqual([]);
    expect(lists(phone)).toEqual([[JSON.parse(rows(h)[0]!.envelope)]]);
    phone.clear();
    expect(rows(h).map((r) => r.user_id)).toEqual(['user_1', 'user_2']);
    expect(lists(phone)).toEqual([]);
  });

  it('rate limits a connection', async () => {
    const { mac } = await setup();
    const env = await draft(mac);
    for (let i = 0; i < 61; i++) await put(mac, env);
    expect(errors(mac)).toEqual(['fleet.rate_limited']);
    mac.h.now += 1000;
    mac.clear();
    await put(mac, env);
    await put(mac, env);
    await put(mac, env);
    expect(errors(mac)).toEqual(['fleet.rate_limited']);
  });
});

describe('drafts_sync', () => {
  it('answers newest first, 4 a frame; one empty frame when none', async () => {
    const { h, mac, phone } = await setup();
    await phone.send({ type: 'drafts_sync', since_ms: 0 });
    expect(lists(phone)).toEqual([[]]);
    const put6: SignedEnvelope[] = [];
    for (let i = 0; i < 6; i++) {
      const env = await draft(mac, { space: `rs_${i}`, ms: h.now + i });
      put6.push(env);
      await put(mac, env);
    }
    phone.clear();
    await phone.send({ type: 'drafts_sync', since_ms: 0 });
    const got = lists(phone);
    expect(got.map((l) => l.length)).toEqual([4, 2]);
    expect(got.flat()).toEqual([...put6].reverse());
    await phone.send({ type: 'drafts_sync', since_ms: h.now + 3 });
    expect(lists(phone)).toEqual([[put6[5], put6[4]]]);
  });

  it('skips drafts older than 30 days', async () => {
    const { h, mac, phone } = await setup();
    await put(mac, await draft(mac, { space: 'rs_old' }));
    h.now += DRAFT_TTL_MS;
    await put(mac, await draft(mac, { space: 'rs_new' }));
    phone.clear();
    await phone.send({ type: 'drafts_sync', since_ms: 0 });
    const got = lists(phone).flat();
    expect(got.map((e) => (JSON.parse(e.body) as DraftBody).space)).toEqual([
      'rs_new',
    ]);
  });
});

describe('older protocols', () => {
  it('a device on 13 gets no drafts, and its draft frames are bad_message', async () => {
    const { h, mac } = await setup();
    const old = await h.device('user_1', 'old-mac');
    old.protocol = 13;
    await old.connect();
    old.clear();
    await put(mac, await draft(mac));
    expect(lists(old)).toEqual([]);
    await put(old, await draft(old));
    await old.send({ type: 'drafts_sync', since_ms: 0 });
    expect(errors(old)).toEqual(['fleet.bad_message', 'fleet.bad_message']);
    expect(lists(old)).toEqual([]);
    expect(rows(h)).toHaveLength(1);
  });
});

describe('pruning', () => {
  it('drops drafts 30 days old and past 500 per user, oldest first, on the alarm', async () => {
    const { h, mac } = await setup();
    await put(mac, await draft(mac, { space: 'rs_old' }));
    h.now += DRAFT_TTL_MS - 1000;
    const ins = h.db.prepare(
      `INSERT INTO drafts (user_id, space, updated_ms, device_id, envelope)
       VALUES (?, ?, ?, ?, '{}')`,
    );
    for (let i = 0; i < MAX_DRAFTS_PER_USER + 2; i++) {
      ins.all('user_1', `k${i}`, h.now + i, mac.id!);
    }
    ins.all('user_2', 'k0', h.now - 1, 'dev_x');
    await h.tick(1000);
    const left = rows(h);
    expect(left.some((r) => r.space === 'rs_old')).toBe(false);
    const mine = left.filter((r) => r.user_id === 'user_1').map((r) => r.space);
    expect(mine).toHaveLength(MAX_DRAFTS_PER_USER);
    expect(mine).not.toContain('k0');
    expect(mine).not.toContain('k1');
    expect(mine).toContain('k2');
    expect(left.filter((r) => r.user_id === 'user_2')).toHaveLength(1);
  });

  it('drops the user’s rs_ draft when its space is archived or forgotten', async () => {
    const h = new Harness();
    const mac = await h.device('user_1', 'mac');
    const phone = await h.phone('user_1');
    await mac.connect();
    await phone.connect();
    await startSpace(phone, mac, 'rs_a');
    await startSpace(phone, mac, 'rs_b');
    for (const sp of ['rs_a', 'rs_b', 'rs_keep', `${mac.id}/local`]) {
      await put(phone, await draft(phone, { space: sp }));
    }
    await mac.emit('rs_a', 1, { kind: 'status', status: 'idle' });
    expect(rows(h)).toHaveLength(4);
    await mac.emit('rs_a', 2, { kind: 'status', status: 'stopped' });
    expect(rows(h).map((r) => r.space)).not.toContain('rs_a');
    // The host removed: its spaces are forgotten, their drafts too.
    await mac.disconnect();
    await phone.send({ type: 'remove_device', device_id: mac.id! });
    expect(
      rows(h)
        .map((r) => r.space)
        .sort(),
    ).toEqual([`${mac.id}/local`, 'rs_keep'].sort());
  });
});
