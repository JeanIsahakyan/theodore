// The vault as the container launcher sees it: createVault(env) over the
// Durable Object namespace, envFor's mapping, connected, github, purge, and
// what a row that no longer opens does.
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { CloudError } from '../src/errors';
import { createVault, VaultStore } from '../src/vault';
import { ALICE, BOB, FakeVaultNamespace, KEK, TOKENS } from './vault-harness';

const sqlOf = (db: DatabaseSync) => ({
  exec: (q: string, ...b: (string | number | null)[]) =>
    db.prepare(q).all(...b) as Record<string, unknown>[],
});

function store(kek: string | undefined = KEK) {
  const db = new DatabaseSync(':memory:');
  const warned: string[] = [];
  let now = 1_000;
  const s = new VaultStore(
    sqlOf(db),
    kek,
    () => now++,
    (agent) => warned.push(agent),
  );
  return { db, s, warned };
}

describe('VaultStore', () => {
  it('maps every connected token to its env vars', async () => {
    const { s } = store();
    await s.put(ALICE, 'claude', 'api_key', TOKENS.claudeApi);
    await s.put(ALICE, 'codex', 'api_key', TOKENS.codex);
    await s.put(ALICE, 'gemini', 'api_key', TOKENS.gemini);
    expect(await s.envFor(ALICE)).toEqual({
      ANTHROPIC_API_KEY: TOKENS.claudeApi,
      CODEX_API_KEY: TOKENS.codex,
      OPENAI_API_KEY: TOKENS.codex,
      GEMINI_API_KEY: TOKENS.gemini,
    });
    expect(await s.connected(ALICE)).toEqual(['claude', 'codex', 'gemini']);
  });

  it('claude’s oauth_token is CLAUDE_CODE_OAUTH_TOKEN, and replaces the api_key', async () => {
    const { s } = store();
    await s.put(ALICE, 'claude', 'api_key', TOKENS.claudeApi);
    expect(await s.envFor(ALICE)).toEqual({
      ANTHROPIC_API_KEY: TOKENS.claudeApi,
    });
    await s.put(ALICE, 'claude', 'oauth_token', TOKENS.claudeOat);
    expect(await s.envFor(ALICE)).toEqual({
      CLAUDE_CODE_OAUTH_TOKEN: TOKENS.claudeOat,
    });
  });

  it('is empty with nothing connected, and after remove', async () => {
    const { s } = store();
    expect(await s.envFor(ALICE)).toEqual({});
    expect(await s.connected(ALICE)).toEqual([]);
    await s.put(ALICE, 'codex', 'api_key', TOKENS.codex);
    await s.remove(ALICE, 'codex');
    await s.remove(ALICE, 'codex');
    expect(await s.envFor(ALICE)).toEqual({});
  });

  it('lists agent, kind and the write time, in agent order', async () => {
    const { s } = store();
    await s.put(ALICE, 'gemini', 'api_key', TOKENS.gemini);
    await s.put(ALICE, 'claude', 'oauth_token', TOKENS.claudeOat);
    expect(await s.list(ALICE)).toEqual([
      { agent: 'claude', kind: 'oauth_token', updated_ms: 1001 },
      { agent: 'gemini', kind: 'api_key', updated_ms: 1000 },
    ]);
  });

  it('stores no plaintext in any column, and one row per agent', async () => {
    const { s, db } = store();
    await s.put(ALICE, 'claude', 'api_key', TOKENS.claudeApi);
    await s.put(ALICE, 'claude', 'api_key', TOKENS.claudeApi);
    await s.put(ALICE, 'codex', 'api_key', TOKENS.codex);
    const rows = db.prepare('SELECT * FROM secrets ORDER BY agent').all();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ agent: 'claude', kek_v: 1 });
    const dump = JSON.stringify(rows);
    for (const t of Object.values(TOKENS)) {
      expect(dump).not.toContain(t);
      expect(dump).not.toContain(btoa(t));
    }
  });

  it('skips a row that does not open, naming only its agent', async () => {
    const { s, db, warned } = store();
    await s.put(ALICE, 'claude', 'api_key', TOKENS.claudeApi);
    await s.put(ALICE, 'codex', 'api_key', TOKENS.codex);
    // Tampered: a row moved into another agent's slot.
    db.prepare(
      "UPDATE secrets SET agent = 'gemini' WHERE agent = 'claude'",
    ).all();
    expect(await s.envFor(ALICE)).toEqual({
      CODEX_API_KEY: TOKENS.codex,
      OPENAI_API_KEY: TOKENS.codex,
    });
    expect(warned).toEqual(['gemini']);
    expect(await s.connected(ALICE)).toEqual(['codex']);
    // Another KEK reads nothing.
    const other = new VaultStore(sqlOf(db), 'z'.repeat(48));
    expect(await other.envFor(ALICE)).toEqual({});
  });

  it('opens nothing for another user', async () => {
    const { s } = store();
    await s.put(ALICE, 'codex', 'api_key', TOKENS.codex);
    expect(await s.envFor(BOB)).toEqual({});
  });

  it('keeps one github identity, replaced by the next, and purges both tables', async () => {
    const { s, db } = store();
    expect(await s.github(ALICE)).toBeNull();
    await s.setGithub(ALICE, { id: 1, login: 'a' });
    await s.setGithub(ALICE, { id: 2, login: 'b' });
    expect(await s.github(ALICE)).toEqual({ id: 2, login: 'b' });
    expect(db.prepare('SELECT * FROM github').all()).toHaveLength(1);
    await s.put(ALICE, 'codex', 'api_key', TOKENS.codex);
    await s.purge(ALICE);
    await s.purge(ALICE);
    expect(db.prepare('SELECT * FROM secrets').all()).toEqual([]);
    expect(db.prepare('SELECT * FROM github').all()).toEqual([]);
    await s.clearGithub(ALICE);
    await expect(s.setGithub(ALICE, { id: 1.5, login: 'x' })).rejects.toThrow(
      CloudError,
    );
  });

  it('throws cloud.config for everything but a purge without a KEK', async () => {
    const { s } = store('x'.repeat(31));
    const code = async (p: Promise<unknown>) =>
      ((await p.catch((e: unknown) => e)) as CloudError).code;
    expect(await code(s.list(ALICE))).toBe('cloud.config');
    expect(await code(s.put(ALICE, 'codex', 'api_key', TOKENS.codex))).toBe(
      'cloud.config',
    );
    expect(await code(s.remove(ALICE, 'codex'))).toBe('cloud.config');
    expect(await code(s.envFor(ALICE))).toBe('cloud.config');
    expect(await code(s.connected(ALICE))).toBe('cloud.config');
    expect(await code(s.github(ALICE))).toBe('cloud.config');
    await expect(s.purge(ALICE)).resolves.toBeUndefined();
  });
});

describe('createVault(env): CloudVault', () => {
  it('reaches each user’s own UserVault by name', async () => {
    const ns = new FakeVaultNamespace({ CLOUD_SECRETS_KEK: KEK });
    const vault = createVault({
      CLOUD_SECRETS_KEK: KEK,
      USER_VAULT: ns.asNamespace(),
    });
    // Seed through a second handle: the DO is the shared state.
    const seed = createVault({
      CLOUD_SECRETS_KEK: KEK,
      USER_VAULT: ns.asNamespace(),
    }) as unknown as import('../src/vault').VaultBackend;
    await seed.put(ALICE, 'codex', 'api_key', TOKENS.codex);
    await seed.put(BOB, 'gemini', 'api_key', TOKENS.gemini);
    await seed.setGithub(ALICE, { id: 9, login: 'octo' });

    expect(await vault.connected(ALICE)).toEqual(['codex']);
    expect(await vault.envFor(ALICE)).toEqual({
      CODEX_API_KEY: TOKENS.codex,
      OPENAI_API_KEY: TOKENS.codex,
    });
    expect(await vault.envFor(BOB)).toEqual({ GEMINI_API_KEY: TOKENS.gemini });
    expect(await vault.github(ALICE)).toEqual({ id: 9, login: 'octo' });
    expect(await vault.github(BOB)).toBeNull();
    expect([...ns.dbs.keys()].sort()).toEqual([ALICE, BOB]);

    await vault.purge(ALICE);
    await vault.purge(ALICE);
    expect(await vault.connected(ALICE)).toEqual([]);
    expect(await vault.github(ALICE)).toBeNull();
    expect(await vault.envFor(BOB)).toEqual({ GEMINI_API_KEY: TOKENS.gemini });
  });

  it('is inert without USER_VAULT', async () => {
    const vault = createVault({ CLOUD_SECRETS_KEK: KEK });
    expect(await vault.connected(ALICE)).toEqual([]);
    expect(await vault.envFor(ALICE)).toEqual({});
    expect(await vault.github(ALICE)).toBeNull();
    await expect(vault.purge(ALICE)).resolves.toBeUndefined();
  });

  it('carries the DO’s cloud.config to the caller, and still purges, without a KEK', async () => {
    const ns = new FakeVaultNamespace({ CLOUD_SECRETS_KEK: undefined });
    const vault = createVault({ USER_VAULT: ns.asNamespace() });
    const e = await vault.envFor(ALICE).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(CloudError);
    expect((e as CloudError).code).toBe('cloud.config');
    await expect(vault.purge(ALICE)).resolves.toBeUndefined();
  });

  it('the DO shell answers only POST /vault/<op> with a user', async () => {
    const ns = new FakeVaultNamespace({ CLOUD_SECRETS_KEK: KEK });
    const stub = ns.get(ns.idFromName(ALICE));
    const post = (path: string, body: unknown, method = 'POST') =>
      stub.fetch(
        new Request(`https://vault.internal${path}`, {
          method,
          body: method === 'GET' ? undefined : JSON.stringify(body),
        }),
      );
    expect((await post('/vault/list', {}, 'POST')).status).toBe(400);
    expect((await post('/vault/list', { user: ALICE }, 'GET')).status).toBe(
      404,
    );
    expect((await post('/vault/nope', { user: ALICE })).status).toBe(404);
    expect((await post('/other', { user: ALICE })).status).toBe(404);
    expect(
      (await post('/vault/put', { user: ALICE, agent: 'x', kind: 'api_key' }))
        .status,
    ).toBe(400);
    expect((await post('/vault/list', { user: ALICE })).status).toBe(200);
  });
});
