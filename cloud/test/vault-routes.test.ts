// The vault's routes through the Worker's `handle`: shapes, replace, delete,
// auth, rate limit, config, CORS, and that no plaintext ever reaches a log,
// a response or a stored column.
import { describe, expect, it } from 'vitest';
import {
  ALICE,
  BOB,
  errorCode,
  KEK,
  TOKENS,
  vaultHarness,
  WEB,
} from './vault-harness';

const secrets = '/v1/cloud/secrets';

describe('GET /v1/cloud/secrets', () => {
  it('lists what is connected, never a value', async () => {
    const h = await vaultHarness();
    const empty = await h.call('GET', secrets);
    expect(empty.status).toBe(200);
    expect(await empty.json()).toEqual({ agents: [] });

    await h.call('PUT', `${secrets}/codex`, {
      body: { kind: 'api_key', value: TOKENS.codex },
    });
    await h.call('PUT', `${secrets}/claude`, {
      body: { kind: 'oauth_token', value: TOKENS.claudeOat },
    });
    const r = await h.call('GET', secrets);
    expect(r.headers.get('cache-control')).toBe('no-store');
    const body = (await r.json()) as {
      agents: { agent: string; kind: string; updated_ms: number }[];
    };
    expect(body.agents.map((a) => [a.agent, a.kind])).toEqual([
      ['claude', 'oauth_token'],
      ['codex', 'api_key'],
    ]);
    for (const a of body.agents) {
      expect(Object.keys(a).sort()).toEqual(['agent', 'kind', 'updated_ms']);
      expect(a.updated_ms).toBeGreaterThan(0);
    }
    expect(JSON.stringify(body)).not.toMatch(/PLAINTEXT|sk-/);
  });

  it('is per user', async () => {
    const h = await vaultHarness();
    await h.call('PUT', `${secrets}/codex`, {
      body: { kind: 'api_key', value: TOKENS.codex },
    });
    const bob = await h.call('GET', secrets, { user: BOB });
    expect(await bob.json()).toEqual({ agents: [] });
  });
});

describe('PUT /v1/cloud/secrets/{agent}', () => {
  const put = (
    h: Awaited<ReturnType<typeof vaultHarness>>,
    agent: string,
    body: unknown,
  ) => h.call('PUT', `${secrets}/${agent}`, { body });

  it('stores each agent’s kinds with 204 and no body', async () => {
    const h = await vaultHarness();
    for (const [agent, kind, value] of [
      ['claude', 'api_key', TOKENS.claudeApi],
      ['claude', 'oauth_token', TOKENS.claudeOat],
      ['codex', 'api_key', TOKENS.codex],
      ['gemini', 'api_key', TOKENS.gemini],
    ] as const) {
      const r = await put(h, agent, { kind, value });
      expect([agent, kind, r.status]).toEqual([agent, kind, 204]);
      expect(await r.text()).toBe('');
    }
  });

  it('replaces: one record per agent', async () => {
    const h = await vaultHarness();
    await put(h, 'claude', { kind: 'api_key', value: TOKENS.claudeApi });
    await put(h, 'claude', { kind: 'oauth_token', value: TOKENS.claudeOat });
    const body = (await (await h.call('GET', secrets)).json()) as {
      agents: { agent: string; kind: string }[];
    };
    expect(body.agents).toMatchObject([
      { agent: 'claude', kind: 'oauth_token' },
    ]);
    expect(await h.vault.envFor(ALICE)).toEqual({
      CLAUDE_CODE_OAUTH_TOKEN: TOKENS.claudeOat,
    });
  });

  it('refuses a bad agent, kind or shape with cloud.bad_request', async () => {
    const h = await vaultHarness();
    const bad = async (agent: string, body: unknown) => {
      const r = await put(h, agent, body);
      expect([agent, JSON.stringify(body).length > 0, r.status]).toEqual([
        agent,
        true,
        400,
      ]);
      expect(await errorCode(r)).toBe('cloud.bad_request');
    };
    await bad('cursor', { kind: 'api_key', value: TOKENS.codex });
    await bad('Claude', { kind: 'api_key', value: TOKENS.claudeApi });
    await bad('claude', { kind: 'nope', value: TOKENS.claudeApi });
    await bad('codex', { kind: 'oauth_token', value: TOKENS.codex });
    await bad('gemini', { kind: 'oauth_token', value: TOKENS.gemini });
    await bad('claude', { value: TOKENS.claudeApi });
    await bad('claude', { kind: 'api_key' });
    await bad('claude', { kind: 'api_key', value: 42 });
    await bad('claude', { kind: 'api_key', value: '' });
    // prefixes: an OAuth token under api_key and the reverse, a codex key
    // for claude, a short gemini key
    await bad('claude', { kind: 'api_key', value: TOKENS.claudeOat });
    await bad('claude', { kind: 'oauth_token', value: TOKENS.claudeApi });
    await bad('claude', { kind: 'api_key', value: TOKENS.codex });
    await bad('codex', { kind: 'api_key', value: 'pk-not-openai' });
    await bad('gemini', { kind: 'api_key', value: 'AIza-short' });
    await bad('gemini', { kind: 'api_key', value: `${TOKENS.gemini}.x` });
    // whitespace, control characters, non-ASCII
    for (const v of [
      `${TOKENS.codex} `,
      ` ${TOKENS.codex}`,
      `${TOKENS.codex}\n`,
      `sk-with space`,
      `sk-tab\tbed`,
      `sk-nul\u0000`,
      `sk-ünï`,
    ]) {
      await bad('codex', { kind: 'api_key', value: v });
    }
    await bad('codex', { kind: 'api_key', value: `sk-${'a'.repeat(4094)}` });
    expect(await (await h.call('GET', secrets)).json()).toEqual({
      agents: [],
    });
  });

  it('accepts a value of exactly 4 KiB', async () => {
    const h = await vaultHarness();
    const r = await put(h, 'codex', {
      kind: 'api_key',
      value: `sk-${'a'.repeat(4093)}`,
    });
    expect(r.status).toBe(204);
    expect((await h.vault.envFor(ALICE)).CODEX_API_KEY).toHaveLength(4096);
  });

  it('answers bad bodies and unknown paths in the usual shape', async () => {
    const h = await vaultHarness();
    const notJson = await h.call('PUT', `${secrets}/claude`, {
      headers: { 'content-type': 'text/plain' },
    });
    expect(notJson.status).toBe(400);
    expect(await errorCode(notJson)).toBe('cloud.bad_request');
    const huge = await put(h, 'claude', {
      kind: 'api_key',
      value: 'x'.repeat(20_000),
    });
    expect(huge.status).toBe(413);
    expect(await errorCode(huge)).toBe('cloud.too_large');
    for (const path of [`${secrets}/`, `${secrets}/claude/x`]) {
      const r = await h.call('PUT', path, {
        body: { kind: 'api_key', value: TOKENS.codex },
      });
      expect([path, r.status]).toEqual([path, 404]);
      expect(await errorCode(r)).toBe('cloud.not_found');
    }
  });

  it('refuses the wrong method with cloud.method', async () => {
    const h = await vaultHarness();
    for (const [m, path] of [
      ['POST', secrets],
      ['DELETE', secrets],
      ['GET', `${secrets}/claude`],
      ['POST', `${secrets}/claude`],
      ['GET', '/v1/cloud/github'],
      ['PUT', '/v1/cloud/github'],
    ] as const) {
      const r = await h.call(m, path);
      expect([m, path, r.status]).toEqual([m, path, 405]);
      expect(await errorCode(r)).toBe('cloud.method');
    }
  });
});

describe('DELETE /v1/cloud/secrets/{agent}', () => {
  it('forgets the token; a second delete, and none stored, are 204', async () => {
    const h = await vaultHarness();
    await h.call('PUT', `${secrets}/codex`, {
      body: { kind: 'api_key', value: TOKENS.codex },
    });
    await h.call('PUT', `${secrets}/gemini`, {
      body: { kind: 'api_key', value: TOKENS.gemini },
    });
    const first = await h.call('DELETE', `${secrets}/codex`);
    expect(first.status).toBe(204);
    expect(await first.text()).toBe('');
    expect((await h.call('DELETE', `${secrets}/codex`)).status).toBe(204);
    expect((await h.call('DELETE', `${secrets}/claude`)).status).toBe(204);
    const body = (await (await h.call('GET', secrets)).json()) as {
      agents: { agent: string }[];
    };
    expect(body.agents.map((a) => a.agent)).toEqual(['gemini']);
    expect(h.ns.stored(ALICE).join('\n')).not.toContain('codex.api_key');
  });

  it('refuses an unknown agent, keeps Bob’s tokens', async () => {
    const h = await vaultHarness();
    await h.call('PUT', `${secrets}/codex`, {
      user: BOB,
      body: { kind: 'api_key', value: TOKENS.codex },
    });
    const r = await h.call('DELETE', `${secrets}/cursor`);
    expect(r.status).toBe(400);
    await h.call('DELETE', `${secrets}/codex`);
    expect(await h.vault.connected(BOB)).toEqual(['codex']);
  });
});

describe('auth, limits and config', () => {
  it('refuses no, malformed and forged tokens with 401 cloud.unauthorized', async () => {
    const h = await vaultHarness();
    const forged = await (await import('./keys')).signer();
    const bad = await forged.sign({ sub: ALICE });
    const cases: [string, Record<string, string>][] = [
      ['none', {}],
      ['malformed', { authorization: 'Bearer' }],
      ['forged', { authorization: `Bearer ${bad}` }],
    ];
    for (const [name, headers] of cases) {
      for (const [m, path] of [
        ['GET', secrets],
        ['PUT', `${secrets}/claude`],
        ['DELETE', `${secrets}/claude`],
        ['POST', '/v1/cloud/github'],
        ['DELETE', '/v1/cloud/github'],
      ] as const) {
        const r = await h.call(m, path, {
          user: null,
          headers,
          body: m === 'GET' || m === 'DELETE' ? undefined : {},
        });
        expect([name, m, path, r.status]).toEqual([name, m, path, 401]);
        expect(await errorCode(r)).toBe('cloud.unauthorized');
      }
    }
    expect(h.ns.vaults.size).toBe(0);
  });

  it('is 429 cloud.rate_limited over the user bucket', async () => {
    const h = await vaultHarness({ limit: false });
    for (const [m, path] of [
      ['GET', secrets],
      ['PUT', `${secrets}/claude`],
      ['POST', '/v1/cloud/github'],
    ] as const) {
      const r = await h.call(m, path, { body: m === 'GET' ? undefined : {} });
      expect([path, r.status]).toEqual([path, 429]);
      expect(await errorCode(r)).toBe('cloud.rate_limited');
    }
    expect(h.ns.vaults.size).toBe(0);
  });

  it('counts the user bucket, by user', async () => {
    const h = await vaultHarness();
    const seen: string[] = [];
    h.deps.limit = async (bucket, key) => {
      seen.push(`${bucket}:${key}`);
      return true;
    };
    await h.call('GET', secrets);
    expect(seen).toEqual([`user:${ALICE}`]);
  });

  it('is 500 cloud.config without USER_VAULT', async () => {
    const h = await vaultHarness({ vault: false });
    for (const [m, path] of [
      ['GET', secrets],
      ['PUT', `${secrets}/claude`],
      ['DELETE', `${secrets}/claude`],
      ['POST', '/v1/cloud/github'],
      ['DELETE', '/v1/cloud/github'],
    ] as const) {
      const r = await h.call(m, path, {
        body: m === 'PUT' || m === 'POST' ? {} : undefined,
      });
      expect([path, r.status]).toEqual([path, 500]);
      expect(await errorCode(r)).toBe('cloud.config');
    }
  });

  it('is 500 cloud.config with no CLOUD_SECRETS_KEK, or a short one', async () => {
    for (const kek of [undefined, 'short', 'x'.repeat(31)]) {
      const h = await vaultHarness({ kek });
      for (const [m, path, body] of [
        ['GET', secrets, undefined],
        ['PUT', `${secrets}/codex`, { kind: 'api_key', value: TOKENS.codex }],
        ['DELETE', `${secrets}/codex`, undefined],
        ['POST', '/v1/cloud/github', { token: TOKENS.github }],
      ] as const) {
        const r = await h.call(m, path, { body });
        expect([kek, path, r.status]).toEqual([kek, path, 500]);
        expect(await errorCode(r)).toBe('cloud.config');
      }
      expect(h.ns.stored(ALICE).join()).not.toContain('PLAINTEXT');
    }
  });
});

describe('CORS', () => {
  it('answers a preflight for the web app’s origin on every vault route', async () => {
    const h = await vaultHarness();
    for (const path of [secrets, `${secrets}/claude`, '/v1/cloud/github']) {
      const r = await h.call('OPTIONS', path, {
        user: null,
        headers: { origin: WEB, 'access-control-request-method': 'PUT' },
      });
      expect(r.status).toBe(204);
      expect(r.headers.get('access-control-allow-origin')).toBe(WEB);
      expect(r.headers.get('access-control-allow-methods')).toBe(
        'GET, PUT, POST, DELETE, OPTIONS',
      );
      expect(r.headers.get('access-control-allow-headers')).toBe(
        'Authorization, Content-Type',
      );
      expect(r.headers.get('access-control-allow-credentials')).toBeNull();
    }
  });

  it('gives another origin nothing', async () => {
    const h = await vaultHarness();
    const r = await h.call('OPTIONS', secrets, {
      user: null,
      headers: { origin: 'https://evil.test' },
    });
    expect(r.status).toBe(204);
    expect(r.headers.get('access-control-allow-origin')).toBeNull();
    const get = await h.call('GET', secrets, {
      headers: { origin: 'https://evil.test' },
    });
    expect(get.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('lets the web app read the answers (and the errors)', async () => {
    const h = await vaultHarness();
    const ok = await h.call('GET', secrets, { headers: { origin: WEB } });
    expect(ok.headers.get('access-control-allow-origin')).toBe(WEB);
    const err = await h.call('GET', secrets, {
      user: null,
      headers: { origin: WEB },
    });
    expect(err.status).toBe(401);
    expect(err.headers.get('access-control-allow-origin')).toBe(WEB);
  });
});

describe('no plaintext anywhere', () => {
  it('never in a log record, a response, a stored column or a stub error', async () => {
    const h = await vaultHarness();
    const plaintexts = Object.values(TOKENS);
    const responses: string[] = [];
    const keep = async (r: Response) => {
      responses.push(
        JSON.stringify([...r.headers.entries()]) + (await r.clone().text()),
      );
      return r;
    };
    const run = async (...a: Parameters<typeof h.call>) =>
      keep(await h.call(...a));

    await run('PUT', `${secrets}/claude`, {
      body: { kind: 'api_key', value: TOKENS.claudeApi },
    });
    await run('PUT', `${secrets}/claude`, {
      body: { kind: 'oauth_token', value: TOKENS.claudeOat },
    });
    await run('PUT', `${secrets}/codex`, {
      body: { kind: 'api_key', value: TOKENS.codex },
    });
    await run('PUT', `${secrets}/gemini`, {
      body: { kind: 'api_key', value: TOKENS.gemini },
    });
    // Refused puts: the value rides in the request but not in the answer.
    await run('PUT', `${secrets}/codex`, {
      body: { kind: 'api_key', value: `bad PLAINTEXT ${TOKENS.codex}` },
    });
    await run('PUT', `${secrets}/claude`, {
      body: { kind: 'api_key', value: TOKENS.codex },
    });
    await run('GET', secrets);
    h.github.answer = { status: 401 };
    await run('POST', '/v1/cloud/github', { body: { token: TOKENS.github } });
    h.github.answer = { status: 200, body: { id: 7, login: 'octo-alice' } };
    await run('POST', '/v1/cloud/github', { body: { token: TOKENS.github } });
    await run('DELETE', `${secrets}/gemini`);
    await run('DELETE', '/v1/cloud/github');

    const logs = JSON.stringify(h.records);
    const stored = h.ns.stored(ALICE);
    expect(stored.length).toBeGreaterThan(0);
    const scan = (what: string, text: string) => {
      for (const p of plaintexts) {
        for (const needle of [p, btoa(p), encodeURIComponent(p)]) {
          expect([what, text.includes(needle)]).toEqual([what, false]);
        }
      }
      // No length, prefix or last four either.
      for (const p of plaintexts) {
        expect([what, text.includes(p.slice(0, 12))]).toEqual([what, false]);
        expect([what, text.includes(p.slice(-4))]).toEqual([what, false]);
      }
    };
    scan('logs', logs);
    for (const r of responses) scan('response', r);
    for (const cell of stored.filter((c) => !c.includes('.updated_ms='))) {
      scan(`stored ${cell.split('=')[0]}`, cell);
    }
    // Nor the KEK or an obvious derivative.
    expect(logs).not.toContain(KEK);
    for (const cell of stored) expect(cell).not.toContain(KEK);

    // The log has the route outcomes: names, agents, outcomes, codes.
    const lines = h.records
      .filter((r) => r.msg.startsWith('vault '))
      .map((r) => [
        r.msg,
        r.attrs.agent ?? null,
        r.attrs.outcome,
        r.attrs['error.code'] ?? null,
      ]);
    expect(lines).toEqual([
      ['vault put', 'claude', 'ok', null],
      ['vault put', 'claude', 'ok', null],
      ['vault put', 'codex', 'ok', null],
      ['vault put', 'gemini', 'ok', null],
      ['vault put', 'codex', 'refused', 'cloud.bad_request'],
      ['vault put', 'claude', 'refused', 'cloud.bad_request'],
      ['vault list', null, 'ok', null],
      ['vault github', null, 'refused', 'cloud.rejected'],
      ['vault github', null, 'ok', null],
      ['vault delete', 'gemini', 'ok', null],
      ['vault github', null, 'ok', null],
    ]);
    // The user is named, by id (hashed only when a record leaves for New
    // Relic); no login, no value fields.
    for (const r of h.records.filter((r) => r.msg.startsWith('vault '))) {
      expect(r.attrs.user_id).toBe(ALICE);
      expect(Object.keys(r.attrs).sort()).not.toContain('value');
      expect(JSON.stringify(r.attrs)).not.toContain('octo-alice');
    }
  });

  it('the DO only ever sees the value in the one put request, and never keeps it', async () => {
    const h = await vaultHarness();
    await h.call('PUT', `${secrets}/codex`, {
      body: { kind: 'api_key', value: TOKENS.codex },
    });
    await h.call('GET', secrets);
    const withValue = h.ns.seen.filter((b) => b.includes(TOKENS.codex));
    expect(withValue).toHaveLength(1);
    expect(JSON.parse(withValue[0]!)).toMatchObject({ agent: 'codex' });
  });
});
