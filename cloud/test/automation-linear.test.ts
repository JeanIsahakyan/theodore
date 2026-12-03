import { describe, expect, it } from 'vitest';
import {
  connectUrl,
  completeConnect,
  linearProvider,
  listTeams,
  stripMention,
  type LinearContext,
} from '../src/automation/linear';
import { pickState } from '../src/automation/linear/report';
import type {
  Connection,
  RunUpdate,
  RunView,
  Trigger,
} from '../src/automation/types';
import { CloudError } from '../src/errors';

const SECRET = 'lin_wh_test_secret';
const NOW = 1_796_000_000_000;
const ORG = 'org-8f1c';
const APP = 'app-user-42';
const USER = { id: 'user-1', name: 'Ada Lovelace', displayName: 'ada' };

interface Call {
  url: string;
  op: string | null;
  variables: Record<string, unknown>;
  form: URLSearchParams | null;
  auth: string | null;
}

/** A fake Linear: GraphQL by operation name, OAuth token endpoint. */
function fakeLinear(
  handlers: Record<string, (v: Record<string, unknown>) => unknown> = {},
) {
  const calls: Call[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    const body = String(init?.body ?? '');
    if (url === 'https://api.linear.app/oauth/token') {
      const form = new URLSearchParams(body);
      calls.push({
        url,
        op: form.get('grant_type'),
        variables: {},
        form,
        auth: null,
      });
      const h = handlers[`token:${form.get('grant_type')}`];
      if (!h) return Response.json({ error: 'invalid_grant' }, { status: 400 });
      return Response.json(h({}));
    }
    if (url !== 'https://api.linear.app/graphql') {
      throw new Error(`unexpected fetch ${url}`);
    }
    const { query, variables } = JSON.parse(body) as {
      query: string;
      variables: Record<string, unknown>;
    };
    const op = /(?:query|mutation) (\w+)/.exec(query)?.[1] ?? null;
    calls.push({
      url,
      op,
      variables,
      form: null,
      auth: headers.get('authorization'),
    });
    const h = op ? handlers[op] : undefined;
    if (!h) {
      return Response.json({
        errors: [{ message: 'nope', extensions: { code: 'INVALID_INPUT' } }],
      });
    }
    return Response.json({ data: h(variables) });
  }) as typeof fetch;
  return { calls, fetchFn };
}

function connection(secret: Record<string, string> = {}): Connection {
  return {
    provider: 'linear',
    account_id: ORG,
    account_name: 'Acme',
    org_id: 'org_theodore',
    user_id: 'user_theodore',
    connected_ms: NOW - 1000,
    secret: { access_token: 'lin_at_1', app_user_id: APP, ...secret },
  };
}

function ctxWith(
  fetchFn: typeof fetch,
  opts: {
    conn?: Connection | null;
    env?: Record<string, string>;
    logs?: Array<[string, Record<string, unknown>]>;
    saved?: Array<Record<string, string>>;
  } = {},
): LinearContext {
  const conn = opts.conn === undefined ? connection() : opts.conn;
  return {
    fetch: fetchFn,
    now: () => NOW,
    env: {
      LINEAR_WEBHOOK_SECRET: SECRET,
      LINEAR_CLIENT_ID: 'lin_client',
      LINEAR_CLIENT_SECRET: 'lin_client_secret',
      AUTOMATION_PUBLIC_ORIGIN: 'https://api.theodore.test/',
      ...opts.env,
    },
    connection: (id) => Promise.resolve(id === ORG ? conn : null),
    log: (event, fields) => opts.logs?.push([event, fields]),
    updateSecret: (_id, secret) => {
      opts.saved?.push(secret);
      return Promise.resolve();
    },
  };
}

/** HMAC-SHA256 hex with Web Crypto, as the Worker checks it. */
async function sign(body: string, secret = SECRET): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const mac = await crypto.subtle.sign('HMAC', key, enc.encode(body));
  return [...new Uint8Array(mac)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function webhook(payload: unknown, sig?: string): Promise<Request> {
  const body = JSON.stringify(payload);
  return new Request(
    'https://api.theodore.test/v1/automation/webhooks/linear',
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'linear-signature': sig ?? (await sign(body)),
        'linear-delivery': '0b0e8b0e-delivery',
        'linear-event': 'AgentSessionEvent',
      },
      body,
    },
  );
}

const ISSUE = {
  id: 'issue-uuid-1',
  identifier: 'ENG-123',
  title: 'Fix the login redirect',
  description: 'After SSO the user lands on /404.',
  url: 'https://linear.app/acme/issue/ENG-123/fix-the-login-redirect',
  team: { id: 'team-eng', key: 'ENG', name: 'Engineering' },
};

function sessionEvent(
  action: 'created' | 'prompted',
  extra: Record<string, unknown> = {},
) {
  return {
    type: 'AgentSessionEvent',
    action,
    createdAt: '2026-12-01T10:00:00.000Z',
    organizationId: ORG,
    oauthClientId: 'lin_client',
    appUserId: APP,
    webhookId: 'wh-1',
    webhookTimestamp: NOW - 2000,
    agentSession: {
      id: 'session-1',
      issue: ISSUE,
      comment: null,
      creator: USER,
      ...((extra.agentSession as object) ?? {}),
    },
    promptContext: '<issue identifier="ENG-123">…</issue>',
    ...Object.fromEntries(
      Object.entries(extra).filter(([k]) => k !== 'agentSession'),
    ),
  };
}

function issueEvent(
  data: Record<string, unknown>,
  updatedFrom: Record<string, unknown> | undefined,
  action = 'update',
  actor: Record<string, unknown> = { ...USER, type: 'user' },
) {
  return {
    action,
    type: 'Issue',
    actor,
    createdAt: '2026-12-01T10:00:00.000Z',
    data: {
      ...ISSUE,
      teamId: 'team-eng',
      labelIds: [],
      labels: [],
      assigneeId: null,
      updatedAt: '2026-12-01T10:00:00.000Z',
      ...data,
    },
    updatedFrom,
    url: ISSUE.url,
    organizationId: ORG,
    webhookTimestamp: NOW - 1000,
    webhookId: 'wh-1',
  };
}

async function triggers(payload: unknown, ctx = ctxWith(fakeLinear().fetchFn)) {
  const r = await linearProvider().handleWebhook(await webhook(payload), ctx);
  expect(r.response.status).toBe(200);
  return r.triggers;
}

describe('linear webhook: signature', () => {
  it('rejects a bad signature with 401 automation.bad_signature', async () => {
    const r = await linearProvider().handleWebhook(
      await webhook(sessionEvent('created'), await sign('other body')),
      ctxWith(fakeLinear().fetchFn),
    );
    expect(r.response.status).toBe(401);
    expect(await r.response.json()).toMatchObject({
      error: { code: 'automation.bad_signature' },
    });
    expect(r.triggers).toEqual([]);
  });

  it('rejects a signature made with another secret, and a missing one', async () => {
    const body = JSON.stringify(sessionEvent('created'));
    for (const sig of [await sign(body, 'wrong'), '', 'zz']) {
      const r = await linearProvider().handleWebhook(
        await webhook(sessionEvent('created'), sig),
        ctxWith(fakeLinear().fetchFn),
      );
      expect(r.response.status).toBe(401);
    }
  });

  it('rejects a webhookTimestamp older than 60 s', async () => {
    const r = await linearProvider().handleWebhook(
      await webhook(
        sessionEvent('created', { webhookTimestamp: NOW - 61_000 }),
      ),
      ctxWith(fakeLinear().fetchFn),
    );
    expect(r.response.status).toBe(401);
    expect(r.triggers).toEqual([]);
  });

  it('answers 404 when the webhook secret is not configured', async () => {
    const r = await linearProvider().handleWebhook(
      await webhook(sessionEvent('created')),
      ctxWith(fakeLinear().fetchFn, { env: { LINEAR_WEBHOOK_SECRET: '' } }),
    );
    expect(r.response.status).toBe(404);
  });

  it('never logs the body or the signature', async () => {
    const logs: Array<[string, Record<string, unknown>]> = [];
    await linearProvider().handleWebhook(
      await webhook(sessionEvent('created')),
      ctxWith(fakeLinear().fetchFn, { logs }),
    );
    const text = JSON.stringify(logs);
    expect(text).not.toContain('SSO');
    expect(text).not.toContain(SECRET);
  });
});

describe('linear webhook: agent sessions', () => {
  it('created (delegated) ─▶ start with the issue as the task', async () => {
    const [t, ...rest] = await triggers(sessionEvent('created'));
    expect(rest).toEqual([]);
    expect(t).toEqual<Trigger>({
      provider: 'linear',
      delivery_id: 'wh-1:session-1:created',
      account_id: ORG,
      actor: { external_id: 'user-1', login: 'ada' },
      kind: 'start',
      task: 'Fix the login redirect\n\nAfter SSO the user lands on /404.',
      thread_key: 'linear:issue-uuid-1',
      repo: null,
      source: {
        kind: 'linear',
        url: ISSUE.url,
        title: 'ENG-123: Fix the login redirect',
        repo: null,
        branch: null,
        base: null,
      },
      reply: {
        organization_id: ORG,
        issue_id: 'issue-uuid-1',
        team_id: 'team-eng',
        session_id: 'session-1',
      },
    });
  });

  it('created by a mention ─▶ the comment, mention stripped, follows the issue', async () => {
    const [t] = await triggers(
      sessionEvent('created', {
        agentSession: {
          comment: {
            id: 'c-1',
            body: '@Theodore please also add a test',
            userId: 'user-1',
          },
        },
      }),
    );
    expect(t!.kind).toBe('start');
    expect(t!.task).toBe(
      'Fix the login redirect\n\nAfter SSO the user lands on /404.\n\nplease also add a test',
    );
  });

  it('created by "@Theodore stop" ─▶ stop', async () => {
    const [t] = await triggers(
      sessionEvent('created', {
        agentSession: { comment: { id: 'c-2', body: '@theodore stop' } },
      }),
    );
    expect(t).toMatchObject({ kind: 'stop', task: '' });
  });

  it('prompted ─▶ start with the prompt first (the core makes it a followup)', async () => {
    const [t] = await triggers(
      sessionEvent('prompted', {
        agentActivity: {
          id: 'act-9',
          body: 'Use the new router instead',
          userId: 'user-1',
        },
      }),
    );
    expect(t).toMatchObject({
      kind: 'start',
      delivery_id: 'wh-1:session-1:prompted:act-9',
      thread_key: 'linear:issue-uuid-1',
      actor: { external_id: 'user-1' },
    });
    expect(t!.task.startsWith('Use the new router instead\n\n---\n')).toBe(
      true,
    );
  });

  it('prompted "stop" or the stop signal ─▶ stop', async () => {
    for (const activity of [
      { id: 'a1', body: 'stop', userId: 'user-1' },
      { id: 'a2', body: 'Stop.', userId: 'user-1' },
      { id: 'a3', body: '', signal: 'stop', userId: 'user-1' },
    ]) {
      const [t] = await triggers(
        sessionEvent('prompted', { agentActivity: activity }),
      );
      expect(t).toMatchObject({ kind: 'stop', task: '' });
    }
  });

  it("ignores the app's own activity and empty prompts", async () => {
    expect(
      await triggers(
        sessionEvent('prompted', {
          agentActivity: { id: 'a', body: 'hi', userId: APP },
        }),
      ),
    ).toEqual([]);
    expect(
      await triggers(
        sessionEvent('prompted', {
          agentActivity: { id: 'a', body: '  ', userId: 'user-1' },
        }),
      ),
    ).toEqual([]);
  });
});

describe('linear webhook: issues', () => {
  const label = { id: 'label-th', name: 'Theodore' };

  it('label `theodore` added ─▶ start', async () => {
    const [t, ...rest] = await triggers(
      issueEvent(
        {
          labelIds: ['label-th', 'l-bug'],
          labels: [label, { id: 'l-bug', name: 'Bug' }],
        },
        { labelIds: ['l-bug'], updatedAt: '2026-12-01T09:00:00.000Z' },
      ),
    );
    expect(rest).toEqual([]);
    expect(t).toMatchObject({
      kind: 'start',
      delivery_id: 'wh-1:issue-uuid-1:label:2026-12-01T10:00:00.000Z',
      task: 'Fix the login redirect\n\nAfter SSO the user lands on /404.',
      actor: { external_id: 'user-1', login: 'ada' },
      thread_key: 'linear:issue-uuid-1',
      reply: {
        organization_id: ORG,
        issue_id: 'issue-uuid-1',
        team_id: 'team-eng',
      },
    });
  });

  it('issue created with the label ─▶ start', async () => {
    const [t] = await triggers(
      issueEvent(
        { labelIds: ['label-th'], labels: [label] },
        undefined,
        'create',
      ),
    );
    expect(t!.kind).toBe('start');
  });

  it('an unrelated update on a labelled issue starts nothing', async () => {
    expect(
      await triggers(
        issueEvent(
          { labelIds: ['label-th'], labels: [label], title: 'New title' },
          { title: 'Old title' },
        ),
      ),
    ).toEqual([]);
  });

  it('unassigned or undelegated from the app ─▶ stop', async () => {
    for (const [data, from] of [
      [{ assigneeId: null }, { assigneeId: APP }],
      [{ delegateId: 'someone-else' }, { delegateId: APP }],
    ] as const) {
      const [t] = await triggers(issueEvent(data, from));
      expect(t).toMatchObject({ kind: 'stop', task: '' });
    }
  });

  it('reads the app user from the connection when the payload lacks it', async () => {
    const { fetchFn } = fakeLinear();
    const [t] = await triggers(
      issueEvent({ assigneeId: null }, { assigneeId: APP }),
      ctxWith(fetchFn, { conn: connection() }),
    );
    expect(t!.kind).toBe('stop');
  });

  it("ignores the app's own changes, bots and comments", async () => {
    expect(
      await triggers(
        issueEvent(
          { labelIds: ['label-th'], labels: [label] },
          { labelIds: [] },
          'update',
          { id: APP, name: 'Theodore', type: 'user' },
        ),
      ),
    ).toEqual([]);
    expect(
      await triggers(
        issueEvent(
          { labelIds: ['label-th'], labels: [label] },
          { labelIds: [] },
          'update',
          { id: 'int-1', name: 'GitHub', type: 'integration' },
        ),
      ),
    ).toEqual([]);
    expect(
      await triggers({
        action: 'create',
        type: 'Comment',
        organizationId: ORG,
        webhookTimestamp: NOW,
        webhookId: 'wh-1',
        data: { id: 'c', body: 'Opened a PR', userId: APP, issueId: ISSUE.id },
      }),
    ).toEqual([]);
  });
});

function run(extra: Partial<RunView> = {}): RunView {
  return {
    id: 'run_1',
    org_id: 'org_theodore',
    user_id: 'user_theodore',
    provider: 'linear',
    thread_key: 'linear:issue-uuid-1',
    repo: 'acme/web',
    title: 'ENG-123: Fix the login redirect',
    url: ISSUE.url,
    status: 'running',
    space: 'rs_1',
    device: { id: 'd1', kind: 'cloud', name: 'Cloud' },
    pr_url: null,
    error: null,
    created_ms: NOW,
    updated_ms: NOW,
    ...extra,
  };
}

const STATES = [
  { id: 's-backlog', name: 'Backlog', type: 'backlog', position: 0 },
  { id: 's-todo', name: 'Todo', type: 'unstarted', position: 1 },
  { id: 's-review', name: 'In Review', type: 'started', position: 3 },
  { id: 's-progress', name: 'In Progress', type: 'started', position: 2 },
  { id: 's-done', name: 'Done', type: 'completed', position: 4 },
];

function linearApi(stateType = 'unstarted', stateId = 's-todo') {
  return fakeLinear({
    TheodoreActivity: () => ({
      agentActivityCreate: { success: true, agentActivity: { id: 'act' } },
    }),
    TheodoreSessionLinks: () => ({ agentSessionUpdate: { success: true } }),
    TheodoreComment: () => ({
      commentCreate: { success: true, comment: { id: 'comment-1' } },
    }),
    TheodoreCommentEdit: () => ({ commentUpdate: { success: true } }),
    TheodoreIssueStates: () => ({
      issue: {
        id: ISSUE.id,
        state: { id: stateId, type: stateType },
        team: { states: { nodes: STATES } },
      },
    }),
    TheodoreIssueState: () => ({ issueUpdate: { success: true } }),
    TheodoreAttach: () => ({ attachmentLinkURL: { success: true } }),
  });
}

const SESSION_REPLY = {
  organization_id: ORG,
  issue_id: ISSUE.id,
  team_id: 'team-eng',
  session_id: 'session-1',
};

describe('linear report', () => {
  it('posts an agent activity per update, with the right type', async () => {
    const cases: Array<[RunUpdate, string]> = [
      [{ kind: 'accepted' }, 'thought'],
      [
        { kind: 'question', text: 'Which DB?', space_url: 'https://t/s' },
        'elicitation',
      ],
      [{ kind: 'finished', summary: 'Fixed it.', pr_url: null }, 'response'],
      [{ kind: 'failed', code: 'fleet.offline' }, 'error'],
      [{ kind: 'stopped' }, 'response'],
      [
        {
          kind: 'refused',
          code: 'automation.not_linked',
          link: 'https://t/link',
        },
        'error',
      ],
    ];
    for (const [update, type] of cases) {
      const { calls, fetchFn } = linearApi();
      const next = await linearProvider().report(
        run(),
        update,
        SESSION_REPLY,
        ctxWith(fetchFn),
      );
      expect(next).toEqual(SESSION_REPLY);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        op: 'TheodoreActivity',
        auth: 'Bearer lin_at_1',
        variables: {
          input: { agentSessionId: 'session-1', content: { type } },
        },
      });
    }
  });

  it('refused carries the link', async () => {
    const { calls, fetchFn } = linearApi();
    await linearProvider().report(
      run(),
      {
        kind: 'refused',
        code: 'plan.limit_reached',
        link: 'https://t/upgrade',
      },
      SESSION_REPLY,
      ctxWith(fetchFn),
    );
    const content = (calls[0]!.variables.input as { content: { body: string } })
      .content;
    expect(content.body).toContain('https://t/upgrade');
  });

  it('started: links the space and moves the issue to the first started state', async () => {
    const { calls, fetchFn } = linearApi();
    await linearProvider().report(
      run(),
      {
        kind: 'started',
        device_name: 'Cloud',
        space_url: 'https://t/space/rs_1',
      },
      SESSION_REPLY,
      ctxWith(fetchFn),
    );
    expect(calls.map((c) => c.op)).toEqual([
      'TheodoreActivity',
      'TheodoreSessionLinks',
      'TheodoreIssueStates',
      'TheodoreIssueState',
    ]);
    expect(calls[1]!.variables).toEqual({
      id: 'session-1',
      input: {
        addedExternalUrls: [{ label: 'Theodore', url: 'https://t/space/rs_1' }],
      },
    });
    expect(calls[3]!.variables).toEqual({
      id: ISSUE.id,
      input: { stateId: 's-progress' },
    });
  });

  it('started on a computer names it', async () => {
    const { calls, fetchFn } = linearApi();
    await linearProvider().report(
      run({ device: { id: 'd2', kind: 'computer', name: 'Zhan-mac' } }),
      { kind: 'started', device_name: 'Zhan-mac', space_url: 'https://t/s' },
      SESSION_REPLY,
      ctxWith(fetchFn),
    );
    const content = (calls[0]!.variables.input as { content: { body: string } })
      .content;
    expect(content.body).toContain('Running on Zhan-mac');
  });

  it('pr: attaches the link and moves the issue to "In Review"', async () => {
    const { calls, fetchFn } = linearApi('started', 's-progress');
    const pr = 'https://github.com/acme/web/pull/7';
    await linearProvider().report(
      run(),
      { kind: 'pr', pr_url: pr },
      SESSION_REPLY,
      ctxWith(fetchFn),
    );
    expect(calls.map((c) => c.op)).toEqual([
      'TheodoreActivity',
      'TheodoreSessionLinks',
      'TheodoreAttach',
      'TheodoreIssueStates',
      'TheodoreIssueState',
    ]);
    expect(calls[2]!.variables).toEqual({
      issueId: ISSUE.id,
      url: pr,
      title: 'Pull request',
    });
    expect(calls[4]!.variables).toEqual({
      id: ISSUE.id,
      input: { stateId: 's-review' },
    });
  });

  it('never moves a done issue, never closes one', async () => {
    const { calls, fetchFn } = linearApi('completed', 's-done');
    await linearProvider().report(
      run(),
      {
        kind: 'finished',
        summary: 'ok',
        pr_url: 'https://github.com/a/b/pull/1',
      },
      SESSION_REPLY,
      ctxWith(fetchFn),
    );
    expect(calls.map((c) => c.op)).toEqual(['TheodoreActivity']);
    const { calls: c2, fetchFn: f2 } = linearApi('completed', 's-done');
    await linearProvider().report(
      run(),
      { kind: 'started', device_name: 'Cloud', space_url: 'https://t/s' },
      SESSION_REPLY,
      ctxWith(f2),
    );
    expect(c2.map((c) => c.op)).not.toContain('TheodoreIssueState');
  });

  it('without a session: one comment, then edited in place', async () => {
    const reply = {
      organization_id: ORG,
      issue_id: ISSUE.id,
      team_id: 'team-eng',
    };
    const { calls, fetchFn } = linearApi();
    const next = await linearProvider().report(
      run(),
      { kind: 'accepted' },
      reply,
      ctxWith(fetchFn),
    );
    expect(next).toEqual({ ...reply, comment_id: 'comment-1' });
    expect(calls[0]).toMatchObject({
      op: 'TheodoreComment',
      variables: { input: { issueId: ISSUE.id } },
    });
    const after = await linearProvider().report(
      run(),
      { kind: 'stopped' },
      next,
      ctxWith(fetchFn),
    );
    expect(after).toEqual(next);
    expect(calls[1]).toMatchObject({
      op: 'TheodoreCommentEdit',
      variables: { id: 'comment-1', input: { body: 'Stopped.' } },
    });
  });

  it('a deleted comment is posted again', async () => {
    const { calls, fetchFn } = fakeLinear({
      TheodoreComment: () => ({
        commentCreate: { success: true, comment: { id: 'comment-2' } },
      }),
    });
    const next = await linearProvider().report(
      run(),
      { kind: 'stopped' },
      { organization_id: ORG, issue_id: ISSUE.id, comment_id: 'gone' },
      ctxWith(fetchFn),
    );
    expect(next.comment_id).toBe('comment-2');
    expect(calls.map((c) => c.op)).toEqual([
      'TheodoreCommentEdit',
      'TheodoreComment',
    ]);
  });

  it('logs failures without throwing, and without the token', async () => {
    const logs: Array<[string, Record<string, unknown>]> = [];
    const { fetchFn } = fakeLinear();
    const next = await linearProvider().report(
      run(),
      { kind: 'pr', pr_url: 'https://github.com/a/b/pull/1' },
      SESSION_REPLY,
      ctxWith(fetchFn, { logs }),
    );
    expect(next).toEqual(SESSION_REPLY);
    expect(logs.length).toBeGreaterThan(0);
    expect(logs[0]![1]).toMatchObject({ kind: 'INVALID_INPUT' });
    expect(JSON.stringify(logs)).not.toContain('lin_at_1');
  });

  it('skips when not connected', async () => {
    const { calls, fetchFn } = linearApi();
    await linearProvider().report(
      run(),
      { kind: 'accepted' },
      SESSION_REPLY,
      ctxWith(fetchFn, { conn: null }),
    );
    expect(calls).toEqual([]);
  });

  it('refreshes an expiring token and hands the rotated secret to the core', async () => {
    const saved: Array<Record<string, string>> = [];
    const { calls, fetchFn } = fakeLinear({
      'token:refresh_token': () => ({
        access_token: 'lin_at_2',
        refresh_token: 'lin_rt_2',
        expires_in: 86399,
        token_type: 'Bearer',
      }),
      TheodoreActivity: () => ({
        agentActivityCreate: { success: true, agentActivity: { id: 'a' } },
      }),
    });
    await linearProvider().report(
      run(),
      { kind: 'accepted' },
      SESSION_REPLY,
      ctxWith(fetchFn, {
        saved,
        conn: connection({
          refresh_token: 'lin_rt_1',
          expires_at: String(NOW + 60_000),
        }),
      }),
    );
    expect(calls[0]!.form?.get('refresh_token')).toBe('lin_rt_1');
    expect(calls[1]!.auth).toBe('Bearer lin_at_2');
    expect(saved).toEqual([
      {
        access_token: 'lin_at_2',
        refresh_token: 'lin_rt_2',
        expires_at: String(NOW + 86_399_000),
        app_user_id: APP,
      },
    ]);
  });
});

describe('pickState', () => {
  it('started: first started state by position, only from not-started', () => {
    expect(
      pickState({ id: 's-todo', type: 'unstarted' }, STATES, 'started'),
    ).toBe('s-progress');
    expect(
      pickState({ id: 's-review', type: 'started' }, STATES, 'started'),
    ).toBe(null);
  });
  it('review: none when the team has no review state', () => {
    expect(
      pickState(
        { id: 's-progress', type: 'started' },
        STATES.filter((s) => s.id !== 's-review'),
        'review',
      ),
    ).toBe(null);
  });
});

describe('linear connect', () => {
  it('builds the OAuth URL with actor=app and the agent scopes', () => {
    const url = new URL(
      connectUrl('signed.state', ctxWith(fakeLinear().fetchFn)),
    );
    expect(url.origin + url.pathname).toBe(
      'https://linear.app/oauth/authorize',
    );
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: 'lin_client',
      redirect_uri: 'https://api.theodore.test/v1/automation/callback/linear',
      response_type: 'code',
      scope: 'read,write,app:assignable,app:mentionable',
      actor: 'app',
      state: 'signed.state',
    });
  });

  it('exchanges the code and reads the app user and organization', async () => {
    const { calls, fetchFn } = fakeLinear({
      'token:authorization_code': () => ({
        access_token: 'lin_at_1',
        refresh_token: 'lin_rt_1',
        expires_in: 86399,
        token_type: 'Bearer',
        scope: 'read,write,app:assignable,app:mentionable',
      }),
      TheodoreViewer: () => ({
        viewer: { id: APP, name: 'Theodore' },
        organization: { id: ORG, name: 'Acme', urlKey: 'acme' },
      }),
    });
    const conn = await completeConnect(
      new URLSearchParams({ code: 'auth-code', state: 's' }),
      ctxWith(fetchFn),
    );
    expect(conn).toEqual({
      provider: 'linear',
      account_id: ORG,
      account_name: 'Acme',
      secret: {
        access_token: 'lin_at_1',
        refresh_token: 'lin_rt_1',
        expires_at: String(NOW + 86_399_000),
        app_user_id: APP,
      },
    });
    expect(Object.fromEntries(calls[0]!.form!)).toEqual({
      grant_type: 'authorization_code',
      code: 'auth-code',
      redirect_uri: 'https://api.theodore.test/v1/automation/callback/linear',
      client_id: 'lin_client',
      client_secret: 'lin_client_secret',
    });
    expect(calls[1]!.auth).toBe('Bearer lin_at_1');
  });

  it('a refused exchange is a 502 automation.provider, a denial a 400', async () => {
    const ctx = ctxWith(fakeLinear().fetchFn);
    await expect(
      completeConnect(new URLSearchParams({ code: 'x' }), ctx),
    ).rejects.toMatchObject({ status: 502, code: 'automation.provider' });
    await expect(
      completeConnect(new URLSearchParams({ error: 'access_denied' }), ctx),
    ).rejects.toBeInstanceOf(CloudError);
    await expect(
      completeConnect(new URLSearchParams({}), ctx),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('lists teams across pages', async () => {
    const { calls, fetchFn } = fakeLinear({
      TheodoreTeams: (v) =>
        v.after
          ? {
              teams: {
                nodes: [{ id: 't2', key: 'OPS', name: 'Ops' }],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            }
          : {
              teams: {
                nodes: [{ id: 't1', key: 'ENG', name: 'Engineering' }],
                pageInfo: { hasNextPage: true, endCursor: 'cur' },
              },
            },
    });
    expect(await listTeams(ORG, ctxWith(fetchFn))).toEqual([
      { id: 't1', key: 'ENG', name: 'Engineering' },
      { id: 't2', key: 'OPS', name: 'Ops' },
    ]);
    expect(calls.map((c) => c.variables)).toEqual([
      { after: null },
      { after: 'cur' },
    ]);
  });

  it('authorize is always true', async () => {
    const t = (await triggers(sessionEvent('created')))[0]!;
    expect(
      await linearProvider().authorize(t, ctxWith(fakeLinear().fetchFn)),
    ).toBe(true);
  });
});

describe('stripMention', () => {
  it('strips plain and linked mentions', () => {
    expect(stripMention('@Theodore fix it')).toBe('fix it');
    expect(
      stripMention('[@Theodore](https://linear.app/acme/profiles/theodore) go'),
    ).toBe('go');
  });
});
