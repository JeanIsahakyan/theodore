/**
 * Blobs: file transfer between an org's devices through R2 (docs/cloud.md
 * "Blobs"). The devices encrypt end to end; the Worker moves ciphertext and
 * never sees a key.
 *
 * ```text
 * sender    ─PUT /v1/fleet/blobs/<blob>/<i>, x-theodore-chunks: N, Bearer JWT─▶ Worker
 *   ─▶ verify (401) ─▶ RL_USER ─▶ N in 1..=64, i < N, Content-Length ≤ 4 MiB + 64 (411 / 413)
 *   ─▶ blobs/_owner/<blob>: another org's or another N ─▶ 400
 *   ─▶ OrgHub(org) POST /v1/fleet/blob-quota {bytes, blob, index, chunks}
 *        ─▶ the plan's file size (402 plan.limit_reached, see `fileOver`)
 *        ─▶ per user per UTC day ≤ 1 GiB, 2000 chunks (429) ─▶ 200 {retention_days}
 *   ─▶ owner mark none ─▶ written {org, chunks, prefix}: the retention prefix,
 *        chosen once, at the blob's first chunk (`retentionPrefix`)
 *   ─▶ R2 put <prefix><org>/<blob>/<i> ◀─ request.body streamed, metadata {uploader, org, chunks, uploaded_at}
 *   ─▶ 204                                            (a retry of the same i overwrites)
 * recipient ─GET  …/<blob>/<i>─▶ the same org's object (blobs/, else blobs-30d/), 200 │ 404
 *           ─DELETE …/<blob>─▶ every chunk of it under either prefix and the owner mark ─▶ 204
 * R2 lifecycle: blobs/ 24 h (Free, and every blob before plans);
 *               blobs-30d/ 30 days (paid plans, PLANS_ENFORCE on)
 * ```
 *
 * Errors are `{ code, error: { code, message } }`: the code at the top as
 * the file-transfer contract says, nested as every other route answers.
 */
import type { Caller } from '../auth';
import { CloudError, ERROR_HEADER } from '../errors';
import { noopLogger, type Logger } from '../telemetry/log';
import type { FleetCaller } from './hub';
import { LIMIT_REACHED, PRICING_URL } from '../plans/contract';
import {
  limitMessage,
  planName,
  sizeText,
  type OrgPlan,
  type PlanGate,
} from './plan-gate';
import {
  BLOB_CHUNK_BYTES,
  BLOB_DAY_BYTES,
  BLOB_DAY_CHUNKS,
  BLOB_ID,
  BLOB_MAX_CHUNKS,
  codes,
} from './limits';
import { CALLER_HEADER, requestCaller, type HubFor } from './route';
import type { Sql } from './store';

/** Every blob route lives under this; the rest of the path is `<blob>[/<i>]`. */
export const BLOBS_PATH = '/v1/fleet/blobs/';
/** The path the DO counts an upload on (never routed from outside). */
export const QUOTA_PATH = '/v1/fleet/blob-quota';
/** How many chunks the blob has, on every PUT. */
export const CHUNKS_HEADER = 'x-theodore-chunks';
/**
 * The R2 key prefix of the 24 h lifecycle rule: Free's blobs, every blob
 * written before plans, and the owner marks.
 */
export const BLOBS_PREFIX = 'blobs/';
/**
 * The R2 key prefix of the 30-day lifecycle rule (paid plans). The rule is
 * a one-time owner step (docs/cloud.md "Blobs"): nothing is written here
 * while PLANS_ENFORCE is off.
 */
export const BLOBS_30D_PREFIX = 'blobs-30d/';
/** Every prefix a chunk may live under, the 24 h one first. */
const CHUNK_PREFIXES = [BLOBS_PREFIX, BLOBS_30D_PREFIX] as const;
type ChunkPrefix = (typeof CHUNK_PREFIXES)[number];

/**
 * The prefix a new blob is written under for a plan's `fileRetentionDays`:
 * the longest lifecycle rule that doesn't outlive it (1 day below 30).
 */
export function retentionPrefix(days: number): ChunkPrefix {
  return days >= 30 ? BLOBS_30D_PREFIX : BLOBS_PREFIX;
}

/** An owner mark's prefix; none (a blob before plans) is the 24 h one. */
function prefixOf(raw: string | undefined): ChunkPrefix {
  return CHUNK_PREFIXES.find((p) => p === raw) ?? BLOBS_PREFIX;
}

/** Plaintext per chunk (`blob::CHUNK_BYTES`): every chunk but the last is full. */
export const BLOB_PLAIN_CHUNK_BYTES = 4 * 1024 * 1024;
/** What sealing adds to a chunk's plaintext (`blob::TAG_BYTES`). */
export const BLOB_TAG_BYTES = 16;

/** The part of `R2Bucket` the routes use (a fake in tests). */
export type BlobBucket = Pick<
  R2Bucket,
  'head' | 'get' | 'put' | 'delete' | 'list'
>;

export interface BlobDeps {
  verify: (token: string) => Promise<Caller>;
  /** The `BLOBS` binding; absent: `cloud.config`. */
  bucket?: BlobBucket;
  /** The org's hub, which keeps the daily counter; absent: `cloud.config`. */
  hub?: HubFor;
  /** The per-user rate limit (`RL_USER`); throws when over. */
  rateLimit: (userId: string) => Promise<void>;
  /** The cloud's logger; ids in its records are hashed before they leave. */
  log?: Logger;
}

const invalid = (why: string) => new CloudError(400, codes.INVALID, why);

const chunkKey = (prefix: ChunkPrefix, org: string, blob: string, i: number) =>
  `${prefix}${org}/${blob}/${i}`;
const blobPrefix = (prefix: ChunkPrefix, org: string, blob: string) =>
  `${prefix}${org}/${blob}/`;
/** Who owns a blob id: org ids never start with `_`, so no org collides. */
const ownerKey = (blob: string) => `${BLOBS_PREFIX}_owner/${blob}`;

/** `/v1/fleet/blobs/<blob>[/<i>]` taken apart; anything else is 404. */
function parsePath(path: string): { blob: string; index?: string } {
  const rest = path.slice(BLOBS_PATH.length).split('/');
  const blob = rest[0];
  if (!blob || rest.length > 2 || rest[1] === '') {
    throw new CloudError(404, 'cloud.not_found', 'no such route');
  }
  return { blob, index: rest[1] };
}

function blobId(raw: string): string {
  if (!BLOB_ID.test(raw)) throw invalid('blob id is 32 lowercase hex chars');
  return raw;
}

/** A chunk index as written: decimal, no sign, no leading zero. */
function chunkIndex(raw: string | undefined): number {
  if (raw === undefined || !/^(0|[1-9][0-9]?)$/.test(raw)) {
    throw invalid('chunk index is 0 ≤ i < chunks');
  }
  return Number(raw);
}

function chunkCount(request: Request): number {
  const raw = request.headers.get(CHUNKS_HEADER) ?? '';
  const n = /^[1-9][0-9]?$/.test(raw) ? Number(raw) : 0;
  if (n < 1 || n > BLOB_MAX_CHUNKS) {
    throw invalid(`${CHUNKS_HEADER} is 1..=${BLOB_MAX_CHUNKS}`);
  }
  return n;
}

/** The declared body length: R2 needs it to stream, so a chunked body is refused. */
function declaredLength(request: Request): number {
  const raw = request.headers.get('content-length');
  if (raw === null || !/^[0-9]{1,12}$/.test(raw)) {
    throw new CloudError(411, codes.INVALID, 'content-length is required');
  }
  const n = Number(raw);
  if (n > BLOB_CHUNK_BYTES) {
    throw new CloudError(413, codes.TOO_LARGE, 'chunk over 4 MiB + 64');
  }
  if (n === 0 || request.body === null) throw invalid('a chunk has bytes');
  return n;
}

/** A refusal over the org's plan: 402 with which limit and where to upgrade. */
export class PlanLimitError extends CloudError {
  constructor(
    readonly limit: string,
    message: string,
  ) {
    super(402, LIMIT_REACHED, message);
  }
}

function errorBody(e: CloudError): Response {
  const extra =
    e instanceof PlanLimitError
      ? { limit: e.limit, upgrade_url: PRICING_URL }
      : {};
  return new Response(
    JSON.stringify({
      code: e.code,
      error: { code: e.code, message: e.message, ...extra },
    }),
    {
      status: e.status,
      headers: {
        'content-type': 'application/json',
        'cache-control': 'no-store',
        [ERROR_HEADER]: e.code,
      },
    },
  );
}

const noContent = () =>
  new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });

/** The routes under `/v1/fleet/blobs/`; `path` already starts with it. */
export async function blobRoute(
  request: Request,
  path: string,
  deps: BlobDeps,
): Promise<Response> {
  try {
    const { blob, index } = parsePath(path);
    const method = request.method;
    const withIndex = index !== undefined;
    const handler =
      method === 'PUT' && withIndex
        ? putChunk
        : method === 'GET' && withIndex
          ? getChunk
          : method === 'DELETE' && !withIndex
            ? deleteBlob
            : null;
    if (!handler) {
      throw new CloudError(405, 'cloud.method', `${method} not allowed`);
    }
    const caller = await requestCaller(request, deps.verify);
    await deps.rateLimit(caller.userId);
    const bucket = deps.bucket;
    if (!bucket) {
      throw new CloudError(500, 'cloud.config', 'blobs are not configured');
    }
    const log = (deps.log ?? noopLogger).child({
      component: 'blobs',
      user_id: caller.userId,
      org_id: caller.orgId,
    });
    return await handler(request, { blob, index, caller, bucket, deps, log });
  } catch (e) {
    if (e instanceof CloudError) {
      // Who was turned away and why (static words); the request line
      // carries the status and code for the rest.
      if (e.status === 401 || e.status === 403) {
        deps.log?.info('auth failed', { code: e.code, reason: e.message });
      } else if (e.status >= 500) {
        deps.log?.warn('request failed', {
          code: e.code,
          status: e.status,
          reason: e.message,
        });
      }
      return errorBody(e);
    }
    throw e;
  }
}

interface Call {
  blob: string;
  index?: string;
  caller: FleetCaller;
  bucket: BlobBucket;
  deps: BlobDeps;
  /** With the caller's (hashed) ids. */
  log: Logger;
}

async function putChunk(request: Request, c: Call): Promise<Response> {
  const blob = blobId(c.blob);
  const chunks = chunkCount(request);
  const i = chunkIndex(c.index);
  if (i >= chunks) throw invalid('chunk index is 0 ≤ i < chunks');
  const length = declaredLength(request);
  const org = c.caller.orgId;

  const owner = await c.bucket.head(ownerKey(blob));
  const meta = owner?.customMetadata ?? {};
  if (owner) {
    if (meta['org_id'] !== org || Number(meta['chunks']) !== chunks) {
      throw invalid(
        'the blob belongs to another org or has another chunk count',
      );
    }
  }
  let retentionDays: number;
  try {
    ({ retentionDays } = await reserveBlobQuota(
      c.deps.hub,
      request.url,
      c.caller,
      { bytes: length, blob, index: i, chunks },
    ));
  } catch (e) {
    if (e instanceof CloudError && e.code === codes.QUOTA) {
      c.log.info('quota hit', { code: e.code, op: 'blob_put', bytes: length });
    }
    if (e instanceof PlanLimitError) {
      c.log.info('quota hit', { code: e.code, op: 'blob_put', limit: e.limit });
    }
    throw e;
  }
  // Chosen at the first chunk and kept in the mark: every chunk of one blob
  // lives under one prefix, whatever the plan does meanwhile.
  const prefix = owner
    ? prefixOf(meta['prefix'])
    : retentionPrefix(retentionDays);

  const customMetadata = {
    uploader: c.caller.userId,
    org_id: org,
    chunks: String(chunks),
    uploaded_at: new Date().toISOString(),
  };
  if (!owner) {
    // Two first chunks of one blob racing here write the same mark (the
    // plan cached in the hub for 60 s picks the same prefix for both).
    await c.bucket.put(ownerKey(blob), '', {
      customMetadata: { ...customMetadata, prefix },
    });
  }
  // The body streams through: a request body's length is its Content-Length,
  // which R2 needs, so the chunk is never held in memory here.
  await c.bucket.put(chunkKey(prefix, org, blob, i), request.body, {
    httpMetadata: { contentType: 'application/octet-stream' },
    customMetadata,
  });
  c.log.info('blob put', {
    index: i,
    chunks,
    bytes: length,
    first: !owner,
    prefix,
  });
  return noContent();
}

async function getChunk(_request: Request, c: Call): Promise<Response> {
  const blob = blobId(c.blob);
  const i = chunkIndex(c.index);
  // The owner mark (24 h) may be gone while a 30-day blob still is: look
  // under each prefix, the 24 h one (every blob before plans) first.
  let object: R2ObjectBody | null = null;
  for (const prefix of CHUNK_PREFIXES) {
    object = await c.bucket.get(chunkKey(prefix, c.caller.orgId, blob, i));
    if (object) break;
  }
  if (!object) {
    c.log.info('blob missing', { index: i });
    throw new CloudError(404, codes.BLOB_NOT_FOUND, 'no such blob chunk');
  }
  c.log.info('blob get', { index: i, bytes: object.size });
  return new Response(object.body, {
    status: 200,
    headers: {
      'content-type': 'application/octet-stream',
      'content-length': String(object.size),
      'cache-control': 'no-store',
    },
  });
}

async function deleteBlob(_request: Request, c: Call): Promise<Response> {
  const blob = blobId(c.blob);
  const org = c.caller.orgId;
  const keys: string[] = [];
  for (const prefix of CHUNK_PREFIXES) {
    // ≤ 64 chunks: one page.
    const listed = await c.bucket.list({
      prefix: blobPrefix(prefix, org, blob),
    });
    keys.push(...listed.objects.map((o) => o.key));
  }
  const owner = await c.bucket.head(ownerKey(blob));
  if (owner?.customMetadata?.['org_id'] === org) keys.push(ownerKey(blob));
  if (keys.length > 0) await c.bucket.delete(keys);
  c.log.info('blob delete', { objects: keys.length });
  return noContent();
}

/** R2 deletes at most this many keys per call. */
const DELETE_BATCH = 1000;

/**
 * Account deletion (src/account.ts): the chunks under `org` and their
 * owner marks. `uploader` set: only the chunks that user uploaded (an org
 * that stays); `null`: every chunk (an org that goes). Returns how many
 * objects went. Idempotent: nothing left, nothing deleted.
 */
export async function purgeBlobs(
  bucket: BlobBucket,
  org: string,
  uploader: string | null,
): Promise<number> {
  const keys: string[] = [];
  const blobs = new Set<string>();
  for (const root of CHUNK_PREFIXES) {
    const prefix = `${root}${org}/`;
    let cursor: string | undefined;
    do {
      const page = await bucket.list({
        prefix,
        cursor,
        include: ['customMetadata'],
      });
      for (const o of page.objects) {
        if (uploader !== null && o.customMetadata?.['uploader'] !== uploader) {
          continue;
        }
        keys.push(o.key);
        const blob = o.key.slice(prefix.length).split('/')[0];
        if (blob) blobs.add(blob);
      }
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
  }
  for (const blob of blobs) {
    const owner = await bucket.head(ownerKey(blob));
    if (owner?.customMetadata?.['org_id'] === org) keys.push(ownerKey(blob));
  }
  for (let i = 0; i < keys.length; i += DELETE_BATCH) {
    await bucket.delete(keys.slice(i, i + DELETE_BATCH));
  }
  return keys.length;
}

// ─── The daily counter and the plan's file size, in the org's hub ──────────

/** What one day may take; tests pass smaller ones. */
export interface BlobQuotaLimits {
  bytes: number;
  chunks: number;
}

/**
 * A blob's chunk rows outlive any upload by far (the 24 h lifecycle drops
 * an unfetched blob; a 30-day one was whole long before this).
 */
const BLOB_CHUNK_ROW_MS = 2 * 24 * 3_600_000;

/**
 * `blob_quota`: per (user, UTC day) the bytes and chunks uploaded so far.
 * `blob_chunks`: per (blob, chunk) the sealed bytes stored, so a blob's
 * size is counted chunk by chunk (a retry of a chunk replaces its row).
 */
export class BlobQuota {
  constructor(
    private readonly sql: Sql,
    private readonly now: () => number,
    private readonly limits: BlobQuotaLimits = {
      bytes: BLOB_DAY_BYTES,
      chunks: BLOB_DAY_CHUNKS,
    },
  ) {
    sql.exec(
      `CREATE TABLE IF NOT EXISTS blob_quota (
         user_id TEXT NOT NULL,
         day TEXT NOT NULL,
         bytes INTEGER NOT NULL,
         chunks INTEGER NOT NULL,
         PRIMARY KEY (user_id, day)
       )`,
    );
    sql.exec(
      `CREATE TABLE IF NOT EXISTS blob_chunks (
         blob TEXT NOT NULL,
         idx INTEGER NOT NULL,
         user_id TEXT NOT NULL,
         bytes INTEGER NOT NULL,
         at_ms INTEGER NOT NULL,
         PRIMARY KEY (blob, idx)
       )`,
    );
  }

  private day(): string {
    return new Date(this.now()).toISOString().slice(0, 10);
  }

  /** Counts one chunk of `bytes` for `user` today; `false`: over, not counted. */
  reserve(user: string, bytes: number): boolean {
    const day = this.day();
    // Yesterday's rows are of no use: one statement keeps the table tiny.
    this.sql.exec('DELETE FROM blob_quota WHERE day < ?', day);
    const row = this.sql.exec(
      'SELECT bytes, chunks FROM blob_quota WHERE user_id = ? AND day = ?',
      user,
      day,
    )[0] as { bytes: number; chunks: number } | undefined;
    const used = row ?? { bytes: 0, chunks: 0 };
    if (
      used.bytes + bytes > this.limits.bytes ||
      used.chunks + 1 > this.limits.chunks
    ) {
      return false;
    }
    this.sql.exec(
      `INSERT INTO blob_quota (user_id, day, bytes, chunks) VALUES (?, ?, ?, 1)
       ON CONFLICT (user_id, day) DO UPDATE
         SET bytes = bytes + excluded.bytes, chunks = chunks + 1`,
      user,
      day,
      bytes,
    );
    return true;
  }

  /** The blob's chunks stored so far but `except`: how many, their bytes. */
  blobSoFar(blob: string, except: number): { chunks: number; bytes: number } {
    this.sql.exec(
      'DELETE FROM blob_chunks WHERE at_ms < ?',
      this.now() - BLOB_CHUNK_ROW_MS,
    );
    const row = this.sql.exec(
      `SELECT COUNT(*) AS chunks, COALESCE(SUM(bytes), 0) AS bytes
       FROM blob_chunks WHERE blob = ? AND idx != ?`,
      blob,
      except,
    )[0] as { chunks: number; bytes: number } | undefined;
    return row ?? { chunks: 0, bytes: 0 };
  }

  /** Records chunk `index` of `blob` as `bytes` (a retry replaces it). */
  countChunk(user: string, blob: string, index: number, bytes: number): void {
    this.sql.exec(
      `INSERT INTO blob_chunks (blob, idx, user_id, bytes, at_ms)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (blob, idx) DO UPDATE
         SET user_id = excluded.user_id, bytes = excluded.bytes,
             at_ms = excluded.at_ms`,
      blob,
      index,
      user,
      bytes,
      this.now(),
    );
  }

  purgeUser(user: string): void {
    this.sql.exec('DELETE FROM blob_quota WHERE user_id = ?', user);
    this.sql.exec('DELETE FROM blob_chunks WHERE user_id = ?', user);
  }

  purgeAll(): void {
    this.sql.exec('DELETE FROM blob_quota');
    this.sql.exec('DELETE FROM blob_chunks');
  }
}

/** One chunk upload as the Worker reports it to the hub. */
export interface ChunkUpload {
  /** The chunk's sealed bytes (its Content-Length). */
  bytes: number;
  blob: string;
  index: number;
  /** `x-theodore-chunks`. */
  chunks: number;
}

/**
 * Whether a chunk takes its blob over the plan's `fileMaxBytes` (plaintext).
 * Two rules, both exact for what the devices send (`blob::chunk_count`:
 * every chunk but the last holds 4 MiB of plaintext; a sealed chunk is its
 * plaintext + 16 bytes):
 *
 * ```text
 * declared, every chunk:  (N − 1) × 4 MiB + 1 > cap     a file of N chunks is
 *                                                        at least that big
 * counted, every chunk:   Σ sealed bytes − 16 × chunks > cap
 *                         over the blob's chunks stored so far and this one
 * ```
 *
 * So a too-big file is refused at its first PUT, whatever chunk comes first;
 * a client that declares fewer chunks than its file needs is refused at the
 * chunk that crosses the cap.
 */
export function fileOver(
  quota: BlobQuota,
  up: ChunkUpload,
  capBytes: number,
): boolean {
  if ((up.chunks - 1) * BLOB_PLAIN_CHUNK_BYTES + 1 > capBytes) return true;
  const so = quota.blobSoFar(up.blob, up.index);
  const plain = so.bytes + up.bytes - BLOB_TAG_BYTES * (so.chunks + 1);
  return plain > capBytes;
}

const fileText = (plan: OrgPlan) =>
  `files up to ${sizeText(plan.limits.fileMaxBytes)} on ${planName(plan.plan)}`;

function readUpload(body: unknown): ChunkUpload | number | null {
  if (typeof body !== 'object' || body === null) return null;
  const b = body as Record<string, unknown>;
  const int = (v: unknown, min: number, max: number) =>
    typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
  if (!int(b['bytes'], 0, Number.MAX_SAFE_INTEGER)) return null;
  const bytes = b['bytes'] as number;
  // Without the blob (an older Worker mid-deploy): counted, no size check.
  if (b['blob'] === undefined) return bytes;
  if (
    typeof b['blob'] !== 'string' ||
    !BLOB_ID.test(b['blob']) ||
    !int(b['chunks'], 1, BLOB_MAX_CHUNKS) ||
    !int(b['index'], 0, (b['chunks'] as number) - 1)
  ) {
    return null;
  }
  return {
    bytes,
    blob: b['blob'],
    index: b['index'] as number,
    chunks: b['chunks'] as number,
  };
}

/**
 * Inside the DO: `POST /v1/fleet/blob-quota {bytes, blob, index, chunks}`
 * ─▶ 402 over the plan's file size │ 429 over today's quota │ 200 counted,
 * `{ ok, retention_days }`: the days the plan keeps a blob that starts
 * now (1 unless PLANS_ENFORCE is on).
 */
export async function answerBlobQuota(
  quota: BlobQuota,
  caller: FleetCaller,
  request: Request,
  plans?: PlanGate,
): Promise<Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    // answered below
  }
  const up = readUpload(body);
  if (up === null) {
    return Response.json(
      { error: { code: 'cloud.bad_request', message: 'bad bytes' } },
      { status: 400 },
    );
  }
  const headers = { 'cache-control': 'no-store' };
  const plan = plans ? await plans.get(caller.orgId) : null;
  if (
    plan &&
    typeof up !== 'number' &&
    fileOver(quota, up, plan.limits.fileMaxBytes) &&
    plans!.refuses(caller.orgId, 'file_size', plan)
  ) {
    return Response.json(
      {
        ok: false,
        code: LIMIT_REACHED,
        limit: 'file_size',
        message: limitMessage('file_size', fileText(plan)),
        upgrade_url: PRICING_URL,
      },
      { status: 402, headers },
    );
  }
  const bytes = typeof up === 'number' ? up : up.bytes;
  if (!quota.reserve(caller.userId, bytes)) {
    return Response.json(
      { ok: false, code: codes.QUOTA },
      { status: 429, headers },
    );
  }
  if (typeof up !== 'number') {
    quota.countChunk(caller.userId, up.blob, up.index, up.bytes);
  }
  const retentionDays =
    plan && plans!.enforce ? plan.limits.fileRetentionDays : 1;
  return Response.json(
    { ok: true, retention_days: retentionDays },
    { status: 200, headers },
  );
}

/**
 * The Worker's side: counts the upload in the org's hub; `fleet.quota`
 * (429) or `plan.limit_reached` (402) when it may not go. Returns the
 * days the plan keeps a new blob.
 */
export async function reserveBlobQuota(
  hubFor: HubFor | undefined,
  url: string,
  caller: FleetCaller,
  upload: ChunkUpload,
): Promise<{ retentionDays: number }> {
  if (!hubFor) {
    throw new CloudError(500, 'cloud.config', 'the fleet is not configured');
  }
  const res = await hubFor(caller.orgId).fetch(
    new Request(new URL(QUOTA_PATH, url), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [CALLER_HEADER]: JSON.stringify(caller),
      },
      body: JSON.stringify(upload),
    }),
  );
  if (res.status === 402) {
    const b = (await res.json()) as { limit?: string; message?: string };
    throw new PlanLimitError(
      b.limit ?? 'file_size',
      b.message ?? limitMessage('file_size', 'file too large for the plan'),
    );
  }
  if (res.status === 429) {
    throw new CloudError(429, codes.QUOTA, 'blob upload quota spent for today');
  }
  if (res.status === 401) {
    throw new CloudError(401, codes.UNAUTHORIZED, 'the account was deleted');
  }
  if (!res.ok) {
    throw new CloudError(500, 'cloud.internal', 'the fleet hub failed');
  }
  let days = 1;
  try {
    const b = (await res.json()) as { retention_days?: unknown };
    if (typeof b.retention_days === 'number') days = b.retention_days;
  } catch {
    // an older hub mid-deploy: 1 day, as before plans
  }
  return { retentionDays: days };
}
