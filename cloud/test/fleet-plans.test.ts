// Plan limits in the relay (src/fleet/plan-gate.ts, docs/cloud.md "Plan
// limits"): devices, the phone's history, file size and retention, each
// with PLANS_ENFORCE on and off, from an in-memory plan source.
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { verifyAccessToken } from '../src/auth';
import {
  answerBlobQuota,
  BLOB_PLAIN_CHUNK_BYTES,
  BLOB_TAG_BYTES,
  BlobQuota,
  CHUNKS_HEADER,
  purgeBlobs,
  retentionPrefix,
  type BlobBucket,
} from '../src/fleet/blobs';
import { close, MAX_DEVICES_PER_USER } from '../src/fleet/limits';
import { CALLER_HEADER, readCaller } from '../src/fleet/org-hub';
import {
  deviceCap,
  limitMessage,
  PLAN_CACHE_MS,
  PlanGate,
  type OrgPlan,
  type PlanGateDeps,
} from '../src/fleet/plan-gate';
import type { RemoteSpaceEvent } from '../src/gen/fleet';
import { handle, type Deps } from '../src/index';
import {
  limitsFor,
  PLANS,
  PRICING_URL,
  type Limits,
  type PlanId,
} from '../src/plans/contract';
import { Logger, type LogRecord } from '../src/telemetry/log';
import { FakeWorkos } from './fake-workos';
import { Harness, startSpace, type Device } from './fleet-harness';
import { API, CLIENT, signer } from './keys';
import { FakeR2 } from './workers-fakes';

const DAY = 24 * 3_600_000;

const orgPlan = (plan: PlanId, seats = 1, over: Partial<Limits> = {}) =>
  ({ plan, limits: { ...limitsFor(plan, seats), ...over } }) as OrgPlan;

/** A plan source the test steers, and what was logged. */
function planSource(o: {
  plan?: OrgPlan;
  enforce?: boolean;
  now: () => number;
}) {
  const logs: LogRecord[] = [];
  const log = new Logger({ local: (r) => logs.push(r), remote: () => {} });
  const state = {
    plan: o.plan ?? orgPlan('free'),
    fail: false,
    calls: [] as string[],
  };
  const deps: PlanGateDeps = {
    planLimits: async (org) => {
      state.calls.push(org);
      if (state.fail) throw new Error('plans down');
      return state.plan;
    },
    enforce: o.enforce ?? true,
    now: o.now,
    log,
  };
  const plans = new PlanGate(deps);
  const msgs = (msg: string) => logs.filter((r) => r.msg === msg);
  return { plans, deps, state, logs, log, msgs };
}

function fleet(o: { plan?: OrgPlan; enforce?: boolean } = {}) {
  const holder: { h?: Harness } = {};
  const src = planSource({ ...o, now: () => holder.h!.now });
  const h = new Harness(undefined, { plans: src.plans, log: src.log });
  holder.h = h;
  return { h, ...src };
}

/** A device's hello: welcomed, or how it was refused. */
async function hello(d: Device) {
  try {
    await d.connect();
    return 'ok' as const;
  } catch {
    const err = d.take('error')[0];
    return {
      code: err?.code,
      message: err?.message,
      close: d.conn.closedWith,
    };
  }
}

/** `n` new devices of `user` (each disconnected after: the socket cap). */
async function register(h: Harness, n: number, user = 'user_1') {
  const out: Device[] = [];
  for (let i = 0; i < n; i++) {
    const d = await h.device(user, `mac${i}`);
    expect(await hello(d)).toBe('ok');
    await d.disconnect();
    out.push(d);
  }
  return out;
}

describe('plan: devices', () => {
  it('refuses a new device past the plan with plan.limit_reached, 4003', async () => {
    const f = fleet();
    await register(f.h, 3);
    const fourth = await f.h.device('user_1', 'fourth');
    const msg = `devices: at most 3 devices on Free ${PRICING_URL}`;
    expect(await hello(fourth)).toEqual({
      code: 'plan.limit_reached',
      message: msg,
      close: { code: close.FORBIDDEN, reason: 'plan.limit_reached' },
    });
    expect(msg).toBe(limitMessage('devices', 'at most 3 devices on Free'));
    expect(f.msgs('plan refused')[0]?.attrs).toMatchObject({
      limit: 'devices',
      plan: 'free',
    });
    // Another user of the org counts their own.
    await register(f.h, 3, 'user_2');
  });

  it('never kicks devices registered before (grandfathered)', async () => {
    const f = fleet({ enforce: false });
    const five = await register(f.h, 5);
    // Off: today's limits, logged once (throttled) as what a plan would do.
    expect(f.msgs('plan would refuse')).toHaveLength(1);
    expect(f.msgs('plan would refuse')[0]?.attrs).toMatchObject({
      code: 'plan.limit_reached',
      limit: 'devices',
      plan: 'free',
    });
    f.deps.enforce = true;
    for (const d of five) {
      expect(await hello(d)).toBe('ok');
      await d.disconnect();
    }
    // A device that lost its id but kept its key is no new device either.
    expect(await hello(five[0]!).then(() => five[0]!.disconnect())).toBe(
      undefined,
    );
    five[0]!.id = undefined;
    expect(await hello(five[0]!)).toBe('ok');
    await five[0]!.disconnect();
    const sixth = await f.h.device('user_1', 'sixth');
    expect(await hello(sixth)).toMatchObject({ code: 'plan.limit_reached' });
  });

  it("doesn't count the cloud's own mcp device", async () => {
    const f = fleet();
    f.h.db
      .prepare(
        `INSERT INTO devices
         (device_id, user_id, public_key, info, generation, last_seen_ms)
         VALUES ('dev_mcp', 'user_1', 'k', ?, 1, 0)`,
      )
      .all(JSON.stringify({ kind: 'mcp' }));
    await register(f.h, 3);
  });

  it('Team: 10 devices per user, at most the relay cap on any plan', async () => {
    const f = fleet({ plan: orgPlan('team', 5) });
    await register(f.h, 10);
    const d = await f.h.device('user_1', 'eleventh');
    expect(await hello(d)).toMatchObject({
      code: 'plan.limit_reached',
      message: `devices: at most 10 devices on Team ${PRICING_URL}`,
    });
    expect(deviceCap({ ...PLANS.team.limits, devices: 500 })).toBe(
      MAX_DEVICES_PER_USER,
    );
  });

  it('caches the plan 60 s; an upgrade lands after', async () => {
    const f = fleet();
    await register(f.h, 3);
    expect(f.state.calls).toEqual(['org_1']);
    f.state.plan = orgPlan('pro');
    const d = await f.h.device('user_1', 'fourth');
    expect(await hello(d)).toMatchObject({ code: 'plan.limit_reached' });
    f.h.now += PLAN_CACHE_MS;
    const e = await f.h.device('user_1', 'fifth');
    expect(await hello(e)).toBe('ok');
    expect(f.state.calls).toEqual(['org_1', 'org_1']);
  });

  it('fails open when the plan source fails', async () => {
    const f = fleet();
    f.state.fail = true;
    await register(f.h, 5);
    expect(f.msgs('plan lookup failed')).toHaveLength(1);
  });

  it('no plan source: today exactly', async () => {
    const h = new Harness();
    await register(h, 5);
  });
});

describe('plan: history for the phone', () => {
  const status = (s: string) =>
    ({ kind: 'status', status: s }) as RemoteSpaceEvent;
  const mirror = (model: string, id: string) =>
    ({ kind: 'mirror', model, id, data: { id } }) as RemoteSpaceEvent;
  const rows = (h: Harness, table: string, space: string) =>
    h.db
      .prepare(`SELECT * FROM ${table} WHERE space = ? ORDER BY rowid`)
      .all(space) as Record<string, unknown>[];

  async function spaces(f: ReturnType<typeof fleet>) {
    const mac1 = await f.h.device('user_1', 'mac1');
    const mac2 = await f.h.device('user_1', 'mac2');
    await mac1.connect();
    await mac2.connect();
    for (const sp of ['rs_old', 'rs_running', 'rs_recent']) {
      await startSpace(mac1, mac2, sp);
      await mac2.emit(sp, 1, mirror('space', sp));
      await mac2.emit(sp, 2, mirror('chat_message', `${sp}_m1`));
      await mac2.emit(sp, 3, mirror('sub_space', `${sp}_c`));
    }
    await mac2.emit('rs_old', 4, status('idle'));
    await mac2.emit('rs_running', 4, status('running'));
    f.h.now += 8 * DAY;
    await mac2.emit('rs_recent', 4, status('stopped'));
    return { mac1, mac2 };
  }

  it('prunes events and messages of spaces finished past historyDays', async () => {
    const f = fleet();
    const { mac1 } = await spaces(f);
    await mac1.disconnect();
    await mac1.connect(); // a hello prunes
    expect(rows(f.h, 'events', 'rs_old')).toEqual([]);
    expect(rows(f.h, 'mirrors', 'rs_old').map((m) => m['model'])).toEqual([
      'space',
      'sub_space',
    ]);
    const sp = rows(f.h, 'spaces', 'rs_old')[0]!;
    expect([sp['lost_to'], sp['bytes'], sp['started']]).toEqual([
      4,
      0,
      sp['started'],
    ]);
    expect(sp['mirror_bytes']).toBeGreaterThan(0);
    // Still running, or finished within the 7 days: kept.
    expect(rows(f.h, 'events', 'rs_running')).toHaveLength(1);
    expect(rows(f.h, 'mirrors', 'rs_running')).toHaveLength(3);
    expect(rows(f.h, 'events', 'rs_recent')).toHaveLength(1);
    expect(f.msgs('history pruned')[0]?.attrs).toMatchObject({
      spaces: 1,
      plan: 'free',
      history_days: 7,
    });
    // The phone sees the rows that stay and gaps where history went.
    await mac1.send({ type: 'subscribe', space: 'rs_old', since: 0 });
    expect(mac1.stream()).toEqual([1, 'gap2-2', 3, 'gap4-4']);
  });

  it('the alarm prunes too, and a space pruned never stays due', async () => {
    const f = fleet();
    await spaces(f);
    await f.h.hub.alarm();
    expect(rows(f.h, 'events', 'rs_old')).toEqual([]);
    expect(rows(f.h, 'mirrors', 'rs_old')).toHaveLength(2);
    f.logs.length = 0;
    await f.h.hub.alarm();
    expect(f.msgs('history pruned')).toEqual([]);
    expect(f.msgs('fleet alarm stuck')).toEqual([]);
  });

  it('off: kept, logged as what the plan would prune', async () => {
    const f = fleet({ enforce: false });
    await spaces(f);
    await f.h.hub.alarm();
    expect(rows(f.h, 'mirrors', 'rs_old')).toHaveLength(3);
    expect(f.msgs('plan would refuse')[0]?.attrs).toMatchObject({
      limit: 'history',
      plan: 'free',
    });
  });

  it('Team keeps 90 days', async () => {
    const f = fleet({ plan: orgPlan('team', 3) });
    await spaces(f);
    await f.h.hub.alarm();
    expect(rows(f.h, 'mirrors', 'rs_old')).toHaveLength(3);
  });
});

// ─── Blobs ──────────────────────────────────────────────────────────────────

const ORIGIN = 'https://cloud.test';
const BLOB = 'c'.repeat(32);

interface PlanErrorBody {
  code: string;
  error: { code: string; message: string; limit: string; upgrade_url: string };
}

async function blobs(o: { plan?: OrgPlan; enforce?: boolean } = {}) {
  const { keys, sign } = await signer();
  const r2 = new FakeR2();
  const db = new DatabaseSync(':memory:');
  const now = Date.UTC(2026, 11, 1, 12);
  const quota = new BlobQuota(
    { exec: (q, ...b) => db.prepare(q).all(...b) as Record<string, unknown>[] },
    () => now,
  );
  const src = planSource({ ...o, now: () => now });
  const deps: Deps = {
    workos: new FakeWorkos(),
    clientId: CLIENT,
    verify: (t) =>
      verifyAccessToken(t, { apiBase: API, clientId: CLIENT, keys }),
    blobs: r2 as unknown as BlobBucket,
    hub: () => ({
      fetch: async (req) =>
        answerBlobQuota(
          quota,
          readCaller(req.headers.get(CALLER_HEADER))!,
          req,
          src.plans,
        ),
    }),
    limit: async () => true,
  };
  const token = await sign({ sub: 'user_1', org_id: 'org_7' });
  const call = (path: string, init: RequestInit = {}) =>
    handle(
      new Request(`${ORIGIN}${path}`, {
        ...init,
        headers: {
          ...(init.headers as Record<string, string> | undefined),
          authorization: `Bearer ${token}`,
        },
      }),
      () => deps,
      [],
    );
  const put = (i: number, n: number, chunks: number, blob = BLOB) =>
    call(`/v1/fleet/blobs/${blob}/${i}`, {
      method: 'PUT',
      headers: { [CHUNKS_HEADER]: String(chunks), 'content-length': String(n) },
      body: new Uint8Array(n).fill(i + 1) as BodyInit,
    });
  const get = (i: number, blob = BLOB) =>
    call(`/v1/fleet/blobs/${blob}/${i}`, { method: 'GET' });
  const del = (blob = BLOB) =>
    call(`/v1/fleet/blobs/${blob}`, { method: 'DELETE' });
  return { r2, db, src, put, get, del };
}

const MiB = 1024 * 1024;

describe('plan: file size', () => {
  it('refuses at the first PUT a file whose chunk count is over the cap', async () => {
    const s = await blobs();
    // 25 MiB on Free: 7 chunks may be it (> 24 MiB), 8 never are.
    const r = await s.put(5, 10, 8);
    expect(r.status).toBe(402);
    const body = (await r.json()) as PlanErrorBody;
    expect(body).toEqual({
      code: 'plan.limit_reached',
      error: {
        code: 'plan.limit_reached',
        message: `file_size: files up to 25 MiB on Free ${PRICING_URL}`,
        limit: 'file_size',
        upgrade_url: PRICING_URL,
      },
    });
    expect(r.headers.get('x-theodore-error')).toBe('plan.limit_reached');
    expect(s.r2.keys()).toEqual([]);
    expect((await s.put(6, 10, 7)).status).toBe(204);
  });

  it('counts the sealed bytes per blob: the chunk that crosses it is refused', async () => {
    const cap = BLOB_PLAIN_CHUNK_BYTES + 10;
    const s = await blobs({
      plan: orgPlan('free', 1, { fileMaxBytes: cap }),
    });
    const full = BLOB_PLAIN_CHUNK_BYTES + BLOB_TAG_BYTES;
    expect((await s.put(0, full, 2)).status).toBe(204);
    // 11 plaintext bytes would make it cap + 1.
    expect((await s.put(1, 11 + BLOB_TAG_BYTES, 2)).status).toBe(402);
    // A retry of the same chunk replaces its count: 10 fits exactly.
    expect((await s.put(1, 10 + BLOB_TAG_BYTES, 2)).status).toBe(204);
    expect((await s.put(1, 10 + BLOB_TAG_BYTES, 2)).status).toBe(204);
  });

  it('off: uploads as today, logged as what the plan would refuse', async () => {
    const s = await blobs({ enforce: false });
    expect((await s.put(0, 10, 64)).status).toBe(204);
    expect(s.src.msgs('plan would refuse')[0]?.attrs).toMatchObject({
      limit: 'file_size',
      plan: 'free',
    });
    expect(s.r2.keys()).toContain(`blobs/org_7/${BLOB}/0`);
  });

  it('Pro: 500 MiB', async () => {
    const s = await blobs({ plan: orgPlan('pro') });
    expect((await s.put(0, 10, 64)).status).toBe(204);
    expect(PLANS.pro.limits.fileMaxBytes).toBeGreaterThan(
      63 * BLOB_PLAIN_CHUNK_BYTES,
    );
    expect(MiB * 25).toBe(PLANS.free.limits.fileMaxBytes);
  });
});

describe('plan: file retention', () => {
  it('a paid plan writes under blobs-30d/, chosen once in the owner mark', async () => {
    const s = await blobs({ plan: orgPlan('pro') });
    expect((await s.put(0, 20, 2)).status).toBe(204);
    // The plan changes mid-upload: the blob keeps its prefix.
    s.src.state.plan = orgPlan('free');
    expect((await s.put(1, 20, 2)).status).toBe(204);
    expect(s.r2.keys()).toEqual([
      `blobs-30d/org_7/${BLOB}/0`,
      `blobs-30d/org_7/${BLOB}/1`,
      `blobs/_owner/${BLOB}`,
    ]);
    expect(
      s.r2.objects.get(`blobs/_owner/${BLOB}`)!.customMetadata,
    ).toMatchObject({ prefix: 'blobs-30d/' });
    expect(new Uint8Array(await (await s.get(1)).arrayBuffer())).toEqual(
      new Uint8Array(20).fill(2),
    );
    // The owner mark (24 h) gone: the chunks are still found.
    s.r2.objects.delete(`blobs/_owner/${BLOB}`);
    expect((await s.get(0)).status).toBe(200);
    expect((await s.del()).status).toBe(204);
    expect(s.r2.keys()).toEqual([]);
  });

  it('Free, and any plan with enforce off: blobs/ (24 h) as today', async () => {
    for (const o of [{}, { plan: orgPlan('pro'), enforce: false }]) {
      const s = await blobs(o);
      expect((await s.put(0, 20, 1)).status).toBe(204);
      expect(s.r2.keys()).toEqual([
        `blobs/_owner/${BLOB}`,
        `blobs/org_7/${BLOB}/0`,
      ]);
    }
    expect(retentionPrefix(1)).toBe('blobs/');
    expect(retentionPrefix(29)).toBe('blobs/');
    expect(retentionPrefix(30)).toBe('blobs-30d/');
  });

  it('a blob from before plans keeps its keys and works on a paid plan', async () => {
    const s = await blobs({ plan: orgPlan('pro') });
    const meta = { uploader: 'user_1', org_id: 'org_7', chunks: '2' };
    await s.r2.put(`blobs/_owner/${BLOB}`, '', { customMetadata: meta });
    await s.r2.put(`blobs/org_7/${BLOB}/0`, new Uint8Array(5).fill(9), {
      customMetadata: meta,
    });
    expect((await s.put(1, 20, 2)).status).toBe(204);
    expect(s.r2.keys()).toEqual([
      `blobs/_owner/${BLOB}`,
      `blobs/org_7/${BLOB}/0`,
      `blobs/org_7/${BLOB}/1`,
    ]);
    expect((await s.get(0)).status).toBe(200);
    expect((await s.get(1)).status).toBe(200);
  });

  it('account deletion purges both prefixes', async () => {
    const s = await blobs({ plan: orgPlan('pro') });
    expect((await s.put(0, 20, 1)).status).toBe(204);
    const old = 'd'.repeat(32);
    await s.r2.put(`blobs/org_7/${old}/0`, new Uint8Array(3), {
      customMetadata: { uploader: 'user_1', org_id: 'org_7', chunks: '1' },
    });
    expect(await purgeBlobs(s.r2 as unknown as BlobBucket, 'org_7', null)).toBe(
      3,
    );
    expect(s.r2.keys()).toEqual([]);
  });
});
