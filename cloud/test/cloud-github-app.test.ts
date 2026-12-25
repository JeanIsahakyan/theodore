import { beforeAll, describe, expect, it } from 'vitest';
import {
  GITHUB_CACHE_MS,
  GithubApp,
  GithubAppError,
  githubAppFor,
  pemToPkcs8,
  REPO_PERMISSIONS,
} from '../src/cloud/github-app';

const T0 = 1_800_000_000_000;

let keys: CryptoKeyPair;
let pkcs8Pem: string;
let pkcs8Der: Uint8Array;

const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
const pem = (label: string, der: Uint8Array) =>
  `-----BEGIN ${label}-----\n${b64(der).replace(/(.{64})/g, '$1\n')}\n-----END ${label}-----\n`;
const unb64url = (s: string) =>
  Uint8Array.from(
    atob(
      s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4),
    ),
    (c) => c.charCodeAt(0),
  );

beforeAll(async () => {
  keys = (await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair;
  pkcs8Der = new Uint8Array(
    (await crypto.subtle.exportKey('pkcs8', keys.privateKey)) as ArrayBuffer,
  );
  pkcs8Pem = pem('PRIVATE KEY', pkcs8Der);
});

/** GitHub's App endpoints, in memory; every request recorded. */
class FakeGithub {
  calls: { method: string; path: string; auth: string; body?: unknown }[] = [];
  installed = new Map<string, number>([
    ['acme/widgets', 7],
    ['acme/gadgets', 7],
  ]);
  repos = new Map<number, string[]>([
    [7, ['acme/widgets', 'acme/gadgets', 'acme/docs']],
  ]);
  perms = new Map<string, string>([
    ['acme/widgets:ada', 'write'],
    ['acme/gadgets:ada', 'read'],
    ['acme/docs:ada', 'admin'],
  ]);
  tokenN = 0;

  fetch = async (input: string, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input);
    const method = init.method ?? 'GET';
    const auth = new Headers(init.headers).get('authorization') ?? '';
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    this.calls.push({ method, path: url.pathname, auth, body });
    const json = (v: unknown, status = 200) =>
      new Response(JSON.stringify(v), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    let m: RegExpExecArray | null;
    if ((m = /^\/repos\/([^/]+)\/([^/]+)\/installation$/.exec(url.pathname))) {
      const id = this.installed.get(`${m[1]}/${m[2]}`);
      return id ? json({ id }) : json({ message: 'Not Found' }, 404);
    }
    if (
      (m = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(url.pathname)) &&
      method === 'POST'
    ) {
      this.tokenN += 1;
      return json(
        {
          token: `ghs_token${this.tokenN}`,
          expires_at: new Date(T0 + 3_600_000).toISOString(),
        },
        201,
      );
    }
    if (url.pathname === '/app/installations') {
      return json([...this.repos.keys()].map((id) => ({ id })));
    }
    if (url.pathname === '/installation/repositories') {
      const all = [...this.repos.values()].flat();
      return json({
        total_count: all.length,
        repositories: all.map((full_name) => ({ full_name })),
      });
    }
    if (
      (m =
        /^\/repos\/([^/]+)\/([^/]+)\/collaborators\/([^/]+)\/permission$/.exec(
          url.pathname,
        ))
    ) {
      const p = this.perms.get(`${m[1]}/${m[2]}:${m[3]}`);
      return p
        ? json({ permission: p, role_name: p })
        : json({ message: 'Not Found' }, 404);
    }
    return json({ message: 'Not Found' }, 404);
  };
}

function app(gh = new FakeGithub(), clock = { now: T0 }, key = pkcs8Pem) {
  const a = new GithubApp({
    appId: '5875809',
    privateKey: key,
    fetch: gh.fetch,
    now: () => clock.now,
  });
  return { a, gh, clock };
}

describe('App JWT', () => {
  it('is RS256 over {iat, exp, iss}, verifiable with the App’s public key', async () => {
    const { a } = app();
    const jwt = await a.appJwt();
    const [h, p, sig] = jwt.split('.') as [string, string, string];
    expect(JSON.parse(new TextDecoder().decode(unb64url(h)))).toEqual({
      alg: 'RS256',
      typ: 'JWT',
    });
    const now = T0 / 1000;
    expect(JSON.parse(new TextDecoder().decode(unb64url(p)))).toEqual({
      iat: now - 60,
      exp: now + 540,
      iss: '5875809',
    });
    expect(
      await crypto.subtle.verify(
        'RSASSA-PKCS1-v1_5',
        keys.publicKey,
        unb64url(sig),
        new TextEncoder().encode(`${h}.${p}`),
      ),
    ).toBe(true);
  });

  it('is reused for 8 minutes, then remade', async () => {
    const { a, clock } = app();
    const one = await a.appJwt();
    clock.now += 7 * 60_000;
    expect(await a.appJwt()).toBe(one);
    clock.now += 2 * 60_000;
    expect(await a.appJwt()).not.toBe(one);
  });

  it('takes a PKCS#1 key too (wrapped into PKCS#8), and escaped newlines', async () => {
    // A 2048-bit PKCS#8 is a 26-byte header around the PKCS#1 key.
    const pkcs1 = pkcs8Der.slice(26);
    expect(pemToPkcs8(pem('RSA PRIVATE KEY', pkcs1))).toEqual(pkcs8Der);
    expect(pemToPkcs8(pkcs8Pem.replace(/\n/g, '\\n'))).toEqual(pkcs8Der);
    const { a } = app(undefined, undefined, pem('RSA PRIVATE KEY', pkcs1));
    expect((await a.appJwt()).split('.')).toHaveLength(3);
  });

  it('refuses a key that is not a PEM', async () => {
    const { a } = app(undefined, undefined, 'not a key');
    await expect(a.appJwt()).rejects.toBeInstanceOf(GithubAppError);
  });
});

describe('installation tokens', () => {
  it('exchanges the JWT for a token scoped to one repo', async () => {
    const { a, gh } = app();
    const t = await a.installationToken('acme', 'widgets');
    expect(t).toEqual({ token: 'ghs_token1', expires_ms: T0 + 3_600_000 });
    expect(gh.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /repos/acme/widgets/installation',
      'POST /app/installations/7/access_tokens',
    ]);
    expect(gh.calls[0]!.auth).toMatch(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
    expect(gh.calls[1]!.body).toEqual({
      repositories: ['widgets'],
      permissions: REPO_PERMISSIONS,
    });
    expect(REPO_PERMISSIONS).toEqual({
      contents: 'write',
      pull_requests: 'write',
      metadata: 'read',
    });
  });

  it('caches the installation id for 10 minutes, never the token', async () => {
    const { a, gh, clock } = app();
    await a.installationToken('acme', 'widgets');
    const t2 = await a.installationToken('acme', 'widgets');
    expect(t2.token).toBe('ghs_token2');
    expect(
      gh.calls.filter((c) => c.path.endsWith('/installation')),
    ).toHaveLength(1);
    clock.now += GITHUB_CACHE_MS;
    await a.installationToken('acme', 'widgets');
    expect(
      gh.calls.filter((c) => c.path.endsWith('/installation')),
    ).toHaveLength(2);
  });

  it('says not installed for a repo the App can’t reach', async () => {
    const { a } = app();
    await expect(a.installationToken('acme', 'nope')).rejects.toMatchObject({
      code: 'github.not_installed',
    });
  });

  it('says failed, with the status only, when GitHub errors', async () => {
    const gh = new FakeGithub();
    const inner = gh.fetch;
    gh.fetch = async (input, init) =>
      input.includes('access_tokens')
        ? new Response('{"token":"leak"}', { status: 500 })
        : inner(input, init);
    const { a } = app(gh);
    const err = await a
      .installationToken('acme', 'widgets')
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'github.failed', status: 500 });
    expect(String((err as Error).message)).not.toContain('leak');
  });
});

describe('push access', () => {
  it('canPush: write, maintain, admin yes; read or none no', async () => {
    const { a, gh } = app();
    expect(await a.canPush('acme', 'widgets', 'ada')).toBe(true);
    expect(await a.canPush('acme', 'gadgets', 'ada')).toBe(false);
    expect(await a.canPush('acme', 'widgets', 'eve')).toBe(false);
    expect(await a.canPush('acme', 'nope', 'ada')).toBe(false);
    const perm = gh.calls.find((c) => c.path.endsWith('/permission'))!;
    expect(perm.auth).toMatch(/^Bearer ghs_token/);
  });

  it('reposFor lists the pushable repos, cached per login', async () => {
    const { a, gh, clock } = app();
    expect(await a.reposFor('ada')).toEqual(['acme/docs', 'acme/widgets']);
    const n = gh.calls.length;
    expect(await a.reposFor('ADA')).toEqual(['acme/docs', 'acme/widgets']);
    expect(gh.calls.length).toBe(n);
    clock.now += GITHUB_CACHE_MS;
    await a.reposFor('ada');
    expect(gh.calls.length).toBeGreaterThan(n);
    expect(await a.reposFor('eve')).toEqual([]);
  });
});

describe('githubAppFor', () => {
  it('is null without the id or the key', () => {
    expect(githubAppFor({})).toBeNull();
    expect(githubAppFor({ GITHUB_APP_ID: '1' })).toBeNull();
    expect(
      githubAppFor({ GITHUB_APP_ID: '1', GITHUB_APP_PRIVATE_KEY: pkcs8Pem }),
    ).toBeInstanceOf(GithubApp);
  });
});
