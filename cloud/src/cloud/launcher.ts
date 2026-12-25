/**
 * The hub's way to the SpaceContainer DOs (`CloudLauncher`,
 * docs/cloud-spaces.md "Start"). It picks the class by machine size and
 * the DO by `idFromName(rs_…)`; the DO does the rest (src/cloud/space.ts).
 *
 * ```text
 * launch(spec)     ─▶ SPACE_<SIZE>.idFromName(spec.space).launchSpace(spec)
 * stop / activity  ─▶ locate(space) ─▶ that DO
 * locate(space, hint?) ─▶ hint, the isolate's cache, then small ─▶ standard ─▶ large:
 *                         the first DO whose peek() knows the space
 * ```
 *
 * `stop` and `activity` carry no size, so a space's class is found by
 * asking. A miss costs up to three DO calls (and makes empty DOs in the
 * classes probed), so the answer is cached per isolate; the contract could
 * carry `machine` to drop the probe (see docs/cloud.md "Cloud spaces:
 * containers").
 *
 * Not here: a count of the user's running containers. The hub counts its
 * own live shards for `CloudPlans.canStart` (it sees every shard socket);
 * no registry is kept on this side.
 */
import { noopLogger, type Logger } from '../telemetry/log';
import {
  MACHINE_SIZES,
  type CloudLauncher,
  type LaunchResult,
  type LaunchSpec,
  type MachineSize,
  type ShardStatus,
  type StopReason,
} from './contract';
import type { SpacesEnv } from './env';
import type { RunInfo } from './space';

/** The RPC surface of a SpaceContainer DO (src/cloud/space-container.ts). */
export interface SpaceStub {
  launchSpace(spec: LaunchSpec): Promise<LaunchResult>;
  stopSpace(why: StopReason): Promise<void>;
  activity(status: ShardStatus): Promise<boolean>;
  peek(): Promise<RunInfo | null>;
}

export type SpaceNamespace = Pick<DurableObjectNamespace, 'idFromName' | 'get'>;

export type SpaceNamespaces = Partial<Record<MachineSize, SpaceNamespace>>;

export function spaceNamespaces(env: SpacesEnv): SpaceNamespaces {
  return {
    small: env.SPACE_SMALL,
    standard: env.SPACE_STANDARD,
    large: env.SPACE_LARGE,
  };
}

export interface Located {
  machine: MachineSize;
  stub: SpaceStub;
  run: RunInfo;
}

const CACHE_MAX = 4096;
/** Per isolate, per set of bindings: which class hosts a space. */
const caches = new WeakMap<object, Map<string, MachineSize>>();

function cacheFor(key: object): Map<string, MachineSize> {
  let c = caches.get(key);
  if (!c) {
    c = new Map();
    caches.set(key, c);
  }
  return c;
}

function remember(
  cache: Map<string, MachineSize>,
  space: string,
  m: MachineSize,
) {
  cache.delete(space);
  cache.set(space, m);
  while (cache.size > CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

export class SpaceDirectory {
  private readonly cache: Map<string, MachineSize>;

  constructor(
    private readonly ns: SpaceNamespaces,
    cacheKey: object = ns,
  ) {
    this.cache = cacheFor(cacheKey);
  }

  /** The DO of `space` in the class for `machine`; null when that class isn't bound. */
  stub(machine: MachineSize, space: string): SpaceStub | null {
    const ns = this.ns[machine];
    if (!ns) return null;
    return ns.get(ns.idFromName(space)) as unknown as SpaceStub;
  }

  remember(space: string, machine: MachineSize) {
    remember(this.cache, space, machine);
  }

  forget(space: string) {
    this.cache.delete(space);
  }

  /** The DO that hosts `space`, and what it keeps of it; null when none does. */
  async locate(space: string, hint?: MachineSize): Promise<Located | null> {
    const order: MachineSize[] = [];
    for (const m of [hint, this.cache.get(space), ...MACHINE_SIZES]) {
      if (m && !order.includes(m)) order.push(m);
    }
    for (const machine of order) {
      const stub = this.stub(machine, space);
      if (!stub) continue;
      const run = await stub.peek();
      if (run && run.space === space) {
        this.remember(space, machine);
        return { machine, stub, run };
      }
    }
    this.cache.delete(space);
    return null;
  }
}

export interface LauncherOptions {
  log?: Logger;
  /** Tests: the namespaces instead of the env's bindings. */
  namespaces?: SpaceNamespaces;
}

/** The real `CloudLauncher` over the SPACE_* bindings (the integrating PR wires it into ports.ts). */
export function createLauncher(
  env: SpacesEnv,
  o: LauncherOptions = {},
): CloudLauncher & { directory: SpaceDirectory } {
  const ns = o.namespaces ?? spaceNamespaces(env);
  const directory = new SpaceDirectory(ns, o.namespaces ?? env);
  const log = o.log ?? noopLogger;
  return {
    directory,
    async launch(spec) {
      const stub = directory.stub(spec.machine, spec.space);
      if (!stub) {
        return {
          ok: false,
          code: 'fleet.cloud_unavailable',
          reason: `no ${spec.machine} containers here`,
        };
      }
      try {
        const out = await stub.launchSpace(spec);
        if (out.ok) directory.remember(spec.space, spec.machine);
        return out;
      } catch (e) {
        log.warn('cloud launch failed', {
          machine: spec.machine,
          'error.kind': e instanceof Error ? e.name : typeof e,
        });
        return {
          ok: false,
          code: 'fleet.cloud_unavailable',
          reason: 'the container could not be reached',
        };
      }
    },
    async stop(space, why) {
      const at = await directory.locate(space);
      await at?.stub.stopSpace(why);
    },
    async activity(space, status) {
      const at = await directory.locate(space);
      if (!at) return;
      if (!(await at.stub.activity(status))) directory.forget(space);
    },
  };
}
