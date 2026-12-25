/**
 * The vault's routes (docs/cloud.md "Vault"), all behind the bearer access
 * JWT and the per-user rate limit.
 *
 * ```text
 * GET    /v1/cloud/secrets          ─▶ {agents: [{agent, kind, updated_ms}]}   no value, no last four
 * PUT    /v1/cloud/secrets/{agent}  {kind, value} ─▶ 204                       one record per agent: replaces
 * DELETE /v1/cloud/secrets/{agent}  ─▶ 204                                     none stored: 204 too
 * POST   /v1/cloud/github           {token} ─▶ GET api.github.com/user ─▶ {id, login} stored ─▶ {login}
 *                                   the token is used once and never kept
 * DELETE /v1/cloud/github           ─▶ 204
 * ```
 *
 * Logs: `vault list|put|delete|github` with `agent`, `outcome`
 * (`ok`, `refused`, `error`) and `error.code`; the hashed user. Never a
 * value, its length or prefix, or the GitHub token.
 */
import { bearer, type Caller } from '../auth';
import { readJson } from '../body';
import { CloudError, json } from '../errors';
import type { Logger } from '../telemetry/log';
import { checkSecret, isAgent, type CloudAgent } from './shape';
import type { VaultBackend } from './store';

export const SECRETS_PATH = '/v1/cloud/secrets';
export const GITHUB_PATH = '/v1/cloud/github';

/** Paths this module answers (the Worker routes them here). */
export const isVaultPath = (path: string) =>
  path === SECRETS_PATH ||
  path.startsWith(`${SECRETS_PATH}/`) ||
  path === GITHUB_PATH;

/** A body is `{kind, value}` (≤ 4 KiB value) or `{token}`: far under this. */
const MAX_BODY_BYTES = 8 * 1024;

const GITHUB_USER = 'https://api.github.com/user';

export interface VaultRouteDeps {
  verify: (token: string) => Promise<Caller>;
  /** Absent: the routes answer `cloud.config`. */
  vault?: VaultBackend;
  /** Throws `cloud.rate_limited` when the user is over the limit. */
  rateLimit: (userId: string) => Promise<void>;
  /** For `GET /user` on GitHub; default the global `fetch`. */
  fetch?: typeof fetch;
  log?: Logger;
}

const noContent = () =>
  new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });

const bad = (message: string) =>
  new CloudError(400, 'cloud.bad_request', message);

/** Runs `work` and logs its outcome as one `vault <op>` line. */
async function logged<T>(
  deps: VaultRouteDeps,
  op: string,
  user: string,
  agent: CloudAgent | undefined,
  work: () => Promise<T>,
): Promise<T> {
  const attrs = { user_id: user, ...(agent ? { agent } : {}) };
  try {
    const out = await work();
    deps.log?.info(`vault ${op}`, { ...attrs, outcome: 'ok' });
    return out;
  } catch (e) {
    deps.log?.info(`vault ${op}`, {
      ...attrs,
      outcome: e instanceof CloudError && e.status < 500 ? 'refused' : 'error',
      'error.code': e instanceof CloudError ? e.code : 'cloud.internal',
    });
    throw e;
  }
}

export async function vaultRoute(
  request: Request,
  path: string,
  deps: VaultRouteDeps,
): Promise<Response> {
  const rest = path.startsWith(`${SECRETS_PATH}/`)
    ? path.slice(SECRETS_PATH.length + 1)
    : null;
  if (rest !== null && (rest === '' || rest.includes('/'))) {
    throw new CloudError(404, 'cloud.not_found', 'no such route');
  }
  const allowed =
    path === SECRETS_PATH
      ? ['GET']
      : rest !== null
        ? ['PUT', 'DELETE']
        : ['POST', 'DELETE'];
  if (!allowed.includes(request.method)) {
    throw new CloudError(405, 'cloud.method', `${request.method} not allowed`);
  }

  const caller = await deps.verify(bearer(request));
  await deps.rateLimit(caller.userId);
  const vault = deps.vault;
  if (!vault) {
    throw new CloudError(500, 'cloud.config', 'the vault is not configured');
  }
  const user = caller.userId;

  if (path === SECRETS_PATH) {
    const agents = await logged(deps, 'list', user, undefined, () =>
      vault.list(user),
    );
    return json({ agents });
  }

  if (rest !== null) {
    if (!isAgent(rest)) throw bad('unknown agent');
    const agent = rest;
    if (request.method === 'DELETE') {
      await logged(deps, 'delete', user, agent, () =>
        vault.remove(user, agent),
      );
      return noContent();
    }
    const body = await readJson(request, MAX_BODY_BYTES);
    await logged(deps, 'put', user, agent, async () => {
      const { kind, value } = body;
      checkSecret(agent, kind, value);
      await vault.put(user, agent, kind, value as string);
    });
    return noContent();
  }

  if (request.method === 'DELETE') {
    await logged(deps, 'github', user, undefined, () =>
      vault.clearGithub(user),
    );
    return noContent();
  }
  const body = await readJson(request, MAX_BODY_BYTES);
  const login = await logged(deps, 'github', user, undefined, async () => {
    const token = body.token;
    // Printable ASCII, 512 at most (GitHub's longest tokens are ~100).
    if (typeof token !== 'string' || !/^[\x21-\x7e]{1,512}$/.test(token)) {
      throw bad('token is required');
    }
    const who = await githubUser(token, deps.fetch ?? fetch);
    await vault.setGithub(user, who);
    return who.login;
  });
  return json({ login });
}

/**
 * `GET /user` with the token: who it belongs to. The token goes nowhere
 * else; every error says only what GitHub did, in static words.
 */
async function githubUser(
  token: string,
  doFetch: typeof fetch,
): Promise<{ id: number; login: string }> {
  let res: Response;
  try {
    res = await doFetch(GITHUB_USER, {
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'user-agent': 'theodore-cloud',
        'x-github-api-version': '2022-11-28',
      },
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new CloudError(502, 'cloud.github', 'GitHub could not be reached');
  }
  if (res.status === 401 || res.status === 403) {
    throw new CloudError(400, 'cloud.rejected', 'GitHub refused the token');
  }
  if (!res.ok) {
    throw new CloudError(502, 'cloud.github', 'GitHub failed');
  }
  const data = (await res.json().catch(() => null)) as {
    id?: unknown;
    login?: unknown;
  } | null;
  if (
    !data ||
    typeof data.id !== 'number' ||
    !Number.isSafeInteger(data.id) ||
    typeof data.login !== 'string' ||
    data.login === '' ||
    data.login.length > 100
  ) {
    throw new CloudError(502, 'cloud.github', 'GitHub answered oddly');
  }
  return { id: data.id, login: data.login };
}
