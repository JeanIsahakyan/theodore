/**
 * The Worker side of the fleet: the socket upgrade and the one-shot HTTP
 * request, both handed to the org's `OrgHub`.
 *
 * ```text
 * GET /v1/fleet/ws, Upgrade: websocket
 *   + Bearer <access JWT>                         (desktop, daemon, phone)
 *   │ or Sec-WebSocket-Protocol: bearer, bearer.<JWT>, Origin in WEB_ORIGINS
 *   │                                             (a browser: no headers on a WebSocket)
 *   ─▶ verify ─▶ org_id? ─▶ OrgHub(idFromName(org_id))
 *      caller {userId, orgId, sessionId, expMs} in x-theodore-fleet-caller
 *      (any incoming one replaced; the token itself isn't forwarded;
 *       the 101 echoes `bearer` when the token came as a subprotocol)
 *   + Bearer tcs1.<claims>.<hmac>                 (a cloud space's container)
 *   ─▶ verifyShardToken(CLOUD_SHARD_SECRET) ─▶ OrgHub(claims.org)
 *      caller {userId: claims.user, orgId, expMs: claims.exp_ms,
 *              shard: {space, device}}  (docs/cloud-spaces.md "Shards")
 *
 * POST /v1/fleet/request {device_id, envelope} + Bearer <access JWT>
 *   ─▶ verify ─▶ org_id? ─▶ OrgHub /v1/fleet/request + caller
 *   ─▶ 202 {accepted: true, req_id} │ 409 (400) {accepted: false, req_id, refused: {code, message}}
 *
 * DELETE /v1/account (src/account.ts), per org the user is in:
 *   ─▶ OrgHub /v1/account/purge {scope: user │ org} + caller {userId, orgId}
 *   ─▶ 200 {ok: true} │ 500
 * ```
 */
import { bearer, type Caller } from '../auth';
import { SHARD_TOKEN_PREFIX, verifyShardToken } from '../cloud/contract';
import { CloudError } from '../errors';
import type { FleetCaller, Hub } from './hub';
import { BadMessage, parseHttpRequest } from './wire';

/** The verified caller, Worker ─▶ DO (incoming copies are replaced). */
export const CALLER_HEADER = 'x-theodore-fleet-caller';

/** The org's hub, as the Worker reaches it (a DO stub in production). */
export type HubFor = (orgId: string) => {
  fetch(request: Request): Promise<Response>;
};

/** The subprotocol a browser offers next to `bearer.<token>`, echoed back. */
export const BEARER_PROTOCOL = 'bearer';

/** The path the DO answers one-shot requests on. */
export const REQUEST_PATH = '/v1/fleet/request';

/** The path the DO purges a deleted account on (never routed from outside). */
export const PURGE_PATH = '/v1/account/purge';

/** `user`: the caller's rows only. `org`: the whole hub (a personal org). */
export type PurgeScope = 'user' | 'org';

/**
 * The access token of a fleet call: the `Authorization` bearer, or (a
 * browser's WebSocket, which can't send headers) the subprotocol
 * `bearer.<token>`, only from one of the web app's origins.
 */
function fleetToken(
  request: Request,
  webOrigins: readonly string[],
): { token: string; echo: string | null } {
  if (request.headers.has('authorization')) {
    return { token: bearer(request), echo: null };
  }
  const offered = (request.headers.get('sec-websocket-protocol') ?? '')
    .split(',')
    .map((p) => p.trim());
  const carried = offered.find((p) => p.startsWith(`${BEARER_PROTOCOL}.`));
  const origin = request.headers.get('origin');
  if (carried && origin !== null && webOrigins.includes(origin)) {
    const token = carried.slice(BEARER_PROTOCOL.length + 1);
    if (/^[A-Za-z0-9._~-]+$/.test(token)) {
      // The 101 must pick a protocol the browser offered: `bearer` when it
      // offered it (the token then never comes back), else the entry itself.
      const echo = offered.includes(BEARER_PROTOCOL)
        ? BEARER_PROTOCOL
        : carried;
      return { token, echo };
    }
  }
  throw new CloudError(401, 'cloud.unauthorized', 'missing bearer token');
}

/** A verified caller with an org, as the hub gets it. */
async function fleetCaller(
  token: string,
  verify: (token: string) => Promise<Caller>,
): Promise<FleetCaller> {
  let caller: Caller;
  try {
    caller = await verify(token);
  } catch (e) {
    if (e instanceof CloudError && e.code === 'cloud.unauthorized') {
      throw new CloudError(401, 'fleet.unauthorized', e.message);
    }
    throw e;
  }
  if (!caller.organizationId) {
    throw new CloudError(403, 'fleet.no_org', 'the token has no organization');
  }
  return {
    userId: caller.userId,
    orgId: caller.organizationId,
    sessionId: caller.sessionId,
    expMs: (caller.expiresAt ?? 0) * 1000,
  };
}

/** Verifies the bearer of a `POST /v1/fleet/request` (rate limit next). */
export function requestCaller(
  request: Request,
  verify: (token: string) => Promise<Caller>,
): Promise<FleetCaller> {
  let token: string;
  try {
    token = bearer(request);
  } catch (e) {
    if (e instanceof CloudError) {
      throw new CloudError(401, 'fleet.unauthorized', e.message);
    }
    throw e;
  }
  return fleetCaller(token, verify);
}

/**
 * A cloud space's container: its shard token checked (the HMAC, the
 * expiry), and the caller it is. Null for any other bearer.
 */
async function shardCaller(
  request: Request,
  secret: string | undefined,
): Promise<FleetCaller | null> {
  const header = request.headers.get('authorization') ?? '';
  if (!header.startsWith(`Bearer ${SHARD_TOKEN_PREFIX}`)) return null;
  const claims = await verifyShardToken(
    secret ?? '',
    header.slice('Bearer '.length).trim(),
    Date.now(),
  );
  if (!claims) {
    throw new CloudError(401, 'fleet.unauthorized', 'shard token refused');
  }
  return {
    userId: claims.user,
    orgId: claims.org,
    expMs: claims.exp_ms,
    shard: { space: claims.space, device: claims.device },
  };
}

export async function fleetConnect(
  request: Request,
  verify: (token: string) => Promise<Caller>,
  hubFor: HubFor | undefined,
  webOrigins: readonly string[] = [],
  shardSecret?: string,
): Promise<Response> {
  if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
    throw new CloudError(
      426,
      'fleet.upgrade_required',
      'expected a WebSocket upgrade',
    );
  }
  const shard = await shardCaller(request, shardSecret);
  if (shard) {
    if (!hubFor) {
      throw new CloudError(500, 'cloud.config', 'the fleet is not configured');
    }
    const headers = new Headers(request.headers);
    headers.delete('authorization');
    headers.delete('sec-websocket-protocol');
    headers.set(CALLER_HEADER, JSON.stringify(shard));
    return hubFor(shard.orgId).fetch(
      new Request(request.url, { method: 'GET', headers }),
    );
  }
  let found: { token: string; echo: string | null };
  try {
    found = fleetToken(request, webOrigins);
  } catch (e) {
    if (e instanceof CloudError) {
      throw new CloudError(401, 'fleet.unauthorized', e.message);
    }
    throw e;
  }
  const forwarded = await fleetCaller(found.token, verify);
  if (!hubFor) {
    throw new CloudError(500, 'cloud.config', 'the fleet is not configured');
  }
  const headers = new Headers(request.headers);
  headers.delete('authorization');
  // The offer carried the token: the hub gets only what its 101 echoes.
  headers.delete('sec-websocket-protocol');
  if (found.echo) headers.set('sec-websocket-protocol', found.echo);
  headers.set(CALLER_HEADER, JSON.stringify(forwarded));
  return hubFor(forwarded.orgId).fetch(
    new Request(request.url, { method: 'GET', headers }),
  );
}

/** `POST /v1/fleet/request` after the caller checked out: to the org's hub. */
export async function fleetRequest(
  url: string,
  caller: FleetCaller,
  body: Record<string, unknown>,
  hubFor: HubFor | undefined,
): Promise<Response> {
  let parsed;
  try {
    parsed = parseHttpRequest(body);
  } catch (e) {
    if (e instanceof BadMessage) {
      throw new CloudError(400, 'cloud.bad_request', e.message);
    }
    throw e;
  }
  if (!hubFor) {
    throw new CloudError(500, 'cloud.config', 'the fleet is not configured');
  }
  return hubFor(caller.orgId).fetch(
    new Request(new URL(REQUEST_PATH, url), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [CALLER_HEADER]: JSON.stringify(caller),
      },
      body: JSON.stringify(parsed),
    }),
  );
}

/** The hub's answer to a one-shot request, as HTTP (inside the DO). */
export async function answerRequest(
  hub: Pick<Hub, 'requestOverHttp'>,
  caller: FleetCaller,
  request: Request,
): Promise<Response> {
  let parsed;
  try {
    parsed = parseHttpRequest(await request.json());
  } catch {
    return Response.json(
      { error: { code: 'cloud.bad_request', message: 'bad request body' } },
      { status: 400 },
    );
  }
  const out = await hub.requestOverHttp(
    caller,
    parsed.device_id,
    parsed.envelope,
  );
  // A refusal is a non-2xx: 400 for a body that isn't a request, else 409.
  const status = out.accepted
    ? 202
    : out.refused.code === 'fleet.bad_message'
      ? 400
      : 409;
  return Response.json(out, {
    status,
    headers: { 'cache-control': 'no-store' },
  });
}

/** The caller's (or, `org`, everyone's) data dropped from `orgId`'s hub. */
export async function purgeInHub(
  hubFor: HubFor,
  origin: string,
  userId: string,
  orgId: string,
  scope: PurgeScope,
): Promise<void> {
  const caller: FleetCaller = { userId, orgId, expMs: 0 };
  const res = await hubFor(orgId).fetch(
    new Request(new URL(PURGE_PATH, origin), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [CALLER_HEADER]: JSON.stringify(caller),
      },
      body: JSON.stringify({ scope }),
    }),
  );
  if (!res.ok) {
    throw new CloudError(500, 'cloud.internal', 'the fleet hub failed');
  }
}

/** The MCP tables' side of a purge (MCP may be off, its rows still there). */
export interface McpPurge {
  user(userId: string): void;
  all(): void;
}

/** Inside the DO: a purge for `caller` (hub first: it closes connections). */
export async function answerPurge(
  hub: Pick<Hub, 'purgeUser' | 'purgeAll'>,
  mcp: McpPurge,
  caller: FleetCaller,
  request: Request,
): Promise<Response> {
  let scope: unknown;
  try {
    scope = ((await request.json()) as { scope?: unknown }).scope;
  } catch {
    // answered below
  }
  if (scope !== 'user' && scope !== 'org') {
    return Response.json(
      { error: { code: 'cloud.bad_request', message: 'bad purge scope' } },
      { status: 400 },
    );
  }
  try {
    if (scope === 'org') {
      await hub.purgeAll(caller.userId);
      mcp.all();
    } else {
      await hub.purgeUser(caller.userId);
      mcp.user(caller.userId);
    }
  } catch (e) {
    console.error('fleet.purge', e instanceof Error ? e.name : typeof e);
    return Response.json(
      { error: { code: 'cloud.internal', message: 'purge failed' } },
      { status: 500 },
    );
  }
  return Response.json(
    { ok: true },
    { headers: { 'cache-control': 'no-store' } },
  );
}
