import { describe, expect, it } from 'vitest';
import {
  mintShardToken,
  SHARD_TOKEN_TTL_MS,
  verifyShardToken,
  type ShardClaims,
} from '../src/cloud/contract';
import { containerRoute, type ContainerRouteDeps } from '../src/cloud/routes';
import type { RunInfo } from '../src/cloud/space';
import {
  purgeCloudState,
  STATE_MAX_BYTES,
  CACHE_MAX_BYTES,
} from '../src/cloud/state';
import { ERROR_HEADER } from '../src/errors';
import { handle, type Deps } from '../src/index';
import { FakeRepoTokens, GIT_TOKEN, SHARD_SECRET, T0 } from './cloud-harness';
import { FakeR2 } from './workers-fakes';

const claims = (over: Partial<ShardClaims> = {}): ShardClaims => ({
  v: 1,
  user: 'user_1',
  org: 'org_1',
  space: 'rs_abc123',
  device: 'dev_cloud',
  exp_ms: T0 + SHARD_TOKEN_TTL_MS,
  ...over,
});

const run = (over: Partial<RunInfo> = {}): RunInfo => ({
  space: 'rs_abc123',
  user: 'user_1',
  org: 'org_1',
  machine: 'small',
  project_id: 'github:acme/widgets',
  device_id: 'dev_cloud',
  origin_device: 'dev_mac',
  status: 'running',
  started_ms: T0,
  stop_reason: null,
  ...over,
});

function setup(o: { run?: RunInfo | null; github?: boolean } = {}) {
  const bucket = new FakeR2();
  const github = o.github === false ? null : new FakeRepoTokens();
  const located: { space: string; hint?: string }[] = [];
  const limited: string[] = [];
  const deps: ContainerRouteDeps = {
    shardSecret: SHARD_SECRET,
    bucket: bucket as unknown as ContainerRouteDeps['bucket'],
    locate: async (space, hint) => {
      located.push({ space, hint });
      return o.run === undefined ? run() : o.run;
    },
    github,
    rateLimit: async (u) => {
      limited.push(u);
    },
    now: () => T0,
  };
  const call = async (
    method: string,
    path: string,
    init: {
      token?: string | null;
      body?: Uint8Array;
      length?: string | null;
      headers?: Record<string, string>;
    } = {},
  ) => {
    const headers: Record<string, string> = { ...init.headers };
    const token =
      init.token === undefined
        ? await mintShardToken(SHARD_SECRET, claims())
        : init.token;
    if (token !== null) headers.authorization = `Bearer ${token}`;
    if (init.body && init.length !== null) {
      headers['content-length'] = init.length ?? String(init.body.byteLength);
    }
    const req = new Request(`https://api.test${path}`, {
      method,
      headers,
      body: init.body as BodyInit | undefined,
    });
    return containerRoute(req, path, deps);
  };
  return { bucket, github, deps, call, located, limited };
}

const code = async (res: Response) =>
  ((await res.json()) as { error: { code: string } }).error.code;

const bytes = (n: number) => new Uint8Array(n).map((_, i) => i % 251);

describe('shard token auth', () => {
  it('refuses no token, a forged one, an expired one', async () => {
    const s = setup();
    for (const token of [
      null,
      'tcs1.e30.AAAA',
      await mintShardToken('another-secret-0123456789abcdef0123', claims()),
      await mintShardToken(SHARD_SECRET, claims({ exp_ms: T0 })),
    ]) {
      const res = await s.call('POST', '/v1/cloud/shard/refresh', { token });
      expect(res.status).toBe(401);
      expect(res.headers.get(ERROR_HEADER)).toBe('cloud.unauthorized');
    }
  });

  it('answers cloud.config without the shard secret', async () => {
    const s = setup();
    s.deps.shardSecret = undefined;
    const res = await s.call('POST', '/v1/cloud/shard/refresh');
    expect(res.status).toBe(500);
    expect(await code(res)).toBe('cloud.config');
  });
});

describe('POST /v1/cloud/shard/refresh', () => {
  it('mints a new token with the same claims and a new expiry', async () => {
    const s = setup();
    const res = await s.call('POST', '/v1/cloud/shard/refresh', {
      headers: { 'x-theodore-machine': 'small' },
    });
    expect(res.status).toBe(200);
    const out = (await res.json()) as { token: string; expires_ms: number };
    expect(out.expires_ms).toBe(T0 + SHARD_TOKEN_TTL_MS);
    expect(await verifyShardToken(SHARD_SECRET, out.token, T0)).toEqual(
      claims(),
    );
    expect(s.located).toEqual([{ space: 'rs_abc123', hint: 'small' }]);
    expect(s.limited).toEqual(['user_1']);
  });

  it('is refused once the DO says stopped, or knows no such space', async () => {
    for (const r of [
      run({ status: 'stopped' }),
      null,
      run({ user: 'user_2' }),
      run({ device_id: 'dev_x' }),
    ]) {
      const res = await setup({ run: r }).call(
        'POST',
        '/v1/cloud/shard/refresh',
      );
      expect(res.status).toBe(401);
      expect(await code(res)).toBe('cloud.unauthorized');
    }
  });

  it('only takes POST', async () => {
    const res = await setup().call('GET', '/v1/cloud/shard/refresh');
    expect(res.status).toBe(405);
  });
});

describe('POST /v1/cloud/shard/git-token', () => {
  it('answers a fresh installation token for the space’s repo', async () => {
    const s = setup();
    const res = await s.call('POST', '/v1/cloud/shard/git-token');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      token: GIT_TOKEN,
      expires_ms: 9_999_999_999_999,
    });
    expect(s.github!.calls).toEqual(['acme/widgets']);
  });

  it('answers cloud.config without the App', async () => {
    const res = await setup({ github: false }).call(
      'POST',
      '/v1/cloud/shard/git-token',
    );
    expect(res.status).toBe(500);
    expect(await code(res)).toBe('cloud.config');
  });

  it('answers not found when the App is not on the repo', async () => {
    const s = setup();
    s.github!.missing = true;
    const res = await s.call('POST', '/v1/cloud/shard/git-token');
    expect(res.status).toBe(404);
    expect(await code(res)).toBe('cloud.not_found');
  });
});

describe('/v1/cloud/state/{space}', () => {
  const KEY = 'cloud-state/org_1/user_1/rs_abc123.tar.zst';

  it('PUT streams to R2, GET streams it back, DELETE drops it', async () => {
    const s = setup();
    const body = bytes(4096);
    const put = await s.call('PUT', '/v1/cloud/state/rs_abc123', { body });
    expect(put.status).toBe(204);
    expect(s.bucket.keys()).toEqual([KEY]);
    expect(s.bucket.streamed).toBe(1);
    const get = await s.call('GET', '/v1/cloud/state/rs_abc123');
    expect(get.status).toBe(200);
    expect(get.headers.get('content-length')).toBe('4096');
    expect(new Uint8Array(await get.arrayBuffer())).toEqual(body);
    const del = await s.call('DELETE', '/v1/cloud/state/rs_abc123');
    expect(del.status).toBe(204);
    expect(s.bucket.keys()).toEqual([]);
    const gone = await s.call('GET', '/v1/cloud/state/rs_abc123');
    expect(gone.status).toBe(404);
    expect(await code(gone)).toBe('cloud.not_found');
  });

  it('refuses another space’s state', async () => {
    const s = setup();
    for (const method of ['GET', 'PUT', 'DELETE']) {
      const res = await s.call(method, '/v1/cloud/state/rs_other', {
        body: method === 'PUT' ? bytes(8) : undefined,
      });
      expect(res.status).toBe(403);
      expect(await code(res)).toBe('cloud.unauthorized');
    }
    expect(s.bucket.keys()).toEqual([]);
  });

  it('caps the size at 512 MiB and needs Content-Length', async () => {
    const s = setup();
    const over = await s.call('PUT', '/v1/cloud/state/rs_abc123', {
      body: bytes(8),
      length: String(STATE_MAX_BYTES + 1),
    });
    expect(over.status).toBe(413);
    expect(await code(over)).toBe('cloud.too_large');
    const none = await s.call('PUT', '/v1/cloud/state/rs_abc123', {
      body: bytes(8),
      length: null,
    });
    expect(none.status).toBe(411);
    expect(s.bucket.keys()).toEqual([]);
  });

  it('answers not found for a malformed space id', async () => {
    const res = await setup().call('GET', '/v1/cloud/state/..%2Fx');
    expect(res.status).toBe(404);
  });

  it('answers cloud.config without the bucket', async () => {
    const s = setup();
    s.deps.bucket = undefined;
    const res = await s.call('GET', '/v1/cloud/state/rs_abc123');
    expect(await code(res)).toBe('cloud.config');
  });
});

describe('/v1/cloud/cache/{owner}/{repo}', () => {
  it('PUT and GET the bundle of the space’s repo', async () => {
    const s = setup();
    const body = bytes(1000);
    const put = await s.call('PUT', '/v1/cloud/cache/Acme/Widgets', { body });
    expect(put.status).toBe(204);
    expect(s.bucket.keys()).toEqual(['cloud-cache/org_1/acme/widgets.bundle']);
    const get = await s.call('GET', '/v1/cloud/cache/acme/widgets');
    expect(new Uint8Array(await get.arrayBuffer())).toEqual(body);
  });

  it('refuses another repo, and a stopped space', async () => {
    const s = setup();
    const other = await s.call('GET', '/v1/cloud/cache/acme/secret-sauce');
    expect(other.status).toBe(403);
    const stopped = await setup({ run: run({ status: 'stopped' }) }).call(
      'GET',
      '/v1/cloud/cache/acme/widgets',
    );
    expect(stopped.status).toBe(401);
  });

  it('caps the bundle at 2 GiB', async () => {
    const res = await setup().call('PUT', '/v1/cloud/cache/acme/widgets', {
      body: bytes(8),
      length: String(CACHE_MAX_BYTES + 1),
    });
    expect(res.status).toBe(413);
  });
});

describe('registration in the Worker', () => {
  it('routes /v1/cloud/state through handle(), off without CLOUD_SPACES', async () => {
    const s = setup();
    const token = await mintShardToken(
      SHARD_SECRET,
      claims({ exp_ms: Date.now() + 60_000 }),
    );
    const req = () =>
      new Request('https://api.test/v1/cloud/state/rs_abc123', {
        headers: { authorization: `Bearer ${token}` },
      });
    const on = await handle(
      req(),
      () => ({ containers: { ...s.deps, now: undefined } }) as unknown as Deps,
    );
    expect(on.status).toBe(404);
    expect(await code(on)).toBe('cloud.not_found');
    const off = await handle(req(), () => ({}) as unknown as Deps);
    expect(off.status).toBe(500);
    expect(await code(off)).toBe('cloud.config');
  });
});

describe('purgeCloudState', () => {
  it('drops every state bundle of the user in the org, nothing else', async () => {
    const bucket = new FakeR2();
    for (const k of [
      'cloud-state/org_1/user_1/rs_a.tar.zst',
      'cloud-state/org_1/user_1/rs_b.tar.zst',
      'cloud-state/org_1/user_10/rs_c.tar.zst',
      'cloud-state/org_2/user_1/rs_d.tar.zst',
      'cloud-cache/org_1/acme/widgets.bundle',
    ]) {
      await bucket.put(k, 'x');
    }
    expect(
      await purgeCloudState(bucket as unknown as R2Bucket, 'org_1', 'user_1'),
    ).toBe(2);
    expect(bucket.keys()).toEqual([
      'cloud-cache/org_1/acme/widgets.bundle',
      'cloud-state/org_1/user_10/rs_c.tar.zst',
      'cloud-state/org_2/user_1/rs_d.tar.zst',
    ]);
    expect(
      await purgeCloudState(bucket as unknown as R2Bucket, 'org_1', 'user_1'),
    ).toBe(0);
    expect(
      await purgeCloudState(bucket as unknown as R2Bucket, '', 'user_1'),
    ).toBe(0);
  });
});
