/**
 * The Worker env cloud spaces' containers read, and the two tables built
 * from it: the container's environment (docs/cloud-spaces.md "Container
 * env") and its egress allowlist (docs/cloud-spaces.md "Trust").
 */
import type { LaunchSpec } from './contract';
import type { CloudEnv } from './ports';

/** CloudEnv plus what only the container part reads. */
export interface SpacesEnv extends CloudEnv {
  /**
   * The Worker's own origin as a container reaches it
   * (`https://api.theodore.cloud`; local: `http://host.docker.internal:8787`).
   * Becomes `THEODORE_CLOUD_URL` and joins the egress allowlist.
   */
  CLOUD_PUBLIC_URL?: string;
  /**
   * Local dev only: without the GitHub App, containers clone this (a path
   * or a public URL) instead, with no token.
   */
  THEODORE_DEV_REPO?: string;
}

/** The agents' env vars a vault may set; anything else it returns is dropped. */
export const AGENT_ENV_KEYS: readonly string[] = [
  'ANTHROPIC_API_KEY',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CODEX_API_KEY',
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
];

/** `github:<owner>/<repo>` taken apart; null for anything else. */
export function parseProject(
  projectId: string,
): { owner: string; repo: string } | null {
  const m = /^github:([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100})$/.exec(
    projectId,
  );
  if (!m || m[2] === '.' || m[2] === '..') return null;
  return { owner: m[1]!, repo: m[2]! };
}

export interface EnvInputs {
  spec: LaunchSpec;
  cloudUrl: string;
  shardToken: string;
  /** The App's installation token; absent in dev (`devRepo` instead). */
  gitToken?: string;
  devRepo?: string;
  /** `CloudVault.envFor(user)`. */
  agents: Record<string, string>;
}

/** The container's whole environment (docs/cloud-spaces.md "Container env"). */
export function containerEnv(i: EnvInputs): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of AGENT_ENV_KEYS) {
    const v = i.agents[k];
    if (typeof v === 'string' && v !== '') env[k] = v;
  }
  Object.assign(env, {
    THEODORE_CLOUD_URL: i.cloudUrl,
    THEODORE_SHARD_TOKEN: i.shardToken,
    THEODORE_DEVICE_ID: i.spec.device_id,
    THEODORE_DEVICE_SEED: i.spec.device_seed,
    THEODORE_SPACE: i.spec.space,
    THEODORE_TRUSTED_DEVICES: JSON.stringify(
      i.spec.trusted.map((d) => ({
        device_id: d.device_id,
        public_key: d.public_key,
        kind: d.kind,
        name: d.name,
        ...(d.auto ? { auto: d.auto } : {}),
      })),
    ),
    THEODORE_PROJECT: i.spec.project_id,
    THEODORE_GIT_AUTHOR_NAME: i.spec.author.name,
    THEODORE_GIT_AUTHOR_EMAIL: i.spec.author.email,
    THEODORE_MACHINE: i.spec.machine,
  });
  if (i.gitToken) env.THEODORE_GIT_TOKEN = i.gitToken;
  if (i.devRepo) env.THEODORE_DEV_REPO = i.devRepo;
  return env;
}

/**
 * Egress: everything a container may reach (`enableInternet = false`);
 * the rest answers 520. docs/cloud-spaces.md "Trust", plus the Worker's
 * own host.
 */
export const EGRESS_HOSTS: readonly string[] = [
  'github.com',
  '*.githubusercontent.com',
  'api.github.com',
  'api.anthropic.com',
  'claude.ai',
  'console.anthropic.com',
  'statsig.anthropic.com',
  'api.openai.com',
  'chatgpt.com',
  'auth.openai.com',
  'generativelanguage.googleapis.com',
  'oauth2.googleapis.com',
  'cloudcode-pa.googleapis.com',
  'registry.npmjs.org',
  'crates.io',
  'static.crates.io',
  'index.crates.io',
  'pypi.org',
  'files.pythonhosted.org',
];

/** The allowlist with the Worker's own host (from `CLOUD_PUBLIC_URL`). */
export function egressHosts(publicUrl: string | undefined): string[] {
  const hosts = [...EGRESS_HOSTS];
  if (publicUrl) {
    try {
      const host = new URL(publicUrl).hostname;
      if (host && !hosts.includes(host)) hosts.unshift(host);
    } catch {
      // A malformed CLOUD_PUBLIC_URL: launch refuses it (cloud.config).
    }
  }
  return hosts;
}

/** `CLOUD_PUBLIC_URL` as an origin, or null when unset or malformed. */
export function publicOrigin(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    return u.origin;
  } catch {
    return null;
  }
}
