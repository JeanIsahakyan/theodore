/**
 * Where the cloud-spaces parts meet (docs/cloud-spaces.md "Parts"): the
 * launcher, the vault and the plans (`createPlans`, src/plans/).
 */
import type {
  CloudLauncher,
  CloudPlans,
  CloudVault,
  LaunchResult,
} from './contract';
import type { SpacesEnv } from './env';
import { createLauncher } from './launcher';
import { createPlans, type CloudPlansEnv } from '../plans/cloud-adapter';
import { createVault, type VaultEnv } from '../vault';

/** Worker bindings and secrets cloud spaces read (all optional: off without them). */
export interface CloudEnv {
  /** `"1"` turns cloud spaces on; anything else: the cloud device isn't listed. */
  CLOUD_SPACES?: string;
  /** Secret, ≥ 32 chars: wraps each user's cloud device key (as MCP_KEY_WRAP). */
  CLOUD_KEY_WRAP?: string;
  /** Secret, ≥ 32 chars: HMAC key of the containers' shard tokens. */
  CLOUD_SHARD_SECRET?: string;
  /** Secret, ≥ 32 chars: the vault's key-encryption key. */
  CLOUD_SECRETS_KEK?: string;
  /** The GitHub App (`theodore-cloud`): id (var) and private key (secret, PKCS#8 PEM). */
  GITHUB_APP_ID?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  /** R2: worktree state bundles and repo clone caches. */
  CLOUD_STATE?: R2Bucket;
  /** One container class per machine size. */
  SPACE_SMALL?: DurableObjectNamespace;
  SPACE_STANDARD?: DurableObjectNamespace;
  SPACE_LARGE?: DurableObjectNamespace;
  /** One vault per user. */
  USER_VAULT?: DurableObjectNamespace;
}

export interface CloudPorts {
  launcher: CloudLauncher;
  vault: CloudVault;
  plans: CloudPlans;
}

const unavailable: LaunchResult = {
  ok: false,
  code: 'fleet.cloud_unavailable',
  reason: 'cloud spaces are not configured',
};

/** No containers: every launch is refused. */
export const noLauncher: CloudLauncher = {
  launch: async () => unavailable,
  stop: async () => {},
  activity: async () => {},
};

/** No vault: nothing connected. */
export const noVault: CloudVault = {
  connected: async () => [],
  envFor: async () => ({}),
  github: async () => null,
  purge: async () => {},
};

/**
 * The parts for this Worker's env: the real launcher when a container
 * binding exists, the vault when `USER_VAULT` does, and the org's plan
 * (`PLANS`; without it every org is Free, `plansClient`).
 */
export function cloudPorts(
  env: SpacesEnv & VaultEnv & CloudPlansEnv,
): CloudPorts {
  const containers = env.SPACE_SMALL || env.SPACE_STANDARD || env.SPACE_LARGE;
  return {
    launcher: containers ? createLauncher(env) : noLauncher,
    vault: env.USER_VAULT ? createVault(env) : noVault,
    plans: createPlans(env),
  };
}
