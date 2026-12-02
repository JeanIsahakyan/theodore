/**
 * GitHub REST for the automation provider: the App JWT, installation tokens
 * (cached in memory) and one request helper. Logs carry ids, status codes
 * and error kinds only: never a token, a JWT or a body.
 *
 * ```text
 * GITHUB_APP_PRIVATE_KEY (PKCS#8 PEM) ─▶ RS256 JWT {iss: GITHUB_APP_ID,
 *   iat: now − 60 s, exp: now + 9 min}
 *   ─▶ POST /app/installations/{id}/access_tokens ─▶ token, expires_at
 *   ─▶ cached until 5 min before expires_at
 * ```
 */
import { importPKCS8, SignJWT } from 'jose';
import type { ProviderContext } from '../types';

export const API_VERSION = '2022-11-28';
const DEFAULT_API = 'https://api.github.com';
/** A cached installation token is used until this long before it expires. */
export const TOKEN_MARGIN_MS = 5 * 60_000;

/** A GitHub call that failed: the status (0: network) and where. */
export class GitHubError extends Error {
  constructor(
    readonly status: number,
    readonly what: string,
  ) {
    super(`github ${what}: ${status}`);
    this.name = 'GitHubError';
  }
}

export function apiBase(ctx: ProviderContext): string {
  return (ctx.env.GITHUB_API_URL ?? DEFAULT_API).replace(/\/+$/, '');
}

/** Installation tokens by installation id, shared by every provider call
 * in this isolate (a fresh isolate just mints a new one). */
export class TokenCache {
  private readonly tokens = new Map<
    string,
    { token: string; expires_ms: number }
  >();
  private keys = new Map<string, Promise<CryptoKey>>();

  /** The PEM's key, imported once. */
  key(pem: string): Promise<CryptoKey> {
    let k = this.keys.get(pem);
    if (!k) {
      k = importPKCS8(pem.replace(/\\n/g, '\n').trim(), 'RS256');
      // A bad PEM must not stick: the next call tries again.
      k.catch(() => this.keys.delete(pem));
      this.keys.set(pem, k);
    }
    return k;
  }

  get(installation: string, now: number): string | null {
    const t = this.tokens.get(installation);
    if (!t) return null;
    if (now >= t.expires_ms - TOKEN_MARGIN_MS) {
      this.tokens.delete(installation);
      return null;
    }
    return t.token;
  }

  set(installation: string, token: string, expires_ms: number): void {
    this.tokens.set(installation, { token, expires_ms });
  }

  /** Drop a token GitHub refused (revoked, the install suspended). */
  forget(installation: string): void {
    this.tokens.delete(installation);
  }
}

export const sharedTokens = new TokenCache();

/** The App JWT (RS256), valid 9 minutes, back-dated 60 s for clock drift. */
export async function appJwt(
  ctx: ProviderContext,
  tokens: TokenCache = sharedTokens,
): Promise<string> {
  const id = ctx.env.GITHUB_APP_ID;
  const pem = ctx.env.GITHUB_APP_PRIVATE_KEY;
  if (!id || !pem) throw new GitHubError(0, 'app_not_configured');
  let key: CryptoKey;
  try {
    key = await tokens.key(pem);
  } catch {
    // Never the PEM, nor jose's message (it may quote the input).
    ctx.log('github.bad_private_key', { hint: 'PKCS#8 PEM expected' });
    throw new GitHubError(0, 'bad_private_key');
  }
  const now = Math.floor(ctx.now() / 1000);
  return new SignJWT({})
    .setProtectedHeader({ alg: 'RS256', typ: 'JWT' })
    .setIssuer(id)
    .setIssuedAt(now - 60)
    .setExpirationTime(now + 9 * 60)
    .sign(key);
}

function headers(auth: string, json: boolean): Headers {
  const h = new Headers({
    accept: 'application/vnd.github+json',
    'x-github-api-version': API_VERSION,
    'user-agent': 'theodore-cloud',
    authorization: auth,
  });
  if (json) h.set('content-type', 'application/json');
  return h;
}

/** A token for the installation, cached until 5 min before it expires. */
export async function installationToken(
  installation: string,
  ctx: ProviderContext,
  tokens: TokenCache = sharedTokens,
): Promise<string> {
  const cached = tokens.get(installation, ctx.now());
  if (cached) return cached;
  const jwt = await appJwt(ctx, tokens);
  const url = `${apiBase(ctx)}/app/installations/${encodeURIComponent(installation)}/access_tokens`;
  let res: Response;
  try {
    res = await ctx.fetch(url, {
      method: 'POST',
      headers: headers(`Bearer ${jwt}`, false),
    });
  } catch {
    throw new GitHubError(0, 'access_token');
  }
  if (!res.ok) throw new GitHubError(res.status, 'access_token');
  const body = (await res.json()) as { token?: unknown; expires_at?: unknown };
  if (typeof body.token !== 'string') {
    throw new GitHubError(res.status, 'access_token');
  }
  const exp =
    typeof body.expires_at === 'string' ? Date.parse(body.expires_at) : NaN;
  // GitHub's tokens live 1 h; without a readable expiry assume that.
  tokens.set(
    installation,
    body.token,
    Number.isFinite(exp) ? exp : ctx.now() + 60 * 60_000,
  );
  return body.token;
}

export type Auth =
  | { installation: string; tokens?: TokenCache }
  | { app: true; tokens?: TokenCache };

/**
 * One REST call as the installation (or the App). Throws `GitHubError` on a
 * non-2xx or a network failure; a 401 drops the cached token.
 */
export async function gh(
  ctx: ProviderContext,
  auth: Auth,
  method: string,
  path: string,
  body?: unknown,
): Promise<Response> {
  const tokens = auth.tokens ?? sharedTokens;
  const bearer =
    'app' in auth
      ? await appJwt(ctx, tokens)
      : await installationToken(auth.installation, ctx, tokens);
  let res: Response;
  try {
    res = await ctx.fetch(`${apiBase(ctx)}${path}`, {
      method,
      headers: headers(`Bearer ${bearer}`, body !== undefined),
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new GitHubError(0, `${method} ${route(path)}`);
  }
  if (!res.ok) {
    if (res.status === 401 && 'installation' in auth) {
      tokens.forget(auth.installation);
    }
    throw new GitHubError(res.status, `${method} ${route(path)}`);
  }
  return res;
}

/** The path with ids and names masked, for logs. */
export function route(path: string): string {
  return path
    .split('?')[0]!
    .replace(/\/repos\/[^/]+\/[^/]+/, '/repos/:o/:r')
    .replace(/\/collaborators\/[^/]+/, '/collaborators/:login')
    .replace(/\/\d+(?=\/|$)/g, '/:id');
}

export function errorKind(e: unknown): Record<string, unknown> {
  return e instanceof GitHubError
    ? { status: e.status, what: e.what }
    : { kind: e instanceof Error ? e.name : typeof e };
}
