/**
 * The routes a cloud space's container calls (docs/cloud.md "Cloud spaces:
 * containers"). Auth is the container's shard token (`tcs1.…`, src/cloud/
 * contract.ts): one space of one user, nothing else.
 *
 * ```text
 * POST   /v1/cloud/shard/refresh       ─▶ {token, expires_ms}  same claims, new exp; the DO must not say stopped
 * POST   /v1/cloud/shard/git-token     ─▶ {token, expires_ms}  the App's token for the space's repo
 * PUT    /v1/cloud/state/{rs_…}        ─▶ 204   body streamed to R2 cloud-state/<org>/<user>/<rs_…>.tar.zst (≤ 512 MiB)
 * GET    /v1/cloud/state/{rs_…}        ─▶ 200 streamed │ 404 cloud.not_found
 * DELETE /v1/cloud/state/{rs_…}        ─▶ 204
 * GET    /v1/cloud/cache/{owner}/{repo} ─▶ 200 streamed │ 404   R2 cloud-cache/<org>/<owner>/<repo>.bundle
 * PUT    /v1/cloud/cache/{owner}/{repo} ─▶ 204   (≤ 2 GiB; the token's space must be on that repo)
 *
 * Bearer ─▶ verifyShardToken (401 cloud.unauthorized) ─▶ RL_USER (claims.user)
 *        ─▶ the path's space = claims.space (403 cloud.unauthorized) ─▶ …
 * ```
 *
 * A PUT needs `Content-Length` (411 cloud.bad_request): R2 streams a body of
 * known length, and the Worker never buffers one.
 */
import { CloudError, errorResponse, json } from '../errors';
import { noopLogger, type Logger } from '../telemetry/log';
import {
  MACHINE_SIZES,
  mintShardToken,
  SHARD_TOKEN_TTL_MS,
  verifyShardToken,
  type MachineSize,
  type ShardClaims,
} from './contract';
import { parseProject } from './env';
import { GithubAppError, type RepoTokens } from './github-app';
import { SPACE_ID, type RunInfo } from './space';
import {
  CACHE_MAX_BYTES,
  cacheKey,
  STATE_MAX_BYTES,
  stateKey,
  type StateBucket,
} from './state';

export const SHARD_PATH = '/v1/cloud/shard/';
export const STATE_PATH = '/v1/cloud/state/';
export const CACHE_PATH = '/v1/cloud/cache/';
/** Optional: the container's size (THEODORE_MACHINE), so its DO is found first try. */
export const MACHINE_HEADER = 'x-theodore-machine';

export const isContainerRoute = (path: string) =>
  path.startsWith(SHARD_PATH) ||
  path.startsWith(STATE_PATH) ||
  path.startsWith(CACHE_PATH);

export interface ContainerRouteDeps {
  /** `CLOUD_SHARD_SECRET`; absent: cloud.config. */
  shardSecret?: string;
  /** `CLOUD_STATE`; absent: cloud.config on the state and cache routes. */
  bucket?: StateBucket;
  /** The DO that hosts a space, and what it keeps (src/cloud/launcher.ts). */
  locate(space: string, hint?: MachineSize): Promise<RunInfo | null>;
  /** The GitHub App; null: not configured (cloud.config on git-token). */
  github: RepoTokens | null;
  /** Per-user rate limit (`RL_USER`); throws when over. */
  rateLimit?: (user: string) => Promise<void>;
  now?: () => number;
  log?: Logger;
}

const unauthorized = (why: string, status = 401) =>
  new CloudError(status, 'cloud.unauthorized', why);
const notFound = (why = 'no such route') =>
  new CloudError(404, 'cloud.not_found', why);
const config = (why: string) => new CloudError(500, 'cloud.config', why);

function bearer(request: Request): string {
  const m = /^Bearer (\S+)$/.exec(request.headers.get('authorization') ?? '');
  if (!m?.[1]) throw unauthorized('missing bearer token');
  return m[1];
}

function hint(request: Request): MachineSize | undefined {
  const h = request.headers.get(MACHINE_HEADER);
  return MACHINE_SIZES.find((m) => m === h);
}

/** The declared body length, required and capped. */
function bodyLength(request: Request, max: number): number {
  const raw = request.headers.get('content-length');
  if (raw === null || !/^\d+$/.test(raw)) {
    throw new CloudError(
      411,
      'cloud.bad_request',
      'content-length is required',
    );
  }
  const n = Number(raw);
  if (n > max) throw new CloudError(413, 'cloud.too_large', 'body too large');
  if (n === 0 || request.body === null) {
    throw new CloudError(400, 'cloud.bad_request', 'the body is empty');
  }
  return n;
}

/** The space's DO, still hosting it for these claims; refused otherwise. */
async function liveRun(
  request: Request,
  claims: ShardClaims,
  deps: ContainerRouteDeps,
): Promise<RunInfo> {
  const run = await deps.locate(claims.space, hint(request));
  if (
    !run ||
    run.user !== claims.user ||
    run.org !== claims.org ||
    run.device_id !== claims.device
  ) {
    throw unauthorized('no such cloud space');
  }
  if (run.status === 'stopped')
    throw unauthorized('the cloud space is stopped');
  return run;
}

async function stream(
  bucket: StateBucket,
  key: string,
  contentType: string,
): Promise<Response> {
  const object = await bucket.get(key);
  if (!object) throw notFound('nothing stored');
  return new Response(object.body, {
    status: 200,
    headers: {
      'content-type': contentType,
      'content-length': String(object.size),
      'cache-control': 'no-store',
    },
  });
}

async function put(
  request: Request,
  bucket: StateBucket,
  key: string,
  max: number,
  contentType: string,
  meta: Record<string, string>,
): Promise<Response> {
  bodyLength(request, max);
  // Streams through: R2 reads the body; the Worker never holds it.
  await bucket.put(key, request.body, {
    httpMetadata: { contentType },
    customMetadata: meta,
  });
  return new Response(null, {
    status: 204,
    headers: { 'cache-control': 'no-store' },
  });
}

async function route(
  request: Request,
  path: string,
  deps: ContainerRouteDeps,
): Promise<Response> {
  if (!deps.shardSecret) throw config('cloud spaces are not configured');
  const now = deps.now?.() ?? Date.now();
  const claims = await verifyShardToken(deps.shardSecret, bearer(request), now);
  if (!claims) throw unauthorized('invalid shard token');
  await deps.rateLimit?.(claims.user);
  const method = request.method;

  if (path.startsWith(SHARD_PATH)) {
    const op = path.slice(SHARD_PATH.length);
    if (op !== 'refresh' && op !== 'git-token') throw notFound();
    if (method !== 'POST') {
      throw new CloudError(405, 'cloud.method', `${method} not allowed`);
    }
    const run = await liveRun(request, claims, deps);
    if (op === 'refresh') {
      const exp_ms = now + SHARD_TOKEN_TTL_MS;
      const token = await mintShardToken(deps.shardSecret, {
        ...claims,
        exp_ms,
      });
      return json({ token, expires_ms: exp_ms });
    }
    const project = parseProject(run.project_id);
    if (!project) throw notFound('the space has no GitHub repository');
    if (!deps.github) throw config('the GitHub App is not configured');
    try {
      const t = await deps.github.installationToken(
        project.owner,
        project.repo,
      );
      return json({ token: t.token, expires_ms: t.expires_ms });
    } catch (e) {
      if (e instanceof GithubAppError && e.code === 'github.not_installed') {
        throw notFound('the GitHub App is not installed on the repository');
      }
      throw new CloudError(502, 'cloud.github', 'GitHub failed');
    }
  }

  if (path.startsWith(STATE_PATH)) {
    const space = path.slice(STATE_PATH.length);
    if (!SPACE_ID.test(space)) throw notFound();
    if (space !== claims.space) {
      throw unauthorized('the token is for another space', 403);
    }
    if (!deps.bucket) throw config('cloud state is not configured');
    const key = stateKey(claims.org, claims.user, space);
    if (method === 'GET') return stream(deps.bucket, key, 'application/zstd');
    if (method === 'PUT') {
      return put(
        request,
        deps.bucket,
        key,
        STATE_MAX_BYTES,
        'application/zstd',
        {
          space,
          uploaded_ms: String(now),
        },
      );
    }
    if (method === 'DELETE') {
      await deps.bucket.delete(key);
      return new Response(null, {
        status: 204,
        headers: { 'cache-control': 'no-store' },
      });
    }
    throw new CloudError(405, 'cloud.method', `${method} not allowed`);
  }

  if (path.startsWith(CACHE_PATH)) {
    const [owner, repo, extra] = path.slice(CACHE_PATH.length).split('/');
    const project =
      owner && repo && extra === undefined
        ? parseProject(`github:${owner}/${repo}`)
        : null;
    if (!project) throw notFound();
    if (method !== 'GET' && method !== 'PUT') {
      throw new CloudError(405, 'cloud.method', `${method} not allowed`);
    }
    const run = await liveRun(request, claims, deps);
    if (
      run.project_id.toLowerCase() !==
      `github:${project.owner}/${project.repo}`.toLowerCase()
    ) {
      throw unauthorized('the token is for another repository', 403);
    }
    if (!deps.bucket) throw config('cloud state is not configured');
    const key = cacheKey(claims.org, project.owner, project.repo);
    if (method === 'GET') {
      return stream(deps.bucket, key, 'application/octet-stream');
    }
    return put(
      request,
      deps.bucket,
      key,
      CACHE_MAX_BYTES,
      'application/octet-stream',
      {
        space: claims.space,
        uploaded_ms: String(now),
      },
    );
  }

  throw notFound();
}

/** Answers a container route; a CloudError becomes its error response. */
export async function containerRoute(
  request: Request,
  path: string,
  deps: ContainerRouteDeps,
): Promise<Response> {
  const log = deps.log ?? noopLogger;
  try {
    return await route(request, path, deps);
  } catch (e) {
    if (!(e instanceof CloudError)) throw e;
    if (e.status === 401 || e.status === 403) {
      log.info('auth failed', { code: e.code, reason: e.message });
    } else if (e.status >= 500) {
      log.warn('request failed', {
        code: e.code,
        status: e.status,
        reason: e.message,
      });
    }
    return errorResponse(e);
  }
}
