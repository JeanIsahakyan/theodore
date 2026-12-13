// An OrgHub without the Workers runtime: node:sqlite for storage, fake
// sockets, a fake clock and a token table for reauth.
import { DatabaseSync } from 'node:sqlite';
import type {
  ClientMessage,
  DeviceInfo,
  RemoteAsk,
  RemoteRequest,
  RemoteSpaceEvent,
  ReplyBody,
  ReplyOutcome,
  ServerMessage,
  SignedEnvelope,
  SpaceEventBody,
} from '../src/gen/fleet';
import {
  Hub,
  type Conn,
  type ConnState,
  type VerifiedToken,
} from '../src/fleet/hub';
import { CloudError } from '../src/errors';
import { PROTOCOL_VERSION } from '../src/fleet/limits';
import type { PlanGate } from '../src/fleet/plan-gate';
import type { PushMessage, PushResult } from '../src/fleet/push';
import type { Logger } from '../src/telemetry/log';
import { McpFleet } from '../src/mcp/fleet';
import { b64, signedBytes, unb64, type Domain } from '../src/fleet/wire';
import type {
  CloudAgent,
  CloudLauncher,
  CloudPlans,
  CloudVault,
  LaunchResult,
  LaunchSpec,
  MachineSize,
  PlanOffer,
  ShardStatus,
  StartVerdict,
  StopReason,
} from '../src/cloud/contract';
import { pkcs8Of } from '../src/fleet/cloud-device';

export const T0 = 1_800_000_000_000;

/**
 * node:sqlite as the hub's `Sql`, counting rows written the way Durable
 * Objects bill them: each row a statement changes, plus one per index
 * entry it touches (an INSERT or DELETE every index of the table, an
 * UPDATE those over a column it sets). An upper bound where SQLite's
 * `changes` can't tell (an upsert that updated counts as an insert).
 */
export function meteredSql(db: DatabaseSync) {
  let written = 0;
  const indexes = new Map<string, string[][]>();
  const indexesOf = (table: string): string[][] => {
    let got = indexes.get(table);
    if (!got) {
      got = (
        db.prepare(`PRAGMA index_list(${table})`).all() as { name: string }[]
      ).map((ix) =>
        (
          db.prepare(`PRAGMA index_info(${ix.name})`).all() as {
            name: string;
          }[]
        ).map((c) => c.name),
      );
      indexes.set(table, got);
    }
    return got;
  };
  const out = {
    /** Every write throws, as a Durable Object past its daily rows does. */
    failWrites: false,
    exec: (q: string, ...b: (string | number | null)[]) => exec(q, ...b),
    written: () => written,
  };
  const WRITE =
    /^\s*(INSERT(?:\s+OR\s+\w+)?\s+INTO|REPLACE\s+INTO|DELETE\s+FROM|UPDATE)\s+(\w+)/i;
  const exec = (q: string, ...b: (string | number | null)[]) => {
    const m = WRITE.exec(q);
    if (!m || /^\s*CREATE/i.test(q)) return db.prepare(q).all(...b);
    if (out.failWrites) {
      throw new Error(
        'Exceeded allowed rows written in Durable Objects free tier.',
      );
    }
    const before = Number(
      (db.prepare('SELECT total_changes() AS n').all()[0] as { n: number }).n,
    );
    const rows = db.prepare(q).all(...b);
    const changed =
      Number(
        (db.prepare('SELECT total_changes() AS n').all()[0] as { n: number }).n,
      ) - before;
    if (changed > 0) {
      const verb = m[1]!.toUpperCase();
      const idx = indexesOf(m[2]!);
      let per = 1 + idx.length;
      if (verb === 'UPDATE') {
        const set = /\bSET\b([\s\S]*?)(?:\bWHERE\b|$)/i.exec(q)?.[1] ?? '';
        const cols = new Set(
          [...set.matchAll(/(\w+)\s*=/g)].map((x) => x[1]!.toLowerCase()),
        );
        per =
          1 +
          idx.filter((c) => c.some((n) => cols.has(n.toLowerCase()))).length;
      }
      written += changed * per;
    }
    return rows;
  };
  return out;
}
/** Tests only: wraps MCP device keys (production: the MCP_KEY_WRAP secret). */
export const MCP_TEST_SECRET = 'test-only-mcp-key-wrap-0123456789abcdef';
/** Tests only: wraps cloud device keys (production: CLOUD_KEY_WRAP). */
export const CLOUD_TEST_WRAP = 'test-only-cloud-key-wrap-0123456789abcdef';
/** Tests only: signs shard tokens (production: CLOUD_SHARD_SECRET). */
export const SHARD_TEST_SECRET = 'test-only-shard-secret-0123456789abcdef';

/** A launcher that records what the hub asked of it. */
export class FakeLauncher implements CloudLauncher {
  launches: LaunchSpec[] = [];
  stops: { space: string; why: StopReason }[] = [];
  activities: { space: string; status: ShardStatus }[] = [];
  result: LaunchResult = { ok: true };
  launch(spec: LaunchSpec): Promise<LaunchResult> {
    this.launches.push(spec);
    return Promise.resolve(this.result);
  }
  stop(space: string, why: StopReason): Promise<void> {
    this.stops.push({ space, why });
    return Promise.resolve();
  }
  activity(space: string, status: ShardStatus): Promise<void> {
    this.activities.push({ space, status });
    return Promise.resolve();
  }
}

/** Plans whose answers a test sets; every `canStart` asked is kept. */
export class FakePlans implements CloudPlans {
  asked: {
    user: string;
    org: string;
    machine: MachineSize;
    running: number;
  }[] = [];
  verdict: StartVerdict = { ok: true };
  offered: PlanOffer = {
    plan: 'pro',
    minutes_used: 126,
    minutes_included: 2400,
    parallel_limit: 5,
    machines: ['small', 'standard'],
    default_machine: 'small',
  };
  canStart(q: {
    user: string;
    org: string;
    machine: MachineSize;
    running: number;
  }): Promise<StartVerdict> {
    this.asked.push(q);
    return Promise.resolve(this.verdict);
  }
  usage(): Promise<{ continue: boolean }> {
    return Promise.resolve({ continue: true });
  }
  offer(): Promise<PlanOffer> {
    return Promise.resolve(this.offered);
  }
}

/** A vault with the agents a test says are connected. */
export class FakeVault implements CloudVault {
  agents: CloudAgent[] = ['claude'];
  login: { id: number; login: string } | null = null;
  connected(): Promise<CloudAgent[]> {
    return Promise.resolve(this.agents);
  }
  envFor(): Promise<Record<string, string>> {
    return Promise.resolve({});
  }
  github(): Promise<{ id: number; login: string } | null> {
    return Promise.resolve(this.login);
  }
  purge(): Promise<void> {
    return Promise.resolve();
  }
}

export class FakeConn implements Conn {
  open = true;
  sent: ServerMessage[] = [];
  closedWith?: { code: number; reason: string };
  private st?: ConnState;

  /** The DO tags a socket with its user on accept, before `open` runs. */
  constructor(readonly tag?: string) {}

  /** Its user, as a getWebSockets(tag) filter would see it. */
  get user(): string | undefined {
    return this.tag ?? this.st?.user;
  }
  state(): ConnState {
    // Attachments come back as copies (null before the first save), like
    // deserializeAttachment.
    return (this.st ? structuredClone(this.st) : null) as ConnState;
  }
  save(s: ConnState) {
    this.st = structuredClone(s);
  }
  send(text: string) {
    if (!this.open) throw new Error('socket closed');
    this.sent.push(JSON.parse(text) as ServerMessage);
  }
  close(code: number, reason: string) {
    this.open = false;
    this.closedWith = { code, reason };
  }
}

type Msg<T extends ServerMessage['type']> = Extract<ServerMessage, { type: T }>;

export const info = (name = 'mac', over: Partial<DeviceInfo> = {}) =>
  ({
    name,
    os: 'macos',
    kind: 'desktop',
    app_version: '0.1.17',
    projects: [{ id: 'p1', name: 'theodore' }],
    accepts_remote: true,
    max_mode: 'edit',
    agents: [],
    mcp_auto: [],
    ...over,
  }) satisfies DeviceInfo;

export class Device {
  conn!: FakeConn;
  id?: string;
  generation = 0;
  publicKey = '';
  private keys!: { privateKey: CryptoKey };
  /** The cloud's own in-process device (kind `mcp`), not a socket. */
  internal = false;
  /** A cloud space's container: its shard token's space and device. */
  shard?: { space: string; device: string };
  /** Fields added to (or replacing) the hello's. */
  helloOver: Record<string, unknown> = {};

  constructor(
    readonly h: Harness,
    readonly user: string,
    readonly name: string,
  ) {}

  async init() {
    const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
      'sign',
      'verify',
    ])) as CryptoKeyPair;
    this.keys = pair;
    const raw = await crypto.subtle.exportKey('raw', pair.publicKey);
    this.publicKey = b64(new Uint8Array(raw as ArrayBuffer));
    return this;
  }

  /** Signs with this seed (the cloud device's, from a launch spec). */
  async useSeed(seed: string, publicKey: string) {
    const privateKey = await crypto.subtle.importKey(
      'pkcs8',
      pkcs8Of(seed),
      { name: 'Ed25519' },
      false,
      ['sign'],
    );
    this.keys = { privateKey };
    this.publicKey = publicKey;
    return this;
  }

  async signB64(bytes: Uint8Array): Promise<string> {
    const sig = await crypto.subtle.sign(
      { name: 'Ed25519' },
      this.keys.privateKey,
      bytes,
    );
    return b64(new Uint8Array(sig));
  }

  /** A hello's signature over a challenge nonce (base64). */
  signHello(nonce: string): Promise<string> {
    return this.signB64(signedBytes('hello', unb64(nonce)!));
  }

  /** `body` as JSON, signed by this device for `domain`. */
  async seal(
    domain: Domain,
    body: unknown,
    as = this.id!,
  ): Promise<SignedEnvelope> {
    const text = JSON.stringify(body);
    const bytes = signedBytes(domain, new TextEncoder().encode(text));
    return { device_id: as, body: text, signature: await this.signB64(bytes) };
  }

  /** One event of a space this device hosts, signed as its host. */
  async emit(space: string, seq: number, event: RemoteSpaceEvent) {
    const body: SpaceEventBody = { space, seq, host_device: this.id!, event };
    const envelope = await this.seal('event', body);
    await this.send({ type: 'space_event', envelope });
    return envelope;
  }

  /** A question set of a space this device hosts, signed as its host. */
  async raise(ask: RemoteAsk) {
    const envelope = await this.seal('ask', ask);
    await this.send({ type: 'ask', envelope });
    return envelope;
  }

  /** Opens a socket and returns it with its challenge nonce, no hello yet. */
  async open(
    o: { org?: string; expMs?: number } = {},
  ): Promise<{ conn: FakeConn; nonce: string }> {
    const conn = new FakeConn(this.user);
    this.h.conns.push(conn);
    await this.h.hub.open(
      conn,
      {
        userId: this.user,
        orgId: o.org ?? 'org_1',
        expMs: o.expMs ?? this.h.now + 3_600_000,
        ...(this.shard ? { shard: this.shard } : {}),
      },
      this.internal,
    );
    const challenge = conn.sent.shift() as Msg<'challenge'>;
    if (challenge.type !== 'challenge') throw new Error('no challenge');
    this.conn = conn;
    return { conn, nonce: challenge.nonce };
  }

  /** What it says about itself in hello (on top of `info(name)`). */
  infoOver: Partial<DeviceInfo> = {};
  /** The protocol its hello speaks. */
  protocol = PROTOCOL_VERSION;

  /** Full connect: challenge, signed hello, welcome. */
  async connect(
    o: {
      deviceId?: string | null;
      expMs?: number;
      spaces?: {
        space: string;
        seq: number;
        origin_device?: string | null;
        title?: string | null;
        project?: string | null;
      }[];
    } = {},
  ): Promise<Msg<'welcome'>> {
    const { nonce } = await this.open({ expMs: o.expMs });
    await this.send({
      type: 'hello',
      protocol: this.protocol,
      device_id: o.deviceId === undefined ? (this.id ?? null) : o.deviceId,
      public_key: this.publicKey,
      signature: await this.signHello(nonce),
      info: info(this.name, this.infoOver),
      spaces: (o.spaces ?? []).map((c) => ({
        origin_device: null,
        title: null,
        project: null,
        ...c,
      })),
      ...(this.shard ? { shard: this.shard.space } : {}),
      ...this.helloOver,
    } as ClientMessage);
    const welcome = this.take('welcome')[0];
    if (!welcome) throw new Error(`no welcome: ${JSON.stringify(this.sent)}`);
    this.id = welcome.device_id;
    this.generation = welcome.generation;
    return welcome;
  }

  send(msg: ClientMessage | string | ArrayBuffer): Promise<void> {
    const data =
      typeof msg === 'string' || msg instanceof ArrayBuffer
        ? msg
        : JSON.stringify(msg);
    return this.h.hub.message(this.conn, data);
  }

  async disconnect() {
    this.conn.open = false;
    await this.h.hub.closed(this.conn);
  }

  get sent(): ServerMessage[] {
    return this.conn.sent;
  }

  /** Removes and returns the frames of one type received so far. */
  take<T extends ServerMessage['type']>(type: T): Msg<T>[] {
    const got = this.conn.sent.filter((m) => m.type === type) as Msg<T>[];
    this.conn.sent = this.conn.sent.filter((m) => m.type !== type);
    return got;
  }

  clear() {
    this.conn.sent = [];
  }

  /** Received space events and gaps, in order: seq, or `gap<from>-<to>`. */
  stream(): (number | string)[] {
    const out: (number | string)[] = [];
    const rest: ServerMessage[] = [];
    for (const m of this.conn.sent) {
      if (m.type === 'space_event') {
        out.push((JSON.parse(m.envelope.body) as SpaceEventBody).seq);
      } else if (m.type === 'space_gap') {
        out.push(`gap${m.from}-${m.to}`);
      } else rest.push(m);
    }
    this.conn.sent = rest;
    return out;
  }

  /**
   * A request for `target`, bound to its key as the cloud pins it (what the
   * origin would have pinned), unless `targetKey` says otherwise.
   */
  async envelope(
    target: string,
    op: RemoteRequest['op'],
    reqId = `req_${crypto.randomUUID()}`,
    targetKey = this.h.keyOf(target),
  ): Promise<SignedEnvelope> {
    const req: RemoteRequest = {
      req_id: reqId,
      origin_device: this.id!,
      target_device: target,
      target_key: targetKey,
      issued_at_ms: this.h.now,
      op,
    };
    return this.seal('request', req);
  }

  async request(
    target: string,
    op: RemoteRequest['op'],
    reqId?: string,
    targetKey?: string,
  ) {
    const envelope = await this.envelope(target, op, reqId, targetKey);
    await this.send({ type: 'request', envelope });
    return { envelope, reqId: JSON.parse(envelope.body).req_id as string };
  }

  /**
   * This device's signed reply to `reqId` as its target; the origin is the
   * pending request's unless `over` says otherwise.
   */
  async reply(
    reqId: string,
    outcome: ReplyOutcome,
    over: Partial<ReplyBody> & { domain?: Domain; as?: string } = {},
  ): Promise<SignedEnvelope> {
    const { domain = 'reply', as, ...fields } = over;
    const body: ReplyBody = {
      req_id: reqId,
      origin_device: this.h.originOf(reqId),
      target_device: this.id!,
      outcome,
      ...fields,
    };
    const envelope = await this.seal(domain, body, as);
    await this.send({ type: 'reply', envelope });
    return envelope;
  }
}

export class Harness {
  now = T0;
  conns: FakeConn[] = [];
  tokens = new Map<string, VerifiedToken>();
  /** `verify` can't reach the signing keys (as `verifyAccessToken` throws). */
  jwksDown = false;
  hub: Hub;
  scheduled: (number | null)[] = [];
  /** Pushes handed to Expo, in order. */
  pushes: PushMessage[] = [];
  /** What Expo says for each push. */
  pushResult: (m: PushMessage) => PushResult = () => 'ok';
  /** Work the hub handed to `waitUntil`. */
  deferred: Promise<unknown>[] = [];
  /** Cloud spaces' parts (`{ cloud: … }`): the launcher, plans, vault. */
  readonly launcher = new FakeLauncher();
  readonly plans = new FakePlans();
  readonly vault = new FakeVault();

  readonly db: DatabaseSync;
  /** The hub's storage handle (`failWrites`: the daily limit reached). */
  readonly sql: ReturnType<typeof meteredSql>;
  /** Rows written so far, as Durable Objects count them (`meteredSql`). */
  readonly written: () => number;
  /** The cloud's MCP devices, on the same hub (`{ mcp: true }`). */
  readonly mcp?: McpFleet;

  constructor(
    db = new DatabaseSync(':memory:'),
    o: {
      mcp?: boolean;
      replyWaitMs?: number;
      askWaitMs?: number;
      /** The hub's logger (tests of what it logs); default none. */
      log?: Logger;
      /** The org's plan limits (src/fleet/plan-gate.ts); default none. */
      plans?: PlanGate;
      /** Cloud spaces: on (`CLOUD_SPACES=1`) or off; default absent. */
      cloud?: boolean;
    } = {},
  ) {
    this.db = db;
    const sql = meteredSql(db);
    this.sql = sql;
    this.written = sql.written;
    if (o.mcp) {
      this.mcp = new McpFleet({
        sql,
        now: () => this.now,
        hub: () => this.hub,
        secret: MCP_TEST_SECRET,
        replyWaitMs: o.replyWaitMs,
        askWaitMs: o.askWaitMs,
      });
    }
    this.hub = new Hub({
      push: async (msgs) => {
        this.pushes.push(...msgs);
        return msgs.map((m) => this.pushResult(m));
      },
      defer: (work) => {
        this.deferred.push(work);
      },
      sql,
      now: () => this.now,
      conns: (user) => [
        ...this.conns.filter(
          (c) => c.open && c.user && (user === undefined || c.user === user),
        ),
        ...(this.mcp?.conns(user) ?? []),
      ],
      verify: async (t) => {
        if (this.jwksDown) {
          throw new CloudError(
            503,
            'cloud.jwks_unavailable',
            'signing keys unavailable',
          );
        }
        const v = this.tokens.get(t);
        if (!v) throw new CloudError(401, 'cloud.unauthorized', 'bad token');
        return v;
      },
      schedule: (at) => {
        this.scheduled.push(at);
      },
      log: o.log,
      plans: o.plans,
      ...(o.cloud === undefined
        ? {}
        : {
            cloud: {
              enabled: o.cloud,
              keyWrap: CLOUD_TEST_WRAP,
              shardSecret: SHARD_TEST_SECRET,
              ports: {
                launcher: this.launcher,
                plans: this.plans,
                vault: this.vault,
              },
            },
          }),
    });
  }

  async device(user = 'user_1', name = 'mac') {
    return new Device(this, user, name).init();
  }

  /** The phone app: protocol 4, kind `mobile`, runs nothing. */
  async phone(user = 'user_1', name = 'iPhone') {
    const d = await this.device(user, name);
    d.infoOver = {
      kind: 'mobile',
      projects: [],
      accepts_remote: false,
      max_mode: 'ask',
    };
    return d;
  }

  /** Waits for background work (pushes and what follows them). */
  async settle() {
    while (this.deferred.length) await this.deferred.shift();
  }

  /** Takes the pushes sent so far. */
  takePushes(): PushMessage[] {
    const out = this.pushes;
    this.pushes = [];
    return out;
  }

  /** A device's pinned key, or a placeholder for one the cloud doesn't know. */
  keyOf(device: string): string {
    const row = this.db
      .prepare('SELECT public_key FROM devices WHERE device_id = ?')
      .all(device)[0] as { public_key: string } | undefined;
    return row?.public_key ?? 'AAAA';
  }

  /** A pending request's origin ('' once it's settled). */
  originOf(reqId: string): string {
    const row = this.db
      .prepare('SELECT origin_device FROM pending WHERE req_id = ?')
      .all(reqId)[0] as { origin_device: string } | undefined;
    return row?.origin_device ?? '';
  }

  /**
   * The hub loses its storage (a new account, a reset Durable Object): every
   * socket drops and every table is emptied.
   */
  async wipe() {
    for (const c of this.conns) {
      if (!c.open) continue;
      c.open = false;
      await this.hub.closed(c);
    }
    const tables = this.db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
      )
      .all() as { name: string }[];
    for (const t of tables) this.db.prepare(`DELETE FROM ${t.name}`).all();
  }

  /** Moves the clock and lets the alarm run. */
  async tick(ms: number) {
    this.now += ms;
    await this.hub.alarm();
  }
}

export const startOp = (
  space: string,
  o: { parent?: string | null; depth?: number } = {},
): RemoteRequest['op'] => ({
  op: 'start_space',
  space,
  project_id: 'p1',
  goal: 'do it',
  mode: 'edit',
  parent: o.parent ?? null,
  depth: o.depth ?? 0,
});

/** origin starts `space` on host: request, claim, ok reply. */
export async function startSpace(
  origin: Device,
  host: Device,
  space: string,
  o: { parent?: string | null; depth?: number } = {},
) {
  const { reqId } = await origin.request(host.id!, startOp(space, o));
  const req = host.take('request')[0];
  if (!req) throw new Error(`not routed: ${JSON.stringify(origin.sent)}`);
  await host.send({ type: 'claim', req_id: reqId, generation: req.generation });
  await host.reply(reqId, {
    outcome: 'ok',
    value: { space, name: 'Space', branch: 'b' },
  });
  host.take('claim_result');
  origin.take('reply');
  return reqId;
}

/** Signed replies received so far: 'ok' or the target's err code. */
export const replies = (d: Device) =>
  d.take('reply').map((r) => {
    const body = JSON.parse(r.envelope.body) as ReplyBody;
    return body.outcome.outcome === 'ok' ? 'ok' : body.outcome.code;
  });

/** The cloud's own refusals received so far, by code. */
export const refusals = (d: Device) => d.take('refused').map((r) => r.code);
