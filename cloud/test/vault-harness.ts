// The vault without the Workers runtime: each user's `UserVault` over its
// own node:sqlite database behind a fake DO namespace (the same fetch path
// the Worker uses), a fake verify, a log that keeps every record, and a fake
// GitHub.
import { DatabaseSync } from 'node:sqlite';
import { verifyAccessToken } from '../src/auth';
import { handle, type Deps } from '../src/index';
import type { Logger } from '../src/telemetry/log';
import { Logger as LoggerClass, type LogRecord } from '../src/telemetry/log';
import { UserVault, remoteVault, type VaultBackend } from '../src/vault';
import { FakeWorkos } from './fake-workos';
import { API, CLIENT, signer } from './keys';
import { doState } from './workers-fakes';

export const ORIGIN = 'https://cloud.test';
export const WEB = 'https://web.test';
export const ALICE = 'user_alice';
export const BOB = 'user_bob';

/** 48 chars: a valid CLOUD_SECRETS_KEK. */
export const KEK = 'k'.repeat(16) + 'e'.repeat(16) + 'K'.repeat(16);

/** Tokens in the shapes the vault accepts. Distinctive, so scans find them. */
export const TOKENS = {
  claudeApi: 'sk-ant-api03-PLAINTEXT-claude-api-key-0001',
  claudeOat: 'sk-ant-oat01-PLAINTEXT-claude-oauth-0002',
  codex: 'sk-proj-PLAINTEXT-codex-api-key-0003',
  gemini: 'AIzaSyPLAINTEXT-gemini-api-key-0004-xyz',
  github: 'ghp_PLAINTEXTgithubtoken0005abcdefghij',
};

/** `UserVault` per user over its own database: a DO namespace's behaviour. */
export class FakeVaultNamespace {
  dbs = new Map<string, DatabaseSync>();
  vaults = new Map<string, UserVault>();
  /** Every request a stub was handed (to scan for leaks). */
  seen: string[] = [];
  constructor(private readonly env: { CLOUD_SECRETS_KEK?: string }) {}

  idFromName(name: string) {
    return name as unknown as DurableObjectId;
  }

  get(id: DurableObjectId) {
    const name = id as unknown as string;
    let vault = this.vaults.get(name);
    if (!vault) {
      const db = new DatabaseSync(':memory:');
      this.dbs.set(name, db);
      vault = new UserVault(doState(db), this.env);
      this.vaults.set(name, vault);
    }
    const v = vault;
    return {
      fetch: async (req: Request) => {
        this.seen.push(await req.clone().text());
        return v.fetch(req);
      },
    } as unknown as DurableObjectStub;
  }

  /** Every cell of every table of one user's database, as text. */
  stored(user: string): string[] {
    const db = this.dbs.get(user);
    if (!db) return [];
    const out: string[] = [];
    for (const { name } of db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as { name: string }[]) {
      for (const row of db.prepare(`SELECT * FROM ${name}`).all()) {
        for (const [col, v] of Object.entries(row as Record<string, unknown>)) {
          out.push(`${name}.${col}=${String(v)}`);
        }
      }
    }
    return out;
  }

  asNamespace() {
    return this as unknown as DurableObjectNamespace;
  }
}

export interface FakeGithub {
  fetch: typeof fetch;
  /** Each call's URL and Authorization header. */
  calls: { url: string; authorization: string | null }[];
  /** What `GET /user` answers: a status, and the JSON for a 200. */
  answer: { status: number; body?: unknown };
}

export function fakeGithub(): FakeGithub {
  const gh: FakeGithub = {
    calls: [],
    answer: { status: 200, body: { id: 4242, login: 'octo-alice' } },
    fetch: async (input, init) => {
      const headers = new Headers(init?.headers);
      gh.calls.push({
        url: String(input),
        authorization: headers.get('authorization'),
      });
      return new Response(JSON.stringify(gh.answer.body ?? {}), {
        status: gh.answer.status,
      });
    },
  };
  return gh;
}

/** A logger that keeps every record (what Workers Logs would get). */
export function capturedLog(): { log: Logger; records: LogRecord[] } {
  const records: LogRecord[] = [];
  const log = new LoggerClass({
    local: (r) => records.push(r),
    remote: () => {},
  });
  return { log, records };
}

export async function vaultHarness(
  o: {
    kek?: string | undefined;
    vault?: boolean;
    limit?: boolean;
  } = {},
) {
  const { keys, sign } = await signer();
  const env = { CLOUD_SECRETS_KEK: 'kek' in o ? o.kek : KEK };
  const ns = new FakeVaultNamespace(env);
  const github = fakeGithub();
  const workos = new FakeWorkos();
  const { log, records } = capturedLog();
  const vault: VaultBackend = remoteVault(ns.asNamespace());
  const deps: Deps = {
    workos,
    clientId: CLIENT,
    apiBase: API,
    verify: (t) =>
      verifyAccessToken(t, { apiBase: API, clientId: CLIENT, keys }),
    vault: o.vault === false ? undefined : vault,
    fetch: github.fetch,
    limit: o.limit === false ? async () => false : undefined,
  };
  const call = async (
    method: string,
    path: string,
    o: { user?: string | null; body?: unknown; headers?: HeadersInit } = {},
  ): Promise<Response> => {
    const user = o.user === undefined ? ALICE : o.user;
    const headers = new Headers(o.headers);
    if (user !== null) {
      headers.set('authorization', `Bearer ${await sign({ sub: user })}`);
    }
    return handle(
      new Request(`${ORIGIN}${path}`, {
        method,
        headers,
        body: o.body === undefined ? undefined : JSON.stringify(o.body),
      }),
      () => deps,
      [WEB],
      log,
    );
  };
  return { ns, vault, deps, github, workos, records, log, call, sign };
}

export const errorCode = async (r: Response) =>
  ((await r.json()) as { error: { code: string } }).error.code;
