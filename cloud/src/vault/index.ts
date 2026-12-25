/**
 * The vault of cloud spaces (docs/cloud-spaces.md "Agent tokens: the
 * vault", docs/cloud.md "Vault"): per-user Claude / Codex / Gemini tokens,
 * envelope-encrypted in one `UserVault` Durable Object per user, and the
 * GitHub account the user proved.
 *
 * ```text
 * routes.ts   /v1/cloud/secrets*, /v1/cloud/github   (Worker, access JWT)
 * user-vault.ts  UserVault DO ─▶ store.ts VaultStore ─▶ crypto.ts
 * index.ts    createVault(env): CloudVault           (the container launcher, the account purge)
 * ```
 */
import type { CloudVault } from '../cloud/contract';
import { remoteVault } from './user-vault';
import type { VaultBackend } from './store';

export { remoteVault, UserVault, type UserVaultEnv } from './user-vault';
export { VaultStore, type VaultBackend } from './store';
export { isVaultPath, vaultRoute, type VaultRouteDeps } from './routes';

/** The bindings the vault reads. */
export interface VaultEnv {
  /** Secret, ≥ 32 chars: the vault's key-encryption key. */
  CLOUD_SECRETS_KEK?: string;
  /** One vault per user. */
  USER_VAULT?: DurableObjectNamespace;
}

/** The vault the Worker's routes and account deletion use; undefined: no `USER_VAULT`. */
export function vaultFor(env: VaultEnv): VaultBackend | undefined {
  return env.USER_VAULT ? remoteVault(env.USER_VAULT) : undefined;
}

/** What nothing is connected to: the vault with no `USER_VAULT` binding. */
const unconfigured: CloudVault = {
  connected: async () => [],
  envFor: async () => ({}),
  github: async () => null,
  purge: async () => {},
};

/**
 * The cloud-spaces port (`CloudPorts.vault`). Without `USER_VAULT` it is
 * inert (nothing connected), as cloud spaces are off without their bindings;
 * a missing or short `CLOUD_SECRETS_KEK` makes every call but `purge` throw
 * `cloud.config`.
 */
export function createVault(env: VaultEnv): CloudVault {
  return vaultFor(env) ?? unconfigured;
}
