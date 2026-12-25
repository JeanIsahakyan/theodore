// Cloud spaces' container side outside workerd: a SpaceLifecycle over
// node:sqlite with a fake container runtime, ticker, clock, plans, vault
// and GitHub App, and a logger whose records the test can read.
import { DatabaseSync } from 'node:sqlite';
import type {
  CloudPlans,
  CloudVault,
  LaunchSpec,
  UsageRecord,
} from '../src/cloud/contract';
import type { InstallationToken, RepoTokens } from '../src/cloud/github-app';
import type {
  ContainerRuntime,
  RuntimeSignal,
  RuntimeState,
  Ticker,
} from '../src/cloud/runtime';
import { SpaceLifecycle, type LifecycleConfig } from '../src/cloud/space';
import type { Sql } from '../src/fleet/store';
import { Logger, type LogRecord } from '../src/telemetry/log';

export const SEED = 'c2VlZC1zZWVkLXNlZWQtc2VlZC1zZWVkLXNlZWQtMDE=';
export const GIT_TOKEN = 'ghs_FakeInstallationToken0123456789abcdef';
export const AGENT_KEY = 'sk-ant-api03-FakeAgentKey0123456789abcdefghij';
export const SHARD_SECRET = 'shard-secret-for-tests-0123456789abcdef';
export const PUBLIC_URL = 'https://api-test.theodore.cloud';

export const spec = (over: Partial<LaunchSpec> = {}): LaunchSpec => ({
  user: 'user_1',
  org: 'org_1',
  space: 'rs_abc123',
  machine: 'small',
  project_id: 'github:acme/widgets',
  device_id: 'dev_cloud',
  device_seed: SEED,
  origin_device: 'dev_mac',
  trusted: [
    {
      device_id: 'dev_mac',
      public_key: 'pk_mac',
      kind: 'desktop',
      name: 'Mac',
    },
  ],
  author: { name: 'Ada', email: 'ada@example.com' },
  ...over,
});

/** A sqlite DB as the DO's `Sql`; `dump` is every row of every table. */
export function memorySql(): Sql & { dump(): string } {
  const db = new DatabaseSync(':memory:');
  const exec = (q: string, ...b: unknown[]) => db.prepare(q).all(...b);
  return {
    exec,
    dump: () =>
      JSON.stringify(
        exec("SELECT name FROM sqlite_master WHERE type = 'table'").map((t) =>
          exec(`SELECT * FROM ${String(t.name)}`),
        ),
      ),
  };
}

/**
 * The platform: records every start (with its env) and signal. The test
 * drives the platform's callbacks: `started()` (onStart), `exit()` (onStop);
 * SIGKILL exits on its own, as `destroy()` does.
 */
export class FakeContainerRuntime implements ContainerRuntime {
  starts: { env: Record<string, string>; labels: Record<string, string> }[] =
    [];
  signals: RuntimeSignal[] = [];
  status: RuntimeState = 'stopped';
  failStart = false;
  lifecycle?: SpaceLifecycle;

  async start(env: Record<string, string>, labels: Record<string, string>) {
    if (this.failStart) throw new Error('no capacity');
    this.starts.push({ env, labels });
    this.status = 'running';
  }
  async stop(signal: RuntimeSignal) {
    this.signals.push(signal);
    if (signal === 'SIGKILL') await this.exit();
    else this.status = 'stopping';
  }
  async state() {
    return this.status;
  }
  get env(): Record<string, string> {
    const last = this.starts.at(-1);
    if (!last) throw new Error('never started');
    return last.env;
  }
  async started() {
    await this.lifecycle?.onStart();
  }
  async exit() {
    this.status = 'stopped';
    await this.lifecycle?.onStop();
  }
}

export class FakeTicker implements Ticker {
  at: number | null = null;
  async set(atMs: number) {
    this.at = atMs;
  }
  async clear() {
    this.at = null;
  }
}

export class FakePlans implements CloudPlans {
  usages: UsageRecord[] = [];
  calls = 0;
  fail = false;
  keepGoing = true;
  async canStart() {
    return { ok: true as const };
  }
  async usage(r: UsageRecord) {
    this.calls += 1;
    if (this.fail) throw new Error('plans down');
    this.usages.push(r);
    return { continue: this.keepGoing };
  }
  async offer() {
    return {
      plan: 'free' as const,
      minutes_used: 0,
      minutes_included: 180,
      parallel_limit: 1,
      machines: ['small' as const],
      default_machine: 'small' as const,
    };
  }
}

export class FakeVault implements CloudVault {
  env: Record<string, string> = {
    ANTHROPIC_API_KEY: AGENT_KEY,
    // Neither may reach the container: not an agent's var.
    THEODORE_SHARD_TOKEN: 'from-the-vault',
    LD_PRELOAD: '/tmp/x.so',
  };
  async connected() {
    return ['claude' as const];
  }
  async envFor() {
    return this.env;
  }
  async github() {
    return { id: 1, login: 'ada' };
  }
  async purge() {}
}

export class FakeRepoTokens implements RepoTokens {
  calls: string[] = [];
  missing = false;
  async installationToken(
    owner: string,
    repo: string,
  ): Promise<InstallationToken> {
    this.calls.push(`${owner}/${repo}`);
    if (this.missing) {
      const { GithubAppError } = await import('../src/cloud/github-app');
      throw new GithubAppError('github.not_installed', 'not installed', 404);
    }
    return { token: GIT_TOKEN, expires_ms: 9_999_999_999_999 };
  }
}

export function captureLogger(): { log: Logger; records: LogRecord[] } {
  const records: LogRecord[] = [];
  const log = new Logger({
    local: (r) => records.push(r),
    remote: () => {},
  });
  return { log, records };
}

export const T0 = 1_800_000_000_000;

export interface Space {
  lc: SpaceLifecycle;
  sql: ReturnType<typeof memorySql>;
  rt: FakeContainerRuntime;
  ticker: FakeTicker;
  plans: FakePlans;
  vault: FakeVault;
  github: FakeRepoTokens | null;
  records: LogRecord[];
  clock: { now: number };
  advance(ms: number): Promise<void>;
}

/** One SpaceContainer's lifecycle with fakes all around. */
export function space(
  o: { config?: Partial<LifecycleConfig>; github?: boolean } = {},
): Space {
  const sql = memorySql();
  const rt = new FakeContainerRuntime();
  const ticker = new FakeTicker();
  const plans = new FakePlans();
  const vault = new FakeVault();
  const github = o.github === false ? null : new FakeRepoTokens();
  const { log, records } = captureLogger();
  const clock = { now: T0 };
  const lc = new SpaceLifecycle({
    sql,
    runtime: rt,
    ticker,
    plans,
    vault,
    github,
    config: { shardSecret: SHARD_SECRET, publicUrl: PUBLIC_URL, ...o.config },
    now: () => clock.now,
    log,
  });
  rt.lifecycle = lc;
  return {
    lc,
    sql,
    rt,
    ticker,
    plans,
    vault,
    github,
    records,
    clock,
    // Moves the clock, then fires the alarm if it's due by then.
    async advance(ms: number) {
      clock.now += ms;
      if (ticker.at !== null && ticker.at <= clock.now) await lc.tick();
    },
  };
}
