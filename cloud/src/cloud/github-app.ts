/**
 * The GitHub App (`theodore-cloud`) cloud spaces clone and push with
 * (docs/cloud-spaces.md "Persistence", docs/cloud.md "Cloud spaces:
 * containers"). Everything goes through an injectable `fetch`, so tests
 * run against a fake GitHub.
 *
 * ```text
 * App JWT (RS256, GITHUB_APP_ID + GITHUB_APP_PRIVATE_KEY, ≤ 10 min)
 *   ─▶ GET  /repos/{o}/{r}/installation                 ─▶ installation id (cached 10 min)
 *   ─▶ POST /app/installations/{id}/access_tokens
 *        {repositories: [r], permissions: contents:write, pull_requests:write, metadata:read}
 *                                                       ─▶ token (1 h) ─▶ container / git-token route
 * canPush(o, r, login) ─▶ GET /repos/{o}/{r}/collaborators/{login}/permission (installation token)
 *                         ─▶ admin | maintain | write
 * reposFor(login) ─▶ GET /app/installations ─▶ per installation: token ─▶ GET /installation/repositories
 *                    ─▶ canPush each ─▶ ["owner/repo", …] (cached 10 min per login, bounded)
 * ```
 *
 * Tokens are never logged; errors name the GitHub status, never a body.
 */

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export const GITHUB_API = 'https://api.github.com';
/** Installation ids and per-login repo lists live this long in memory. */
export const GITHUB_CACHE_MS = 10 * 60_000;
const CACHE_MAX = 256;
const MAX_INSTALLATIONS = 50;
const MAX_REPOS = 200;
const CONCURRENCY = 8;

export const REPO_PERMISSIONS = {
  contents: 'write',
  pull_requests: 'write',
  metadata: 'read',
} as const;

export class GithubAppError extends Error {
  constructor(
    readonly code: 'github.not_installed' | 'github.failed' | 'github.config',
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'GithubAppError';
  }
}

export interface InstallationToken {
  token: string;
  expires_ms: number;
}

/** What launch and the git-token route need: a token for one repo. */
export interface RepoTokens {
  installationToken(owner: string, repo: string): Promise<InstallationToken>;
}

export interface GithubAppOptions {
  appId: string;
  /** PKCS#8 PEM (`BEGIN PRIVATE KEY`); a PKCS#1 one (`BEGIN RSA PRIVATE KEY`) is wrapped. */
  privateKey: string;
  fetch?: Fetch;
  apiBase?: string;
  now?: () => number;
}

const enc = new TextEncoder();

function b64url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function derLength(n: number): number[] {
  if (n < 0x80) return [n];
  const out: number[] = [];
  while (n > 0) {
    out.unshift(n & 0xff);
    n >>= 8;
  }
  return [0x80 | out.length, ...out];
}

/** PKCS#1 RSAPrivateKey ─▶ PKCS#8 PrivateKeyInfo (rsaEncryption, NULL params). */
function pkcs1ToPkcs8(pkcs1: Uint8Array): Uint8Array {
  const version = [0x02, 0x01, 0x00];
  const algorithm = [
    0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01,
    0x01, 0x05, 0x00,
  ];
  const octet = [0x04, ...derLength(pkcs1.length)];
  const bodyLength =
    version.length + algorithm.length + octet.length + pkcs1.length;
  const head = [
    0x30,
    ...derLength(bodyLength),
    ...version,
    ...algorithm,
    ...octet,
  ];
  const out = new Uint8Array(head.length + pkcs1.length);
  out.set(head, 0);
  out.set(pkcs1, head.length);
  return out;
}

/** The key's DER as PKCS#8, from a PEM (escaped `\n` from a secret tolerated). */
export function pemToPkcs8(pem: string): Uint8Array {
  const text = pem.replace(/\\n/g, '\n').trim();
  const m =
    /-----BEGIN (RSA )?PRIVATE KEY-----([\s\S]+?)-----END (RSA )?PRIVATE KEY-----/.exec(
      text,
    );
  if (!m || m[2] === undefined) {
    throw new GithubAppError(
      'github.config',
      'GITHUB_APP_PRIVATE_KEY is not a PEM key',
    );
  }
  let der: Uint8Array;
  try {
    der = Uint8Array.from(atob(m[2].replace(/\s+/g, '')), (c) =>
      c.charCodeAt(0),
    );
  } catch {
    throw new GithubAppError(
      'github.config',
      'GITHUB_APP_PRIVATE_KEY is not base64',
    );
  }
  return m[1] ? pkcs1ToPkcs8(der) : der;
}

/** An RS256 JWT `{iat: now - 60 s, exp: now + 9 min, iss: appId}`. */
export async function appJwt(
  appId: string,
  key: CryptoKey,
  nowMs: number,
): Promise<string> {
  const now = Math.floor(nowMs / 1000);
  const header = b64url(
    enc.encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })),
  );
  const payload = b64url(
    enc.encode(JSON.stringify({ iat: now - 60, exp: now + 540, iss: appId })),
  );
  const input = `${header}.${payload}`;
  const sig = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    key,
    enc.encode(input),
  );
  return `${input}.${b64url(new Uint8Array(sig))}`;
}

/** A Map that forgets its oldest entry past `max`, and entries past `ttl`. */
class TtlCache<V> {
  private m = new Map<string, { at: number; v: V }>();
  constructor(
    private readonly ttl: number,
    private readonly max: number,
  ) {}
  get(k: string, now: number): V | undefined {
    const e = this.m.get(k);
    if (!e) return undefined;
    if (now - e.at >= this.ttl) {
      this.m.delete(k);
      return undefined;
    }
    return e.v;
  }
  set(k: string, v: V, now: number) {
    this.m.delete(k);
    this.m.set(k, { at: now, v });
    while (this.m.size > this.max) {
      const oldest = this.m.keys().next().value;
      if (oldest === undefined) break;
      this.m.delete(oldest);
    }
  }
  get size() {
    return this.m.size;
  }
}

async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  f: (t: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await f(items[i]!);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker),
  );
  return out;
}

export class GithubApp implements RepoTokens {
  private readonly fetch: Fetch;
  private readonly api: string;
  private readonly now: () => number;
  private key?: Promise<CryptoKey>;
  private jwt?: { token: string; until: number };
  private readonly installations = new TtlCache<number>(
    GITHUB_CACHE_MS,
    CACHE_MAX,
  );
  private readonly repos = new TtlCache<string[]>(GITHUB_CACHE_MS, CACHE_MAX);

  constructor(private readonly o: GithubAppOptions) {
    this.fetch = o.fetch ?? ((input, init) => fetch(input, init));
    this.api = (o.apiBase ?? GITHUB_API).replace(/\/+$/, '');
    this.now = o.now ?? Date.now;
  }

  private signingKey(): Promise<CryptoKey> {
    this.key ??= (async () => {
      const der = pemToPkcs8(this.o.privateKey);
      try {
        return await crypto.subtle.importKey(
          'pkcs8',
          der,
          { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
          false,
          ['sign'],
        );
      } catch {
        throw new GithubAppError(
          'github.config',
          'GITHUB_APP_PRIVATE_KEY is not an RSA key',
        );
      }
    })();
    this.key.catch(() => {
      this.key = undefined;
    });
    return this.key;
  }

  /** The App's JWT, reused until a minute before it expires. */
  async appJwt(): Promise<string> {
    const now = this.now();
    if (this.jwt && now < this.jwt.until) return this.jwt.token;
    const token = await appJwt(this.o.appId, await this.signingKey(), now);
    this.jwt = { token, until: now + 8 * 60_000 };
    return token;
  }

  private async call(
    method: string,
    path: string,
    bearer: string,
    body?: unknown,
  ): Promise<Response> {
    return this.fetch(`${this.api}${path}`, {
      method,
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${bearer}`,
        'user-agent': 'theodore-cloud',
        'x-github-api-version': '2022-11-28',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  private async ok(res: Response, what: string): Promise<unknown> {
    if (!res.ok) {
      await res.body?.cancel();
      throw new GithubAppError(
        'github.failed',
        `${what}: GitHub ${res.status}`,
        res.status,
      );
    }
    return res.json();
  }

  /** The App's installation that reaches the repo, or null when none does. */
  async installationId(owner: string, repo: string): Promise<number | null> {
    const k = `${owner}/${repo}`.toLowerCase();
    const cached = this.installations.get(k, this.now());
    if (cached !== undefined) return cached;
    const res = await this.call(
      'GET',
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/installation`,
      await this.appJwt(),
    );
    if (res.status === 404) {
      await res.body?.cancel();
      return null;
    }
    const body = (await this.ok(res, 'installation')) as { id?: unknown };
    if (typeof body.id !== 'number') {
      throw new GithubAppError('github.failed', 'installation: no id');
    }
    this.installations.set(k, body.id, this.now());
    return body.id;
  }

  private async tokenFor(
    installation: number,
    body: Record<string, unknown>,
  ): Promise<InstallationToken> {
    const res = await this.call(
      'POST',
      `/app/installations/${installation}/access_tokens`,
      await this.appJwt(),
      body,
    );
    const out = (await this.ok(res, 'access token')) as {
      token?: unknown;
      expires_at?: unknown;
    };
    if (typeof out.token !== 'string' || out.token === '') {
      throw new GithubAppError('github.failed', 'access token: none returned');
    }
    const exp =
      typeof out.expires_at === 'string' ? Date.parse(out.expires_at) : NaN;
    return {
      token: out.token,
      expires_ms: Number.isFinite(exp) ? exp : this.now() + 60 * 60_000,
    };
  }

  /** A fresh token for this repo only: contents and pull requests write. */
  async installationToken(
    owner: string,
    repo: string,
  ): Promise<InstallationToken> {
    const id = await this.installationId(owner, repo);
    if (id === null) {
      throw new GithubAppError(
        'github.not_installed',
        'the GitHub App is not installed on this repository',
        404,
      );
    }
    return this.tokenFor(id, {
      repositories: [repo],
      permissions: REPO_PERMISSIONS,
    });
  }

  private async permission(
    owner: string,
    repo: string,
    login: string,
    token: string,
  ): Promise<boolean> {
    const res = await this.call(
      'GET',
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/collaborators/${encodeURIComponent(login)}/permission`,
      token,
    );
    if (res.status === 404 || res.status === 403) {
      await res.body?.cancel();
      return false;
    }
    const body = (await this.ok(res, 'permission')) as {
      permission?: unknown;
      role_name?: unknown;
    };
    const roles = new Set(['admin', 'maintain', 'write']);
    return (
      roles.has(String(body.role_name ?? '')) ||
      roles.has(String(body.permission ?? ''))
    );
  }

  /** The login has write, maintain or admin on the repo (false when the App can't see it). */
  async canPush(owner: string, repo: string, login: string): Promise<boolean> {
    const id = await this.installationId(owner, repo);
    if (id === null) return false;
    const { token } = await this.tokenFor(id, {
      repositories: [repo],
      permissions: { metadata: 'read' },
    });
    return this.permission(owner, repo, login, token);
  }

  /**
   * Every repo the App reaches that the login can push to, `owner/repo`,
   * sorted; bounded to 50 installations and 200 repos. Cached per login.
   */
  async reposFor(login: string): Promise<string[]> {
    const k = login.toLowerCase();
    const cached = this.repos.get(k, this.now());
    if (cached) return cached;
    const res = await this.call(
      'GET',
      `/app/installations?per_page=${MAX_INSTALLATIONS}`,
      await this.appJwt(),
    );
    const installations = ((await this.ok(res, 'installations')) as unknown[])
      .map((i) => (i as { id?: unknown }).id)
      .filter((id): id is number => typeof id === 'number')
      .slice(0, MAX_INSTALLATIONS);
    const found: string[] = [];
    let budget = MAX_REPOS;
    for (const id of installations) {
      if (budget <= 0) break;
      let token: string;
      let names: { owner: string; repo: string }[];
      try {
        ({ token } = await this.tokenFor(id, {
          permissions: { metadata: 'read' },
        }));
        const list = (await this.ok(
          await this.call(
            'GET',
            `/installation/repositories?per_page=100`,
            token,
          ),
          'repositories',
        )) as { repositories?: unknown[] };
        names = (list.repositories ?? [])
          .map((r) => (r as { full_name?: unknown }).full_name)
          .filter((n): n is string => typeof n === 'string' && n.includes('/'))
          .slice(0, budget)
          .map((n) => {
            const [owner, repo] = n.split('/') as [string, string];
            return { owner, repo };
          });
      } catch {
        // One installation failing (suspended, revoked) hides only its repos.
        continue;
      }
      budget -= names.length;
      const pushable = await mapLimit(names, CONCURRENCY, async (n) => {
        try {
          return (await this.permission(n.owner, n.repo, login, token))
            ? n
            : null;
        } catch {
          return null;
        }
      });
      for (const n of pushable) if (n) found.push(`${n.owner}/${n.repo}`);
    }
    found.sort();
    this.repos.set(k, found, this.now());
    return found;
  }
}

/** The App from the Worker env, or null when it isn't configured. */
export function githubAppFor(
  env: { GITHUB_APP_ID?: string; GITHUB_APP_PRIVATE_KEY?: string },
  fetchImpl?: Fetch,
): GithubApp | null {
  if (!env.GITHUB_APP_ID || !env.GITHUB_APP_PRIVATE_KEY) return null;
  return new GithubApp({
    appId: env.GITHUB_APP_ID,
    privateKey: env.GITHUB_APP_PRIVATE_KEY,
    fetch: fetchImpl,
  });
}
