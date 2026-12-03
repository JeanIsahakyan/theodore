/**
 * Settings → Cloud's client for the cloud's vault (docs/cloud-spaces.md
 * "Agent tokens: the vault"), with the active account's access token.
 *
 * ```text
 * list   GET    /v1/cloud/secrets          ─▶ {agents: [{agent, kind, updated_ms}]}
 * put    PUT    /v1/cloud/secrets/{agent}  {kind, value} ─▶ 204
 * remove DELETE /v1/cloud/secrets/{agent}  ─▶ 204
 * error  {error: {code, message}}  cloud.bad_request | cloud.unauthorized | cloud.config
 * ```
 *
 * A value goes in one request body and nowhere else: never in an error,
 * a log or a return value.
 */
import type { SecretAgent, SecretKind, StoredSecret } from '../ui/cloud';

export type CloudFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string },
) => Promise<{ status: number; text(): Promise<string> }>;

export interface CloudSecretsDeps {
  /** The Theodore cloud, without a trailing `/`; empty: none. */
  cloudUrl: string;
  /** The active account's token, refreshed when due; `null`: signed out. */
  accessToken(): Promise<string | null>;
  fetch: CloudFetch;
}

/** A vault call that failed: `code` is the cloud's (`cloud.bad_request`)
 *  or ours (`cloud.network`, `cloud.signed_out`). */
export class CloudSecretsError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'CloudSecretsError';
  }
}

export interface CloudSecretsClient {
  list(): Promise<StoredSecret[]>;
  put(agent: SecretAgent, kind: SecretKind, value: string): Promise<void>;
  remove(agent: SecretAgent): Promise<void>;
}

const AGENTS: readonly string[] = ['claude', 'codex', 'gemini'];

/** What to tell the person, by code: the cloud's own words aren't shown. */
export function secretsErrorText(e: unknown): string {
  const code = e instanceof CloudSecretsError ? e.code : null;
  switch (code) {
    case 'cloud.bad_request':
      return 'The cloud didn’t accept that key or token. Check it and paste it again.';
    case 'cloud.unauthorized':
    case 'cloud.signed_out':
      return 'Your sign-in ran out. Sign in again, then retry.';
    case 'cloud.config':
      return 'Cloud spaces aren’t set up on this Theodore cloud yet.';
    case 'cloud.network':
      return 'Couldn’t reach Theodore’s cloud. Check the connection and try again.';
    default:
      return 'Something went wrong. Try again.';
  }
}

export function createCloudSecrets(deps: CloudSecretsDeps): CloudSecretsClient {
  const call = async (
    method: 'GET' | 'PUT' | 'DELETE',
    path: string,
    body?: unknown,
  ): Promise<string> => {
    const base = deps.cloudUrl.replace(/\/+$/, '');
    if (!base) throw new CloudSecretsError('cloud.config', 'no cloud');
    const token = await deps.accessToken();
    if (!token) throw new CloudSecretsError('cloud.signed_out', 'signed out');
    const headers: Record<string, string> = {
      accept: 'application/json',
      authorization: `Bearer ${token}`,
    };
    if (body !== undefined) headers['content-type'] = 'application/json';
    let status: number;
    let text: string;
    try {
      const res = await deps.fetch(`${base}/${path}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      status = res.status;
      text = await res.text();
    } catch {
      throw new CloudSecretsError('cloud.network', `${method} ${path} failed`);
    }
    if (status >= 200 && status < 300) return text;
    let code = 'cloud.network';
    try {
      const v = JSON.parse(text) as { error?: { code?: unknown } };
      if (typeof v?.error?.code === 'string') code = v.error.code.slice(0, 64);
    } catch {
      // not the cloud's JSON: something in between
    }
    throw new CloudSecretsError(code, `${method} ${path} failed (${status})`);
  };
  const agentPath = (agent: string) => {
    if (!AGENTS.includes(agent)) {
      throw new CloudSecretsError('cloud.bad_request', 'unknown agent');
    }
    return `v1/cloud/secrets/${agent}`;
  };
  return {
    async list() {
      const text = await call('GET', 'v1/cloud/secrets');
      let v: unknown;
      try {
        v = JSON.parse(text);
      } catch {
        v = null;
      }
      const agents =
        v &&
        typeof v === 'object' &&
        Array.isArray((v as { agents?: unknown }).agents)
          ? (v as { agents: unknown[] }).agents
          : [];
      return agents.flatMap((a) => {
        if (!a || typeof a !== 'object') return [];
        const x = a as Record<string, unknown>;
        if (typeof x.agent !== 'string' || !AGENTS.includes(x.agent)) return [];
        return [
          {
            agent: x.agent,
            kind: typeof x.kind === 'string' ? x.kind : 'api_key',
            updatedMs: typeof x.updated_ms === 'number' ? x.updated_ms : 0,
          },
        ];
      });
    },
    async put(agent, kind, value) {
      const path = agentPath(agent);
      const v = value.trim();
      if (!v) throw new CloudSecretsError('cloud.bad_request', 'empty value');
      if (kind === 'oauth_token' && agent !== 'claude') {
        throw new CloudSecretsError('cloud.bad_request', 'wrong kind');
      }
      await call('PUT', path, { kind, value: v });
    },
    async remove(agent) {
      await call('DELETE', agentPath(agent));
    },
  };
}
