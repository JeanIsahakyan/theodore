import { describe, expect, it } from 'vitest';
import {
  SHARD_TOKEN_TTL_MS,
  USAGE_SEGMENT_MS,
  verifyShardToken,
} from '../src/cloud/contract';
import { egressHosts, EGRESS_HOSTS } from '../src/cloud/env';
import {
  CLOUD_IDLE_MS,
  CLOUD_WAIT_MS,
  KILL_AFTER_MS,
  SLEEP_BACKSTOP_MS,
  USAGE_RETRY_MS,
} from '../src/cloud/space';
import {
  AGENT_KEY,
  GIT_TOKEN,
  PUBLIC_URL,
  SEED,
  SHARD_SECRET,
  space,
  spec,
  T0,
} from './cloud-harness';

const MIN = 60_000;

async function running(o?: Parameters<typeof space>[0]) {
  const s = space(o);
  expect(await s.lc.launch(spec())).toEqual({ ok: true });
  await s.rt.started();
  return s;
}

describe('launch', () => {
  it('starts the container with every var of the container env', async () => {
    const s = await running();
    const env = s.rt.env;
    expect(Object.keys(env).sort()).toEqual(
      [
        'ANTHROPIC_API_KEY',
        'THEODORE_CLOUD_URL',
        'THEODORE_DEVICE_ID',
        'THEODORE_DEVICE_SEED',
        'THEODORE_GIT_AUTHOR_EMAIL',
        'THEODORE_GIT_AUTHOR_NAME',
        'THEODORE_GIT_TOKEN',
        'THEODORE_MACHINE',
        'THEODORE_PROJECT',
        'THEODORE_SHARD_TOKEN',
        'THEODORE_SPACE',
        'THEODORE_TRUSTED_DEVICES',
      ].sort(),
    );
    expect(env).toMatchObject({
      THEODORE_CLOUD_URL: PUBLIC_URL,
      THEODORE_DEVICE_ID: 'dev_cloud',
      THEODORE_DEVICE_SEED: SEED,
      THEODORE_SPACE: 'rs_abc123',
      THEODORE_PROJECT: 'github:acme/widgets',
      THEODORE_GIT_TOKEN: GIT_TOKEN,
      THEODORE_GIT_AUTHOR_NAME: 'Ada',
      THEODORE_GIT_AUTHOR_EMAIL: 'ada@example.com',
      THEODORE_MACHINE: 'small',
      ANTHROPIC_API_KEY: AGENT_KEY,
    });
    expect(JSON.parse(env.THEODORE_TRUSTED_DEVICES!)).toEqual([
      {
        device_id: 'dev_mac',
        public_key: 'pk_mac',
        kind: 'desktop',
        name: 'Mac',
      },
    ]);
    // The shard token names exactly this space, for an hour.
    const claims = await verifyShardToken(
      SHARD_SECRET,
      env.THEODORE_SHARD_TOKEN!,
      T0,
    );
    expect(claims).toEqual({
      v: 1,
      user: 'user_1',
      org: 'org_1',
      space: 'rs_abc123',
      device: 'dev_cloud',
      exp_ms: T0 + SHARD_TOKEN_TTL_MS,
    });
    expect(s.github?.calls).toEqual(['acme/widgets']);
    expect(s.rt.starts[0]!.labels).toEqual({
      space: 'rs_abc123',
      machine: 'small',
    });
    expect(s.lc.peek()).toMatchObject({ status: 'running', machine: 'small' });
  });

  it('never stores or logs the seed or a token', async () => {
    const s = await running();
    await s.lc.activity('idle');
    await s.advance(CLOUD_IDLE_MS);
    await s.rt.exit();
    const secrets = [
      SEED,
      GIT_TOKEN,
      AGENT_KEY,
      s.rt.env.THEODORE_SHARD_TOKEN!,
    ];
    const stored = s.sql.dump();
    const logged = JSON.stringify(s.records);
    expect(stored).toContain('rs_abc123');
    expect(s.records.map((r) => r.msg)).toContain('cloud space launched');
    for (const secret of secrets) {
      expect(stored).not.toContain(secret);
      expect(logged).not.toContain(secret);
    }
    // Nor the author's email: the row keeps only what the lifecycle needs.
    expect(stored).not.toContain('ada@example.com');
  });

  it('keeps only the agents’ vars from the vault', async () => {
    const s = await running();
    expect(s.rt.env.THEODORE_SHARD_TOKEN).not.toBe('from-the-vault');
    expect(s.rt.env.LD_PRELOAD).toBeUndefined();
  });

  it('is idempotent while the container is up', async () => {
    const s = await running();
    expect(await s.lc.launch(spec())).toEqual({ ok: true });
    expect(await s.lc.launch(spec())).toEqual({ ok: true });
    expect(s.rt.starts).toHaveLength(1);
  });

  it('starts again after a stop (a wake)', async () => {
    const s = await running();
    await s.lc.stop('idle');
    await s.rt.exit();
    expect(s.lc.peek()?.status).toBe('stopped');
    expect(await s.lc.launch(spec())).toEqual({ ok: true });
    expect(s.rt.starts).toHaveLength(2);
  });

  it('relaunches after the stopping container exits', async () => {
    const s = await running();
    await s.lc.stop('idle');
    expect(await s.lc.launch(spec())).toEqual({ ok: true });
    expect(s.rt.starts).toHaveLength(1);
    await s.rt.exit();
    expect(s.rt.starts).toHaveLength(2);
    expect(s.lc.peek()?.status).toBe('starting');
  });

  it('refuses another space on the same DO', async () => {
    const s = await running();
    expect(await s.lc.launch(spec({ space: 'rs_other' }))).toMatchObject({
      ok: false,
      code: 'fleet.cloud_unavailable',
    });
  });

  it.each([
    ['no shard secret', { config: { shardSecret: undefined } }],
    ['no public url', { config: { publicUrl: undefined } }],
    ['no App and no dev repo', { github: false }],
  ])('refuses with %s', async (_why, o) => {
    const s = space(o);
    expect(await s.lc.launch(spec())).toMatchObject({
      ok: false,
      code: 'fleet.cloud_unavailable',
    });
    expect(s.rt.starts).toHaveLength(0);
  });

  it('refuses a repo the App is not installed on', async () => {
    const s = space();
    s.github!.missing = true;
    expect(await s.lc.launch(spec())).toMatchObject({
      ok: false,
      code: 'fleet.cloud_unavailable',
      reason: 'the GitHub App is not installed on the repository',
    });
  });

  it('refuses a bad spec', async () => {
    const s = space();
    for (const bad of [
      spec({ space: 'not-a-space' }),
      spec({ project_id: 'gitlab:acme/widgets' }),
      spec({ machine: 'huge' as never }),
    ]) {
      expect((await s.lc.launch(bad)).ok).toBe(false);
    }
  });

  it('clones the dev repo without the App, with no git token', async () => {
    const s = space({ github: false, config: { devRepo: '/repos/widgets' } });
    expect(await s.lc.launch(spec())).toEqual({ ok: true });
    expect(s.rt.env.THEODORE_DEV_REPO).toBe('/repos/widgets');
    expect(s.rt.env.THEODORE_GIT_TOKEN).toBeUndefined();
  });

  it('answers unavailable when the platform refuses the start', async () => {
    const s = space();
    s.rt.failStart = true;
    expect(await s.lc.launch(spec())).toMatchObject({ ok: false });
    expect(s.lc.peek()?.status).toBe('stopped');
  });
});

describe('sleep', () => {
  it('idle sleeps after 10 minutes', async () => {
    const s = await running();
    await s.lc.activity('idle');
    expect(s.ticker.at).toBe(T0 + CLOUD_IDLE_MS);
    await s.advance(CLOUD_IDLE_MS - 1);
    expect(s.rt.signals).toEqual([]);
    await s.advance(1);
    expect(s.rt.signals).toEqual(['SIGTERM']);
    expect(s.lc.peek()).toMatchObject({
      status: 'stopping',
      stop_reason: 'idle',
    });
  });

  it('failed sleeps like idle', async () => {
    const s = await running();
    await s.lc.activity('failed');
    expect(s.ticker.at).toBe(T0 + CLOUD_IDLE_MS);
  });

  it('waiting sleeps after 30 minutes', async () => {
    const s = await running();
    await s.lc.activity('waiting');
    // The segment closes at 15 min first; sleep stays at 30.
    expect(s.ticker.at).toBe(T0 + USAGE_SEGMENT_MS);
    await s.advance(USAGE_SEGMENT_MS);
    expect(s.rt.signals).toEqual([]);
    expect(s.ticker.at).toBe(T0 + CLOUD_WAIT_MS);
    await s.advance(CLOUD_WAIT_MS - USAGE_SEGMENT_MS);
    expect(s.rt.signals).toEqual(['SIGTERM']);
  });

  it('running cancels the sleep timer', async () => {
    const s = await running();
    await s.lc.activity('idle');
    await s.advance(5 * MIN);
    await s.lc.activity('running');
    expect(s.ticker.at).toBe(T0 + USAGE_SEGMENT_MS);
    s.clock.now = T0 + CLOUD_IDLE_MS + 1;
    await s.lc.tick();
    expect(s.rt.signals).toEqual([]);
  });

  it('stopped stops it', async () => {
    const s = await running();
    await s.lc.activity('stopped');
    expect(s.rt.signals).toEqual(['SIGTERM']);
  });

  it('kills it 60 s after SIGTERM if it is still up', async () => {
    const s = await running();
    await s.lc.stop('archived');
    expect(s.ticker.at).toBe(T0 + KILL_AFTER_MS);
    await s.advance(KILL_AFTER_MS);
    expect(s.rt.signals).toEqual(['SIGTERM', 'SIGKILL']);
    expect(s.lc.peek()).toMatchObject({
      status: 'stopped',
      stop_reason: 'archived',
    });
  });

  it('a clean exit before the deadline needs no SIGKILL', async () => {
    const s = await running();
    await s.lc.stop('idle');
    await s.advance(10_000);
    await s.rt.exit();
    s.clock.now = T0 + KILL_AFTER_MS + 1;
    await s.lc.tick();
    expect(s.rt.signals).toEqual(['SIGTERM']);
  });

  it('an archive outranks an idle stop under way', async () => {
    const s = await running();
    await s.lc.stop('idle');
    await s.lc.stop('archived');
    expect(s.lc.peek()?.stop_reason).toBe('archived');
    expect(s.rt.signals).toEqual(['SIGTERM']);
  });

  it('activity for a DO that never launched is unknown', async () => {
    const s = space();
    expect(await s.lc.activity('idle')).toBe(false);
  });

  it('the 2 h backstop stops only a space that went silent', async () => {
    const s = await running();
    s.clock.now = T0 + SLEEP_BACKSTOP_MS - 1;
    expect(await s.lc.backstop()).toBe(false);
    await s.lc.activity('running');
    s.clock.now += SLEEP_BACKSTOP_MS - 1;
    expect(await s.lc.backstop()).toBe(false);
    s.clock.now += 1;
    expect(await s.lc.backstop()).toBe(true);
    expect(s.rt.signals).toEqual(['SIGTERM']);
  });
});

describe('usage', () => {
  it('closes a segment every 15 minutes while it runs', async () => {
    const s = await running();
    await s.advance(USAGE_SEGMENT_MS);
    await s.advance(USAGE_SEGMENT_MS);
    expect(s.plans.usages).toEqual([
      {
        user: 'user_1',
        org: 'org_1',
        space: 'rs_abc123',
        machine: 'small',
        started_ms: T0,
        stopped_ms: T0 + USAGE_SEGMENT_MS,
      },
      {
        user: 'user_1',
        org: 'org_1',
        space: 'rs_abc123',
        machine: 'small',
        started_ms: T0 + USAGE_SEGMENT_MS,
        stopped_ms: T0 + 2 * USAGE_SEGMENT_MS,
      },
    ]);
  });

  it('a late alarm still cuts ≤ 15 min segments, losing nothing', async () => {
    const s = await running();
    s.clock.now = T0 + 40 * MIN;
    await s.lc.tick();
    expect(s.plans.usages.map((u) => u.stopped_ms - u.started_ms)).toEqual([
      USAGE_SEGMENT_MS,
      USAGE_SEGMENT_MS,
    ]);
    await s.lc.stop('idle');
    s.clock.now += 1000;
    await s.rt.exit();
    const all = s.plans.usages;
    expect(all.at(-1)).toMatchObject({
      started_ms: T0 + 30 * MIN,
      stopped_ms: T0 + 40 * MIN + 1000,
    });
    // Contiguous: every ms between start and exit counted once.
    for (let i = 1; i < all.length; i++) {
      expect(all[i]!.started_ms).toBe(all[i - 1]!.stopped_ms);
    }
  });

  it('closes the last segment on stop', async () => {
    const s = await running();
    await s.advance(7 * MIN);
    await s.lc.stop('idle');
    await s.rt.exit();
    expect(s.plans.usages).toEqual([
      expect.objectContaining({ started_ms: T0, stopped_ms: T0 + 7 * MIN }),
    ]);
    expect(s.ticker.at).toBeNull();
  });

  it('keeps segments when plans fail and retries them on the next alarm', async () => {
    const s = await running();
    s.plans.fail = true;
    await s.advance(USAGE_SEGMENT_MS);
    expect(s.lc.pendingUsage()).toHaveLength(1);
    expect(s.ticker.at).toBe(T0 + USAGE_SEGMENT_MS + USAGE_RETRY_MS);
    s.clock.now += 30_000;
    await s.lc.stop('idle');
    await s.rt.exit();
    expect(s.lc.pendingUsage()).toHaveLength(2);
    expect(s.records.map((r) => r.msg)).toContain('cloud usage failed');
    // Stopped, but the retry alarm stays until plans take them.
    expect(s.ticker.at).not.toBeNull();
    s.plans.fail = false;
    s.clock.now = s.ticker.at!;
    await s.lc.tick();
    expect(s.lc.pendingUsage()).toEqual([]);
    expect(s.plans.usages.map((u) => u.started_ms)).toEqual([
      T0,
      T0 + USAGE_SEGMENT_MS,
    ]);
    expect(s.ticker.at).toBeNull();
  });

  it('backs off retries, up to 15 minutes', async () => {
    const s = await running();
    await s.lc.stop('idle');
    s.plans.fail = true;
    s.clock.now += MIN;
    await s.rt.exit();
    const gaps: number[] = [];
    for (let i = 0; i < 6; i++) {
      gaps.push(s.ticker.at! - s.clock.now);
      s.clock.now = s.ticker.at!;
      await s.lc.tick();
    }
    expect(gaps).toEqual([1, 2, 4, 8, 15, 15].map((m) => m * MIN));
  });

  it('continue: false stops the container with quota', async () => {
    const s = await running();
    s.plans.keepGoing = false;
    await s.advance(USAGE_SEGMENT_MS);
    expect(s.rt.signals).toEqual(['SIGTERM']);
    expect(s.lc.peek()).toMatchObject({
      status: 'stopping',
      stop_reason: 'quota',
    });
    await s.rt.exit();
    expect(s.lc.peek()?.status).toBe('stopped');
  });
});

describe('egress', () => {
  it('allows the Trust list and the Worker’s own host', () => {
    const hosts = egressHosts('https://api.theodore.cloud');
    expect(hosts[0]).toBe('api.theodore.cloud');
    expect(hosts.slice(1)).toEqual([...EGRESS_HOSTS]);
    expect(egressHosts('http://host.docker.internal:8787')[0]).toBe(
      'host.docker.internal',
    );
    expect(egressHosts(undefined)).toEqual([...EGRESS_HOSTS]);
  });
});
