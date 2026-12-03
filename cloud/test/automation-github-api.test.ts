// GitHub automation against a fake REST API: the App JWT and installation
// token cache, `authorize` by permission level, `report` (one comment,
// created then edited), connect, and the installation's repo list.
import { decodeJwt } from 'jose';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  githubProvider,
  listInstallationRepos,
  TokenCache,
} from '../src/automation/github';
import type {
  Provider,
  RunUpdate,
  RunView,
  Trigger,
} from '../src/automation/types';
import {
  API,
  APP_ID,
  appKey,
  fakeGitHub,
  INSTALLATION,
  reply,
  type Call,
} from './fixtures/github/fake';

let keys: Awaited<ReturnType<typeof appKey>>;
beforeAll(async () => {
  keys = await appKey();
});

let now: number;
let gh: ReturnType<typeof fakeGitHub>;
let tokens: TokenCache;
let provider: Provider;
let env: Record<string, string | undefined>;
const ctx = () => gh.ctx(env);

beforeEach(() => {
  now = Date.parse('2026-12-01T10:00:00Z');
  gh = fakeGitHub(keys.publicPem, () => now);
  tokens = new TokenCache();
  provider = githubProvider({ tokens });
  env = {
    GITHUB_APP_ID: APP_ID,
    GITHUB_APP_SLUG: 'theodore-cloud',
    GITHUB_APP_PRIVATE_KEY: keys.privatePem,
    GITHUB_WEBHOOK_SECRET: 'whsec',
    GITHUB_API_URL: API,
  };
});

const trigger = (login = 'alice'): Trigger => ({
  provider: 'github',
  delivery_id: 'd1',
  account_id: String(INSTALLATION),
  actor: { external_id: '1', login },
  kind: 'start',
  task: 'fix',
  thread_key: 'github:123456:12',
  repo: 'acme/web',
  source: {
    kind: 'github',
    url: 'https://github.com/acme/web/issues/12',
    title: 'acme/web#12: x',
    repo: 'acme/web',
    branch: null,
    base: null,
  },
  reply: {},
});

const permission = (level: Record<string, string> | null) =>
  gh.on(`GET /repos/acme/web/collaborators/alice/permission`, () =>
    level ? reply({ ...level, user: { login: 'alice' } }) : reply({}, 404),
  );

const tokenCalls = () =>
  gh.calls.filter((c) => c.path.endsWith('/access_tokens'));

describe('App JWT and installation tokens', () => {
  it('signs RS256 with iss = app id, iat −60 s, exp +9 min', async () => {
    permission({ permission: 'admin', role_name: 'admin' });
    await provider.authorize(trigger(), ctx());
    const mint = tokenCalls()[0]!;
    const claims = decodeJwt(mint.auth!.replace('Bearer ', ''));
    const t = Math.floor(now / 1000);
    expect(claims).toEqual({ iss: APP_ID, iat: t - 60, exp: t + 540 });
    expect(mint.method).toBe('POST');
    expect(mint.path).toBe(`/app/installations/${INSTALLATION}/access_tokens`);
  });

  it('caches the token until 5 min before it expires', async () => {
    permission({ permission: 'write', role_name: 'write' });
    await provider.authorize(trigger(), ctx());
    now += 54 * 60_000; // 6 min left: still cached
    await provider.authorize(trigger(), ctx());
    expect(gh.minted()).toBe(1);
    now += 2 * 60_000; // 4 min left: renewed
    await provider.authorize(trigger(), ctx());
    expect(gh.minted()).toBe(2);
    const auths = gh.calls
      .filter((c) => c.path.includes('/permission'))
      .map((c) => c.auth);
    expect(auths).toEqual([
      'Bearer ghs_test_1',
      'Bearer ghs_test_1',
      'Bearer ghs_test_2',
    ]);
  });

  it('a revoked token (401) is dropped and minted again next time', async () => {
    permission({ permission: 'write', role_name: 'write' });
    await provider.authorize(trigger(), ctx());
    gh.revoke();
    expect(await provider.authorize(trigger(), ctx())).toBe(false);
    expect(await provider.authorize(trigger(), ctx())).toBe(true);
    expect(gh.minted()).toBe(2);
  });

  it('a bad key or a missing app id: no call, logged without the key', async () => {
    env.GITHUB_APP_PRIVATE_KEY =
      '-----BEGIN PRIVATE KEY-----\nnope\n-----END PRIVATE KEY-----';
    expect(await provider.authorize(trigger(), ctx())).toBe(false);
    delete env.GITHUB_APP_ID;
    expect(await provider.authorize(trigger(), ctx())).toBe(false);
    expect(gh.calls).toEqual([]);
    expect(JSON.stringify(gh.logs)).not.toContain('nope');
    expect(gh.logs.map(([e]) => e)).toContain('github.bad_private_key');
  });

  it('takes a PEM whose newlines are escaped (as some env tools store it)', async () => {
    env.GITHUB_APP_PRIVATE_KEY = keys.privatePem.replace(/\n/g, '\\n');
    permission({ permission: 'write', role_name: 'write' });
    expect(await provider.authorize(trigger(), ctx())).toBe(true);
  });
});

describe('authorize', () => {
  it.each([
    [{ permission: 'admin', role_name: 'admin' }, true],
    [{ permission: 'write', role_name: 'maintain' }, true],
    [{ permission: 'write', role_name: 'write' }, true],
    [{ permission: 'write', role_name: 'custom-dev' }, true],
    [{ permission: 'read', role_name: 'triage' }, false],
    [{ permission: 'read', role_name: 'read' }, false],
    [{ permission: 'none', role_name: 'none' }, false],
    [null, false],
  ])('%j ─▶ %s', async (level, want) => {
    permission(level);
    expect(await provider.authorize(trigger(), ctx())).toBe(want);
  });

  it('refuses odd logins and repos without calling GitHub', async () => {
    expect(await provider.authorize(trigger('../admin'), ctx())).toBe(false);
    expect(
      await provider.authorize({ ...trigger(), repo: 'acme/web/../x' }, ctx()),
    ).toBe(false);
    expect(gh.calls).toEqual([]);
  });
});

describe('report', () => {
  const run: RunView = {
    id: 'run_1',
    org_id: 'org_1',
    user_id: 'user_1',
    provider: 'github',
    thread_key: 'github:123456:12',
    repo: 'acme/web',
    title: 'acme/web#12: Login',
    url: 'https://github.com/acme/web/issues/12',
    status: 'queued',
    space: null,
    device: null,
    pr_url: null,
    error: null,
    created_ms: 0,
    updated_ms: 0,
  };
  const start = {
    installation_id: String(INSTALLATION),
    repo: 'acme/web',
    number: 12,
    trigger_comment: { id: 555, kind: 'issue' },
  };

  function routes() {
    let next = 9000;
    gh.on('POST /repos/acme/web/issues/12/comments', () =>
      reply({ id: ++next }, 201),
    );
    gh.on('PATCH /repos/acme/web/issues/comments/9001', () =>
      reply({ id: 9001 }),
    );
    gh.on('POST /repos/acme/web/issues/comments/555/reactions', () =>
      reply({ content: 'eyes' }, 201),
    );
    gh.on('POST /repos/acme/web/pulls/comments/777/reactions', () =>
      reply({ content: 'eyes' }, 201),
    );
    gh.on('POST /repos/acme/web/issues/12/reactions', () =>
      reply({ content: 'eyes' }, 201),
    );
  }

  const writes = (): Call[] =>
    gh.calls.filter(
      (c) => c.method !== 'GET' && !c.path.endsWith('/access_tokens'),
    );
  const body = (c: Call) => (c.body as { body: string }).body;

  it('creates one comment on accepted, then edits it for every update', async () => {
    routes();
    const updates: RunUpdate[] = [
      { kind: 'accepted' },
      {
        kind: 'started',
        device_name: 'Studio Mac',
        space_url: 'https://theodore.cloud/s/rs_1',
      },
      {
        kind: 'question',
        text: 'Which locale?',
        space_url: 'https://theodore.cloud/s/rs_1',
      },
      { kind: 'pr', pr_url: 'https://github.com/acme/web/pull/40' },
      { kind: 'finished', summary: 'Fixed the handler.', pr_url: null },
    ];
    let state: Record<string, unknown> = { ...start };
    for (const u of updates) {
      state = await provider.report(run, u, state, ctx());
    }
    const w = writes();
    expect(w.map((c) => `${c.method} ${c.path}`)).toEqual([
      'POST /repos/acme/web/issues/comments/555/reactions',
      'POST /repos/acme/web/issues/12/comments',
      'PATCH /repos/acme/web/issues/comments/9001',
      'PATCH /repos/acme/web/issues/comments/9001',
      'PATCH /repos/acme/web/issues/comments/9001',
      'PATCH /repos/acme/web/issues/comments/9001',
    ]);
    expect(w[0]!.body).toEqual({ content: 'eyes' });
    expect(body(w[1]!)).toBe('👀 On it.\n\n<!-- theodore:run:run_1 -->');
    expect(body(w[2]!)).toContain(
      '🏃 Running on Studio Mac — [open the space](https://theodore.cloud/s/rs_1)',
    );
    expect(body(w[3]!)).toContain(
      '❓ Waiting for an answer:\n\n> Which locale?',
    );
    expect(body(w[3]!)).toContain(
      '[Answer in Theodore](https://theodore.cloud/s/rs_1)',
    );
    expect(body(w[4]!)).toContain(
      '🔀 Opened https://github.com/acme/web/pull/40',
    );
    // Finished without a PR url of its own keeps the one from `pr`.
    expect(body(w[5]!)).toBe(
      [
        '✅ Done.',
        '',
        'Fixed the handler.',
        '',
        '- Pull request: https://github.com/acme/web/pull/40',
        '- [Space](https://theodore.cloud/s/rs_1) (on Studio Mac)',
        '',
        '<!-- theodore:run:run_1 -->',
      ].join('\n'),
    );
    expect(state).toMatchObject({
      comment_id: 9001,
      pr_url: 'https://github.com/acme/web/pull/40',
    });
  });

  it('says "in the cloud" for a cloud device; failed and stopped', async () => {
    routes();
    const cloud = {
      ...run,
      device: { id: 'd', kind: 'cloud' as const, name: 'Cloud' },
    };
    let s = await provider.report(
      cloud,
      { kind: 'started', device_name: 'Cloud', space_url: 'https://t/s' },
      { ...start, comment_id: 9001 },
      ctx(),
    );
    s = await provider.report(
      cloud,
      { kind: 'failed', code: 'fleet.offline' },
      s,
      ctx(),
    );
    await provider.report(cloud, { kind: 'stopped' }, s, ctx());
    const [a, b, c] = writes().map(body);
    expect(a).toContain('🏃 Running in the cloud');
    expect(b).toContain('❌ Failed (`fleet.offline`).');
    expect(b).toContain('- [Space](https://t/s) (in the cloud)');
    expect(c).toContain('⏹️ Stopped.');
  });

  it.each([
    [
      'automation.not_linked',
      "Your GitHub account isn't linked to Theodore yet. [Link your account](https://l).",
    ],
    [
      'automation.not_allowed',
      'Only people with write access to acme/web can ask me to work on it. [Learn more](https://l).',
    ],
    [
      'automation.not_enabled',
      'Automation is off for acme/web. [Turn it on in Theodore](https://l).',
    ],
    [
      'automation.no_target',
      'No cloud host or computer is available to run this right now. [Open Theodore settings](https://l).',
    ],
    [
      'plan.limit_reached',
      'Automation is part of Theodore Pro and Team. [Upgrade](https://l).',
    ],
  ] as const)(
    'refused %s: why + link, as a new comment',
    async (code, text) => {
      routes();
      const s = await provider.report(
        run,
        { kind: 'refused', code, link: 'https://l' },
        { ...start },
        ctx(),
      );
      const w = writes();
      expect(w.map((c) => c.method)).toEqual(['POST']);
      expect(body(w[0]!)).toBe(`🚫 ${text}\n\n<!-- theodore:run:run_1 -->`);
      expect(s.comment_id).toBe(9001);
    },
  );

  it('reacts to a review comment, or to the issue for a label', async () => {
    routes();
    await provider.report(
      run,
      { kind: 'accepted' },
      { ...start, trigger_comment: { id: 777, kind: 'review' } },
      ctx(),
    );
    const { trigger_comment: _, ...label } = start;
    await provider.report(run, { kind: 'accepted' }, label, ctx());
    const reactions = writes()
      .filter((c) => c.path.endsWith('/reactions'))
      .map((c) => c.path);
    expect(reactions).toEqual([
      '/repos/acme/web/pulls/comments/777/reactions',
      '/repos/acme/web/issues/12/reactions',
    ]);
  });

  it('a deleted comment (404 on edit) gets a new one', async () => {
    routes();
    const s = await provider.report(
      run,
      { kind: 'stopped' },
      { ...start, comment_id: 1234 },
      ctx(),
    );
    expect(writes().map((c) => `${c.method} ${c.path}`)).toEqual([
      'PATCH /repos/acme/web/issues/comments/1234',
      'POST /repos/acme/web/issues/12/comments',
    ]);
    expect(s.comment_id).toBe(9001);
  });

  it('never throws: GitHub down, a bad reply state', async () => {
    gh.on('POST /repos/acme/web/issues/12/comments', () => reply({}, 500));
    const s = await provider.report(
      run,
      { kind: 'accepted' },
      { ...start },
      ctx(),
    );
    expect(s).toMatchObject(start);
    expect(s).not.toHaveProperty('comment_id');
    const bad = await provider.report(
      run,
      { kind: 'accepted' },
      { foo: 1 },
      ctx(),
    );
    expect(bad).toEqual({ foo: 1 });
    const failed = gh.logs.filter(([e]) => e === 'github.report_failed');
    expect(failed[0]![1]).toMatchObject({ status: 500, run: 'run_1' });
    // Logs carry codes and ids, never tokens or bodies.
    const logged = JSON.stringify(gh.logs);
    expect(logged).not.toContain('ghs_');
    expect(logged).not.toContain('On it');
  });
});

describe('connect', () => {
  it('connectUrl: the App install page with the state', () => {
    expect(provider.connectUrl('s.t/a+te', ctx())).toBe(
      'https://github.com/apps/theodore-cloud/installations/new?state=s.t%2Fa%2Bte',
    );
  });

  function installation() {
    gh.on(`GET /app/installations/${INSTALLATION}`, () =>
      reply({
        id: INSTALLATION,
        account: { login: 'acme', id: 9001, type: 'Organization' },
        app_slug: 'theodore-cloud',
      }),
    );
  }

  it('completeConnect reads the installation with the App JWT', async () => {
    installation();
    const params = new URLSearchParams({
      installation_id: String(INSTALLATION),
      setup_action: 'install',
      state: 'x',
    });
    expect(await provider.completeConnect(params, ctx())).toEqual({
      provider: 'github',
      account_id: String(INSTALLATION),
      account_name: 'acme',
      secret: {},
    });
    expect(gh.calls[0]!.auth).toMatch(/^Bearer ey/);
    expect(gh.logs.map(([e]) => e)).toEqual(['github.install_unverified']);
  });

  it('refuses a pending request, a missing or unknown installation', async () => {
    await expect(
      provider.completeConnect(
        new URLSearchParams({ setup_action: 'request' }),
        ctx(),
      ),
    ).rejects.toMatchObject({
      status: 400,
      code: 'automation.install_pending',
    });
    await expect(
      provider.completeConnect(
        new URLSearchParams({ installation_id: 'abc' }),
        ctx(),
      ),
    ).rejects.toMatchObject({ status: 400, code: 'cloud.bad_request' });
    await expect(
      provider.completeConnect(
        new URLSearchParams({ installation_id: '999' }),
        ctx(),
      ),
    ).rejects.toMatchObject({ status: 400, code: 'cloud.bad_request' });
  });

  describe('with the OAuth client configured', () => {
    beforeEach(() => {
      env.GITHUB_APP_CLIENT_ID = 'Iv1.abc';
      env.GITHUB_APP_CLIENT_SECRET = 'shh';
      installation();
      gh.on('POST https://github.com/login/oauth/access_token', (c) =>
        (c.body as { code: string }).code === 'good'
          ? reply({ access_token: 'ghu_user', token_type: 'bearer' })
          : reply({ error: 'bad_verification_code' }),
      );
      gh.on('GET /user/installations', (c) =>
        c.auth === 'Bearer ghu_user'
          ? reply({ total_count: 1, installations: [{ id: INSTALLATION }] })
          : reply({}, 401),
      );
    });

    const params = (code?: string) =>
      new URLSearchParams({
        installation_id: String(INSTALLATION),
        setup_action: 'install',
        ...(code ? { code } : {}),
      });

    it('the installer must see the installation', async () => {
      const c = await provider.completeConnect(params('good'), ctx());
      expect(c.account_name).toBe('acme');
    });

    it('no code, a bad code, or not their installation: 403', async () => {
      for (const code of [undefined, 'bad']) {
        await expect(
          provider.completeConnect(params(code), ctx()),
        ).rejects.toMatchObject({
          status: 403,
          code: 'automation.not_allowed',
        });
      }
      gh.on('GET /user/installations', () =>
        reply({ total_count: 1, installations: [{ id: 1 }] }),
      );
      await expect(
        provider.completeConnect(params('good'), ctx()),
      ).rejects.toMatchObject({ status: 403 });
    });
  });
});

describe('listInstallationRepos', () => {
  it('pages through every repo', async () => {
    const page = (from: number, n: number) =>
      Array.from({ length: n }, (_, i) => ({
        id: from + i,
        full_name: `acme/r${from + i}`,
        private: i % 2 === 0,
        default_branch: 'main',
      }));
    gh.on('GET /installation/repositories?per_page=100&page=1', () =>
      reply({ total_count: 150, repositories: page(0, 100) }),
    );
    gh.on('GET /installation/repositories?per_page=100&page=2', () =>
      reply({ total_count: 150, repositories: page(100, 50) }),
    );
    const repos = await listInstallationRepos(
      String(INSTALLATION),
      ctx(),
      tokens,
    );
    expect(repos).toHaveLength(150);
    expect(repos[149]).toEqual({
      id: 149,
      repo: 'acme/r149',
      private: false,
      default_branch: 'main',
    });
    expect(gh.minted()).toBe(1);
  });

  it('throws when GitHub fails', async () => {
    await expect(
      listInstallationRepos(String(INSTALLATION), ctx(), tokens),
    ).rejects.toMatchObject({ name: 'GitHubError', status: 404 });
  });
});
