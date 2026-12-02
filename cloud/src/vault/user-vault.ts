/**
 * `UserVault`: one Durable Object per user (`idFromName(user)`), holding
 * that user's encrypted agent tokens and proven GitHub identity. A thin
 * shell: the logic is `VaultStore` (store.ts), the crypto crypto.ts.
 *
 * ```text
 * Worker ─ POST https://vault.internal/vault/<op> {user, …} ─▶ UserVault ─▶ VaultStore
 *   ops: list, put, remove, env, connected, github, github_set, github_clear, purge
 * ```
 *
 * Only the Worker reaches a DO stub, so the body's `user` is the verified
 * caller (or the account being deleted). Plaintext crosses this boundary
 * twice: a PUT's value in, `env`'s answer out (the container launcher); both
 * stay inside Cloudflare's network and are never logged.
 */
import type { CloudAgent } from '../cloud/contract';
import { CloudError, errorResponse, json } from '../errors';
import { telemetryFor, type TelemetryEnv } from '../telemetry/cloud';
import { checkSecret, isAgent, type SecretKind } from './shape';
import { VaultStore, type VaultBackend } from './store';

export interface UserVaultEnv extends TelemetryEnv {
  CLOUD_SECRETS_KEK?: string;
}

const PREFIX = '/vault/';

export class UserVault implements DurableObject {
  private readonly store: VaultStore;
  private readonly telemetry;

  constructor(
    private readonly ctx: DurableObjectState,
    env: UserVaultEnv,
  ) {
    this.telemetry = telemetryFor(env);
    const log = this.telemetry.log.child({ component: 'user_vault' });
    this.store = new VaultStore(
      {
        exec: (q, ...b) =>
          ctx.storage.sql.exec(q, ...b).toArray() as Record<string, unknown>[],
      },
      env.CLOUD_SECRETS_KEK,
      () => Date.now(),
      (agent) => log.warn('vault record unreadable', { agent }),
    );
  }

  async fetch(request: Request): Promise<Response> {
    try {
      return await this.answer(request);
    } catch (e) {
      if (e instanceof CloudError) return errorResponse(e);
      // Never the request: it may hold a token.
      this.telemetry.log.exception('vault internal error', e, {
        code: 'cloud.internal',
      });
      return errorResponse(
        new CloudError(500, 'cloud.internal', 'internal error'),
      );
    } finally {
      this.ctx.waitUntil(this.telemetry.flush());
    }
  }

  private async answer(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (request.method !== 'POST' || !path.startsWith(PREFIX)) {
      throw new CloudError(404, 'cloud.not_found', 'no such route');
    }
    const b = (await request.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    if (!b || typeof b !== 'object' || typeof b.user !== 'string' || !b.user) {
      throw new CloudError(400, 'cloud.bad_request', 'user is required');
    }
    const user = b.user;
    const agent = (): CloudAgent => {
      if (!isAgent(b.agent)) {
        throw new CloudError(400, 'cloud.bad_request', 'unknown agent');
      }
      return b.agent;
    };
    const s = this.store;
    switch (path.slice(PREFIX.length)) {
      case 'list':
        return json({ agents: await s.list(user) });
      case 'put': {
        const a = agent();
        checkSecret(a, b.kind, b.value);
        await s.put(user, a, b.kind as SecretKind, b.value as string);
        return json({ ok: true });
      }
      case 'remove':
        await s.remove(user, agent());
        return json({ ok: true });
      case 'env':
        return json({ env: await s.envFor(user) });
      case 'connected':
        return json({ agents: await s.connected(user) });
      case 'github':
        return json({ github: await s.github(user) });
      case 'github_set':
        await s.setGithub(user, {
          id: b.id as number,
          login: String(b.login ?? ''),
        });
        return json({ ok: true });
      case 'github_clear':
        await s.clearGithub(user);
        return json({ ok: true });
      case 'purge':
        await s.purge(user);
        return json({ ok: true });
      default:
        throw new CloudError(404, 'cloud.not_found', 'no such route');
    }
  }
}

/** A vault reached through its Durable Object namespace. */
export function remoteVault(ns: DurableObjectNamespace): VaultBackend {
  const call = async <T>(
    user: string,
    op: string,
    body: Record<string, unknown> = {},
  ): Promise<T> => {
    const stub = ns.get(ns.idFromName(user));
    const res = await stub.fetch(
      new Request(`https://vault.internal${PREFIX}${op}`, {
        method: 'POST',
        body: JSON.stringify({ ...body, user }),
      }),
    );
    const data = (await res.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    if (!res.ok) {
      const e = (data?.error ?? {}) as { code?: string; message?: string };
      throw new CloudError(
        res.status,
        typeof e.code === 'string' ? e.code : 'cloud.internal',
        typeof e.message === 'string' ? e.message : 'vault failed',
      );
    }
    return data as T;
  };
  return {
    list: async (user) =>
      (
        await call<{ agents: Awaited<ReturnType<VaultBackend['list']>> }>(
          user,
          'list',
        )
      ).agents,
    put: async (user, agent, kind, value) => {
      await call(user, 'put', { agent, kind, value });
    },
    remove: async (user, agent) => {
      await call(user, 'remove', { agent });
    },
    connected: async (user) =>
      (await call<{ agents: CloudAgent[] }>(user, 'connected')).agents,
    envFor: async (user) =>
      (await call<{ env: Record<string, string> }>(user, 'env')).env,
    github: async (user) =>
      (
        await call<{ github: { id: number; login: string } | null }>(
          user,
          'github',
        )
      ).github,
    setGithub: async (user, who) => {
      await call(user, 'github_set', { ...who });
    },
    clearGithub: async (user) => {
      await call(user, 'github_clear');
    },
    purge: async (user) => {
      await call(user, 'purge');
    },
  };
}
