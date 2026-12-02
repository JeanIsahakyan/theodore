/**
 * The automation device (docs/automation.md "Where it runs"): one per
 * (user, org) in the org's `OrgHub`, like the MCP device (src/mcp/fleet.ts):
 * an ed25519 key made here and kept wrapped under `AUTOMATION_KEY_WRAP`,
 * an in-process connection to the same `Hub` (signed hello, kind `mcp`,
 * named "Theodore Automation"), so every fleet check applies unchanged.
 * Unlike the MCP device nobody polls it: what the hub sends it is read at
 * once (`defer`), and milestones go back to the directory.
 *
 * ```text
 * dispatch(run) ─▶ online (hello if closed; ONLINE_MS more)
 *   ─▶ targets in run_on order, each tried once:
 *        cloud:    CloudSpacesPort.ensureHost{trust: us} ─▶ its key pinned
 *        computer: the repo's chosen one, online, protocol ≥ 14, pinned
 *                  here (POST /v1/automation/trust) with its key unchanged,
 *                  auto mode edit/full for us in its DeviceInfo
 *   ─▶ signed start_space{project github:<repo>, mode edit, source}
 *        refused by the hub at once ─▶ the next target
 *   none left ─▶ automation.no_target (nothing tried) / the last code
 * hub ─▶ AutoConn.send(frame) ─▶ auto_inbox ─▶ drain (one at a time per user):
 *   reply (verified with the key the request was signed for)
 *     start ok ─▶ subscribe ─▶ started          start err ─▶ next target │ failed
 *   space_event (verified with the host's pinned key, seq > last)
 *     question ─▶ question   mirror space.pr_url ─▶ pr
 *     turn_ended done ─▶ finished · stopped ─▶ stopped · failed ─▶ failed
 * ─▶ RunSink.report (after the drain, outside the lock)
 * ```
 */
import { CloudError } from '../errors';
import type {
  DeviceInfo,
  DeviceSummary,
  RemoteOp,
  RemoteSpaceEvent,
  ServerMessage,
  SignedEnvelope,
} from '../gen/fleet';
import {
  SOURCE_PROTOCOL,
  type Conn,
  type ConnState,
  type Hub,
} from '../fleet/hub';
import { PROTOCOL_VERSION } from '../fleet/limits';
import type { Sql, SqlValue } from '../fleet/store';
import { unb64 } from '../fleet/wire';
import {
  fingerprint,
  newDeviceKey,
  normalizeFingerprint,
  open,
  signFor,
} from '../mcp/crypto';
import { hosts, pinName, safeCode, truncate } from '../mcp/text';
import { unwrapDeviceKey, wrapDeviceKey } from './crypto';
import type {
  AutomationDeviceApi,
  DeviceCard,
  DeviceReport,
  DispatchInput,
  DispatchResult,
  SendResult,
} from './ports';
import {
  automationRequestBody,
  automationStart,
  type AutomationRequest,
} from './source';
import type { CloudSpacesPort, RunUpdate } from './types';

export { SOURCE_PROTOCOL };
/** Online this long after the last dispatch, send or poke. */
export const ONLINE_MS = 30 * 60_000;
/** Runs kept per user (finished ones past it go). */
export const RUNS_KEPT = 200;

export const AUTOMATION_INFO: DeviceInfo = {
  name: 'Theodore Automation',
  os: 'linux',
  kind: 'mcp',
  app_version: 'cloud',
  projects: [],
  accepts_remote: false,
  max_mode: 'ask',
  agents: [],
};

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS auto_devices (
    user_id TEXT PRIMARY KEY,
    org_id TEXT NOT NULL,
    device_id TEXT,
    public_key TEXT NOT NULL,
    wrapped_key TEXT NOT NULL,
    created_ms INTEGER NOT NULL,
    open INTEGER NOT NULL DEFAULT 0,
    conn_state TEXT)`,
  `CREATE TABLE IF NOT EXISTS auto_pins (
    user_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    public_key TEXT NOT NULL,
    name TEXT NOT NULL,
    kind TEXT NOT NULL,
    pinned_ms INTEGER NOT NULL,
    PRIMARY KEY (user_id, device_id))`,
  `CREATE TABLE IF NOT EXISTS auto_inbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL,
    frame TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS auto_requests (
    req_id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    target_device TEXT NOT NULL,
    target_key TEXT NOT NULL,
    op TEXT NOT NULL,
    space TEXT NOT NULL,
    created_ms INTEGER NOT NULL,
    outcome TEXT,
    handled INTEGER NOT NULL DEFAULT 0)`,
  `CREATE INDEX IF NOT EXISTS auto_requests_user ON auto_requests (user_id, created_ms)`,
  `CREATE TABLE IF NOT EXISTS auto_runs (
    run_id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    space TEXT NOT NULL,
    host_device TEXT NOT NULL,
    host_key TEXT NOT NULL,
    host_name TEXT NOT NULL,
    host_kind TEXT NOT NULL,
    input TEXT NOT NULL,
    tried TEXT NOT NULL,
    status TEXT NOT NULL,
    last_seq INTEGER NOT NULL DEFAULT 0,
    last_reply TEXT,
    ask_id TEXT,
    pr_url TEXT,
    subscribed INTEGER NOT NULL DEFAULT 0,
    created_ms INTEGER NOT NULL,
    updated_ms INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS auto_runs_space ON auto_runs (space)`,
];

export const AUTO_TABLES = [
  'auto_devices',
  'auto_pins',
  'auto_inbox',
  'auto_requests',
  'auto_runs',
];

interface DeviceRow {
  user_id: string;
  org_id: string;
  device_id: string | null;
  public_key: string;
  wrapped_key: string;
  open: number;
  conn_state: string | null;
}

interface PinRow {
  user_id: string;
  device_id: string;
  public_key: string;
  name: string;
  kind: 'cloud' | 'computer';
}

interface RequestRow {
  req_id: string;
  user_id: string;
  run_id: string;
  target_device: string;
  target_key: string;
  op: string;
  space: string;
  outcome: string | null;
  handled: number;
}

interface RunRow {
  run_id: string;
  user_id: string;
  space: string;
  host_device: string;
  host_key: string;
  host_name: string;
  host_kind: 'cloud' | 'computer';
  input: string;
  tried: string;
  /** starting · running · ended */
  status: string;
  last_seq: number;
  last_reply: string | null;
  ask_id: string | null;
  pr_url: string | null;
  subscribed: number;
}

type Outcome =
  | { kind: 'ok'; value: unknown }
  | { kind: 'err'; code: string }
  | { kind: 'refused'; code: string };

/** A target a run may start on. */
interface Target {
  device_id: string;
  public_key: string;
  name: string;
  kind: 'cloud' | 'computer';
}

/** Why a device op failed (a code, no words from elsewhere): a 409. */
export class AutomationError extends CloudError {
  constructor(code: string, message: string) {
    super(409, code, message);
    this.name = 'AutomationError';
  }
}

export interface AutomationDeviceEnv {
  sql: Sql;
  now(): number;
  /** The org's hub (made after this, hence a function). */
  hub(): Hub;
  /** `AUTOMATION_KEY_WRAP`. */
  secret: string;
  cloud: CloudSpacesPort;
  /** Milestones back to the directory. */
  report(r: DeviceReport): Promise<void>;
  /** Keeps work alive past the frame that brought it (`ctx.waitUntil`). */
  defer(work: Promise<unknown>): void;
  log?: (event: string, fields: Record<string, unknown>) => void;
}

class AutoConn implements Conn {
  constructor(
    private d: AutomationDevice,
    readonly user: string,
  ) {}
  get open(): boolean {
    return this.d.row(this.user)?.open === 1;
  }
  state(): ConnState {
    const s = this.d.row(this.user)?.conn_state;
    return (s ? JSON.parse(s) : null) as ConnState;
  }
  save(s: ConnState): void {
    this.d.exec(
      'UPDATE auto_devices SET conn_state = ? WHERE user_id = ?',
      JSON.stringify(s),
      this.user,
    );
  }
  send(text: string): void {
    this.d.receive(this.user, text);
  }
  close(): void {
    this.d.exec(
      'UPDATE auto_devices SET open = 0 WHERE user_id = ?',
      this.user,
    );
  }
}

export class AutomationDevice implements AutomationDeviceApi {
  private challenges = new Map<string, string>();
  private errors = new Map<string, string>();
  private keys = new Map<string, CryptoKey>();
  private gates = new Map<string, Promise<unknown>>();

  constructor(private env: AutomationDeviceEnv) {
    for (const s of SCHEMA) env.sql.exec(s);
  }

  // ── storage ────────────────────────────────────────────────────────────

  exec(q: string, ...b: SqlValue[]): void {
    this.env.sql.exec(q, ...b);
  }

  private rows<T>(q: string, ...b: SqlValue[]): T[] {
    return this.env.sql.exec(q, ...b) as T[];
  }

  private one<T>(q: string, ...b: SqlValue[]): T | undefined {
    return this.rows<T>(q, ...b)[0];
  }

  row(user: string): DeviceRow | undefined {
    return this.one('SELECT * FROM auto_devices WHERE user_id = ?', user);
  }

  private run(runId: string): RunRow | undefined {
    return this.one('SELECT * FROM auto_runs WHERE run_id = ?', runId);
  }

  private pin(user: string, device: string): PinRow | undefined {
    return this.one(
      'SELECT * FROM auto_pins WHERE user_id = ? AND device_id = ?',
      user,
      device,
    );
  }

  private log(event: string, fields: Record<string, unknown>) {
    this.env.log?.(event, fields);
  }

  /** A deleted account's rows; the hub closed its connection first. */
  forget(user: string): void {
    for (const t of AUTO_TABLES)
      this.exec(`DELETE FROM ${t} WHERE user_id = ?`, user);
    this.challenges.delete(user);
    this.errors.delete(user);
    this.gates.delete(user);
    for (const k of [...this.keys.keys()]) {
      if (k.startsWith(`${user}\0`)) this.keys.delete(k);
    }
  }

  /** Every row (a deleted personal org). */
  purgeAll(): void {
    for (const t of AUTO_TABLES) this.exec(`DELETE FROM ${t}`);
  }

  /** The open in-process connections, for the hub's `conns`. */
  conns(user?: string): Conn[] {
    const rows =
      user === undefined
        ? this.rows<{ user_id: string }>(
            'SELECT user_id FROM auto_devices WHERE open = 1',
          )
        : this.rows<{ user_id: string }>(
            'SELECT user_id FROM auto_devices WHERE open = 1 AND user_id = ?',
            user,
          );
    return rows.map((r) => new AutoConn(this, r.user_id));
  }

  /** A frame from the hub (inside its message chain: no awaits here). */
  receive(user: string, text: string): void {
    let msg: ServerMessage;
    try {
      msg = JSON.parse(text) as ServerMessage;
    } catch {
      return;
    }
    switch (msg.type) {
      case 'challenge':
        this.challenges.set(user, msg.nonce);
        return;
      case 'welcome':
        this.exec(
          'UPDATE auto_devices SET device_id = ? WHERE user_id = ?',
          msg.device_id,
          user,
        );
        return;
      case 'error':
        this.errors.set(user, safeCode(msg.code));
        return;
      case 'refused':
        // Unsigned, so nothing to verify: known at once (a dispatch waits
        // for it right after sending).
        this.exec(
          `UPDATE auto_requests SET outcome = ? WHERE req_id = ? AND user_id = ?
             AND outcome IS NULL`,
          JSON.stringify({ kind: 'refused', code: safeCode(msg.code) }),
          msg.req_id,
          user,
        );
        break;
      case 'reply':
      case 'space_event':
      case 'ask':
        break;
      default:
        return;
    }
    this.exec(
      'INSERT INTO auto_inbox (user_id, frame) VALUES (?, ?)',
      user,
      text,
    );
    this.env.defer(this.drain(user));
  }

  // ── the device and its connection ──────────────────────────────────────

  private async ensure(org: string, user: string): Promise<DeviceRow> {
    const row = this.row(user);
    if (row) return row;
    const key = await newDeviceKey();
    const wrapped = await wrapDeviceKey(
      this.env.secret,
      { org, user, publicKey: key.publicKey },
      key.pkcs8,
    );
    this.exec(
      `INSERT OR IGNORE INTO auto_devices
       (user_id, org_id, device_id, public_key, wrapped_key, created_ms)
       VALUES (?, ?, NULL, ?, ?, ?)`,
      user,
      org,
      key.publicKey,
      wrapped,
      this.env.now(),
    );
    return this.row(user)!;
  }

  private async signingKey(row: DeviceRow): Promise<CryptoKey> {
    const k = `${row.user_id}\0${row.public_key}`;
    const cached = this.keys.get(k);
    if (cached) return cached;
    const key = await unwrapDeviceKey(
      this.env.secret,
      { org: row.org_id, user: row.user_id, publicKey: row.public_key },
      row.wrapped_key,
    );
    this.keys.set(k, key);
    return key;
  }

  /** One thing at a time per user: connect, send, drain. */
  private serial<T>(user: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.gates.get(user) ?? Promise.resolve();
    const next = prev.then(fn);
    this.gates.set(
      user,
      next.catch(() => {}),
    );
    return next;
  }

  /** Connected (a signed hello if it wasn't), online ONLINE_MS more. Inside `serial`. */
  private async online(
    org: string,
    user: string,
  ): Promise<{ me: string; conn: Conn }> {
    let row = await this.ensure(org, user);
    const st = row.conn_state
      ? (JSON.parse(row.conn_state) as ConnState)
      : null;
    if (!(row.open === 1 && st?.phase === 'ready' && row.device_id)) {
      await this.connect(row);
      row = this.row(user)!;
    }
    const conn = new AutoConn(this, user);
    await this.env.hub().extend(conn, this.env.now() + ONLINE_MS);
    return { me: row.device_id!, conn };
  }

  private async connect(row: DeviceRow) {
    const user = row.user_id;
    const hub = this.env.hub();
    this.exec(
      'UPDATE auto_devices SET open = 1, conn_state = NULL WHERE user_id = ?',
      user,
    );
    const conn = new AutoConn(this, user);
    this.challenges.delete(user);
    this.errors.delete(user);
    await hub.open(
      conn,
      { userId: user, orgId: row.org_id, expMs: this.env.now() + ONLINE_MS },
      true,
    );
    const nonce = unb64(this.challenges.get(user) ?? '');
    this.challenges.delete(user);
    const fail = () =>
      new AutomationError(
        this.errors.get(user) ?? 'fleet.unavailable',
        'the fleet refused the automation device’s connection',
      );
    if (!nonce || !conn.open) throw fail();
    await hub.message(
      conn,
      JSON.stringify({
        type: 'hello',
        protocol: PROTOCOL_VERSION,
        device_id: row.device_id,
        public_key: row.public_key,
        signature: await signFor(await this.signingKey(row), 'hello', nonce),
        info: AUTOMATION_INFO,
        spaces: [],
      }),
    );
    if (!conn.open || conn.state()?.phase !== 'ready') throw fail();
    // What happened while it was away comes as history.
    for (const r of this.rows<RunRow>(
      `SELECT * FROM auto_runs WHERE user_id = ? AND subscribed = 1
         AND status != 'ended'`,
      user,
    )) {
      await this.subscribe(conn, r);
    }
  }

  private subscribe(conn: Conn, r: RunRow) {
    return this.env.hub().message(
      conn,
      JSON.stringify({
        type: 'subscribe',
        space: r.space,
        since: r.last_seq,
      }),
    );
  }

  // ── what the directory and the routes ask ──────────────────────────────

  async card(org: string, user: string): Promise<DeviceCard> {
    const { me } = await this.serial(user, () => this.online(org, user));
    return {
      id: me,
      name: AUTOMATION_INFO.name,
      fingerprint: await fingerprint(this.row(user)!.public_key),
    };
  }

  async trust(
    org: string,
    user: string,
    device: string,
    typed: string,
  ): Promise<{ device: string; name: string }> {
    await this.serial(user, () => this.online(org, user));
    const d = this.listed(user).find((x) => x.device_id === device);
    if (!d || !hosts(d.info.kind)) {
      throw new AutomationError(
        'automation.unknown_device',
        'no such computer',
      );
    }
    const want = normalizeFingerprint(await fingerprint(d.public_key));
    if (normalizeFingerprint(typed ?? '') !== want) {
      throw new AutomationError(
        'automation.fingerprint_mismatch',
        'that is not this computer’s fingerprint',
      );
    }
    const name = pinName(d.info.name);
    this.savePin(user, { ...d, name, kind: 'computer' });
    return { device, name };
  }

  /** Forgets a computer pinned through `trust`; runs no longer go there. */
  untrust(user: string, device: string): Promise<void> {
    this.exec(
      `DELETE FROM auto_pins WHERE user_id = ? AND device_id = ? AND kind = 'computer'`,
      user,
      device,
    );
    return Promise.resolve();
  }

  private savePin(
    user: string,
    p: { device_id: string; public_key: string; name: string; kind: string },
  ) {
    this.exec(
      `INSERT INTO auto_pins (user_id, device_id, public_key, name, kind, pinned_ms)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (user_id, device_id) DO UPDATE SET
         public_key = excluded.public_key, name = excluded.name,
         kind = excluded.kind, pinned_ms = excluded.pinned_ms`,
      user,
      p.device_id,
      p.public_key,
      p.name,
      p.kind,
      this.env.now(),
    );
  }

  private listed(user: string): DeviceSummary[] {
    return this.env.hub().listDevices(user);
  }

  async dispatch(input: DispatchInput): Promise<DispatchResult> {
    const { org_id: org, user_id: user } = input;
    const out = await this.serial(user, async () => {
      const { me, conn } = await this.online(org, user);
      return this.startOn(me, conn, input, [], input.space);
    });
    return out;
  }

  /**
   * Tries the targets not in `tried`, in run_on order, until the hub
   * routes a start to one. Inside `serial`.
   */
  private async startOn(
    me: string,
    conn: Conn,
    input: DispatchInput,
    tried: string[],
    space: string,
  ): Promise<DispatchResult> {
    let last: string | null = null;
    for (const pick of this.order(input)) {
      const t = await pick(me, input, tried);
      if (!t) continue;
      if ('code' in t) {
        last = t.code;
        continue;
      }
      tried.push(t.device_id);
      const now = this.env.now();
      this.exec(
        `INSERT INTO auto_runs (run_id, user_id, space, host_device, host_key,
           host_name, host_kind, input, tried, status, created_ms, updated_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'starting', ?, ?)
         ON CONFLICT (run_id) DO UPDATE SET space = excluded.space,
           host_device = excluded.host_device, host_key = excluded.host_key,
           host_name = excluded.host_name, host_kind = excluded.host_kind,
           tried = excluded.tried, status = 'starting', last_seq = 0,
           subscribed = 0, updated_ms = excluded.updated_ms`,
        input.run_id,
        input.user_id,
        space,
        t.device_id,
        t.public_key,
        t.name,
        t.kind,
        JSON.stringify(input),
        JSON.stringify(tried),
        now,
        now,
      );
      this.trimRuns(input.user_id);
      const reqId = await this.send(me, conn, input.run_id, t, {
        ...automationStart({
          space,
          repo: input.repo,
          goal: input.task,
          agent: input.agent,
          model: input.model,
          source: { ...input.source, run_id: input.run_id },
        }),
      });
      const req = this.request(reqId)!;
      const o = outcomeOf(req);
      if (o?.kind === 'refused') {
        // The hub said no at once (offline, too old, not that key): next.
        this.exec(
          'UPDATE auto_requests SET handled = 1 WHERE req_id = ?',
          reqId,
        );
        last = o.code;
        continue;
      }
      return {
        ok: true,
        space,
        device: { id: t.device_id, kind: t.kind, name: t.name },
      };
    }
    this.exec(
      `UPDATE auto_runs SET status = 'ended' WHERE run_id = ?`,
      input.run_id,
    );
    return { ok: false, code: last ?? 'automation.no_target' };
  }

  /** The target pickers in `run_on` order. */
  private order(input: DispatchInput) {
    type Pick = (
      me: string,
      input: DispatchInput,
      tried: string[],
    ) => Promise<Target | { code: string } | null>;
    const cloud: Pick = (me, i, tried) => this.cloudTarget(me, i, tried);
    const computer: Pick = async (me, i, tried) =>
      this.computerTarget(me, i, tried);
    return input.run_on === 'computer_first'
      ? [computer, cloud]
      : [cloud, computer];
  }

  private async cloudTarget(
    me: string,
    i: DispatchInput,
    tried: string[],
  ): Promise<Target | null> {
    const row = this.row(i.user_id)!;
    let r;
    try {
      r = await this.env.cloud.ensureHost({
        org_id: i.org_id,
        user_id: i.user_id,
        repo: i.repo,
        // TODO(plans-billing-quotas): the machine from the user's plan.
        machine: 'standard',
        trust: { device_id: me, public_key: row.public_key },
      });
    } catch {
      return null;
    }
    if (!r.ok || tried.includes(r.device_id)) return null;
    const t: Target = {
      device_id: r.device_id,
      public_key: r.public_key,
      name: pinName(r.name) || 'Theodore Cloud',
      kind: 'cloud',
    };
    this.savePin(i.user_id, t);
    return t;
  }

  /** The repo's chosen computer, if it can take this run now. */
  private computerTarget(
    me: string,
    i: DispatchInput,
    tried: string[],
  ): Target | null {
    if (!i.device_id || tried.includes(i.device_id)) return null;
    const d = this.listed(i.user_id).find((x) => x.device_id === i.device_id);
    const pin = this.pin(i.user_id, i.device_id);
    if (!d || !pin || pin.kind !== 'computer' || !d.online) return null;
    if (!hosts(d.info.kind) || d.public_key !== pin.public_key) return null;
    const protocol = this.env.hub().connectedProtocol(i.user_id, d.device_id);
    if (protocol === null || protocol < SOURCE_PROTOCOL) return null;
    if (!autoEdit(d.info, me, this.env.now())) return null;
    return {
      device_id: d.device_id,
      public_key: d.public_key,
      name: pin.name,
      kind: 'computer',
    };
  }

  /** A follow-up into the run's space (its own mode). */
  async sendText(
    org: string,
    user: string,
    runId: string,
    text: string,
  ): Promise<SendResult> {
    return this.onRun(org, user, runId, (space) => ({
      op: 'send',
      space,
      text,
      mode: null,
      agent: null,
      model: null,
      effort: null,
    }));
  }

  async stop(org: string, user: string, runId: string): Promise<SendResult> {
    return this.onRun(org, user, runId, (space) => ({ op: 'stop', space }));
  }

  private onRun(
    org: string,
    user: string,
    runId: string,
    op: (space: string) => Exclude<RemoteOp, { op: 'start_space' }>,
  ): Promise<SendResult> {
    return this.serial(user, async () => {
      const r = this.run(runId);
      if (!r || r.user_id !== user)
        return { ok: false, code: 'automation.unknown_run' };
      const { me, conn } = await this.online(org, user);
      const reqId = await this.send(
        me,
        conn,
        runId,
        {
          device_id: r.host_device,
          public_key: r.host_key,
          name: r.host_name,
          kind: r.host_kind,
        },
        op(r.space),
      );
      const o = outcomeOf(this.request(reqId)!);
      if (o?.kind === 'refused') {
        this.exec(
          'UPDATE auto_requests SET handled = 1 WHERE req_id = ?',
          reqId,
        );
        return { ok: false, code: o.code };
      }
      return { ok: true };
    });
  }

  /** Reconnects every user with live runs here and reads what came. */
  async poke(): Promise<void> {
    const users = this.rows<{ user_id: string; org_id: string }>(
      `SELECT DISTINCT r.user_id, d.org_id FROM auto_runs r
       JOIN auto_devices d ON d.user_id = r.user_id
       WHERE r.status != 'ended'`,
    );
    for (const u of users) {
      try {
        await this.serial(u.user_id, () => this.online(u.org_id, u.user_id));
        await this.drain(u.user_id);
      } catch (e) {
        this.log('automation poke failed', {
          code: e instanceof AutomationError ? e.code : 'internal',
        });
      }
    }
  }

  private request(reqId: string): RequestRow | undefined {
    return this.one('SELECT * FROM auto_requests WHERE req_id = ?', reqId);
  }

  /** Signs `op` for `t` and hands it to the hub; its req id. */
  private async send(
    me: string,
    conn: Conn,
    runId: string,
    t: Target,
    op: AutomationRequest['op'],
  ): Promise<string> {
    const row = this.row(conn instanceof AutoConn ? conn.user : '')!;
    const reqId = `req_${crypto.randomUUID()}`;
    const req: AutomationRequest = {
      req_id: reqId,
      origin_device: me,
      target_device: t.device_id,
      target_key: t.public_key,
      issued_at_ms: this.env.now(),
      op,
    };
    const body = automationRequestBody(req);
    const envelope: SignedEnvelope = {
      device_id: me,
      body,
      signature: await signFor(
        await this.signingKey(row),
        'request',
        new TextEncoder().encode(body),
      ),
    };
    this.exec(
      `INSERT INTO auto_requests (req_id, user_id, run_id, target_device,
         target_key, op, space, created_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      reqId,
      row.user_id,
      runId,
      t.device_id,
      t.public_key,
      op.op,
      'space' in op ? op.space : '',
      this.env.now(),
    );
    this.exec(
      `DELETE FROM auto_requests WHERE user_id = ? AND created_ms <
         (SELECT created_ms FROM auto_requests WHERE user_id = ?
          ORDER BY created_ms DESC LIMIT 1 OFFSET 999)`,
      row.user_id,
      row.user_id,
    );
    await this.env
      .hub()
      .message(conn, JSON.stringify({ type: 'request', envelope }));
    return reqId;
  }

  private trimRuns(user: string) {
    this.exec(
      `DELETE FROM auto_runs WHERE run_id IN (
         SELECT run_id FROM auto_runs WHERE user_id = ? AND status = 'ended'
         ORDER BY updated_ms DESC LIMIT -1 OFFSET ?)`,
      user,
      RUNS_KEPT,
    );
  }

  // ── the inbox ──────────────────────────────────────────────────────────

  /** Reads what the hub sent `user`'s device; reports after the lock. */
  async drain(user: string): Promise<void> {
    const reports = await this.serial(user, async () => {
      const out: DeviceReport[] = [];
      for (;;) {
        const rows = this.rows<{ id: number; frame: string }>(
          'SELECT id, frame FROM auto_inbox WHERE user_id = ? ORDER BY id LIMIT 200',
          user,
        );
        if (rows.length === 0) return out;
        for (const r of rows) {
          // Cleared before the work, so a frame that throws can't stick.
          this.exec('DELETE FROM auto_inbox WHERE id = ?', r.id);
          try {
            await this.apply(user, JSON.parse(r.frame) as ServerMessage, out);
          } catch (e) {
            this.log('automation frame failed', {
              error: e instanceof Error ? e.name : typeof e,
            });
          }
        }
      }
    });
    for (const r of reports) {
      try {
        await this.env.report(r);
      } catch (e) {
        this.log('automation report failed', {
          kind: r.update.kind,
          error: e instanceof Error ? e.name : typeof e,
        });
      }
    }
  }

  private async apply(
    user: string,
    msg: ServerMessage,
    out: DeviceReport[],
  ): Promise<void> {
    const me = this.row(user)?.device_id;
    if (!me) return;
    switch (msg.type) {
      case 'reply':
        return this.onReply(user, me, msg.envelope, out);
      case 'refused': {
        const req = this.request(msg.req_id);
        if (!req || req.user_id !== user || req.handled) return;
        return this.settled(user, me, req, outcomeOf(req)!, out);
      }
      case 'space_event':
        return this.onEvent(user, msg.envelope, out);
      case 'ask':
        return this.onAsk(user, msg.envelope, out);
      default:
        return;
    }
  }

  private async onReply(
    user: string,
    me: string,
    envelope: SignedEnvelope,
    out: DeviceReport[],
  ) {
    const reqId = peek(envelope, 'req_id');
    if (typeof reqId !== 'string') return;
    const req = this.request(reqId);
    if (!req || req.user_id !== user || req.handled) return;
    if (envelope.device_id !== req.target_device) return;
    // Against the key it was signed for.
    const body = await open(envelope, req.target_key, 'reply');
    if (
      !body ||
      body.req_id !== reqId ||
      body.origin_device !== me ||
      body.target_device !== req.target_device
    ) {
      return;
    }
    const o = body.outcome as Record<string, unknown> | undefined;
    const outcome: Outcome | null =
      o?.outcome === 'ok'
        ? { kind: 'ok', value: o.value }
        : o?.outcome === 'err'
          ? { kind: 'err', code: safeCode(o.code) }
          : null;
    if (!outcome) return;
    this.exec(
      'UPDATE auto_requests SET outcome = ? WHERE req_id = ?',
      JSON.stringify(outcome),
      reqId,
    );
    return this.settled(
      user,
      me,
      { ...req, outcome: JSON.stringify(outcome) },
      outcome,
      out,
    );
  }

  private async settled(
    user: string,
    me: string,
    req: RequestRow,
    outcome: Outcome,
    out: DeviceReport[],
  ) {
    this.exec(
      'UPDATE auto_requests SET handled = 1 WHERE req_id = ?',
      req.req_id,
    );
    if (req.op !== 'start_space') return;
    const r = this.run(req.run_id);
    // A start for an earlier target of this run (or a gone run).
    if (!r || r.space !== req.space || r.host_device !== req.target_device) {
      return;
    }
    if (outcome.kind === 'ok') {
      this.exec(
        `UPDATE auto_runs SET status = 'running', subscribed = 1, updated_ms = ?
         WHERE run_id = ?`,
        this.env.now(),
        r.run_id,
      );
      // Before the host's signed ok the cloud doesn't know the space.
      const conn = new AutoConn(this, user);
      if (conn.open) await this.subscribe(conn, { ...r, subscribed: 1 });
      out.push({
        run_id: r.run_id,
        update: { kind: 'started', device_name: r.host_name, space_url: '' },
        space: r.space,
        device: { id: r.host_device, kind: r.host_kind, name: r.host_name },
      });
      return;
    }
    // Refused there (unknown project, its own gates): the next target.
    const input = JSON.parse(r.input) as DispatchInput;
    const tried = JSON.parse(r.tried) as string[];
    const conn = new AutoConn(this, user);
    let next: DispatchResult = { ok: false, code: outcome.code };
    if (conn.open) {
      const space = `rs_${crypto.randomUUID().replace(/-/g, '')}`;
      next = await this.startOn(me, conn, input, tried, space);
      if (!next.ok && next.code === 'automation.no_target') {
        next = { ok: false, code: outcome.code };
      }
    }
    if (!next.ok) {
      this.exec(
        `UPDATE auto_runs SET status = 'ended' WHERE run_id = ?`,
        r.run_id,
      );
      out.push({
        run_id: r.run_id,
        update: { kind: 'failed', code: next.code },
      });
    }
  }

  private async onEvent(
    user: string,
    envelope: SignedEnvelope,
    out: DeviceReport[],
  ) {
    const space = peek(envelope, 'space');
    if (typeof space !== 'string') return;
    const r = this.one<RunRow>(
      'SELECT * FROM auto_runs WHERE space = ? AND user_id = ?',
      space,
      user,
    );
    if (!r || envelope.device_id !== r.host_device) return;
    const body = await open(envelope, r.host_key, 'event');
    if (
      !body ||
      body.space !== space ||
      body.host_device !== r.host_device ||
      typeof body.seq !== 'number' ||
      body.seq <= r.last_seq
    ) {
      return;
    }
    const patch: Partial<RunRow> = { last_seq: body.seq };
    const update = this.milestone(r, body.event, patch);
    this.patchRun(r.run_id, patch);
    if (update) out.push({ run_id: r.run_id, update });
  }

  /** What one verified event means for the thread, if anything. */
  private milestone(
    r: RunRow,
    ev: RemoteSpaceEvent,
    patch: Partial<RunRow>,
  ): RunUpdate | null {
    if (!ev || typeof ev !== 'object') return null;
    const e = ev as Record<string, unknown>;
    switch (ev.kind) {
      case 'reply':
        patch.last_reply =
          typeof e.text === 'string' ? truncate(e.text, 8000) : '';
        return null;
      case 'question': {
        if (typeof e.ask_id !== 'string' || e.ask_id === r.ask_id) return null;
        patch.ask_id = e.ask_id;
        return {
          kind: 'question',
          text: questionText(e.questions),
          space_url: '',
        };
      }
      case 'question_cleared':
        if (e.ask_id === r.ask_id) patch.ask_id = null;
        return null;
      case 'turn_ended':
        if (e.outcome === 'stopped') return { kind: 'stopped' };
        if (e.outcome === 'failed') {
          return { kind: 'failed', code: 'automation.turn_failed' };
        }
        return {
          kind: 'finished',
          summary: truncate(patch.last_reply ?? r.last_reply ?? '', 4000),
          pr_url: r.pr_url,
        };
      case 'mirror': {
        if (ev.model !== 'space' || !ev.data || typeof ev.data !== 'object') {
          return null;
        }
        const pr = httpsOnly((ev.data as Record<string, unknown>).pr_url);
        if (!pr || pr === r.pr_url) return null;
        patch.pr_url = pr;
        return { kind: 'pr', pr_url: pr };
      }
      default:
        return null;
    }
  }

  private async onAsk(
    user: string,
    envelope: SignedEnvelope,
    out: DeviceReport[],
  ) {
    const space = peek(envelope, 'space');
    if (typeof space !== 'string') return;
    const r = this.one<RunRow>(
      'SELECT * FROM auto_runs WHERE space = ? AND user_id = ?',
      space,
      user,
    );
    if (!r || envelope.device_id !== r.host_device) return;
    const ask = await open(envelope, r.host_key, 'ask');
    if (!ask || ask.space !== space || typeof ask.ask_id !== 'string') return;
    if (ask.ask_id === r.ask_id) return;
    this.patchRun(r.run_id, { ask_id: ask.ask_id });
    out.push({
      run_id: r.run_id,
      update: {
        kind: 'question',
        text: questionText(ask.questions),
        space_url: '',
      },
    });
  }

  private patchRun(runId: string, p: Partial<RunRow>) {
    const keys = Object.keys(p) as (keyof RunRow)[];
    this.exec(
      `UPDATE auto_runs SET ${[...keys.map((k) => `${k} = ?`), 'updated_ms = ?'].join(', ')}
       WHERE run_id = ?`,
      ...keys.map((k) => p[k] as SqlValue),
      this.env.now(),
      runId,
    );
  }
}

/** Whether `info` (a computer's) gives `me` auto mode edit or full now. */
function autoEdit(info: DeviceInfo, me: string, now: number): boolean {
  return (info.mcp_auto ?? []).some(
    (a) =>
      a.device_id === me &&
      (a.auto === 'edit' || a.auto === 'full') &&
      (a.until_ms === null || a.until_ms === undefined || a.until_ms > now),
  );
}

function outcomeOf(req: RequestRow): Outcome | null {
  if (!req.outcome) return null;
  try {
    return JSON.parse(req.outcome) as Outcome;
  } catch {
    return null;
  }
}

function peek(envelope: SignedEnvelope, k: string): unknown {
  try {
    const v = JSON.parse(envelope?.body) as Record<string, unknown> | null;
    return v && typeof v === 'object' ? v[k] : undefined;
  } catch {
    return undefined;
  }
}

function questionText(qs: unknown): string {
  if (!Array.isArray(qs)) return '';
  const first = qs[0] as Record<string, unknown> | undefined;
  return typeof first?.question === 'string'
    ? truncate(first.question, 500)
    : '';
}

function httpsOnly(u: unknown): string | null {
  if (typeof u !== 'string' || u.length > 2000) return null;
  try {
    return new URL(u).protocol === 'https:' ? u : null;
  } catch {
    return null;
  }
}
