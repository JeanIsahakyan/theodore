// GitHub automation webhooks (src/automation/github/webhook.ts): signature,
// events, mention parsing, labels, bots, forks, and the trigger's shape.
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  githubProvider,
  parseMention,
  TokenCache,
} from '../src/automation/github';
import { mask } from '../src/automation/github/mention';
import { FORK_NOTE } from '../src/automation/github/webhook';
import type { Provider } from '../src/automation/types';
import {
  ALICE,
  API,
  APP_ID,
  appKey,
  BOT,
  comment,
  fakeGitHub,
  installationEvent,
  installationRepositoriesEvent,
  issueComment,
  labeled,
  pullRequest,
  reply,
  reviewComment,
  sign,
  webhook,
} from './fixtures/github/fake';

let keys: Awaited<ReturnType<typeof appKey>>;
beforeAll(async () => {
  keys = await appKey();
});

let gh: ReturnType<typeof fakeGitHub>;
let provider: Provider;
let env: Record<string, string>;
const NOW = Date.parse('2026-12-01T10:00:00Z');

beforeEach(() => {
  gh = fakeGitHub(keys.publicPem, () => NOW);
  provider = githubProvider({ tokens: new TokenCache() });
  env = {
    GITHUB_APP_ID: APP_ID,
    GITHUB_APP_SLUG: 'theodore-cloud',
    GITHUB_APP_PRIVATE_KEY: keys.privatePem,
    GITHUB_WEBHOOK_SECRET: 'whsec-test-123',
    GITHUB_API_URL: API,
  };
});

async function send(req: Request) {
  const r = await provider.handleWebhook(req, gh.ctx(env));
  const body = (await r.response.json()) as Record<string, unknown>;
  return { status: r.response.status, body, triggers: r.triggers };
}

describe('signature', () => {
  it('accepts the exact body signed with the secret', async () => {
    const r = await send(await webhook('ping', { zen: 'Keep it simple.' }));
    expect(r.status).toBe(200);
    expect(r.triggers).toEqual([]);
  });

  it('refuses a tampered body', async () => {
    const raw = JSON.stringify(issueComment('@theodore fix it'));
    const signature = await sign(raw);
    const tampered = raw.replace('fix it', 'rm -rf');
    const r = await send(
      await webhook('issue_comment', null, { raw: tampered, signature }),
    );
    expect(r.status).toBe(401);
    expect(r.body).toEqual({
      error: { code: 'automation.bad_signature', message: 'Bad signature' },
    });
    expect(r.triggers).toEqual([]);
    expect(gh.calls).toEqual([]);
  });

  it('refuses another secret, a missing, malformed or sha1 header', async () => {
    const raw = JSON.stringify(issueComment('@theodore fix it'));
    for (const signature of [
      await sign(raw, 'other-secret'),
      '',
      'sha256=zz',
      'sha256=' + 'ab'.repeat(31),
      (await sign(raw)).replace('sha256=', 'sha1='),
      (await sign(raw)).toUpperCase(),
    ]) {
      const r = await send(
        await webhook('issue_comment', null, { raw, signature }),
      );
      expect(r.status, signature).toBe(401);
    }
  });

  it('takes the hex in either case', async () => {
    const raw = JSON.stringify({ zen: 'x' });
    const sig = await sign(raw);
    const upper = 'sha256=' + sig.slice(7).toUpperCase();
    const r = await send(
      await webhook('ping', null, { raw, signature: upper }),
    );
    expect(r.status).toBe(200);
  });

  it('is off (404) without a webhook secret', async () => {
    delete env.GITHUB_WEBHOOK_SECRET;
    const r = await send(await webhook('ping', {}));
    expect(r.status).toBe(404);
  });

  it('needs the delivery id, and a JSON body', async () => {
    const req = await webhook('ping', {});
    const h = new Headers(req.headers);
    h.delete('x-github-delivery');
    const r = await send(
      new Request(req.url, { method: 'POST', headers: h, body: '{}' }),
    );
    expect(r.status).toBe(400);
    const bad = await send(await webhook('ping', null, { raw: 'not json' }));
    expect(bad.status).toBe(400);
  });
});

describe('events without triggers', () => {
  it('installation and installation_repositories: 200, logged', async () => {
    const a = await send(await webhook('installation', installationEvent()));
    const b = await send(
      await webhook(
        'installation_repositories',
        installationRepositoriesEvent(),
      ),
    );
    expect([a.status, b.status]).toEqual([200, 200]);
    expect([...a.triggers, ...b.triggers]).toEqual([]);
    expect(gh.logs.map(([e]) => e)).toEqual([
      'github.installation',
      'github.installation',
    ]);
    expect(gh.logs[1]![1]).toMatchObject({ added: 1, removed: 0 });
  });

  it('unknown events are ignored with 200', async () => {
    const r = await send(await webhook('push', { ref: 'refs/heads/main' }));
    expect(r.status).toBe(200);
    expect(r.triggers).toEqual([]);
  });

  it('edits and deletes of comments never trigger', async () => {
    for (const action of ['edited', 'deleted']) {
      const r = await send(
        await webhook(
          'issue_comment',
          issueComment('@theodore fix it', { action }),
        ),
      );
      expect(r.triggers).toEqual([]);
    }
  });

  it('bots never trigger: type Bot, a [bot] login, our own comments', async () => {
    const asBot = await send(
      await webhook(
        'issue_comment',
        issueComment('@theodore x', { sender: BOT }),
      ),
    );
    const botLogin = { ...ALICE, login: 'renovate[bot]', type: 'User' };
    const asBotLogin = await send(
      await webhook(
        'issue_comment',
        issueComment('@theodore x', { sender: botLogin }),
      ),
    );
    const ours = await send(
      await webhook(
        'issue_comment',
        issueComment('', {
          c: comment('👀 On it @theodore\n\n<!-- theodore:run:r1 -->'),
        }),
      ),
    );
    const viaApp = await send(
      await webhook(
        'issue_comment',
        issueComment('', {
          c: comment('@theodore x', {
            performed_via_github_app: { id: Number(APP_ID) },
          }),
        }),
      ),
    );
    const labeledByBot = await send(
      await webhook('issues', { ...labeled('issues'), sender: BOT }),
    );
    for (const r of [asBot, asBotLogin, ours, viaApp, labeledByBot]) {
      expect(r.status).toBe(200);
      expect(r.triggers).toEqual([]);
    }
  });

  it('comments without a mention, and other labels, are ignored', async () => {
    const a = await send(
      await webhook('issue_comment', issueComment('Looks good to me')),
    );
    const b = await send(await webhook('issues', labeled('issues', 'bug')));
    const c = await send(
      await webhook(
        'issues',
        labeled('issues', 'theodore', { action: 'unlabeled' }),
      ),
    );
    expect([...a.triggers, ...b.triggers, ...c.triggers]).toEqual([]);
  });
});

describe('issue comment triggers', () => {
  it('a mention on an issue starts a run with the full trigger', async () => {
    const r = await send(
      await webhook(
        'issue_comment',
        issueComment('@theodore please fix the Safari login'),
        { delivery: 'd-1' },
      ),
    );
    expect(r.status).toBe(200);
    expect(r.triggers).toEqual([
      {
        provider: 'github',
        delivery_id: 'd-1',
        account_id: '4242',
        actor: { external_id: '583231', login: 'alice' },
        kind: 'start',
        task: 'please fix the Safari login',
        thread_key: 'github:123456:12',
        repo: 'acme/web',
        source: {
          kind: 'github',
          url: 'https://github.com/acme/web/issues/12',
          title: 'acme/web#12: Login button does nothing',
          repo: 'acme/web',
          branch: null,
          base: null,
        },
        reply: {
          installation_id: '4242',
          repo: 'acme/web',
          number: 12,
          trigger_comment: { id: 555, kind: 'issue' },
        },
      },
    ]);
    // An issue needs no API call.
    expect(gh.calls).toEqual([]);
  });

  it('the same delivery twice gives the same delivery id (the core dedupes)', async () => {
    const p = issueComment('@theodore go');
    const a = await send(
      await webhook('issue_comment', p, { delivery: 'same' }),
    );
    const b = await send(
      await webhook('issue_comment', p, { delivery: 'same' }),
    );
    expect(a.triggers[0]!.delivery_id).toBe('same');
    expect(b.triggers[0]!.delivery_id).toBe('same');
  });

  it('@theodore stop stops', async () => {
    for (const body of [
      '@theodore stop',
      '@Theodore STOP.',
      '@theodore: stop!',
    ]) {
      const r = await send(await webhook('issue_comment', issueComment(body)));
      expect(r.triggers[0], body).toMatchObject({ kind: 'stop', task: '' });
    }
  });

  it('a bare mention takes the issue title and body as the task', async () => {
    const r = await send(
      await webhook('issue_comment', issueComment('@theodore')),
    );
    expect(r.triggers[0]!.task).toBe(
      'Login button does nothing\n\nClicking **Log in** on Safari does nothing.',
    );
  });

  it('a mention on a PR works on its head branch', async () => {
    gh.on('GET /repos/acme/web/pulls/34', () => reply(pullRequest()));
    const r = await send(
      await webhook(
        'issue_comment',
        issueComment('@theodore add tests', { pr: true }),
      ),
    );
    expect(r.triggers[0]).toMatchObject({
      kind: 'start',
      task: 'add tests',
      thread_key: 'github:123456:34',
      source: {
        url: 'https://github.com/acme/web/pull/34',
        title: 'acme/web#34: Add dark mode',
        branch: 'dark-mode',
        base: 'main',
      },
    });
    const get = gh.calls.find((c) => c.method === 'GET')!;
    expect(get.auth).toBe('Bearer ghs_test_1');
  });

  it("502 when the PR can't be read, so GitHub can redeliver", async () => {
    gh.on('GET /repos/acme/web/pulls/34', () => reply({}, 500));
    const r = await send(
      await webhook('issue_comment', issueComment('@theodore x', { pr: true })),
    );
    expect(r.status).toBe(502);
    expect(r.body).toMatchObject({ error: { code: 'automation.github' } });
    expect(r.triggers).toEqual([]);
  });
});

describe('forks', () => {
  it('a mention on a fork PR: no run, a note for a writer', async () => {
    gh.on('GET /repos/acme/web/pulls/34', () => reply(pullRequest(true)));
    gh.on('GET /repos/acme/web/collaborators/alice/permission', () =>
      reply({ permission: 'write', role_name: 'write' }),
    );
    gh.on('POST /repos/acme/web/issues/34/comments', () =>
      reply({ id: 1 }, 201),
    );
    const r = await send(
      await webhook(
        'issue_comment',
        issueComment('@theodore fix', { pr: true }),
      ),
    );
    expect(r.status).toBe(200);
    expect(r.triggers).toEqual([]);
    const post = gh.calls.find(
      (c) => c.method === 'POST' && c.path.includes('/comments'),
    );
    expect(post?.body).toEqual({ body: `🚫 ${FORK_NOTE}` });
  });

  it('no note for someone without write access', async () => {
    gh.on('GET /repos/acme/web/collaborators/alice/permission', () =>
      reply({ permission: 'read', role_name: 'triage' }),
    );
    const r = await send(
      await webhook(
        'pull_request',
        labeled('pull_request', 'theodore', { fork: true }),
      ),
    );
    expect(r.triggers).toEqual([]);
    expect(
      gh.calls.some((c) => c.method === 'POST' && c.path.includes('/comments')),
    ).toBe(false);
  });
});

describe('review comments and labels', () => {
  it('a review comment mention names the file and line', async () => {
    const r = await send(
      await webhook(
        'pull_request_review_comment',
        reviewComment('@theodore use the token here'),
      ),
    );
    expect(r.triggers[0]).toMatchObject({
      kind: 'start',
      task: '(Review comment on src/theme.ts:18)\n\nuse the token here',
      thread_key: 'github:123456:34',
      source: { branch: 'dark-mode', base: 'main' },
      reply: { number: 34, trigger_comment: { id: 777, kind: 'review' } },
    });
    expect(gh.calls).toEqual([]);
  });

  it('label theodore on an issue: task = title + body', async () => {
    const r = await send(
      await webhook('issues', labeled('issues', 'Theodore')),
    );
    expect(r.triggers[0]).toMatchObject({
      kind: 'start',
      task: 'Login button does nothing\n\nClicking **Log in** on Safari does nothing.',
      source: { branch: null, base: null },
      reply: { installation_id: '4242', repo: 'acme/web', number: 12 },
    });
    expect(r.triggers[0]!.reply).not.toHaveProperty('trigger_comment');
  });

  it('label theodore on a PR works on its branch', async () => {
    const r = await send(
      await webhook('pull_request', labeled('pull_request')),
    );
    expect(r.triggers[0]).toMatchObject({
      task: 'Add dark mode\n\nAdds a theme toggle.',
      source: { branch: 'dark-mode', base: 'main' },
    });
  });

  it('cuts the task to 20 000 characters', async () => {
    const p = labeled('issues') as { issue: { body: string } };
    p.issue.body = 'x'.repeat(30_000);
    const r = await send(await webhook('issues', p));
    expect(r.triggers[0]!.task.length).toBe(20_000);
  });
});

describe('parseMention', () => {
  const start = (task: string) => ({ kind: 'start', task });

  it.each([
    ['@theodore fix it', start('fix it')],
    ['@THEODORE fix it', start('fix it')],
    ['Hey @theodore, can you fix it?', start('Hey , can you fix it?')],
    ['@theodore: fix it', start('fix it')],
    ['(@theodore fix it)', start('( fix it)')],
    ['@theodore-cloud fix it', start('fix it')],
    ['line one\n@theodore fix it', start('line one\n fix it')],
    ['@theodore.', start('')],
  ])('%j ─▶ start', (body, want) => {
    expect(parseMention(body)).toEqual(want);
  });

  it.each([
    'theodore fix it',
    '@theodores fix',
    '@theodore-bot fix',
    '@theodore_x fix',
    'mail me at jo@theodore.cloud',
    'see github.com/@theodore',
    '`@theodore fix`',
    '``a ` @theodore ``',
    '> @theodore fix it\n\nI agree',
    '>> @theodore nested',
    '```\n@theodore fix\n```',
    '~~~md\n@theodore fix\n~~~',
    '```\nunclosed fence\n@theodore fix',
    '<!-- @theodore hidden -->',
  ])('%j ─▶ no mention', (body) => {
    expect(parseMention(body)).toBeNull();
  });

  it('finds the mention after a code block and keeps the block in the task', () => {
    const body = '```\nerror @theodore\n```\n@theodore fix the error above';
    expect(parseMention(body)).toEqual(
      start('```\nerror @theodore\n```\n fix the error above'),
    );
  });

  it('stop only when it is all that follows', () => {
    expect(parseMention('@theodore stop')).toEqual({ kind: 'stop' });
    expect(parseMention('please @theodore stop')).toEqual({ kind: 'stop' });
    expect(parseMention('@theodore stop the spinner from flickering')).toEqual(
      start('stop the spinner from flickering'),
    );
    expect(parseMention('@theodore stop\n```\nx\n```')).toEqual({
      kind: 'stop',
    });
  });

  it('mask keeps offsets', () => {
    const body = 'a `b` c\r\n> q\n```\nx\n```';
    expect(mask(body).length).toBe(body.length);
  });
});
