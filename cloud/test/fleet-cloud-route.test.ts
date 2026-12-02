// The fleet socket route with a cloud space's shard token.
import { describe, expect, it } from 'vitest';
import { mintShardToken } from '../src/cloud/contract';
import { CALLER_HEADER, readCaller } from '../src/fleet/org-hub';
import { fleetConnect } from '../src/fleet/route';
import { CloudError } from '../src/errors';

const SECRET = 'test-only-shard-secret-0123456789abcdef';
const NOW = Date.now();

describe('GET /v1/fleet/ws with a shard token', () => {
  const seen: { org: string; request: Request }[] = [];
  const hub = (org: string) => ({
    fetch: async (request: Request) => {
      seen.push({ org, request });
      return new Response('upgraded');
    },
  });
  const verify = () => Promise.reject(new Error('no JWT here'));
  const claims = {
    v: 1 as const,
    user: 'user_1',
    org: 'org_9',
    space: 'rs_1',
    device: 'dev_00000000-0000-4000-8000-000000000000',
    exp_ms: NOW + 3_600_000,
  };
  const connect = (token: string) =>
    fleetConnect(
      new Request('https://cloud.test/v1/fleet/ws', {
        headers: {
          upgrade: 'websocket',
          authorization: `Bearer ${token}`,
          [CALLER_HEADER]: JSON.stringify({ userId: 'forged' }),
        },
      }),
      verify,
      hub,
      [],
      SECRET,
    );

  it('forwards to the token’s org as a shard of its space', async () => {
    await connect(await mintShardToken(SECRET, claims));
    const got = seen.pop()!;
    expect(got.org).toBe('org_9');
    expect(got.request.headers.get('authorization')).toBeNull();
    expect(readCaller(got.request.headers.get(CALLER_HEADER))).toEqual({
      userId: 'user_1',
      orgId: 'org_9',
      sessionId: undefined,
      expMs: claims.exp_ms,
      shard: { space: 'rs_1', device: claims.device },
    });
  });

  it('refuses a forged or expired token', async () => {
    for (const token of [
      await mintShardToken('another-secret-0123456789abcdef0123', claims),
      await mintShardToken(SECRET, { ...claims, exp_ms: NOW - 1 }),
      'tcs1.garbage',
    ]) {
      const e = await connect(token).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(CloudError);
      expect((e as CloudError).code).toBe('fleet.unauthorized');
    }
    expect(seen).toEqual([]);
  });

  it('never reads a shard off a JWT caller header', () => {
    expect(
      readCaller(JSON.stringify({ userId: 'u', orgId: 'o', expMs: 1 })),
    ).toEqual({ userId: 'u', orgId: 'o', sessionId: undefined, expMs: 1 });
  });
});
