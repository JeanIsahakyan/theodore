/**
 * The `AutomationDirectory`'s tables (docs/automation.md "Storage"), one
 * SQLite for the whole cloud (the DO named "global").
 *
 * ```text
 * connections  (provider, account_id) ─ org, user, name, secret sealed (crypto.ts)
 * identities   (provider, external_id, org_id) ─ user, login
 * repos        (org_id, repo) ─ enabled, run_on, device, agent, model,
 *              linear_team, slack_channels (JSON list)
 * deliveries   (provider, delivery_id) ─ seen_ms; DELIVERY_TTL_MS
 * runs         id ─ RunView fields + thread_key, task, the provider's reply state
 * schedules    id ─ org, user, repo, cron, timezone, task, run_on, next_run_ms
 * ```
 */
import type { Sql, SqlValue } from '../fleet/store';
import type { RunOn, RunStatus, SourceKind } from './types';

/** How long a delivery id is remembered (redeliveries come within hours). */
export const DELIVERY_TTL_MS = 7 * 24 * 3_600_000;
/** Runs kept per org; the oldest finished go past it. */
export const RUNS_KEPT_PER_ORG = 1000;
/** Schedules per org. */
export const MAX_SCHEDULES_PER_ORG = 50;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS connections (
    provider TEXT NOT NULL,
    account_id TEXT NOT NULL,
    account_name TEXT NOT NULL,
    org_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    secret TEXT NOT NULL,
    connected_ms INTEGER NOT NULL,
    PRIMARY KEY (provider, account_id))`,
  `CREATE INDEX IF NOT EXISTS connections_org ON connections (org_id)`,
  `CREATE TABLE IF NOT EXISTS identities (
    provider TEXT NOT NULL,
    external_id TEXT NOT NULL,
    org_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    login TEXT NOT NULL,
    linked_ms INTEGER NOT NULL,
    PRIMARY KEY (provider, external_id, org_id))`,
  `CREATE INDEX IF NOT EXISTS identities_user ON identities (user_id, org_id)`,
  `CREATE TABLE IF NOT EXISTS repos (
    org_id TEXT NOT NULL,
    repo TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 0,
    run_on TEXT NOT NULL DEFAULT 'cloud_first',
    device_id TEXT,
    agent TEXT,
    model TEXT,
    linear_team TEXT,
    slack_channels TEXT NOT NULL DEFAULT '[]',
    updated_ms INTEGER NOT NULL,
    PRIMARY KEY (org_id, repo))`,
  `CREATE TABLE IF NOT EXISTS deliveries (
    provider TEXT NOT NULL,
    delivery_id TEXT NOT NULL,
    seen_ms INTEGER NOT NULL,
    PRIMARY KEY (provider, delivery_id))`,
  `CREATE INDEX IF NOT EXISTS deliveries_seen ON deliveries (seen_ms)`,
  `CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY,
    org_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    account_id TEXT NOT NULL,
    thread_key TEXT NOT NULL,
    repo TEXT NOT NULL,
    title TEXT NOT NULL,
    url TEXT NOT NULL,
    task TEXT NOT NULL,
    status TEXT NOT NULL,
    space TEXT,
    device TEXT,
    pr_url TEXT,
    error TEXT,
    reply TEXT NOT NULL DEFAULT '{}',
    created_ms INTEGER NOT NULL,
    updated_ms INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS runs_thread ON runs (provider, thread_key, created_ms)`,
  `CREATE INDEX IF NOT EXISTS runs_org ON runs (org_id, user_id, created_ms)`,
  `CREATE INDEX IF NOT EXISTS runs_status ON runs (status)`,
  `CREATE TABLE IF NOT EXISTS schedules (
    id TEXT PRIMARY KEY,
    org_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    repo TEXT NOT NULL,
    cron TEXT NOT NULL,
    timezone TEXT NOT NULL,
    task TEXT NOT NULL,
    enabled INTEGER NOT NULL,
    run_on TEXT NOT NULL,
    device_id TEXT,
    next_run_ms INTEGER,
    last_run_id TEXT,
    created_ms INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS schedules_due ON schedules (enabled, next_run_ms)`,
];

export interface ConnectionRow {
  provider: string;
  account_id: string;
  account_name: string;
  org_id: string;
  user_id: string;
  secret: string;
  connected_ms: number;
}

export interface IdentityRow {
  provider: string;
  external_id: string;
  org_id: string;
  user_id: string;
  login: string;
  linked_ms: number;
}

export interface RepoRow {
  org_id: string;
  repo: string;
  enabled: number;
  run_on: RunOn;
  device_id: string | null;
  agent: string | null;
  model: string | null;
  linear_team: string | null;
  /** JSON list of channel ids. */
  slack_channels: string;
  updated_ms: number;
}

export interface RunRow {
  id: string;
  org_id: string;
  user_id: string;
  provider: SourceKind;
  account_id: string;
  thread_key: string;
  repo: string;
  title: string;
  url: string;
  task: string;
  status: RunStatus;
  space: string | null;
  /** JSON `RunView.device`. */
  device: string | null;
  pr_url: string | null;
  error: string | null;
  /** JSON: the provider's reply state. */
  reply: string;
  created_ms: number;
  updated_ms: number;
}

export interface ScheduleRow {
  id: string;
  org_id: string;
  user_id: string;
  repo: string;
  cron: string;
  timezone: string;
  task: string;
  enabled: number;
  run_on: RunOn;
  device_id: string | null;
  next_run_ms: number | null;
  last_run_id: string | null;
  created_ms: number;
}

/** Statuses a run can still change from (a thread's live run). */
export const LIVE: readonly RunStatus[] = [
  'queued',
  'starting',
  'running',
  'waiting',
  'idle',
  'done',
];

export class DirectoryStore {
  constructor(readonly sql: Sql) {
    for (const s of SCHEMA) sql.exec(s);
  }

  rows<T>(q: string, ...b: SqlValue[]): T[] {
    return this.sql.exec(q, ...b) as T[];
  }

  one<T>(q: string, ...b: SqlValue[]): T | undefined {
    return this.rows<T>(q, ...b)[0];
  }

  run(q: string, ...b: SqlValue[]): void {
    this.sql.exec(q, ...b);
  }

  num(q: string, ...b: SqlValue[]): number | null {
    const row = this.sql.exec(q, ...b)[0];
    const v = row ? Object.values(row)[0] : null;
    return typeof v === 'number' ? v : null;
  }

  connection(provider: string, account: string): ConnectionRow | undefined {
    return this.one(
      'SELECT * FROM connections WHERE provider = ? AND account_id = ?',
      provider,
      account,
    );
  }

  identity(
    provider: string,
    external: string,
    org: string,
  ): IdentityRow | undefined {
    return this.one(
      `SELECT * FROM identities
       WHERE provider = ? AND external_id = ? AND org_id = ?`,
      provider,
      external,
      org,
    );
  }

  repo(org: string, repo: string): RepoRow | undefined {
    return this.one(
      'SELECT * FROM repos WHERE org_id = ? AND repo = ?',
      org,
      repo,
    );
  }

  runById(id: string): RunRow | undefined {
    return this.one('SELECT * FROM runs WHERE id = ?', id);
  }

  /** The newest live run of a thread. */
  liveRun(provider: string, thread: string): RunRow | undefined {
    return this.one(
      `SELECT * FROM runs WHERE provider = ? AND thread_key = ?
         AND status IN (${LIVE.map(() => '?').join(', ')})
       ORDER BY created_ms DESC LIMIT 1`,
      provider,
      thread,
      ...LIVE,
    );
  }

  /** Remembers a delivery; false if it was seen already. */
  firstDelivery(provider: string, id: string, now: number): boolean {
    const seen = this.one(
      'SELECT 1 AS x FROM deliveries WHERE provider = ? AND delivery_id = ?',
      provider,
      id,
    );
    if (seen) return false;
    this.run(
      'INSERT INTO deliveries (provider, delivery_id, seen_ms) VALUES (?, ?, ?)',
      provider,
      id,
      now,
    );
    return true;
  }

  prune(now: number): void {
    this.run('DELETE FROM deliveries WHERE seen_ms < ?', now - DELIVERY_TTL_MS);
  }

  /** Runs past RUNS_KEPT_PER_ORG, finished ones, oldest first. */
  trimRuns(org: string): void {
    this.run(
      `DELETE FROM runs WHERE id IN (
         SELECT id FROM runs WHERE org_id = ?
           AND status NOT IN (${LIVE.map(() => '?').join(', ')})
         ORDER BY created_ms DESC LIMIT -1 OFFSET ?)`,
      org,
      ...LIVE,
      RUNS_KEPT_PER_ORG,
    );
  }

  /** An org deleted with its last member: everything it had here. */
  purgeOrg(org: string): void {
    for (const t of [
      'connections',
      'identities',
      'repos',
      'runs',
      'schedules',
    ]) {
      this.run(`DELETE FROM ${t} WHERE org_id = ?`, org);
    }
  }

  /** A deleted account: its rows gone (connections it made stay the org's). */
  purgeUser(user: string): void {
    for (const t of ['identities', 'schedules', 'runs']) {
      this.run(`DELETE FROM ${t} WHERE user_id = ?`, user);
    }
  }
}
