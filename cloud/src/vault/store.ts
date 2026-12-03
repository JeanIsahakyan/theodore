/**
 * One user's vault, over a `Sql` (the Durable Object's storage in the
 * Worker, node:sqlite in the tests). The `UserVault` DO is a thin shell
 * around this class; the crypto is in `crypto.ts`.
 *
 * ```text
 * secrets  agent ─ kind, value_ct, iv1, dek_ct, iv2, kek_v, updated_ms
 *          (one row per agent: a put replaces; every blob base64)
 * github   id ─ login, updated_ms (one row at most: the proven identity,
 *          never the token it was proved with)
 * ```
 *
 * A DO holds exactly one user's rows, so none carries a user column; the
 * user id is part of every ciphertext's AAD instead (a row copied into
 * another user's vault doesn't open).
 */
import type { CloudAgent, CloudVault } from '../cloud/contract';
import { CloudError } from '../errors';
import type { Sql } from '../fleet/store';
import { kekBytes, openValue, sealValue, type SealedValue } from './crypto';
import { AGENTS, checkSecret, type SecretKind } from './shape';

export const VAULT_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS secrets (
    agent TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    value_ct TEXT NOT NULL,
    iv1 TEXT NOT NULL,
    dek_ct TEXT NOT NULL,
    iv2 TEXT NOT NULL,
    kek_v INTEGER NOT NULL,
    updated_ms INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS github (
    id INTEGER PRIMARY KEY,
    login TEXT NOT NULL,
    updated_ms INTEGER NOT NULL)`,
];

/** What a list says of a connected agent: never the value. */
export interface ConnectedAgent {
  agent: CloudAgent;
  kind: SecretKind;
  updated_ms: number;
}

export interface GithubIdentity {
  id: number;
  login: string;
}

/** The vault as the routes, the purge and the container launcher use it. */
export interface VaultBackend extends CloudVault {
  list(user: string): Promise<ConnectedAgent[]>;
  put(
    user: string,
    agent: CloudAgent,
    kind: SecretKind,
    value: string,
  ): Promise<void>;
  remove(user: string, agent: CloudAgent): Promise<void>;
  setGithub(user: string, who: GithubIdentity): Promise<void>;
  clearGithub(user: string): Promise<void>;
}

/** The env var(s) each kind of token becomes in the container. */
export const ENV_VARS: Record<
  CloudAgent,
  Partial<Record<SecretKind, readonly string[]>>
> = {
  claude: {
    api_key: ['ANTHROPIC_API_KEY'],
    oauth_token: ['CLAUDE_CODE_OAUTH_TOKEN'],
  },
  codex: { api_key: ['CODEX_API_KEY', 'OPENAI_API_KEY'] },
  gemini: { api_key: ['GEMINI_API_KEY'] },
};

interface SecretRow extends SealedValue {
  agent: string;
  kind: string;
  updated_ms: number;
}

const isAgentName = (v: string): v is CloudAgent =>
  (AGENTS as readonly string[]).includes(v);

export class VaultStore implements VaultBackend {
  /**
   * `kek` is `CLOUD_SECRETS_KEK`; `warn` hears of a row that no longer opens
   * (its agent only: never a value).
   */
  constructor(
    private readonly sql: Sql,
    private readonly kek: string | undefined,
    private readonly now: () => number = () => Date.now(),
    private readonly warn: (agent: string) => void = () => {},
  ) {
    for (const q of VAULT_SCHEMA) sql.exec(q);
  }

  /** Every operation but `purge` needs the KEK: `cloud.config` without. */
  private secret(): string {
    kekBytes(this.kek);
    return this.kek!;
  }

  private rows(): SecretRow[] {
    return this.sql.exec(
      'SELECT agent, kind, value_ct, iv1, dek_ct, iv2, kek_v, updated_ms FROM secrets ORDER BY agent',
    ) as unknown as SecretRow[];
  }

  async list(_user: string): Promise<ConnectedAgent[]> {
    this.secret();
    return this.rows()
      .filter((r) => isAgentName(r.agent))
      .map((r) => ({
        agent: r.agent as CloudAgent,
        kind: r.kind as SecretKind,
        updated_ms: r.updated_ms,
      }));
  }

  async put(
    user: string,
    agent: CloudAgent,
    kind: SecretKind,
    value: string,
  ): Promise<void> {
    checkSecret(agent, kind, value);
    const sealed = await sealValue(this.secret(), user, agent, kind, value);
    this.sql.exec(
      `INSERT OR REPLACE INTO secrets
         (agent, kind, value_ct, iv1, dek_ct, iv2, kek_v, updated_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      agent,
      kind,
      sealed.value_ct,
      sealed.iv1,
      sealed.dek_ct,
      sealed.iv2,
      sealed.kek_v,
      this.now(),
    );
  }

  async remove(_user: string, agent: CloudAgent): Promise<void> {
    this.secret();
    this.sql.exec('DELETE FROM secrets WHERE agent = ?', agent);
  }

  /** Each stored token, decrypted; a row that doesn't open is skipped. */
  private async opened(
    user: string,
  ): Promise<{ agent: CloudAgent; kind: SecretKind; value: string }[]> {
    const secret = this.secret();
    const out = [];
    for (const r of this.rows()) {
      if (!isAgentName(r.agent)) continue;
      try {
        const value = await openValue(secret, user, r.agent, r.kind, r);
        out.push({ agent: r.agent, kind: r.kind as SecretKind, value });
      } catch {
        this.warn(r.agent);
      }
    }
    return out;
  }

  async connected(user: string): Promise<CloudAgent[]> {
    return [...new Set((await this.opened(user)).map((o) => o.agent))];
  }

  async envFor(user: string): Promise<Record<string, string>> {
    const env: Record<string, string> = {};
    for (const o of await this.opened(user)) {
      for (const name of ENV_VARS[o.agent][o.kind] ?? []) env[name] = o.value;
    }
    return env;
  }

  async github(_user: string): Promise<GithubIdentity | null> {
    this.secret();
    const r = this.sql.exec('SELECT id, login FROM github LIMIT 1')[0] as
      { id: number; login: string } | undefined;
    return r ? { id: r.id, login: r.login } : null;
  }

  async setGithub(_user: string, who: GithubIdentity): Promise<void> {
    this.secret();
    if (!Number.isSafeInteger(who.id) || who.login === '') {
      throw new CloudError(400, 'cloud.bad_request', 'bad GitHub identity');
    }
    this.sql.exec('DELETE FROM github');
    this.sql.exec(
      'INSERT INTO github (id, login, updated_ms) VALUES (?, ?, ?)',
      who.id,
      who.login,
      this.now(),
    );
  }

  async clearGithub(_user: string): Promise<void> {
    this.secret();
    this.sql.exec('DELETE FROM github');
  }

  /** Everything of the user's: no KEK needed, idempotent. */
  async purge(_user: string): Promise<void> {
    this.sql.exec('DELETE FROM secrets');
    this.sql.exec('DELETE FROM github');
  }
}
