/**
 * The automation core (docs/automation.md): one `Directory` for the whole
 * cloud, in the `AutomationDirectory` Durable Object (directory-do.ts);
 * plain here, so tests run it over node:sqlite.
 *
 * ```text
 * trigger ─▶ delivery seen? ─────────────── yes ─▶ dropped (idempotent)
 *   ─▶ connection (provider, account)? ──── no ──▶ dropped (nobody to tell)
 *   ─▶ stop / followup with a live run on the thread ─▶ its space
 *      (start with a live run ─▶ followup; followup without one ─▶ start)
 *   ─▶ actor ─▶ Theodore user (identities)?  no ─▶ refused automation.not_linked
 *                                                   (told once per thread per hour)
 *   ─▶ provider.authorize?                   no ─▶ refused automation.not_allowed
 *   ─▶ repo (or scope ─▶ repo) opted in?     no ─▶ refused automation.not_enabled
 *   ─▶ EntitlementsPort.automation?          no ─▶ refused plan.limit_reached
 *   ─▶ run (queued, its rs_ id chosen) ─▶ accepted ─▶ AutomationHub.dispatch
 *        no target ─▶ refused automation.no_target   other refusal ─▶ failed
 * DeviceReport (the automation device) ─▶ run row ─▶ Provider.report ─▶ reply state
 * tick (cron, every 5 min) ─▶ due schedules ─▶ runs (draft PR); prune; poke live orgs
 * ```
 */
import { CloudError } from '../errors';
import type { Sql } from '../fleet/store';
import { openSecret, sealSecret, signToken, verifyToken } from './crypto';
import { CronError, nextRun, parseCron, validTimezone } from './cron';
import { PRICING_URL } from './ports';
import type {
  AutomationHub,
  DeviceRef,
  DeviceReport,
  DispatchInput,
  RunSink,
} from './ports';
import {
  DirectoryStore,
  LIVE,
  MAX_SCHEDULES_PER_ORG,
  type ConnectionRow,
  type RepoRow,
  type RunRow,
  type ScheduleRow,
} from './store';
import type {
  Connection,
  EntitlementsPort,
  Provider,
  ProviderContext,
  ProviderId,
  RunOn,
  RunStatus,
  RunUpdate,
  RunView,
  ShipAction,
  SourceKind,
  SpaceSource,
  Trigger,
} from './types';

export interface DirectoryEnv {
  sql: Sql;
  now(): number;
  /** `AUTOMATION_KEY_WRAP`. */
  secret: string;
  /** The providers whose secrets are configured. */
  providers: ReadonlyMap<ProviderId, Provider>;
  /** Their env vars and secrets (`ProviderContext.env`). */
  providerEnv: Record<string, string | undefined>;
  fetch: typeof fetch;
  entitlements: EntitlementsPort;
  hub: AutomationHub;
  /** The app's web origin, for links (spaces, settings, account linking). */
  appUrl: string;
  log?: (event: string, fields: Record<string, unknown>) => void;
}

/** What a trigger came to (tests and logs). */
export type TriggerOutcome =
  | { kind: 'dropped'; why: 'duplicate' | 'not_connected' | 'no_provider' }
  | { kind: 'refused'; code: RefusalCode; run: string | null }
  | { kind: 'started'; run: string }
  | { kind: 'failed'; run: string; code: string }
  | { kind: 'followup'; run: string; ok: boolean }
  | { kind: 'stopped'; run: string | null };

export type RefusalCode = Extract<RunUpdate, { kind: 'refused' }>['code'];

/** A refusal for a thread whose actor isn't linked is told this rarely. */
export const NOT_LINKED_EVERY_MS = 3_600_000;
/** How long the account-linking link works. */
export const LINK_TTL_MS = 24 * 3_600_000;
/** Tasks and follow-ups are cut to this many characters. */
export const MAX_TASK_CHARS = 20_000;

const REPO_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
export const validRepo = (r: unknown): r is string =>
  typeof r === 'string' && REPO_RE.test(r);

const RUN_ONS: readonly RunOn[] = ['cloud_first', 'computer_first'];

/** A repo's settings as the routes show them. */
export interface RepoView {
  repo: string;
  provider: 'github';
  enabled: boolean;
  run_on: RunOn;
  device_id: string | null;
  agent: string | null;
  model: string | null;
  linear_team: string | null;
  slack_channels: string[];
}

export interface ScheduleView {
  id: string;
  repo: string;
  cron: string;
  timezone: string;
  task: string;
  enabled: boolean;
  run_on: RunOn;
  device_id: string | null;
  next_run_ms: number | null;
  last_run_id: string | null;
}

const bad = (message: string) =>
  new CloudError(400, 'cloud.bad_request', message);

const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n) : s);

function httpsUrl(u: unknown, max = 2000): string {
  if (typeof u !== 'string' || u.length > max) return '';
  try {
    return new URL(u).protocol === 'https:' ? u : '';
  } catch {
    return '';
  }
}

export class Directory implements RunSink {
  readonly store: DirectoryStore;
  /** Reports of one run, one at a time (each edits the same message). */
  private chains = new Map<string, Promise<void>>();

  constructor(private env: DirectoryEnv) {
    this.store = new DirectoryStore(env.sql);
  }

  private log(event: string, fields: Record<string, unknown>) {
    this.env.log?.(event, fields);
  }

  // ── links ──────────────────────────────────────────────────────────────

  spaceUrl(space: string): string {
    return `${this.env.appUrl}/s/${encodeURIComponent(space)}`;
  }

  private settingsUrl(): string {
    return `${this.env.appUrl}/automation`;
  }

  // ── providers ──────────────────────────────────────────────────────────

  /** A provider's context: its env, its connections, fetch, the clock. */
  context(provider: ProviderId): ProviderContext {
    return {
      fetch: this.env.fetch,
      now: () => this.env.now(),
      env: this.env.providerEnv,
      connection: (account) => this.connection(provider, account),
      updateSecret: (account, secret) =>
        this.updateSecret(provider, account, secret),
      log: (event, fields) => this.log(event, { provider, ...fields }),
    };
  }

  async connection(
    provider: ProviderId,
    account: string,
  ): Promise<Connection | null> {
    const row = this.store.connection(provider, account);
    return row ? this.opened(row) : null;
  }

  private async opened(row: ConnectionRow): Promise<Connection | null> {
    try {
      return {
        provider: row.provider as ProviderId,
        account_id: row.account_id,
        account_name: row.account_name,
        org_id: row.org_id,
        user_id: row.user_id,
        connected_ms: row.connected_ms,
        secret: await openSecret(
          this.env.secret,
          { provider: row.provider, account: row.account_id },
          row.secret,
        ),
      };
    } catch {
      // Sealed under another AUTOMATION_KEY_WRAP: connect again.
      this.log('automation secret unreadable', { provider: row.provider });
      return null;
    }
  }

  async saveConnection(
    org: string,
    user: string,
    c: Omit<Connection, 'org_id' | 'user_id' | 'connected_ms'>,
  ): Promise<void> {
    const sealed = await sealSecret(
      this.env.secret,
      { provider: c.provider, account: c.account_id },
      c.secret,
    );
    this.store.run(
      `INSERT INTO connections (provider, account_id, account_name, org_id,
         user_id, secret, connected_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (provider, account_id) DO UPDATE SET
         account_name = excluded.account_name, org_id = excluded.org_id,
         user_id = excluded.user_id, secret = excluded.secret,
         connected_ms = excluded.connected_ms`,
      c.provider,
      cut(c.account_id, 128),
      cut(c.account_name, 200),
      org,
      user,
      sealed,
      this.env.now(),
    );
  }

  /** A connection's secrets replaced (a rotated refresh token). */
  async updateSecret(
    provider: ProviderId,
    account: string,
    secret: Record<string, string>,
  ): Promise<void> {
    if (!this.store.connection(provider, account)) return;
    const sealed = await sealSecret(
      this.env.secret,
      { provider, account },
      secret,
    );
    this.store.run(
      'UPDATE connections SET secret = ? WHERE provider = ? AND account_id = ?',
      sealed,
      provider,
      account,
    );
  }

  /** Disconnects an account of the caller's org; false if it isn't one. */
  removeConnection(org: string, provider: string, account: string): boolean {
    const row = this.store.connection(provider, account);
    if (!row || row.org_id !== org) return false;
    this.store.run(
      'DELETE FROM connections WHERE provider = ? AND account_id = ?',
      provider,
      account,
    );
    return true;
  }

  // ── identities ─────────────────────────────────────────────────────────

  recordIdentity(
    provider: ProviderId,
    external: string,
    org: string,
    user: string,
    login: string,
  ): void {
    if (!external || external.length > 128) return;
    this.store.run(
      `INSERT INTO identities (provider, external_id, org_id, user_id, login, linked_ms)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (provider, external_id, org_id) DO UPDATE SET
         user_id = excluded.user_id, login = excluded.login,
         linked_ms = excluded.linked_ms`,
      provider,
      external,
      org,
      user,
      cut(login, 100),
      this.env.now(),
    );
  }

  /** A signed account-linking link (Slack, Linear) for `actor`. */
  async linkUrl(
    provider: ProviderId,
    org: string,
    actor: { external_id: string; login: string },
  ): Promise<string> {
    const token = await signToken(
      this.env.secret,
      'link',
      {
        provider,
        org,
        external_id: actor.external_id,
        login: cut(actor.login, 100),
      },
      this.env.now() + LINK_TTL_MS,
    );
    return `${this.env.appUrl}/automation/link?token=${encodeURIComponent(token)}`;
  }

  /** `POST /v1/automation/link`: the signed-in caller is that actor. */
  async link(
    token: string,
    org: string,
    user: string,
  ): Promise<{ provider: string; login: string }> {
    const p = await verifyToken(this.env.secret, 'link', token, this.env.now());
    if (!p || !p.provider || !p.external_id || p.org !== org) {
      throw bad('the link is invalid or expired');
    }
    this.recordIdentity(
      p.provider as ProviderId,
      p.external_id,
      org,
      user,
      p.login ?? '',
    );
    return { provider: p.provider, login: p.login ?? '' };
  }

  status(org: string, user: string) {
    const connections = this.store
      .rows<ConnectionRow>(
        'SELECT * FROM connections WHERE org_id = ? ORDER BY provider, account_name',
        org,
      )
      .map((c) => ({
        provider: c.provider,
        account_id: c.account_id,
        account_name: c.account_name,
        connected_ms: c.connected_ms,
      }));
    const identities = this.store
      .rows<{ provider: string; login: string }>(
        `SELECT provider, login FROM identities
         WHERE org_id = ? AND user_id = ? ORDER BY provider`,
        org,
        user,
      )
      .map((i) => ({ provider: i.provider, login: i.login }));
    return { connections, identities };
  }

  // ── repos ──────────────────────────────────────────────────────────────

  repos(org: string): RepoView[] {
    return this.store
      .rows<RepoRow>('SELECT * FROM repos WHERE org_id = ? ORDER BY repo', org)
      .map(repoView);
  }

  putRepo(org: string, repo: string, body: Record<string, unknown>): RepoView {
    if (!validRepo(repo)) throw bad('repo must be owner/repo');
    if (typeof body.enabled !== 'boolean') throw bad('enabled is required');
    const runOn = body.run_on ?? 'cloud_first';
    if (!RUN_ONS.includes(runOn as RunOn)) throw bad('run_on is invalid');
    const opt = (k: string, max: number): string | null => {
      const v = body[k];
      if (v === undefined || v === null || v === '') return null;
      if (typeof v !== 'string' || v.length > max) throw bad(`${k} is invalid`);
      return v;
    };
    const channels = body.slack_channels ?? [];
    if (
      !Array.isArray(channels) ||
      channels.length > 20 ||
      !channels.every(
        (c) => typeof c === 'string' && /^[A-Z0-9]{1,32}$/.test(c),
      )
    ) {
      throw bad('slack_channels is invalid');
    }
    this.store.run(
      `INSERT INTO repos (org_id, repo, enabled, run_on, device_id, agent,
         model, linear_team, slack_channels, updated_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (org_id, repo) DO UPDATE SET enabled = excluded.enabled,
         run_on = excluded.run_on, device_id = excluded.device_id,
         agent = excluded.agent, model = excluded.model,
         linear_team = excluded.linear_team,
         slack_channels = excluded.slack_channels,
         updated_ms = excluded.updated_ms`,
      org,
      repo,
      body.enabled ? 1 : 0,
      runOn as RunOn,
      opt('device_id', 64),
      opt('agent', 32),
      opt('model', 64),
      opt('linear_team', 64),
      JSON.stringify(channels),
      this.env.now(),
    );
    return repoView(this.store.repo(org, repo)!);
  }

  /** The repo a Linear team or Slack channel maps to, in `org`. */
  private mapped(org: string, provider: ProviderId, scope: string) {
    const rows = this.store.rows<RepoRow>(
      'SELECT * FROM repos WHERE org_id = ? ORDER BY repo',
      org,
    );
    if (provider === 'linear') {
      return rows.find((r) => r.linear_team === scope)?.repo ?? null;
    }
    if (provider === 'slack') {
      return rows.find((r) => channelsOf(r).includes(scope))?.repo ?? null;
    }
    return null;
  }

  // ── schedules ──────────────────────────────────────────────────────────

  schedules(org: string, user: string): ScheduleView[] {
    return this.store
      .rows<ScheduleRow>(
        `SELECT * FROM schedules WHERE org_id = ? AND user_id = ?
         ORDER BY created_ms`,
        org,
        user,
      )
      .map(scheduleView);
  }

  private scheduleFields(body: Record<string, unknown>, old?: ScheduleRow) {
    const repo = body.repo ?? old?.repo;
    if (!validRepo(repo)) throw bad('repo must be owner/repo');
    const cron = body.cron ?? old?.cron;
    if (typeof cron !== 'string') throw bad('cron is required');
    let parsed;
    try {
      parsed = parseCron(cron);
    } catch (e) {
      if (e instanceof CronError) throw bad(`cron: ${e.message}`);
      throw e;
    }
    const tz = body.timezone ?? old?.timezone ?? 'UTC';
    if (typeof tz !== 'string' || !validTimezone(tz)) {
      throw bad('timezone is invalid');
    }
    const task = body.task ?? old?.task;
    if (typeof task !== 'string' || !task.trim() || task.length > 4000) {
      throw bad('task is required');
    }
    const enabled = body.enabled ?? (old ? old.enabled === 1 : true);
    if (typeof enabled !== 'boolean') throw bad('enabled is invalid');
    const runOn = body.run_on ?? old?.run_on ?? 'cloud_first';
    if (!RUN_ONS.includes(runOn as RunOn)) throw bad('run_on is invalid');
    const device =
      body.device_id === undefined ? (old?.device_id ?? null) : body.device_id;
    if (device !== null && (typeof device !== 'string' || device.length > 64)) {
      throw bad('device_id is invalid');
    }
    const next = enabled ? nextRun(parsed, tz, this.env.now()) : null;
    return {
      repo,
      cron: cron.trim(),
      tz,
      task: task.trim(),
      enabled,
      runOn: runOn as RunOn,
      device: device as string | null,
      next,
    };
  }

  createSchedule(
    org: string,
    user: string,
    body: Record<string, unknown>,
  ): ScheduleView {
    const n =
      this.store.num(
        'SELECT COUNT(*) AS n FROM schedules WHERE org_id = ?',
        org,
      ) ?? 0;
    if (n >= MAX_SCHEDULES_PER_ORG) {
      throw new CloudError(
        409,
        'automation.too_many_schedules',
        `at most ${MAX_SCHEDULES_PER_ORG} schedules per organization`,
      );
    }
    const f = this.scheduleFields(body);
    const id = `sch_${crypto.randomUUID().replace(/-/g, '')}`;
    this.store.run(
      `INSERT INTO schedules (id, org_id, user_id, repo, cron, timezone, task,
         enabled, run_on, device_id, next_run_ms, last_run_id, created_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
      id,
      org,
      user,
      f.repo,
      f.cron,
      f.tz,
      f.task,
      f.enabled ? 1 : 0,
      f.runOn,
      f.device,
      f.next,
      this.env.now(),
    );
    return scheduleView(this.ownSchedule(org, user, id));
  }

  private ownSchedule(org: string, user: string, id: string): ScheduleRow {
    const row = this.store.one<ScheduleRow>(
      'SELECT * FROM schedules WHERE id = ? AND org_id = ? AND user_id = ?',
      id,
      org,
      user,
    );
    if (!row) throw new CloudError(404, 'cloud.not_found', 'no such schedule');
    return row;
  }

  updateSchedule(
    org: string,
    user: string,
    id: string,
    body: Record<string, unknown>,
  ): ScheduleView {
    const old = this.ownSchedule(org, user, id);
    const f = this.scheduleFields(body, old);
    this.store.run(
      `UPDATE schedules SET repo = ?, cron = ?, timezone = ?, task = ?,
         enabled = ?, run_on = ?, device_id = ?, next_run_ms = ? WHERE id = ?`,
      f.repo,
      f.cron,
      f.tz,
      f.task,
      f.enabled ? 1 : 0,
      f.runOn,
      f.device,
      f.next,
      id,
    );
    return scheduleView(this.ownSchedule(org, user, id));
  }

  deleteSchedule(org: string, user: string, id: string): void {
    this.ownSchedule(org, user, id);
    this.store.run('DELETE FROM schedules WHERE id = ?', id);
  }

  // ── runs ───────────────────────────────────────────────────────────────

  runs(org: string, user: string, limit = 50): RunView[] {
    const n = Math.max(1, Math.min(200, Math.floor(limit) || 50));
    return this.store
      .rows<RunRow>(
        `SELECT * FROM runs WHERE org_id = ? AND user_id = ?
         ORDER BY created_ms DESC LIMIT ?`,
        org,
        user,
        n,
      )
      .map(runView);
  }

  /** `POST /runs/{id}/stop`: one of the caller's runs. */
  async stopRun(org: string, user: string, id: string): Promise<void> {
    const run = this.store.runById(id);
    if (!run || run.org_id !== org || run.user_id !== user) {
      throw new CloudError(404, 'cloud.not_found', 'no such run');
    }
    await this.stop(run);
  }

  private async stop(run: RunRow): Promise<void> {
    if (!LIVE.includes(run.status)) return;
    if (run.status === 'queued' || !run.space) {
      await this.apply(run.id, { kind: 'stopped' });
      return;
    }
    const r = await this.env.hub.stop(run.org_id, run.user_id, run.id);
    if (!r.ok) this.log('automation stop refused', { code: r.code });
  }

  private newRun(o: {
    org: string;
    user: string;
    provider: SourceKind;
    account: string;
    thread: string;
    repo: string;
    title: string;
    url: string;
    task: string;
    status: RunStatus;
    error?: string | null;
    reply: Record<string, unknown>;
  }): RunRow {
    const id = `run_${crypto.randomUUID().replace(/-/g, '')}`;
    const now = this.env.now();
    const space =
      o.status === 'queued'
        ? `rs_${crypto.randomUUID().replace(/-/g, '')}`
        : null;
    this.store.run(
      `INSERT INTO runs (id, org_id, user_id, provider, account_id, thread_key,
         repo, title, url, task, status, space, device, pr_url, error, reply,
         created_ms, updated_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?)`,
      id,
      o.org,
      o.user,
      o.provider,
      o.account,
      cut(o.thread, 300),
      o.repo,
      cut(o.title, 200),
      httpsUrl(o.url),
      cut(o.task, MAX_TASK_CHARS),
      o.status,
      space,
      o.error ?? null,
      JSON.stringify(o.reply ?? {}),
      now,
      now,
    );
    this.store.trimRuns(o.org);
    return this.store.runById(id)!;
  }

  // ── the pipeline ───────────────────────────────────────────────────────

  async trigger(t: Trigger): Promise<TriggerOutcome> {
    const provider = this.env.providers.get(t.provider);
    if (!provider) return { kind: 'dropped', why: 'no_provider' };
    const now = this.env.now();
    if (!this.store.firstDelivery(t.provider, t.delivery_id, now)) {
      return { kind: 'dropped', why: 'duplicate' };
    }
    const conn = this.store.connection(t.provider, t.account_id);
    if (!conn) {
      this.log('automation not connected', { provider: t.provider });
      return { kind: 'dropped', why: 'not_connected' };
    }
    const org = conn.org_id;
    const ctx = this.context(t.provider);
    const live = this.store.liveRun(t.provider, t.thread_key);
    let kind = t.kind;
    if (kind === 'start' && live) kind = 'followup';
    if (kind === 'followup' && !live) kind = 'start';
    if (kind === 'stop' && !live) return { kind: 'stopped', run: null };

    const refuse = async (
      code: RefusalCode,
      link: string | null,
      user = '',
      repo = t.repo ?? '',
    ): Promise<TriggerOutcome> => {
      if (code === 'automation.not_linked' && this.toldNotLinked(t, now)) {
        return { kind: 'refused', code, run: null };
      }
      const run = this.newRun({
        org,
        user,
        provider: t.provider,
        account: t.account_id,
        thread: t.thread_key,
        repo,
        title: t.source.title,
        url: t.source.url,
        task: t.task,
        status: 'refused',
        error: code,
        reply: t.reply,
      });
      await this.tell(run.id, { kind: 'refused', code, link });
      return { kind: 'refused', code, run: run.id };
    };

    const who = this.store.identity(t.provider, t.actor.external_id, org);
    if (!who) {
      const link =
        t.provider === 'github'
          ? this.settingsUrl()
          : await this.linkUrl(t.provider, org, t.actor);
      return refuse('automation.not_linked', link);
    }
    if (!(await safely(() => provider.authorize(t, ctx), false))) {
      return refuse('automation.not_allowed', null, who.user_id);
    }

    if (live && (kind === 'stop' || kind === 'followup')) {
      if (kind === 'stop') {
        await this.stop(live);
        return { kind: 'stopped', run: live.id };
      }
      const text = cut(t.task, MAX_TASK_CHARS);
      if (!text.trim() || !live.space) {
        return { kind: 'followup', run: live.id, ok: false };
      }
      const r = await this.env.hub.send(
        live.org_id,
        live.user_id,
        live.id,
        text,
      );
      if (r.ok) this.patch(live.id, { status: 'running' });
      else this.log('automation followup refused', { code: r.code });
      return { kind: 'followup', run: live.id, ok: r.ok };
    }

    const scope = scopeOf(t);
    const repo =
      t.repo ?? (scope ? this.mapped(org, t.provider, scope) : null) ?? null;
    const settings = repo ? this.store.repo(org, repo) : undefined;
    if (!repo || !settings || settings.enabled !== 1) {
      return refuse(
        'automation.not_enabled',
        this.settingsUrl(),
        who.user_id,
        repo ?? '',
      );
    }
    const plan = await this.env.entitlements.automation(org, who.user_id);
    if (!plan.allowed) {
      return refuse(
        'plan.limit_reached',
        plan.upgrade_url || PRICING_URL,
        who.user_id,
        repo,
      );
    }
    const run = this.newRun({
      org,
      user: who.user_id,
      provider: t.provider,
      account: t.account_id,
      thread: t.thread_key,
      repo,
      title: t.source.title,
      url: t.source.url,
      task: t.task,
      status: 'queued',
      reply: t.reply,
    });
    await this.tell(run.id, { kind: 'accepted' });
    return this.dispatch(run, settings, {
      kind: t.provider,
      url: httpsUrl(t.source.url),
      title: cut(t.source.title, 200),
      repo,
      branch: t.source.branch ?? null,
      base: t.source.base ?? null,
      // A PR's own branch gets the commits; anything else a draft PR.
      ship: t.source.branch ? 'push' : 'draft_pr',
      run_id: run.id,
    });
  }

  /** Whether this thread was told "not linked" within the hour. */
  private toldNotLinked(t: Trigger, now: number): boolean {
    return (
      this.store.one(
        `SELECT 1 AS x FROM runs WHERE provider = ? AND thread_key = ?
           AND error = 'automation.not_linked' AND created_ms > ?`,
        t.provider,
        t.thread_key,
        now - NOT_LINKED_EVERY_MS,
      ) !== undefined
    );
  }

  private async dispatch(
    run: RunRow,
    settings: Pick<RepoRow, 'run_on' | 'device_id' | 'agent' | 'model'>,
    source: SpaceSource,
  ): Promise<TriggerOutcome> {
    const input: DispatchInput = {
      run_id: run.id,
      org_id: run.org_id,
      user_id: run.user_id,
      space: run.space!,
      repo: run.repo,
      task: run.task,
      run_on: settings.run_on,
      device_id: settings.device_id,
      agent: settings.agent,
      model: settings.model,
      source,
    };
    let r;
    try {
      r = await this.env.hub.dispatch(input);
    } catch (e) {
      this.log('automation dispatch failed', {
        error: e instanceof Error ? e.name : typeof e,
      });
      r = { ok: false as const, code: 'cloud.unavailable' };
    }
    if (r.ok) {
      // A milestone may have come back already (a fast host).
      const now = this.store.runById(run.id);
      this.patch(run.id, {
        status: now?.status === 'queued' ? 'starting' : now?.status,
        space: r.space,
        device: JSON.stringify(r.device),
      });
      return { kind: 'started', run: run.id };
    }
    if (r.code === 'automation.no_target') {
      await this.apply(run.id, {
        kind: 'refused',
        code: 'automation.no_target',
        link: this.settingsUrl(),
      });
      return { kind: 'refused', code: 'automation.no_target', run: run.id };
    }
    if (r.code === 'team.policy_blocked') {
      await this.apply(run.id, policyRefusal());
      return { kind: 'refused', code: 'team.policy_blocked', run: run.id };
    }
    if (overQuota(r.code)) {
      await this.apply(run.id, quotaRefusal());
      return { kind: 'refused', code: 'plan.limit_reached', run: run.id };
    }
    await this.apply(run.id, { kind: 'failed', code: r.code });
    return { kind: 'failed', run: run.id, code: r.code };
  }

  // ── milestones ─────────────────────────────────────────────────────────

  /** `RunSink`: a milestone from the automation device. */
  async report(r: DeviceReport): Promise<void> {
    const run = this.store.runById(r.run_id);
    if (!run) return;
    const patch: Partial<RunRow> = {};
    if (r.space) patch.space = r.space;
    if (r.device) patch.device = JSON.stringify(r.device);
    if (Object.keys(patch).length) this.patch(run.id, patch);
    const u = r.update;
    await this.apply(
      run.id,
      u.kind === 'failed' && u.code === 'team.policy_blocked'
        ? policyRefusal()
        : u.kind === 'failed' && overQuota(u.code)
          ? quotaRefusal()
          : u,
    );
  }

  /** The run's row moved by `u`, then the thread told. */
  private async apply(id: string, u: RunUpdate): Promise<void> {
    const run = this.store.runById(id);
    if (!run) return;
    const patch = statusPatch(run, u);
    if (patch === null) return;
    this.patch(id, patch);
    await this.tell(id, u);
  }

  private patch(id: string, p: Partial<RunRow>) {
    const keys = Object.keys(p).filter(
      (k) => p[k as keyof RunRow] !== undefined,
    ) as (keyof RunRow)[];
    this.store.run(
      `UPDATE runs SET ${[...keys.map((k) => `${k} = ?`), 'updated_ms = ?'].join(', ')}
       WHERE id = ?`,
      ...keys.map((k) => p[k] as string | number | null),
      this.env.now(),
      id,
    );
  }

  /** `Provider.report`, one at a time per run; its reply state kept. */
  private tell(id: string, u: RunUpdate): Promise<void> {
    const prev = this.chains.get(id) ?? Promise.resolve();
    const next = prev.then(async () => {
      const run = this.store.runById(id);
      if (!run || run.provider === 'schedule') return;
      const provider = this.env.providers.get(run.provider);
      if (!provider) return;
      const view = runView(run);
      let state: Record<string, unknown>;
      try {
        state = await provider.report(
          view,
          withLinks(u, run, this),
          parseReply(run.reply),
          this.context(run.provider),
        );
      } catch (e) {
        // `report` logs its own errors; one that escapes changes nothing.
        this.log('automation report failed', {
          kind: u.kind,
          error: e instanceof Error ? e.name : typeof e,
        });
        return;
      }
      if (state && typeof state === 'object') {
        this.store.run(
          'UPDATE runs SET reply = ? WHERE id = ?',
          JSON.stringify(state),
          id,
        );
        // The thread's real key, known only after the first post (a Slack
        // slash command's reply ts): stop and follow-ups find it by that.
        const key = (state as Record<string, unknown>).thread_key;
        if (typeof key === 'string' && key && key.length <= 300) {
          this.store.run(
            'UPDATE runs SET thread_key = ? WHERE id = ?',
            key,
            id,
          );
        }
      }
    });
    const settled = next.catch(() => {});
    this.chains.set(id, settled);
    void settled.then(() => {
      if (this.chains.get(id) === settled) this.chains.delete(id);
    });
    return next;
  }

  // ── cron ───────────────────────────────────────────────────────────────

  /** Every 5 min: due schedules start, old deliveries go, live orgs poked. */
  async tick(now = this.env.now()): Promise<{ started: string[] }> {
    this.store.prune(now);
    const started: string[] = [];
    const due = this.store.rows<ScheduleRow>(
      `SELECT * FROM schedules WHERE enabled = 1 AND next_run_ms IS NOT NULL
         AND next_run_ms <= ? ORDER BY next_run_ms LIMIT 100`,
      now,
    );
    for (const s of due) {
      // Moved on first (from now: missed windows aren't replayed), so a
      // failure below can't make it due forever.
      let next: number | null = null;
      try {
        next = nextRun(parseCron(s.cron), s.timezone, now);
      } catch {
        next = null;
      }
      this.store.run(
        'UPDATE schedules SET next_run_ms = ? WHERE id = ?',
        next,
        s.id,
      );
      try {
        const id = await this.scheduled(s, s.next_run_ms!);
        if (id) started.push(id);
      } catch (e) {
        this.log('automation schedule failed', {
          error: e instanceof Error ? e.name : typeof e,
        });
      }
    }
    const orgs = this.store.rows<{ org_id: string }>(
      `SELECT DISTINCT org_id FROM runs
       WHERE status IN ('starting', 'running', 'waiting')`,
    );
    for (const o of orgs) {
      try {
        await this.env.hub.poke(o.org_id);
      } catch {
        // the next tick tries again
      }
    }
    return { started };
  }

  private async scheduled(s: ScheduleRow, at: number): Promise<string | null> {
    const base = {
      org: s.org_id,
      user: s.user_id,
      provider: 'schedule' as const,
      account: '',
      thread: `schedule:${s.id}:${at}`,
      repo: s.repo,
      title: cut(`${s.repo}: ${s.task.split('\n')[0] ?? ''}`, 200),
      url: `${this.env.appUrl}/automation?schedule=${encodeURIComponent(s.id)}`,
      task: s.task,
      reply: {},
    };
    const settings = this.store.repo(s.org_id, s.repo);
    const plan = await this.env.entitlements.automation(s.org_id, s.user_id);
    const refused: RefusalCode | null = !settings?.enabled
      ? 'automation.not_enabled'
      : !plan.allowed
        ? 'plan.limit_reached'
        : null;
    if (refused) {
      const run = this.newRun({ ...base, status: 'refused', error: refused });
      this.store.run(
        'UPDATE schedules SET last_run_id = ? WHERE id = ?',
        run.id,
        s.id,
      );
      return null;
    }
    const run = this.newRun({ ...base, status: 'queued' });
    this.store.run(
      'UPDATE schedules SET last_run_id = ? WHERE id = ?',
      run.id,
      s.id,
    );
    const ship: ShipAction = 'draft_pr';
    await this.dispatch(
      run,
      {
        run_on: s.run_on,
        device_id: s.device_id ?? settings!.device_id,
        agent: settings!.agent,
        model: settings!.model,
      },
      {
        kind: 'schedule',
        url: httpsUrl(base.url),
        title: base.title,
        repo: s.repo,
        branch: null,
        base: null,
        ship,
        run_id: run.id,
      },
    );
    return run.id;
  }

  /** A deleted account. */
  purgeUser(user: string): void {
    this.store.purgeUser(user);
  }

  /** An org deleted with the account (it had no one else). */
  purgeOrg(org: string): void {
    this.store.purgeOrg(org);
  }
}

/**
 * The cloud host's quota said no (`refused{fleet.quota_exceeded}` from the
 * hub's `canStart` at start or wake, docs/cloud-spaces.md): told as the
 * plan limit, with the upgrade link, not as a failure.
 */
function overQuota(code: string): boolean {
  return code === 'fleet.quota_exceeded' || code === 'plan.limit_reached';
}

function quotaRefusal(): RunUpdate {
  return { kind: 'refused', code: 'plan.limit_reached', link: PRICING_URL };
}

/** The org's team policy said no: its own words, no upgrade link. */
function policyRefusal(): RunUpdate {
  return { kind: 'refused', code: 'team.policy_blocked', link: null };
}

/** How a milestone moves a run; null: it changes nothing (stale). */
function statusPatch(run: RunRow, u: RunUpdate): Partial<RunRow> | null {
  const ended = run.status === 'stopped' || run.status === 'failed';
  switch (u.kind) {
    case 'accepted':
      return {};
    case 'started':
      if (ended) return null;
      return { status: 'running', error: null };
    case 'question':
      if (ended) return null;
      return { status: 'waiting' };
    case 'pr':
      if (run.pr_url === u.pr_url) return null;
      return { pr_url: httpsUrl(u.pr_url) || null };
    case 'finished':
      if (ended) return null;
      return { status: 'done', pr_url: run.pr_url ?? (u.pr_url || null) };
    case 'failed':
      if (ended) return null;
      return { status: 'failed', error: cut(u.code, 64) };
    case 'stopped':
      if (ended) return null;
      return { status: 'stopped' };
    case 'refused':
      return { status: 'refused', error: u.code };
  }
}

/** Space links filled in where the device couldn't know the app's URL. */
function withLinks(u: RunUpdate, run: RunRow, d: Directory): RunUpdate {
  if ((u.kind === 'started' || u.kind === 'question') && !u.space_url) {
    return { ...u, space_url: run.space ? d.spaceUrl(run.space) : '' };
  }
  return u;
}

/**
 * What maps the trigger to a repo when it names none: `Trigger.scope`, or
 * what the provider put in `reply` (Linear `team_id`, Slack `channel`).
 */
function scopeOf(t: Trigger): string | null {
  if (t.scope) return t.scope;
  const v =
    t.provider === 'linear'
      ? t.reply.team_id
      : t.provider === 'slack'
        ? t.reply.channel
        : null;
  return typeof v === 'string' && v ? v : null;
}

async function safely<T>(f: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await f();
  } catch {
    return fallback;
  }
}

function parseReply(s: string): Record<string, unknown> {
  try {
    const v = JSON.parse(s) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function channelsOf(r: RepoRow): string[] {
  try {
    const v = JSON.parse(r.slack_channels) as unknown;
    return Array.isArray(v) ? v.filter((c) => typeof c === 'string') : [];
  } catch {
    return [];
  }
}

function repoView(r: RepoRow): RepoView {
  return {
    repo: r.repo,
    provider: 'github',
    enabled: r.enabled === 1,
    run_on: r.run_on,
    device_id: r.device_id,
    agent: r.agent,
    model: r.model,
    linear_team: r.linear_team,
    slack_channels: channelsOf(r),
  };
}

function scheduleView(s: ScheduleRow): ScheduleView {
  return {
    id: s.id,
    repo: s.repo,
    cron: s.cron,
    timezone: s.timezone,
    task: s.task,
    enabled: s.enabled === 1,
    run_on: s.run_on,
    device_id: s.device_id,
    next_run_ms: s.next_run_ms,
    last_run_id: s.last_run_id,
  };
}

function deviceOf(s: string | null): DeviceRef | null {
  if (!s) return null;
  try {
    return JSON.parse(s) as DeviceRef;
  } catch {
    return null;
  }
}

export function runView(r: RunRow): RunView {
  return {
    id: r.id,
    org_id: r.org_id,
    user_id: r.user_id,
    provider: r.provider,
    thread_key: r.thread_key,
    repo: r.repo,
    title: r.title,
    url: r.url,
    status: r.status,
    space: r.space,
    device: deviceOf(r.device),
    pr_url: r.pr_url,
    error: r.error,
    created_ms: r.created_ms,
    updated_ms: r.updated_ms,
  };
}
