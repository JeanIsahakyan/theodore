/**
 * `OrgHub`: one Durable Object per `org_id` (`idFromName`), a thin shell
 * over [`Hub`]. Sockets use the Hibernation API, so an idle fleet bills
 * nothing: each socket's state is its attachment, the rest is SQLite.
 *
 * ```text
 * Worker (verified JWT) ─▶ fetch + x-theodore-fleet-caller ─▶ acceptWebSocket(tag u:<user>)
 *                        └─ POST /v1/fleet/request ─▶ Hub.requestOverHttp ─▶ 202 │ 200 refused
 *                        └─ POST /v1/fleet/blob-quota {bytes, blob, index, chunks}
 *                             ─▶ plan's file size (402) ─▶ BlobQuota ─▶ 200 {retention_days} │ 429
 * webSocketMessage / webSocketClose / alarm ─▶ Hub ─▶ pushes (Expo) via ctx.waitUntil
 * Worker /mcp (OAuth grant: user, org) ─▶ POST /mcp/call ─▶ McpFleet: the
 *   user's MCP device, connected to the same Hub in process (src/mcp/)
 * Worker DELETE /v1/account ─▶ POST /v1/account/purge ─▶ the user's rows (or,
 *   a personal org, all) gone, its cloud containers stopped; that user
 *   refused on every path for a day
 * Worker /v1/fleet/ws + shard token ─▶ caller {…, shard} ─▶ a cloud space's
 *   container, connected as the user's cloud device (src/fleet/cloud-device.ts)
 * AutomationDirectory / Worker ─▶ POST /automation/rpc ─▶ the user's
 *   automation device, on the same Hub in process (src/automation/device.ts)
 * ```
 *
 * Not reachable from the internet: only the Worker holds the binding, and it
 * strips any incoming caller header, so the header is trusted here.
 *
 * Heartbeat: the device sends WebSocket ping frames; the runtime answers
 * them without waking the object and they never reach `webSocketMessage`.
 * The hub sends no pings of its own (an alarm every 15 s would defeat
 * hibernation).
 */
import { featuresOf, type FeatureEnv } from '../features';
import { verifierFor } from '../auth';
import { cloudPorts, type CloudEnv } from '../cloud/ports';
import { AutomationDevice } from '../automation/device';
import { directoryClient } from '../automation/directory-do';
import { AUTOMATION_HUB_PATH, HUB_CALLS, hubApi } from '../automation/org';
import { serve } from '../automation/rpc';
import { McpFleet } from '../mcp/fleet';
import { MCP_CALL_PATH, MCP_ENABLE_PATH, answerMcp } from '../mcp/route';
import { McpStore } from '../mcp/store';
import { plansClient, type PlansBindings } from '../plans/client';
import {
  telemetryFor,
  type TelemetryEnv,
  type Telemetry,
} from '../telemetry/cloud';
import { answerBlobQuota, BlobQuota, QUOTA_PATH } from './blobs';
import { Hub, type Conn, type ConnState, type FleetCaller } from './hub';
import { PlanGate, type PlanLimitsFn } from './plan-gate';
import { expoSender } from './push';
import {
  answerPurge,
  answerRequest,
  BEARER_PROTOCOL,
  CALLER_HEADER,
  PURGE_PATH,
  REQUEST_PATH,
  type McpPurge,
} from './route';

export { CALLER_HEADER };

export interface OrgHubEnv
  extends TelemetryEnv, PlansBindings, CloudEnv, FeatureEnv {
  WORKOS_CLIENT_ID: string;
  WORKOS_API_BASE?: string;
  /** Expo's access token, if the project has "enhanced push security" on. */
  EXPO_ACCESS_TOKEN?: string;
  /** Wraps the MCP devices' keys at rest; absent: MCP is off. */
  MCP_KEY_WRAP?: string;
  /**
   * `on`: the relay refuses over the org's plan limits (docs/cloud.md
   * "Plan limits"); anything else: today's limits, `plan would refuse` logged.
   */
  PLANS_ENFORCE?: string;
  /** Wraps the automation devices' keys; with AUTOMATION, automation is on. */
  AUTOMATION_KEY_WRAP?: string;
  /** The automation directory (milestones go back there). */
  AUTOMATION?: DurableObjectNamespace;
}

/**
 * ▶ PLAN LIMITS: the org's plan from the Plans object (src/plans/), cached
 * 60 s by `PlanGate`. No `PLANS` binding: unknown, today's limits apply.
 */
export function planLimitsFor(env: OrgHubEnv): PlanLimitsFn | undefined {
  // PLANS_BILLING off: every org unknown, today's limits (src/features.ts).
  if (!env.PLANS || !featuresOf(env).plans_billing) return undefined;
  return async (orgId) => {
    const e = await plansClient(env, orgId).entitlements(orgId, Date.now());
    return { plan: e.plan, limits: e.limits };
  };
}

const userTag = (userId: string) => `u:${userId}`;

function wrap(ws: WebSocket): Conn {
  return {
    get open() {
      return ws.readyState === 1;
    },
    state: () => ws.deserializeAttachment() as ConnState,
    save: (s) => ws.serializeAttachment(s),
    send: (t) => ws.send(t),
    close: (code, reason) => ws.close(code, reason),
  };
}

export function readCaller(header: string | null): FleetCaller | null {
  if (!header) return null;
  try {
    const c = JSON.parse(header) as Partial<FleetCaller>;
    if (
      typeof c.userId !== 'string' ||
      typeof c.orgId !== 'string' ||
      typeof c.expMs !== 'number'
    ) {
      return null;
    }
    const sh = c.shard as Partial<FleetCaller['shard']> | undefined;
    const shard =
      sh &&
      typeof sh.space === 'string' &&
      sh.space !== '' &&
      typeof sh.device === 'string' &&
      sh.device !== ''
        ? { space: sh.space, device: sh.device }
        : undefined;
    return {
      userId: c.userId,
      orgId: c.orgId,
      sessionId: c.sessionId,
      expMs: c.expMs,
      ...(shard ? { shard } : {}),
    };
  } catch {
    return null;
  }
}

/** The soonest an alarm may fire after it is set. */
export const ALARM_FLOOR_MS = 2_000;

export class OrgHub implements DurableObject {
  private hub: Hub;
  private mcp: McpFleet | null;
  private automation: AutomationDevice | null;
  /** The MCP tables' and the blob counter's side of a purge. */
  private mcpPurge: McpPurge;
  private telemetry: Telemetry;
  /** Per user per day, what the blob routes uploaded (`src/fleet/blobs.ts`). */
  private quota: BlobQuota;
  /** The org's plan limits (devices, history, files), cached. */
  private plans: PlanGate;
  /** The alarm as last set; undefined until read after a wake. */
  private alarmAt: number | null | undefined;

  constructor(
    private ctx: DurableObjectState,
    env: OrgHubEnv,
  ) {
    const verify = verifierFor(
      env.WORKOS_API_BASE ?? 'https://api.workos.com',
      env.WORKOS_CLIENT_ID,
    );
    this.telemetry = telemetryFor(env);
    const log = this.telemetry.log.child({ component: 'org_hub' });
    // Every statement's rows written, summed: the hub's meter reads it
    // around each op (src/fleet/meter.ts).
    let written = 0;
    const sql = {
      exec: (q: string, ...b: (string | number | null)[]) => {
        const cursor = ctx.storage.sql.exec(q, ...b);
        const rows = cursor.toArray() as Record<string, unknown>[];
        written += cursor.rowsWritten;
        return rows;
      },
      written: () => written,
    };
    this.plans = new PlanGate({
      planLimits: planLimitsFor(env),
      enforce: env.PLANS_ENFORCE === 'on',
      now: () => Date.now(),
      log: log.child({ component: 'plans' }),
    });
    this.mcp = env.MCP_KEY_WRAP
      ? new McpFleet({
          sql,
          now: () => Date.now(),
          hub: () => this.hub,
          secret: env.MCP_KEY_WRAP,
        })
      : null;
    const directory = env.AUTOMATION;
    this.automation =
      env.AUTOMATION_KEY_WRAP && directory && featuresOf(env).automation
        ? new AutomationDevice({
            sql,
            now: () => Date.now(),
            hub: () => this.hub,
            secret: env.AUTOMATION_KEY_WRAP,
            // Cloud spaces' side: the user's cloud device in this hub.
            cloud: { ensureHost: (i) => this.hub.ensureCloudHost(i) },
            report: (r) => directoryClient(directory).report(r),
            defer: (work) => ctx.waitUntil(work),
            log: (event, fields) => log.info(event, fields),
          })
        : null;
    this.hub = new Hub({
      sql,
      now: () => Date.now(),
      conns: (user) => [
        ...ctx
          .getWebSockets(user === undefined ? undefined : userTag(user))
          .map(wrap),
        ...(this.mcp?.conns(user) ?? []),
        ...(this.automation?.conns(user) ?? []),
      ],
      verify,
      schedule: (at) => this.schedule(at),
      push: expoSender(
        (input, init) => fetch(input, init),
        env.EXPO_ACCESS_TOKEN,
        log,
      ),
      defer: (work) => ctx.waitUntil(work),
      log,
      plans: this.plans,
      cloud: {
        enabled: env.CLOUD_SPACES === '1',
        keyWrap: env.CLOUD_KEY_WRAP,
        shardSecret: env.CLOUD_SHARD_SECRET,
        ports: cloudPorts(env),
      },
    });
    // MCP off now doesn't mean its tables never held rows.
    const mcpStore = () => this.mcp?.store ?? new McpStore(sql);
    this.quota = new BlobQuota(sql, () => Date.now());
    this.mcpPurge = {
      user: (u) => {
        if (this.mcp) this.mcp.forget(u);
        else mcpStore().purgeUser(u);
        this.automation?.forget(u);
        this.quota.purgeUser(u);
      },
      all: () => {
        mcpStore().purgeAll();
        this.automation?.purgeAll();
        this.quota.purgeAll();
      },
    };
  }

  async fetch(request: Request): Promise<Response> {
    try {
      return await this.serve(request);
    } finally {
      this.flushLogs();
    }
  }

  /** The cloud's records out, after the work (never awaited here). */
  private flushLogs() {
    this.ctx.waitUntil(this.telemetry.flush());
  }

  private async serve(request: Request): Promise<Response> {
    const caller = readCaller(request.headers.get(CALLER_HEADER));
    if (!caller) return new Response('no caller', { status: 400 });
    const path = new URL(request.url).pathname;
    if (request.method === 'POST' && path === PURGE_PATH) {
      // The alarm stays: it drops the `gone_users` row when it lapses.
      return answerPurge(this.hub, this.mcpPurge, caller, request);
    }
    // A deleted account: no socket, request or MCP call brings rows back.
    if (this.hub.isGone(caller.userId)) {
      return Response.json(
        {
          error: {
            code: 'fleet.unauthorized',
            message: 'the account was deleted',
          },
        },
        { status: 401 },
      );
    }
    if (request.method === 'POST' && path === REQUEST_PATH) {
      return answerRequest(this.hub, caller, request);
    }
    if (request.method === 'POST' && path === QUOTA_PATH) {
      return answerBlobQuota(this.quota, caller, request, this.plans);
    }
    if (
      request.method === 'POST' &&
      (path === MCP_CALL_PATH || path === MCP_ENABLE_PATH)
    ) {
      return answerMcp(this.mcp, caller, request);
    }
    if (request.method === 'POST' && path === AUTOMATION_HUB_PATH) {
      if (!this.automation) {
        return Response.json(
          { error: { status: 404, code: 'cloud.not_found', message: 'off' } },
          { status: 404 },
        );
      }
      return serve(hubApi(this.automation, caller), HUB_CALLS, request);
    }
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('expected a WebSocket upgrade', { status: 426 });
    }
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server, [userTag(caller.userId)]);
    await this.hub.open(wrap(server), caller);
    // A browser's token came as a subprotocol: the 101 must pick one it
    // offered (the Worker left just that one in the header).
    const echo = request.headers.get('sec-websocket-protocol');
    const picks =
      echo !== null &&
      (echo === BEARER_PROTOCOL || echo.startsWith(`${BEARER_PROTOCOL}.`));
    return new Response(null, {
      status: 101,
      webSocket: client,
      headers: picks ? { 'sec-websocket-protocol': echo } : undefined,
    });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    try {
      await this.hub.message(wrap(ws), message);
    } finally {
      this.flushLogs();
    }
  }

  async webSocketClose(ws: WebSocket, code: number) {
    try {
      // Finish the close handshake (1005/1006 can't be sent back).
      ws.close(code === 1005 || code === 1006 ? 1000 : code, 'closed');
    } catch {
      // already closed
    }
    try {
      await this.hub.closed(wrap(ws), code);
    } finally {
      this.flushLogs();
    }
  }

  async webSocketError(ws: WebSocket) {
    try {
      await this.hub.closed(wrap(ws));
    } finally {
      this.flushLogs();
    }
  }

  async alarm() {
    this.alarmAt = null;
    try {
      await this.hub.alarm();
    } finally {
      this.flushLogs();
    }
  }

  /** Sets the alarm only when it moves earlier: one write, not one a message. */
  private async schedule(at: number | null) {
    if (at === null) return; // a stale alarm just finds nothing due
    // Never sooner than ALARM_FLOOR_MS from now: a safety net under the
    // hub's own guard (`fleet alarm stuck`), so nothing "due" forever can
    // wake the object in a tight loop and burn the request quota.
    at = Math.max(at, Date.now() + ALARM_FLOOR_MS);
    if (this.alarmAt === undefined) {
      this.alarmAt = await this.ctx.storage.getAlarm();
    }
    if (this.alarmAt !== null && this.alarmAt <= at) return;
    await this.ctx.storage.setAlarm(at);
    this.alarmAt = at;
  }
}
