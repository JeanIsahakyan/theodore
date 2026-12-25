/**
 * One cloud space's container lifecycle (docs/cloud-spaces.md "Lifecycle"),
 * free of the platform: the SpaceContainer DO (src/cloud/space-container.ts)
 * runs it over its SQLite storage, `@cloudflare/containers` behind a
 * `ContainerRuntime`, and its alarm behind a `Ticker`. Tests run it over
 * node:sqlite with a FakeContainerRuntime.
 *
 * ```text
 * launch(spec) ── up already ──────────────────────────────────▶ ok (idempotent)
 *   ─▶ shard token (1 h) + App installation token + vault env ─▶ containerEnv
 *   ─▶ runtime.start(env) ─▶ row {spec − seed − tokens, starting} ─▶ segment opens
 * onStart ─▶ running
 * activity(status) running ─▶ sleep timer off
 *                  idle / failed ─▶ sleep at now + CLOUD_IDLE_MS (10 min)
 *                  waiting ─▶ sleep at now + CLOUD_WAIT_MS (30 min)
 *                  stopped ─▶ stop(idle)
 * tick (the alarm) ─▶ sleep due ─▶ stop(idle)
 *                  ─▶ segment ≥ 15 min ─▶ closed into cloud_usage, the next opens
 *                  ─▶ kill due ─▶ SIGKILL
 *                  ─▶ flush: plans.usage per closed segment, oldest first
 *                       ok ─▶ row deleted   continue: false ─▶ stop(quota)
 *                       throws ─▶ kept, retried at the next tick (backoff 1 ─▶ 15 min)
 * stop(why) ─▶ SIGTERM ─▶ kill at now + 60 s ─▶ onStop ─▶ last segment closed ─▶ flush
 * ```
 *
 * Never stored or logged: the device seed, the shard token, the git token,
 * the agents' tokens (they exist only in the env handed to `start`).
 */
import type { Sql, SqlValue } from '../fleet/store';
import { noopLogger, type Logger } from '../telemetry/log';
import {
  MACHINES,
  mintShardToken,
  SHARD_TOKEN_TTL_MS,
  USAGE_SEGMENT_MS,
  type CloudPlans,
  type CloudVault,
  type LaunchResult,
  type LaunchSpec,
  type MachineSize,
  type ShardStatus,
  type StopReason,
  type UsageRecord,
} from './contract';
import { containerEnv, parseProject, publicOrigin } from './env';
import { GithubAppError, type RepoTokens } from './github-app';
import { isUp, type ContainerRuntime, type Ticker } from './runtime';

/** An idle (or failed) space sleeps after this. */
export const CLOUD_IDLE_MS = 10 * 60_000;
/** A space waiting on a question sleeps after this. */
export const CLOUD_WAIT_MS = 30 * 60_000;
/** SIGTERM, then SIGKILL this much later. */
export const KILL_AFTER_MS = 60_000;
/** Containers' own `sleepAfter`, a backstop when no status arrives at all. */
export const SLEEP_BACKSTOP_MS = 2 * 60 * 60_000;
export const USAGE_RETRY_MS = 60_000;
export const USAGE_RETRY_MAX_MS = 15 * 60_000;

export const SPACE_ID = /^rs_[0-9A-Za-z-]{1,64}$/;

export type RunStatus = 'starting' | 'running' | 'stopping' | 'stopped';

/** What a DO keeps of its space: never the seed, a token or the author. */
export interface RunInfo {
  space: string;
  user: string;
  org: string;
  machine: MachineSize;
  project_id: string;
  device_id: string;
  origin_device: string;
  status: RunStatus;
  started_ms: number;
  stop_reason: StopReason | null;
}

export interface LifecycleConfig {
  /** `CLOUD_SHARD_SECRET`. */
  shardSecret?: string;
  /** `CLOUD_PUBLIC_URL`: the Worker's origin as a container reaches it. */
  publicUrl?: string;
  /** `THEODORE_DEV_REPO`: local dev without the GitHub App. */
  devRepo?: string;
}

export interface LifecycleDeps {
  sql: Sql;
  runtime: ContainerRuntime;
  ticker: Ticker;
  plans: CloudPlans;
  vault: CloudVault;
  /** The GitHub App; null: not configured (dev repo, or refused). */
  github: RepoTokens | null;
  config: LifecycleConfig;
  now?: () => number;
  log?: Logger;
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS cloud_run (
     id INTEGER PRIMARY KEY CHECK (id = 1),
     spec TEXT NOT NULL,
     status TEXT NOT NULL,
     started_ms INTEGER NOT NULL,
     segment_ms INTEGER,
     seen_ms INTEGER NOT NULL,
     sleep_at INTEGER,
     kill_at INTEGER,
     stop_reason TEXT,
     retry_at INTEGER,
     retry_n INTEGER NOT NULL DEFAULT 0
   )`,
  `CREATE TABLE IF NOT EXISTS cloud_usage (
     started_ms INTEGER PRIMARY KEY,
     stopped_ms INTEGER NOT NULL,
     record TEXT NOT NULL
   )`,
];

type StoredSpec = Omit<RunInfo, 'status' | 'started_ms' | 'stop_reason'>;

interface Row {
  spec: StoredSpec;
  status: RunStatus;
  started_ms: number;
  segment_ms: number | null;
  seen_ms: number;
  sleep_at: number | null;
  kill_at: number | null;
  stop_reason: StopReason | null;
  retry_at: number | null;
  retry_n: number;
}

const num = (v: unknown) => (typeof v === 'number' ? v : null);

const refuse = (reason: string): LaunchResult => ({
  ok: false,
  code: 'fleet.cloud_unavailable',
  reason,
});

export class SpaceLifecycle {
  private readonly now: () => number;
  private readonly log: Logger;
  private flushing?: Promise<boolean>;
  /** A launch that came while the old container was stopping (it holds the seed: memory only). */
  private relaunch?: LaunchSpec;

  constructor(private readonly d: LifecycleDeps) {
    this.now = d.now ?? Date.now;
    this.log = d.log ?? noopLogger;
    for (const q of SCHEMA) d.sql.exec(q);
  }

  private row(): Row | null {
    const r = this.d.sql.exec('SELECT * FROM cloud_run WHERE id = 1')[0];
    if (!r) return null;
    return {
      spec: JSON.parse(String(r.spec)) as StoredSpec,
      status: r.status as RunStatus,
      started_ms: Number(r.started_ms),
      segment_ms: num(r.segment_ms),
      seen_ms: Number(r.seen_ms),
      sleep_at: num(r.sleep_at),
      kill_at: num(r.kill_at),
      stop_reason: (r.stop_reason as StopReason | null) ?? null,
      retry_at: num(r.retry_at),
      retry_n: Number(r.retry_n ?? 0),
    };
  }

  private update(fields: Partial<Omit<Row, 'spec'>>) {
    const keys = Object.keys(fields) as (keyof typeof fields)[];
    if (keys.length === 0) return;
    this.d.sql.exec(
      `UPDATE cloud_run SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = 1`,
      ...keys.map((k) => (fields[k] ?? null) as SqlValue),
    );
  }

  /** The space this DO hosts, as stored; null before its first launch. */
  peek(): RunInfo | null {
    const r = this.row();
    if (!r) return null;
    return {
      ...r.spec,
      status: r.status,
      started_ms: r.started_ms,
      stop_reason: r.stop_reason,
    };
  }

  /** Closed segments not yet accepted by `plans.usage`, oldest first. */
  pendingUsage(): UsageRecord[] {
    return this.d.sql
      .exec('SELECT record FROM cloud_usage ORDER BY started_ms')
      .map((r) => JSON.parse(String(r.record)) as UsageRecord);
  }

  async launch(spec: LaunchSpec): Promise<LaunchResult> {
    const project = parseProject(spec.project_id);
    if (!SPACE_ID.test(spec.space) || !(spec.machine in MACHINES) || !project) {
      return this.refused('invalid spec');
    }
    const row = this.row();
    if (row && row.spec.space !== spec.space) {
      // One container per space, forever (idFromName(rs_…)).
      return this.refused('another space');
    }
    if (row && row.status !== 'stopped') {
      const up = isUp(await this.d.runtime.state());
      if (up && row.status === 'stopping') {
        this.relaunch = spec;
        return { ok: true };
      }
      if (up) return { ok: true };
      // Gone without an onStop (an eviction, a crash): close what it ran.
      await this.onStop();
      if (this.row()?.status !== 'stopped') return { ok: true };
    }

    const { shardSecret, publicUrl, devRepo } = this.d.config;
    if (!shardSecret) return this.refused('CLOUD_SHARD_SECRET is not set');
    const cloudUrl = publicOrigin(publicUrl);
    if (!cloudUrl) return this.refused('CLOUD_PUBLIC_URL is not set');

    let gitToken: string | undefined;
    if (this.d.github) {
      try {
        gitToken = (
          await this.d.github.installationToken(project.owner, project.repo)
        ).token;
      } catch (e) {
        return this.refused(
          e instanceof GithubAppError && e.code === 'github.not_installed'
            ? 'the GitHub App is not installed on the repository'
            : 'GitHub failed',
        );
      }
    } else if (!devRepo) {
      return this.refused('the GitHub App is not configured');
    }

    let agents: Record<string, string>;
    try {
      agents = await this.d.vault.envFor(spec.user);
    } catch {
      return this.refused('the vault failed');
    }

    const now = this.now();
    const shardToken = await mintShardToken(shardSecret, {
      v: 1,
      user: spec.user,
      org: spec.org,
      space: spec.space,
      device: spec.device_id,
      exp_ms: now + SHARD_TOKEN_TTL_MS,
    });
    const env = containerEnv({
      spec,
      cloudUrl,
      shardToken,
      gitToken,
      devRepo: this.d.github ? undefined : devRepo,
      agents,
    });

    const stored: StoredSpec = {
      space: spec.space,
      user: spec.user,
      org: spec.org,
      machine: spec.machine,
      project_id: spec.project_id,
      device_id: spec.device_id,
      origin_device: spec.origin_device,
    };
    this.d.sql.exec(
      `INSERT INTO cloud_run (id, spec, status, started_ms, segment_ms, seen_ms)
       VALUES (1, ?, 'starting', ?, NULL, ?)
       ON CONFLICT (id) DO UPDATE SET spec = excluded.spec, status = 'starting',
         started_ms = excluded.started_ms, segment_ms = NULL, seen_ms = excluded.seen_ms,
         sleep_at = NULL, kill_at = NULL, stop_reason = NULL`,
      JSON.stringify(stored),
      now,
      now,
    );
    try {
      await this.d.runtime.start(env, {
        space: spec.space,
        machine: spec.machine,
      });
    } catch (e) {
      this.update({ status: 'stopped' });
      this.log.warn('cloud space start failed', {
        space: spec.space,
        machine: spec.machine,
        'error.kind': e instanceof Error ? e.name : typeof e,
      });
      return refuse('the container failed to start');
    }
    // Billing runs from the start the platform accepted, not the host's hello.
    this.update({ segment_ms: this.now() });
    this.log.info('cloud space launched', {
      space: spec.space,
      machine: spec.machine,
      dev_repo: !this.d.github,
    });
    await this.schedule();
    return { ok: true };
  }

  private refused(reason: string): LaunchResult {
    this.log.info('cloud launch refused', { reason });
    return refuse(reason);
  }

  /** The platform says the container started. */
  async onStart(): Promise<void> {
    const row = this.row();
    if (!row || row.status !== 'starting') return;
    this.update({
      status: 'running',
      segment_ms: row.segment_ms ?? this.now(),
    });
    await this.schedule();
  }

  /** SIGTERM now, SIGKILL in 60 s; the host checkpoints and uploads in between. */
  async stop(why: StopReason): Promise<void> {
    const row = this.row();
    if (!row || row.status === 'stopped') return;
    if (row.status === 'stopping') {
      // An archive or a deletion outranks an idle or quota stop already under way.
      if (why === 'archived' || why === 'deleted')
        this.update({ stop_reason: why });
      return;
    }
    if (!isUp(await this.d.runtime.state())) {
      this.update({ stop_reason: why });
      await this.onStop();
      return;
    }
    this.update({
      status: 'stopping',
      stop_reason: why,
      sleep_at: null,
      kill_at: this.now() + KILL_AFTER_MS,
    });
    this.log.info('cloud space stopping', {
      space: row.spec.space,
      reason: why,
    });
    await this.d.runtime.stop('SIGTERM');
    await this.schedule();
  }

  /** The platform says the container is gone (exit, signal, destroy). */
  async onStop(): Promise<void> {
    const row = this.row();
    if (!row || row.status === 'stopped') return;
    if (row.segment_ms !== null) this.closeSegments(row, this.now(), true);
    this.update({
      status: 'stopped',
      segment_ms: null,
      sleep_at: null,
      kill_at: null,
    });
    this.log.info('cloud space stopped', {
      space: row.spec.space,
      reason: row.stop_reason ?? 'exit',
    });
    const again = this.relaunch;
    this.relaunch = undefined;
    if (again) await this.launch(again);
    await this.flush();
    await this.schedule();
  }

  /** A status the space's host signed. False: this DO hosts no space. */
  async activity(status: ShardStatus): Promise<boolean> {
    const row = this.row();
    if (!row) return false;
    if (row.status === 'stopped' || row.status === 'stopping') return true;
    const now = this.now();
    if (status === 'stopped') {
      this.update({ seen_ms: now });
      await this.stop('idle');
      return true;
    }
    const sleep_at =
      status === 'running'
        ? null
        : status === 'waiting'
          ? now + CLOUD_WAIT_MS
          : now + CLOUD_IDLE_MS;
    this.update({ seen_ms: now, sleep_at });
    await this.schedule();
    return true;
  }

  /**
   * Containers' `sleepAfter` ran out. True: stopped (no status for 2 h);
   * false: keep it up (the DO's own timer decides).
   */
  async backstop(): Promise<boolean> {
    const row = this.row();
    if (!row || row.status === 'stopped') return true;
    if (this.now() - row.seen_ms < SLEEP_BACKSTOP_MS) return false;
    await this.stop('idle');
    return true;
  }

  /** The alarm: sleep, kill, close a segment, retry usage, whichever is due. */
  async tick(): Promise<void> {
    let row = this.row();
    if (!row) return;
    const now = this.now();
    if (
      row.status === 'stopping' &&
      row.kill_at !== null &&
      now >= row.kill_at
    ) {
      this.update({ kill_at: null });
      if (isUp(await this.d.runtime.state())) {
        this.log.warn('cloud space killed', { space: row.spec.space });
        await this.d.runtime.stop('SIGKILL');
      } else {
        await this.onStop();
      }
    }
    row = this.row();
    if (
      row &&
      (row.status === 'running' || row.status === 'starting') &&
      row.sleep_at !== null &&
      now >= row.sleep_at
    ) {
      await this.stop('idle');
    }
    row = this.row();
    if (row && row.status !== 'stopped' && row.segment_ms !== null) {
      this.closeSegments(row, this.now(), false);
    }
    await this.flush();
    await this.schedule();
  }

  /**
   * Cuts [segment_ms, until) into ≤ 15 min records. `last`: the run ended,
   * the remainder is a record too; else it stays the open segment.
   */
  private closeSegments(row: Row, until: number, last: boolean) {
    let s = row.segment_ms;
    if (s === null) return;
    const add = (from: number, to: number, final = false) => {
      const record: UsageRecord = {
        user: row.spec.user,
        org: row.spec.org,
        space: row.spec.space,
        machine: row.spec.machine,
        started_ms: from,
        stopped_ms: to,
        ...(final ? { final: true } : {}),
      };
      this.d.sql.exec(
        'INSERT OR REPLACE INTO cloud_usage (started_ms, stopped_ms, record) VALUES (?, ?, ?)',
        from,
        to,
        JSON.stringify(record),
      );
    };
    while (
      until - s > USAGE_SEGMENT_MS ||
      (!last && until - s === USAGE_SEGMENT_MS)
    ) {
      add(s, s + USAGE_SEGMENT_MS);
      s += USAGE_SEGMENT_MS;
    }
    if (last) {
      // The run's last record says so, so the plans free its slot at once.
      if (until > s) add(s, until, true);
      this.update({ segment_ms: null });
    } else {
      this.update({ segment_ms: s });
    }
  }

  /** Sends every closed segment; one flush at a time (never a record twice). */
  async flush(): Promise<void> {
    if (!this.flushing) {
      this.flushing = this.sendUsage().finally(() => {
        this.flushing = undefined;
      });
    }
    const outOfHours = await this.flushing;
    if (outOfHours) await this.stop('quota');
  }

  private async sendUsage(): Promise<boolean> {
    let outOfHours = false;
    for (const record of this.pendingUsage()) {
      let verdict: { continue: boolean };
      try {
        verdict = await this.d.plans.usage(record);
      } catch (e) {
        const n = (this.row()?.retry_n ?? 0) + 1;
        this.update({
          retry_n: n,
          retry_at:
            this.now() +
            Math.min(USAGE_RETRY_MAX_MS, USAGE_RETRY_MS * 2 ** (n - 1)),
        });
        this.log.warn('cloud usage failed', {
          space: record.space,
          pending: this.pendingUsage().length,
          'error.kind': e instanceof Error ? e.name : typeof e,
        });
        return outOfHours;
      }
      this.d.sql.exec(
        'DELETE FROM cloud_usage WHERE started_ms = ?',
        record.started_ms,
      );
      if (!verdict.continue) outOfHours = true;
    }
    if (this.row()?.retry_at != null)
      this.update({ retry_at: null, retry_n: 0 });
    if (outOfHours) this.log.info('quota hit', { area: 'cloud' });
    return outOfHours;
  }

  /** The next alarm: the earliest of sleep, segment end, kill and retry. */
  private async schedule(): Promise<void> {
    const row = this.row();
    if (!row) return this.d.ticker.clear();
    const due: number[] = [];
    const live = row.status === 'running' || row.status === 'starting';
    if (live && row.sleep_at !== null) due.push(row.sleep_at);
    if (row.status !== 'stopped' && row.segment_ms !== null) {
      due.push(row.segment_ms + USAGE_SEGMENT_MS);
    }
    if (row.status === 'stopping' && row.kill_at !== null)
      due.push(row.kill_at);
    if (row.retry_at !== null) due.push(row.retry_at);
    if (due.length === 0) return this.d.ticker.clear();
    await this.d.ticker.set(Math.min(...due));
  }
}
