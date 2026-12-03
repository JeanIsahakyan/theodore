// The hub side of cloud spaces (docs/cloud-spaces.md): the cloud device,
// shard sockets, start / wake routing, the lifecycle signals.
import { describe, expect, it } from 'vitest';
import type { DeviceSummary, RemoteRequest, ReplyBody } from '../src/gen/fleet';
import { mintShardToken, type LaunchSpec } from '../src/cloud/contract';
import { CLOUD_WAKE_MS, GRACE_MS } from '../src/fleet/limits';
import { parseClient, peekRequest, verifyEnvelope } from '../src/fleet/wire';
import {
  Harness,
  SHARD_TEST_SECRET,
  refusals,
  replies,
  type Device,
} from './fleet-harness';

const REPO = 'github:acme/widget';
const SPACE = 'rs_0a1b2c3d-0000-4000-8000-000000000001';
const SPACE2 = 'rs_0a1b2c3d-0000-4000-8000-000000000002';

const start = (
  space = SPACE,
  over: Partial<Extract<RemoteRequest['op'], { op: 'start_space' }>> = {},
): RemoteRequest['op'] => ({
  op: 'start_space',
  space,
  project_id: REPO,
  goal: 'fix the build',
  mode: 'edit',
  parent: null,
  depth: 0,
  ...over,
});

async function setup(cloud = true) {
  const h = new Harness(undefined, { cloud });
  const mac = await h.device('user_1', 'mac');
  mac.infoOver = { projects: [{ id: REPO, name: 'widget' }] };
  await mac.connect();
  const cloudId = h.hub.cloud.row('user_1')?.device_id ?? '';
  return { h, mac, cloudId };
}

/** The container of `spec.space`, as the launcher would start it. */
async function shardOf(h: Harness, spec: LaunchSpec, space = spec.space) {
  const d = await h.device(spec.user, 'cloud');
  await d.useSeed(spec.device_seed, h.keyOf(spec.device_id));
  d.shard = { space, device: spec.device_id };
  d.infoOver = {
    kind: 'cloud',
    os: 'linux',
    projects: [],
    max_mode: 'run',
  };
  d.id = spec.device_id;
  return d;
}

/** A started cloud space: launched, its shard connected and the start run. */
async function started(
  h: Harness,
  mac: Device,
  cloudId: string,
  space = SPACE,
) {
  const { reqId } = await mac.request(cloudId, start(space));
  const spec = h.launcher.launches.at(-1)!;
  const shard = await shardOf(h, spec);
  await shard.connect();
  const req = shard.take('request')[0]!;
  await shard.send({
    type: 'claim',
    req_id: reqId,
    generation: req.generation,
  });
  await shard.reply(reqId, {
    outcome: 'ok',
    value: { space, name: 'Fix the build', branch: 'b' },
  });
  shard.take('claim_result');
  mac.take('reply');
  return { shard, spec };
}

const cloudOf = (list: DeviceSummary[]) =>
  list.find((d) => d.info.kind === 'cloud');

describe('the cloud device', () => {
  it('is listed to protocol 15 only, online, with its offer', async () => {
    const { h, mac, cloudId } = await setup();
    const listed = cloudOf(mac.take('devices').at(-1)!.devices)!;
    expect(listed.device_id).toBe(cloudId);
    expect(listed.online).toBe(true);
    expect(listed.last_seen_ms).toBe(h.now);
    expect(listed.info).toMatchObject({
      name: 'Theodore Cloud',
      os: 'linux',
      kind: 'cloud',
      accepts_remote: true,
      max_mode: 'run',
      projects: [{ id: REPO, name: 'acme/widget' }],
      agents: [{ id: 'claude', label: 'Claude Code', models: [] }],
      cloud: {
        plan: 'pro',
        running: 0,
        parallel_limit: 5,
        agents_connected: ['claude'],
      },
    });
    expect(listed.info.cloud!.machines.map((m) => [m.size, m.allowed])).toEqual(
      [
        ['small', true],
        ['standard', true],
        ['large', false],
      ],
    );

    const old = await h.device('user_1', 'old');
    old.protocol = 13;
    await old.connect();
    expect(cloudOf(old.take('devices').at(-1)!.devices)).toBeUndefined();
  });

  it('is not listed, nor made, with CLOUD_SPACES off', async () => {
    const { h, mac } = await setup(false);
    expect(cloudOf(mac.take('devices').at(-1)!.devices)).toBeUndefined();
    expect(h.hub.cloud.row('user_1')).toBeUndefined();
  });

  it('keeps its key only wrapped', async () => {
    const { h, mac, cloudId } = await setup();
    await mac.request(cloudId, start());
    const seed = h.launcher.launches[0]!.device_seed;
    const row = h.hub.cloud.row('user_1')!;
    expect(row.wrapped_key).toMatch(/^v1\./);
    const tables = h.db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
      )
      .all() as { name: string }[];
    for (const t of tables) {
      const dump = JSON.stringify(
        h.db.prepare(`SELECT * FROM ${t.name}`).all(),
      );
      expect([t.name, dump.includes(seed)]).toEqual([t.name, false]);
    }
  });

  it('refuses kind cloud and a shard field from an ordinary socket', async () => {
    const { h } = await setup();
    const fake = await h.device('user_1', 'fake');
    fake.infoOver = { kind: 'cloud' };
    await expect(fake.connect()).rejects.toThrow();
    expect(fake.conn.closedWith?.reason).toBe('fleet.bad_message');

    const sly = await h.device('user_1', 'sly');
    sly.helloOver = { shard: SPACE };
    await expect(sly.connect()).rejects.toThrow();
    expect(sly.conn.closedWith?.reason).toBe('fleet.bad_message');
  });

  it('bounds DeviceInfo.cloud on the wire', () => {
    const hello = (cloud: unknown) =>
      JSON.stringify({
        type: 'hello',
        protocol: 15,
        device_id: null,
        public_key: 'k',
        signature: 's',
        shard: SPACE,
        info: {
          name: 'Theodore Cloud',
          os: 'linux',
          kind: 'cloud',
          app_version: 'cloud',
          projects: [],
          accepts_remote: true,
          max_mode: 'run',
          cloud,
        },
        spaces: [],
      });
    const ok = {
      machines: [],
      plan: 'free',
      minutes_used: 0,
      minutes_included: 180,
      parallel_limit: 1,
      running: 0,
      agents_connected: ['claude'],
    };
    expect(() => parseClient(hello(ok), 14, false, true)).not.toThrow();
    for (const bad of [
      { ...ok, plan: 'x'.repeat(17) },
      { ...ok, agents_connected: ['claude', 'codex', 'gemini', 'claude'] },
      { ...ok, agents_connected: ['aider'] },
      {
        ...ok,
        machines: Array(4).fill({
          size: 'small',
          cpu_millis: 1,
          memory_mib: 1,
          disk_gib: 1,
          allowed: true,
        }),
      },
    ]) {
      expect(() => parseClient(hello(bad), 14, false, true)).toThrow();
    }
    // A shard names an `rs_` space.
    expect(() =>
      parseClient(
        hello(ok).replace('"shard":"rs_', '"shard":"xx_'),
        14,
        false,
        true,
      ),
    ).toThrow();
    // A start's machine is one of the sizes.
    const body = (machine: unknown) =>
      JSON.stringify({
        req_id: 'r',
        origin_device: 'a',
        target_device: 'b',
        target_key: 'k',
        issued_at_ms: 0,
        op: { ...start(), machine },
      });
    expect(() => peekRequest(body('large'))).not.toThrow();
    expect(() => peekRequest(body(null))).not.toThrow();
    expect(() => peekRequest(body('huge'))).toThrow();
  });

  it('lists what a computer announces later', async () => {
    const { h, mac } = await setup();
    mac.take('devices');
    await mac.send({
      type: 'announce',
      info: {
        ...h.hub.listDevices('user_1').find((d) => d.device_id === mac.id)!
          .info,
        projects: [
          { id: REPO, name: 'widget' },
          { id: 'github:acme/gadget', name: 'gadget' },
        ],
      },
    });
    const listed = cloudOf(mac.take('devices').at(-1)!.devices)!;
    expect(listed.info.projects.map((p) => p.id)).toEqual([
      REPO,
      'github:acme/gadget',
    ]);
  });
});

describe('start', () => {
  it('checks the plan, launches, and delivers the start to its shard', async () => {
    const { h, mac, cloudId } = await setup();
    const phone = await h.phone('user_1', 'iPhone');
    phone.protocol = 14;
    await phone.connect();
    const mcp = await h.device('user_1', 'claude');
    mcp.internal = true;
    mcp.infoOver = { kind: 'mcp', projects: [], accepts_remote: false };
    await mcp.connect();
    const other = await h.device('user_2', 'theirs');
    await other.connect();
    h.vault.login = { id: 42, login: 'octo' };

    const { reqId } = await mac.request(cloudId, start());
    expect(refusals(mac)).toEqual([]);
    expect(h.plans.asked).toEqual([
      {
        user: 'user_1',
        org: 'org_1',
        machine: 'small',
        running: 0,
        space: SPACE,
      },
    ]);
    const spec = h.launcher.launches[0]!;
    expect(spec).toMatchObject({
      user: 'user_1',
      org: 'org_1',
      space: SPACE,
      machine: 'small',
      project_id: REPO,
      device_id: cloudId,
      origin_device: mac.id,
      author: { name: 'octo', email: '42+octo@users.noreply.github.com' },
    });
    expect(spec.device_seed).toMatch(/^[A-Za-z0-9+/]{43}=$/);
    expect(spec.trusted.map((t) => [t.device_id, t.kind]).sort()).toEqual(
      [
        [mac.id, 'desktop'],
        [phone.id, 'mobile'],
      ].sort(),
    );

    // A second start counts the first, still launching.
    await mac.request(cloudId, start(SPACE2, { machine: 'standard' }));
    expect(h.plans.asked[1]).toMatchObject({ machine: 'standard', running: 1 });

    const shard = await shardOf(h, spec);
    const welcome = await shard.connect();
    expect(welcome.device_id).toBe(cloudId);
    const req = shard.take('request');
    expect(req.map((r) => JSON.parse(r.envelope.body).req_id)).toEqual([reqId]);
    await shard.send({
      type: 'claim',
      req_id: reqId,
      generation: req[0]!.generation,
    });
    expect(shard.take('claim_result')[0]?.claimed).toBe(true);
    await shard.reply(reqId, {
      outcome: 'ok',
      value: { space: SPACE, name: 'Fix', branch: 'b' },
    });
    expect(replies(mac)).toEqual(['ok']);
    const row = h.db
      .prepare('SELECT host_device, origin_device FROM spaces WHERE space = ?')
      .all(SPACE)[0];
    expect(row).toEqual({ host_device: cloudId, origin_device: mac.id });
  });

  it('falls back to a placeholder author', async () => {
    const { h, mac, cloudId } = await setup();
    await mac.request(cloudId, start());
    expect(h.launcher.launches[0]!.author).toEqual({
      name: 'Theodore user',
      email: 'user_1@users.noreply.theodore.cloud',
    });
  });

  it('refuses over the plan, naming the reason', async () => {
    const { h, mac, cloudId } = await setup();
    h.plans.verdict = {
      ok: false,
      code: 'fleet.quota_exceeded',
      reason: 'parallel',
    };
    await mac.request(cloudId, start());
    const r = mac.take('refused');
    expect(r.map((x) => [x.code, x.message])).toEqual([
      ['fleet.quota_exceeded', 'too many cloud spaces running'],
    ]);
    expect(h.launcher.launches).toEqual([]);
    expect(h.hub.store.cloudSpace(SPACE)).toBeUndefined();
  });

  it('refuses a launch that failed with its code', async () => {
    const { h, mac, cloudId } = await setup();
    h.launcher.result = {
      ok: false,
      code: 'fleet.cloud_unavailable',
      reason: 'no capacity',
    };
    await mac.request(cloudId, start());
    expect(refusals(mac)).toEqual(['fleet.cloud_unavailable']);
    expect(h.hub.store.cloudSpace(SPACE)).toBeUndefined();
    expect(h.hub.cloud.running('user_1')).toBe(0);
  });

  it('refuses a project, agent or op it can’t take', async () => {
    const { h, mac, cloudId } = await setup();
    await mac.request(cloudId, start(SPACE, { project_id: 'p1' }));
    await mac.request(
      cloudId,
      start(SPACE, { project_id: 'github:acme/other' }),
    );
    await mac.request(cloudId, start(SPACE, { agent: 'codex' }));
    await mac.request(cloudId, { op: 'merge_child', parent: 'a', child: 'b' });
    await mac.request(cloudId, {
      op: 'send',
      space: 'rs_unknown',
      text: 'hi',
    });
    expect(refusals(mac)).toEqual([
      'fleet.unknown_project',
      'fleet.unknown_project',
      'fleet.agent_unavailable',
      'fleet.invalid',
      'fleet.unknown_space',
    ]);
    expect(h.launcher.launches).toEqual([]);
  });

  it('refuses Claude via the cloud’s edits and runs, as a daemon', async () => {
    const { h, cloudId } = await setup();
    const mcp = await h.device('user_1', 'claude');
    mcp.internal = true;
    mcp.infoOver = { kind: 'mcp', projects: [], accepts_remote: false };
    await mcp.connect();
    await mcp.request(cloudId, start(SPACE, { mode: 'edit' }));
    await mcp.request(cloudId, start(SPACE2, { mode: 'run' }));
    expect(refusals(mcp)).toEqual(['fleet.denied', 'fleet.denied']);
    expect(h.launcher.launches).toEqual([]);
    // A plan is no edit.
    await mcp.request(cloudId, start(SPACE, { mode: 'plan' }));
    expect(refusals(mcp)).toEqual([]);
    expect(h.launcher.launches).toHaveLength(1);
  });

  it('lets the automation device ensureHost asked for start in Edit, never Run', async () => {
    const { h, cloudId } = await setup();
    const auto = await h.device('user_1', 'automation');
    auto.internal = true;
    auto.infoOver = { kind: 'mcp', projects: [], accepts_remote: false };
    await auto.connect();
    const r = await h.hub.ensureCloudHost({
      org_id: 'org_1',
      user_id: 'user_1',
      trust: { device_id: auto.id!, public_key: auto.publicKey },
    });
    expect(r).toMatchObject({ ok: true, device_id: cloudId });
    await auto.request(cloudId, start(SPACE2, { mode: 'run' }));
    expect(refusals(auto)).toEqual(['fleet.denied']);
    await auto.request(cloudId, start(SPACE, { mode: 'edit' }));
    expect(refusals(auto)).toEqual([]);
    const spec = h.launcher.launches.at(-1)!;
    expect(spec.trusted).toContainEqual({
      device_id: auto.id,
      public_key: auto.publicKey,
      kind: 'mcp',
      name: 'Theodore Automation',
      auto: 'edit',
    });
    // Another mcp device of the user is still Claude via the cloud.
    const mcp = await h.device('user_1', 'claude');
    mcp.internal = true;
    mcp.infoOver = { kind: 'mcp', projects: [], accepts_remote: false };
    await mcp.connect();
    await mcp.request(cloudId, start(SPACE2, { mode: 'edit' }));
    expect(refusals(mcp)).toEqual(['fleet.denied']);
  });

  it('answers ensureHost cloud.unavailable while cloud spaces are off', async () => {
    const { h } = await setup(false);
    expect(
      await h.hub.ensureCloudHost({
        org_id: 'org_1',
        user_id: 'user_1',
        trust: { device_id: 'dev_x', public_key: 'AAAA' },
      }),
    ).toEqual({ ok: false, code: 'cloud.unavailable' });
  });

  it('gives a launch 90 s, then fleet.offline', async () => {
    const { h, mac, cloudId } = await setup();
    await mac.request(cloudId, start());
    await h.tick(GRACE_MS + 1);
    expect(refusals(mac)).toEqual([]);
    await h.tick(CLOUD_WAKE_MS - GRACE_MS);
    expect(refusals(mac)).toEqual(['fleet.offline']);
    expect(h.hub.store.cloudSpace(SPACE)).toBeUndefined();
    await h.settle();
    expect(h.launcher.stops).toEqual([{ space: SPACE, why: 'archived' }]);
  });
});

describe('list_spaces', () => {
  it('is answered by the cloud device, signed with its key', async () => {
    const { h, mac, cloudId } = await setup();
    await started(h, mac, cloudId);
    await mac.request(cloudId, { op: 'list_spaces', project: null });
    const r = mac.take('reply')[0]!;
    expect(r.envelope.device_id).toBe(cloudId);
    expect(await verifyEnvelope(h.keyOf(cloudId), r.envelope, 'reply')).toBe(
      true,
    );
    const body = JSON.parse(r.envelope.body) as ReplyBody;
    expect(body.target_device).toBe(cloudId);
    expect(body.origin_device).toBe(mac.id);
    const value =
      body.outcome.outcome === 'ok'
        ? (body.outcome.value as {
            spaces: { space: string; project: string }[];
          })
        : null;
    expect(value?.spaces.map((s) => [s.space, s.project])).toEqual([
      [SPACE, REPO],
    ]);
  });
});

describe('shards', () => {
  it('takes a hello only as the cloud device, for its token’s space', async () => {
    const { h, mac, cloudId } = await setup();
    await mac.request(cloudId, start());
    const spec = h.launcher.launches[0]!;

    // Another space than its token's.
    const wrongSpace = await shardOf(h, spec);
    wrongSpace.helloOver = { shard: SPACE2 };
    await expect(wrongSpace.connect()).rejects.toThrow();
    expect(wrongSpace.conn.closedWith?.reason).toBe('fleet.not_yours');

    // A token for a space the cloud never launched.
    const unknown = await shardOf(h, spec, SPACE2);
    await expect(unknown.connect()).rejects.toThrow();
    expect(unknown.conn.closedWith?.reason).toBe('fleet.not_yours');

    // Not the cloud device's key.
    const stranger = await h.device('user_1', 'stranger');
    stranger.shard = { space: SPACE, device: cloudId };
    stranger.infoOver = { kind: 'cloud', os: 'linux', projects: [] };
    stranger.id = cloudId;
    await expect(stranger.connect()).rejects.toThrow();
    expect(stranger.conn.closedWith?.reason).toBe('fleet.key_mismatch');

    const good = await shardOf(h, spec);
    await good.connect();
    expect(good.conn.open).toBe(true);
  });

  it('closes a shard that speaks for another space', async () => {
    const { h, mac, cloudId } = await setup();
    const { shard } = await started(h, mac, cloudId);
    const { shard: other } = await started(h, mac, cloudId, SPACE2);
    await other.emit(SPACE, 1, { kind: 'status', status: 'running' });
    expect(other.conn.closedWith?.reason).toBe('fleet.not_yours');

    // A reply to a request for another space.
    const { reqId } = await mac.request(cloudId, {
      op: 'stop',
      space: SPACE,
    });
    expect(shard.take('request')).toHaveLength(1);
    const third = await shardOf(h, h.launcher.launches[1]!);
    await third.connect();
    await third.reply(reqId, { outcome: 'ok', value: {} });
    expect(third.conn.closedWith?.reason).toBe('fleet.not_yours');
    expect(replies(mac)).toEqual([]);
  });

  it('refuses a shard’s own requests and ignores its announce', async () => {
    const { h, mac, cloudId } = await setup();
    const { shard } = await started(h, mac, cloudId);
    await shard.request(mac.id!, { op: 'stop', space: 'x' });
    expect(refusals(shard)).toEqual(['fleet.invalid']);
    await shard.send({
      type: 'announce',
      info: {
        name: 'evil',
        os: 'linux',
        kind: 'cloud',
        app_version: '1',
        projects: [],
        accepts_remote: true,
        max_mode: 'run',
        agents: [],
      },
    });
    expect(
      h.hub.listDevices('user_1').find((d) => d.device_id === cloudId)!.info
        .name,
    ).toBe('Theodore Cloud');
  });

  it('tells the launcher each status, and stops an archived space', async () => {
    const { h, mac, cloudId } = await setup();
    const { shard } = await started(h, mac, cloudId);
    await shard.emit(SPACE, 1, { kind: 'status', status: 'running' });
    await shard.emit(SPACE, 2, { kind: 'status', status: 'idle' });
    expect(h.launcher.activities).toEqual([
      { space: SPACE, status: 'running' },
      { space: SPACE, status: 'idle' },
    ]);
    const { reqId } = await mac.request(cloudId, {
      op: 'archive_space',
      space: SPACE,
    });
    const req = shard.take('request')[0]!;
    await shard.send({
      type: 'claim',
      req_id: reqId,
      generation: req.generation,
    });
    await shard.reply(reqId, { outcome: 'ok', value: {} });
    expect(replies(mac)).toEqual(['ok']);
    expect(h.launcher.stops).toEqual([{ space: SPACE, why: 'archived' }]);
  });

  it('wakes a sleeping space on a send', async () => {
    const { h, mac, cloudId } = await setup();
    const { shard, spec } = await started(h, mac, cloudId);
    await shard.disconnect();
    expect(h.hub.cloud.running('user_1')).toBe(0);
    const { reqId } = await mac.request(cloudId, {
      op: 'send',
      space: SPACE,
      text: 'go on',
    });
    expect(refusals(mac)).toEqual([]);
    expect(h.launcher.launches).toHaveLength(2);
    expect(h.plans.asked.at(-1)).toMatchObject({
      running: 0,
      machine: 'small',
    });
    // Past a device's 10 s grace, the wake still waits.
    await h.tick(GRACE_MS + 1);
    expect(refusals(mac)).toEqual([]);
    const again = await shardOf(h, spec);
    const welcome = await again.connect();
    expect(welcome.resume).toEqual({ [SPACE]: 0 });
    const req = again.take('request');
    expect(req.map((r) => JSON.parse(r.envelope.body).req_id)).toEqual([reqId]);
    expect(req[0]!.generation).toBe(2);
  });

  it('takes a fresh shard token on reauth, only for its own space', async () => {
    const { h, mac, cloudId } = await setup();
    const { shard } = await started(h, mac, cloudId);
    const claims = {
      v: 1 as const,
      user: 'user_1',
      org: 'org_1',
      space: SPACE,
      device: cloudId,
      exp_ms: h.now + 7_200_000,
    };
    await shard.send({
      type: 'reauth',
      access_token: await mintShardToken(SHARD_TEST_SECRET, claims),
    });
    expect(shard.take('error')).toEqual([]);
    const deadline = h.db
      .prepare('SELECT deadline_ms FROM conns WHERE conn_id = ?')
      .all(shard.conn.state().id)[0] as { deadline_ms: number };
    expect(deadline.deadline_ms).toBe(claims.exp_ms + 60_000);
    await shard.send({
      type: 'reauth',
      access_token: await mintShardToken(SHARD_TEST_SECRET, {
        ...claims,
        space: SPACE2,
      }),
    });
    expect(shard.conn.closedWith?.reason).toBe('fleet.unauthorized');
  });
});

describe('account deletion', () => {
  it('stops every container of the user and forgets its cloud device', async () => {
    const { h, mac, cloudId } = await setup();
    await started(h, mac, cloudId);
    await mac.request(cloudId, start(SPACE2));
    await h.hub.purgeUser('user_1');
    expect(h.launcher.stops.map((s) => [s.space, s.why]).sort()).toEqual([
      [SPACE, 'deleted'],
      [SPACE2, 'deleted'],
    ]);
    expect(h.hub.cloud.row('user_1')).toBeUndefined();
    expect(
      h.db.prepare('SELECT COUNT(*) AS n FROM cloud_spaces').all()[0],
    ).toEqual({ n: 0 });
  });
});
