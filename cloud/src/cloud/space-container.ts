/**
 * The SpaceContainer Durable Objects: one per cloud space
 * (`idFromName(rs_…)`), one class per machine size, each bound to its own
 * `[[containers]]` entry in wrangler.toml (docs/cloud.md "Cloud spaces:
 * containers"). The lifecycle itself is src/cloud/space.ts; this file only
 * adapts `@cloudflare/containers`' `Container` to it.
 *
 * ```text
 * launcher ─RPC─▶ launchSpace / stopSpace / activity / peek ─▶ SpaceLifecycle
 * Container.onStart / onStop ─▶ lifecycle.onStart / onStop
 * schedule('tick')  (Container's own alarm loop) ─▶ lifecycle.tick
 * onActivityExpired (sleepAfter 2 h, inbound requests only) ─▶ lifecycle.backstop
 * ```
 *
 * Egress: `enableInternet = false`, `interceptHttps`, `allowedHosts` =
 * docs/cloud-spaces.md "Trust" + the Worker's own host; everything else
 * answers 520. Needs `ContainerProxy` exported from the Worker entrypoint.
 */
import { Container } from '@cloudflare/containers';
import { telemetryFor, type TelemetryEnv } from '../telemetry/cloud';
import type {
  LaunchResult,
  LaunchSpec,
  ShardStatus,
  StopReason,
} from './contract';
import { egressHosts, type SpacesEnv } from './env';
import { githubAppFor } from './github-app';
import type { SpaceStub } from './launcher';
import { cloudPorts } from './ports';
import { isUp, type ContainerRuntime, type RuntimeState } from './runtime';
import { SpaceLifecycle, type RunInfo } from './space';

export type SpaceContainerEnv = SpacesEnv & TelemetryEnv;

const TICK = 'tick';

export class SpaceContainer
  extends Container<SpaceContainerEnv>
  implements SpaceStub
{
  sleepAfter = '2h';
  enableInternet = false;
  interceptHttps = true;
  private readonly lifecycle: SpaceLifecycle;
  private readonly telemetry;

  constructor(
    ctx: ConstructorParameters<typeof Container>[0],
    env: SpaceContainerEnv,
  ) {
    super(ctx, env);
    this.allowedHosts = egressHosts(env.CLOUD_PUBLIC_URL);
    this.telemetry = telemetryFor(env);
    const ports = cloudPorts(env);
    const runtime: ContainerRuntime = {
      start: (envVars, labels) =>
        this.start({ envVars, enableInternet: false, labels }),
      stop: (signal) =>
        signal === 'SIGKILL' ? this.destroy() : super.stop(signal),
      state: async () => (await this.getState()).status as RuntimeState,
    };
    this.lifecycle = new SpaceLifecycle({
      sql: {
        exec: (q, ...binds) => ctx.storage.sql.exec(q, ...binds).toArray(),
      },
      runtime,
      ticker: {
        set: async (at) => {
          this.deleteSchedules(TICK);
          await this.schedule(new Date(at), TICK);
        },
        clear: async () => this.deleteSchedules(TICK),
      },
      plans: ports.plans,
      vault: ports.vault,
      github: githubAppFor(env),
      config: {
        shardSecret: env.CLOUD_SHARD_SECRET,
        publicUrl: env.CLOUD_PUBLIC_URL,
        devRepo: env.THEODORE_DEV_REPO,
      },
      log: this.telemetry.log.child({ do: 'space_container' }),
    });
  }

  /** Runs `f`, then flushes telemetry past the call. */
  private async run<T>(f: () => Promise<T>): Promise<T> {
    try {
      return await f();
    } finally {
      this.ctx.waitUntil(this.telemetry.flush());
    }
  }

  // ── RPC (src/cloud/launcher.ts) ──────────────────────────────────────────

  launchSpace(spec: LaunchSpec): Promise<LaunchResult> {
    return this.run(() => this.lifecycle.launch(spec));
  }

  stopSpace(why: StopReason): Promise<void> {
    return this.run(() => this.lifecycle.stop(why));
  }

  activity(status: ShardStatus): Promise<boolean> {
    return this.run(async () => {
      const known = await this.lifecycle.activity(status);
      if (known && isUp((await this.getState()).status as RuntimeState)) {
        this.renewActivityTimeout();
      }
      return known;
    });
  }

  async peek(): Promise<RunInfo | null> {
    return this.lifecycle.peek();
  }

  // ── Container hooks ──────────────────────────────────────────────────────

  /** The scheduled callback (named by TICK). */
  async tick(): Promise<void> {
    await this.run(() => this.lifecycle.tick());
  }

  override async onStart(): Promise<void> {
    await this.run(() => this.lifecycle.onStart());
  }

  override async onStop(): Promise<void> {
    await this.run(() => this.lifecycle.onStop());
  }

  override async onActivityExpired(): Promise<void> {
    const stopped = await this.run(() => this.lifecycle.backstop());
    if (!stopped) this.renewActivityTimeout();
  }

  override onError(error: unknown): unknown {
    this.telemetry.log.warn('cloud container error', {
      'error.kind': error instanceof Error ? error.name : typeof error,
    });
    throw error;
  }

  /** Nothing listens in the container: the host only dials out. */
  override async fetch(_request: Request): Promise<Response> {
    return new Response('not found', { status: 404 });
  }
}

/** `standard-1`: ½ vCPU, 4 GiB, 8 GB. */
export class SpaceContainerSmall extends SpaceContainer {}
/** `standard-2`: 1 vCPU, 6 GiB, 12 GB. */
export class SpaceContainerStandard extends SpaceContainer {}
/** `standard-4`: 4 vCPU, 12 GiB, 20 GB. */
export class SpaceContainerLarge extends SpaceContainer {}
