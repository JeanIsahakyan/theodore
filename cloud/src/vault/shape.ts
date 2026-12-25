/**
 * What the vault accepts as a token, per agent. Only the shape is checked
 * (a prefix, a charset, a size): the cloud never calls the provider with it.
 */
import type { CloudAgent } from '../cloud/contract';
import { CloudError } from '../errors';

export type { CloudAgent };
export const AGENTS: readonly CloudAgent[] = ['claude', 'codex', 'gemini'];

export type SecretKind = 'api_key' | 'oauth_token';

/** A value is at most this many bytes. */
export const MAX_VALUE_BYTES = 4096;

interface Shape {
  /** A value of this kind matches. */
  test: (value: string) => boolean;
}

/**
 * Gemini: Google API keys are `AIza` + 35 of `[A-Za-z0-9_-]` (39 chars),
 * but Google has issued other shapes and has no published spec, so any 20 to
 * 200 chars of `[A-Za-z0-9_-]` pass.
 */
const SHAPES: Record<CloudAgent, Partial<Record<SecretKind, Shape>>> = {
  claude: {
    api_key: { test: (v) => v.startsWith('sk-ant-api') },
    oauth_token: { test: (v) => v.startsWith('sk-ant-oat') },
  },
  codex: { api_key: { test: (v) => v.startsWith('sk-') } },
  gemini: { api_key: { test: (v) => /^[A-Za-z0-9_-]{20,200}$/.test(v) } },
};

export function isAgent(v: unknown): v is CloudAgent {
  return typeof v === 'string' && (AGENTS as readonly string[]).includes(v);
}

const bad = (message: string) =>
  new CloudError(400, 'cloud.bad_request', message);

/** Throws `cloud.bad_request` (static words, never the value) unless it fits. */
export function checkSecret(
  agent: CloudAgent,
  kind: unknown,
  value: unknown,
): asserts kind is SecretKind {
  if (typeof kind !== 'string') throw bad('kind is required');
  const shape = (SHAPES[agent] as Record<string, Shape | undefined>)[kind];
  if (!shape) throw bad(`${agent} has no ${kind.slice(0, 32)} kind`);
  if (typeof value !== 'string' || value === '') throw bad('value is required');
  if (new TextEncoder().encode(value).byteLength > MAX_VALUE_BYTES) {
    throw bad('value is too long');
  }
  // Printable ASCII only: it ends up in an environment variable.
  if (!/^[\x21-\x7e]+$/.test(value)) {
    throw bad('value has whitespace or unusual characters');
  }
  if (!shape.test(value)) throw bad(`value is not a ${agent} ${kind}`);
}
