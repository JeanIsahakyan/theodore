import { describe, expect, it } from 'vitest';
import type {
  Connection,
  ProviderContext,
  RunUpdate,
  RunView,
  Trigger,
} from '../src/automation/types';
import {
  listBotChannels,
  slackProvider,
  slackSignature,
} from '../src/automation/slack/index';
import { title } from '../src/automation/slack/parse';

const SECRET = '8f742231b10e8888abcd99yyyzzz85a5';
const NOW = 1_796_000_000_000;
const TS = String(Math.floor(NOW / 1000));
const BOT = 'UBOT1';
const TEAM = 'T0001';
const TOKEN = 'xoxb-test-token';
const BASE = 'https://api.theodore.test/v1/automation/webhooks/slack';

interface Call {
  url: string;
  method: string;
  auth: string | null;
  body: Record<string, unknown>;
}

/** A fake Slack Web API: answers per method, records every call. */
function fakeSlack(
  answers: Record<string, Array<Record<string, unknown>>> = {},
) {
  const calls: Call[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    const raw = String(init?.body ?? '');
    const body = (headers.get('content-type') ?? '').startsWith(
      'application/json',
    )
      ? (JSON.parse(raw) as Record<string, unknown>)
      : Object.fromEntries(new URLSearchParams(raw));
    calls.push({
      url,
      method: url.replace('https://slack.com/api/', ''),
      auth: headers.get('authorization'),
      body,
    });
    if (url.startsWith('https://hooks.slack.com/')) {
      return new Response('ok');
    }
    const method = url.replace('https://slack.com/api/', '');
    const queue = answers[method];
    const next = queue && queue.length ? queue.shift()! : { ok: true };
    return new Response(JSON.stringify(next), {
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  return { calls, fetchFn };
}

function ctx(
  over: Partial<ProviderContext> = {},
  logs: Array<[string, Record<string, unknown>]> = [],
): ProviderContext {
  const conn: Connection = {
    provider: 'slack',
    account_id: TEAM,
    account_name: 'Acme',
    org_id: 'org_1',
    user_id: 'user_1',
    connected_ms: 1,
    secret: { bot_token: TOKEN, bot_user_id: BOT },
  };
  return {
    fetch: fakeSlack().fetchFn,
    now: () => NOW,
    env: {
      SLACK_SIGNING_SECRET: SECRET,
      SLACK_CLIENT_ID: '123.456',
      SLACK_CLIENT_SECRET: 'shh',
      AUTOMATION_PUBLIC_ORIGIN: 'https://api.theodore.test',
    },
    connection: async (id) => (id === TEAM ? conn : null),
    log: (event, fields) => logs.push([event, fields]),
    ...over,
  };
}

async function signed(
  body: string,
  opts: {
    path?: string;
    type?: string;
    ts?: string;
    secret?: string;
    headers?: Record<string, string>;
  } = {},
): Promise<Request> {
  const ts = opts.ts ?? TS;
  return new Request(BASE + (opts.path ?? ''), {
    method: 'POST',
    headers: {
      'content-type': opts.type ?? 'application/json',
      'x-slack-request-timestamp': ts,
      'x-slack-signature': await slackSignature(
        opts.secret ?? SECRET,
        ts,
        body,
      ),
      ...opts.headers,
    },
    body,
  });
}

function eventBody(event: Record<string, unknown>, eventId = 'Ev0001'): string {
  return JSON.stringify({
    token: 'legacy',
    team_id: TEAM,
    api_app_id: 'A0001',
    event: { team: TEAM, ...event },
    type: 'event_callback',
    event_id: eventId,
    event_time: Number(TS),
    authorizations: [
      {
        enterprise_id: null,
        team_id: TEAM,
        user_id: BOT,
        is_bot: true,
        is_enterprise_install: false,
      },
    ],
    is_ext_shared_channel: false,
  });
}

function mention(text: string, extra: Record<string, unknown> = {}) {
  return {
    type: 'app_mention',
    user: 'U0USER',
    text,
    ts: '1796000000.000100',
    channel: 'C0CHAN',
    event_ts: '1796000000.000100',
    ...extra,
  };
}

function commandBody(text: string): string {
  return new URLSearchParams({
    token: 'legacy',
    team_id: TEAM,
    team_domain: 'acme',
    channel_id: 'C0CHAN',
    channel_name: 'dev',
    user_id: 'U0USER',
    user_name: 'ana',
    command: '/theodore',
    text,
    api_app_id: 'A0001',
    is_enterprise_install: 'false',
    response_url: 'https://hooks.slack.com/commands/T0001/1/abc',
    trigger_id: '13345224609.738474920.8088930838d88f008e0',
  }).toString();
}

const provider = slackProvider();

describe('slack signature', () => {
  it('accepts a valid signature and answers url_verification', async () => {
    const body = JSON.stringify({
      token: 'legacy',
      challenge: '3eZbrw1aBm2rZgRNFdxV2595E9CY3gmdALWMmHkvFXO7tYXAYM8P',
      type: 'url_verification',
    });
    const res = await provider.handleWebhook(await signed(body), ctx());
    expect(res.response.status).toBe(200);
    expect(await res.response.text()).toBe(
      '3eZbrw1aBm2rZgRNFdxV2595E9CY3gmdALWMmHkvFXO7tYXAYM8P',
    );
    expect(res.triggers).toEqual([]);
  });

  it('rejects a wrong secret', async () => {
    const res = await provider.handleWebhook(
      await signed(eventBody(mention(`<@${BOT}> hi`)), { secret: 'other' }),
      ctx(),
    );
    expect(res.response.status).toBe(401);
    expect(await res.response.json()).toEqual({
      error: { code: 'automation.bad_signature', message: 'bad signature' },
    });
    expect(res.triggers).toEqual([]);
  });

  it('rejects a tampered body', async () => {
    const req = await signed(eventBody(mention(`<@${BOT}> hi`)));
    const tampered = new Request(req.url, {
      method: 'POST',
      headers: req.headers,
      body: eventBody(mention(`<@${BOT}> rm -rf`)),
    });
    const res = await provider.handleWebhook(tampered, ctx());
    expect(res.response.status).toBe(401);
  });

  it('rejects a timestamp more than 5 minutes off, either way', async () => {
    for (const off of [-301, 301]) {
      const ts = String(Number(TS) + off);
      const res = await provider.handleWebhook(
        await signed(eventBody(mention(`<@${BOT}> hi`)), { ts }),
        ctx(),
      );
      expect(res.response.status).toBe(401);
    }
    const ok = await provider.handleWebhook(
      await signed(eventBody(mention(`<@${BOT}> hi`)), {
        ts: String(Number(TS) - 299),
      }),
      ctx(),
    );
    expect(ok.response.status).toBe(200);
  });

  it('rejects missing or malformed signature headers', async () => {
    const body = eventBody(mention(`<@${BOT}> hi`));
    for (const headers of <Array<Record<string, string>>>[
      {},
      { 'x-slack-request-timestamp': TS },
      { 'x-slack-request-timestamp': TS, 'x-slack-signature': 'v0=zz' },
      { 'x-slack-request-timestamp': 'abc', 'x-slack-signature': 'v0=00' },
      {
        'x-slack-request-timestamp': TS,
        'x-slack-signature': 'v1=' + '0'.repeat(64),
      },
    ]) {
      const res = await provider.handleWebhook(
        new Request(BASE, { method: 'POST', headers, body }),
        ctx(),
      );
      expect(res.response.status).toBe(401);
    }
  });

  it('is off (404) without a signing secret', async () => {
    const res = await provider.handleWebhook(
      await signed(eventBody(mention(`<@${BOT}> hi`))),
      ctx({ env: {} }),
    );
    expect(res.response.status).toBe(404);
  });
});

describe('slack events', () => {
  it('app_mention ─▶ start with the mention stripped', async () => {
    const logs: Array<[string, Record<string, unknown>]> = [];
    const res = await provider.handleWebhook(
      await signed(
        eventBody(mention(`<@${BOT}> fix the login &amp; signup &lt;now&gt;`)),
      ),
      ctx({}, logs),
    );
    expect(res.response.status).toBe(200);
    expect(res.triggers).toEqual<Trigger[]>([
      {
        provider: 'slack',
        delivery_id: 'Ev0001',
        account_id: TEAM,
        actor: { external_id: `${TEAM}:U0USER`, login: 'U0USER' },
        kind: 'start',
        task: 'fix the login & signup <now>',
        thread_key: `slack:${TEAM}:C0CHAN:1796000000.000100`,
        repo: null,
        source: {
          kind: 'slack',
          url: `https://slack.com/app_redirect?team=${TEAM}&channel=C0CHAN`,
          title: 'fix the login & signup <now>',
          repo: null,
          branch: null,
          base: null,
        },
        reply: {
          team: TEAM,
          channel: 'C0CHAN',
          thread_ts: '1796000000.000100',
        },
      },
    ]);
    // Never the text, never a token.
    expect(JSON.stringify(logs)).not.toContain('login');
    expect(JSON.stringify(logs)).not.toContain(TOKEN);
  });

  it('a mention inside a thread keys on the thread root', async () => {
    const res = await provider.handleWebhook(
      await signed(
        eventBody(
          mention(`also add tests <@${BOT}>`, {
            ts: '1796000100.000200',
            thread_ts: '1796000000.000100',
          }),
        ),
      ),
      ctx(),
    );
    expect(res.triggers[0]).toMatchObject({
      kind: 'start',
      task: 'also add tests',
      thread_key: `slack:${TEAM}:C0CHAN:1796000000.000100`,
      reply: { thread_ts: '1796000000.000100' },
    });
  });

  it('"@Theodore stop" ─▶ stop', async () => {
    const res = await provider.handleWebhook(
      await signed(
        eventBody(
          mention(`<@${BOT}> stop`, { thread_ts: '1796000000.000001' }),
        ),
      ),
      ctx(),
    );
    expect(res.triggers[0]).toMatchObject({
      kind: 'stop',
      task: '',
      thread_key: `slack:${TEAM}:C0CHAN:1796000000.000001`,
    });
  });

  it('"stop" alone in a thread ─▶ stop; other thread chatter ─▶ nothing', async () => {
    const msg = (text: string) =>
      eventBody(
        {
          type: 'message',
          channel: 'C0CHAN',
          user: 'U0USER',
          text,
          ts: '1796000100.000300',
          thread_ts: '1796000000.000100',
          channel_type: 'channel',
        },
        'Ev0002',
      );
    const stop = await provider.handleWebhook(await signed(msg('Stop')), ctx());
    expect(stop.triggers).toHaveLength(1);
    expect(stop.triggers[0]).toMatchObject({
      kind: 'stop',
      delivery_id: 'Ev0002',
      thread_key: `slack:${TEAM}:C0CHAN:1796000000.000100`,
    });
    const chatter = await provider.handleWebhook(
      await signed(msg('looks good')),
      ctx(),
    );
    expect(chatter.triggers).toEqual([]);
    // Mentions arrive again as app_mention: not twice.
    const mentioned = await provider.handleWebhook(
      await signed(msg(`<@${BOT}> also fix the footer`)),
      ctx(),
    );
    expect(mentioned.triggers).toEqual([]);
  });

  it('a top-level "stop" message (no thread) is not a trigger', async () => {
    const res = await provider.handleWebhook(
      await signed(
        eventBody({
          type: 'message',
          channel: 'C0CHAN',
          user: 'U0USER',
          text: 'stop',
          ts: '1796000100.000300',
        }),
      ),
      ctx(),
    );
    expect(res.triggers).toEqual([]);
  });

  it('ignores bots, subtypes, our own messages and empty mentions', async () => {
    for (const event of [
      mention(`<@${BOT}> do it`, { bot_id: 'B0OTHER' }),
      mention(`<@${BOT}> do it`, { subtype: 'message_changed' }),
      mention(`<@${BOT}> do it`, { user: BOT }),
      mention(`<@${BOT}>`),
      { type: 'reaction_added', user: 'U0USER', ts: '1.2', channel: 'C0CHAN' },
    ]) {
      const res = await provider.handleWebhook(
        await signed(eventBody(event)),
        ctx(),
      );
      expect(res.response.status).toBe(200);
      expect(res.triggers).toEqual([]);
    }
  });

  it('falls back to the connection for the bot user id', async () => {
    const body = JSON.parse(eventBody(mention(`<@${BOT}> ship it`))) as Record<
      string,
      unknown
    >;
    delete body.authorizations;
    const res = await provider.handleWebhook(
      await signed(JSON.stringify(body)),
      ctx(),
    );
    expect(res.triggers[0]?.task).toBe('ship it');
  });

  it('a retry passes the same event_id through to the core', async () => {
    const body = eventBody(mention(`<@${BOT}> retry me`), 'Ev0009');
    const res = await provider.handleWebhook(
      await signed(body, {
        headers: {
          'x-slack-retry-num': '1',
          'x-slack-retry-reason': 'http_timeout',
        },
      }),
      ctx(),
    );
    expect(res.response.status).toBe(200);
    expect(res.triggers[0]?.delivery_id).toBe('Ev0009');
  });

  it('a signed body that is not JSON is a 400', async () => {
    const res = await provider.handleWebhook(await signed('nope'), ctx());
    expect(res.response.status).toBe(400);
  });
});

describe('slack slash command', () => {
  const TRIGGER = '13345224609.738474920.8088930838d88f008e0';

  it('answers ephemeral "On it" at once and starts with the repo', async () => {
    const res = await provider.handleWebhook(
      await signed(commandBody('acme/web  fix the login redirect'), {
        path: '/command',
        type: 'application/x-www-form-urlencoded',
      }),
      ctx(),
    );
    expect(res.response.status).toBe(200);
    const answer = (await res.response.json()) as Record<string, string>;
    expect(answer.response_type).toBe('ephemeral');
    expect(answer.text).toMatch(/^On it/);
    expect(res.triggers).toEqual<Trigger[]>([
      {
        provider: 'slack',
        delivery_id: TRIGGER,
        account_id: TEAM,
        actor: { external_id: `${TEAM}:U0USER`, login: 'ana' },
        kind: 'start',
        task: 'fix the login redirect',
        thread_key: `slack:${TEAM}:C0CHAN:cmd:${TRIGGER}`,
        repo: 'acme/web',
        source: {
          kind: 'slack',
          url: `https://slack.com/app_redirect?team=${TEAM}&channel=C0CHAN`,
          title: 'fix the login redirect',
          repo: 'acme/web',
          branch: null,
          base: null,
        },
        reply: {
          team: TEAM,
          channel: 'C0CHAN',
          user: 'U0USER',
          task: 'fix the login redirect',
          response_url: 'https://hooks.slack.com/commands/T0001/1/abc',
        },
      },
    ]);
  });

  it('without owner/repo the repo is null (the channel decides)', async () => {
    const res = await provider.handleWebhook(
      await signed(commandBody('bump deps and open a PR'), {
        path: '/command',
        type: 'application/x-www-form-urlencoded',
      }),
      ctx(),
    );
    expect(res.triggers[0]).toMatchObject({
      repo: null,
      task: 'bump deps and open a PR',
    });
  });

  it('tells it apart by path even without a form content type', async () => {
    const res = await provider.handleWebhook(
      await signed(commandBody('do a thing'), {
        path: '/command',
        type: 'text/plain',
      }),
      ctx(),
    );
    expect(res.triggers[0]?.task).toBe('do a thing');
  });

  it('empty text or a bare repo ─▶ usage, no trigger', async () => {
    for (const text of ['', '   ', 'acme/web']) {
      const res = await provider.handleWebhook(
        await signed(commandBody(text), {
          path: '/command',
          type: 'application/x-www-form-urlencoded',
        }),
        ctx(),
      );
      const answer = (await res.response.json()) as Record<string, string>;
      expect(answer.response_type).toBe('ephemeral');
      expect(answer.text).toContain('Usage');
      expect(res.triggers).toEqual([]);
    }
  });

  it('"/theodore stop" points at the thread, no trigger', async () => {
    const res = await provider.handleWebhook(
      await signed(commandBody('stop'), {
        path: '/command',
        type: 'application/x-www-form-urlencoded',
      }),
      ctx(),
    );
    expect(res.triggers).toEqual([]);
    expect(((await res.response.json()) as { text: string }).text).toContain(
      'thread',
    );
  });

  it('a bad signature on a command is a 401', async () => {
    const res = await provider.handleWebhook(
      await signed(commandBody('x'), {
        path: '/command',
        type: 'application/x-www-form-urlencoded',
        secret: 'wrong',
      }),
      ctx(),
    );
    expect(res.response.status).toBe(401);
    expect(res.triggers).toEqual([]);
  });
});

function run(over: Partial<RunView> = {}): RunView {
  return {
    id: 'run_1',
    org_id: 'org_1',
    user_id: 'user_1',
    provider: 'slack',
    thread_key: `slack:${TEAM}:C0CHAN:1796000000.000100`,
    repo: 'acme/web',
    title: 'fix the login',
    url: 'https://slack.com/app_redirect?team=T0001&channel=C0CHAN',
    status: 'running',
    space: 'rs_1',
    device: { id: 'd1', kind: 'cloud', name: 'Cloud' },
    pr_url: null,
    error: null,
    created_ms: 1,
    updated_ms: 1,
    ...over,
  };
}

describe('slack report', () => {
  it('posts in the thread first, then edits that message', async () => {
    const slack = fakeSlack({
      'chat.postMessage': [
        { ok: true, channel: 'C0CHAN', ts: '1796000001.000500' },
      ],
    });
    const c = ctx({ fetch: slack.fetchFn });
    const reply0 = {
      team: TEAM,
      channel: 'C0CHAN',
      thread_ts: '1796000000.000100',
    };
    const reply1 = await provider.report(
      run(),
      { kind: 'accepted' },
      reply0,
      c,
    );
    expect(reply1).toEqual({ ...reply0, ts: '1796000001.000500' });
    expect(slack.calls[0]).toMatchObject({
      method: 'chat.postMessage',
      auth: `Bearer ${TOKEN}`,
      body: {
        channel: 'C0CHAN',
        thread_ts: '1796000000.000100',
        text: '👀 On it',
      },
    });

    const reply2 = await provider.report(
      run(),
      { kind: 'pr', pr_url: 'https://github.com/acme/web/pull/7' },
      reply1,
      c,
    );
    expect(reply2).toEqual(reply1);
    expect(slack.calls[1]).toMatchObject({
      method: 'chat.update',
      body: {
        channel: 'C0CHAN',
        ts: '1796000001.000500',
        text: '🔀 Opened <https://github.com/acme/web/pull/7|https://github.com/acme/web/pull/7>',
      },
    });
  });

  it('a slash command posts the root message and returns the real thread key', async () => {
    const slack = fakeSlack({
      'chat.postMessage': [{ ok: true, channel: 'C0CHAN', ts: '1796000002.1' }],
    });
    const reply0 = {
      team: TEAM,
      channel: 'C0CHAN',
      user: 'U0USER',
      task: 'fix <the> login',
      response_url: 'https://hooks.slack.com/commands/T0001/1/abc',
    };
    const reply1 = await provider.report(
      run({ thread_key: `slack:${TEAM}:C0CHAN:cmd:x` }),
      { kind: 'accepted' },
      reply0,
      ctx({ fetch: slack.fetchFn }),
    );
    expect(slack.calls[0]!.body).toMatchObject({
      channel: 'C0CHAN',
      text: '<@U0USER>: _fix &lt;the&gt; login_\n👀 On it',
    });
    expect(slack.calls[0]!.body.thread_ts).toBeUndefined();
    expect(reply1).toEqual({
      ...reply0,
      ts: '1796000002.1',
      thread_ts: '1796000002.1',
      thread_key: `slack:${TEAM}:C0CHAN:1796000002.1`,
    });

    await provider.report(
      run(),
      { kind: 'stopped' },
      reply1,
      ctx({ fetch: slack.fetchFn }),
    );
    expect(slack.calls[1]).toMatchObject({
      method: 'chat.update',
      body: {
        ts: '1796000002.1',
        text: '<@U0USER>: _fix &lt;the&gt; login_\n⏹️ Stopped',
      },
    });
  });

  it('a deleted message is posted again', async () => {
    const slack = fakeSlack({
      'chat.update': [{ ok: false, error: 'message_not_found' }],
      'chat.postMessage': [{ ok: true, channel: 'C0CHAN', ts: '9.9' }],
    });
    const reply = await provider.report(
      run(),
      { kind: 'stopped' },
      { team: TEAM, channel: 'C0CHAN', thread_ts: '1.1', ts: '2.2' },
      ctx({ fetch: slack.fetchFn }),
    );
    expect(slack.calls.map((c) => c.method)).toEqual([
      'chat.update',
      'chat.postMessage',
    ]);
    expect(reply.ts).toBe('9.9');
  });

  it('logs Slack errors without throwing, tells the commander if not in channel', async () => {
    const logs: Array<[string, Record<string, unknown>]> = [];
    const slack = fakeSlack({
      'chat.postMessage': [{ ok: false, error: 'not_in_channel' }],
    });
    const reply0 = {
      team: TEAM,
      channel: 'C0CHAN',
      user: 'U0USER',
      task: 't',
      response_url: 'https://hooks.slack.com/commands/T0001/1/abc',
    };
    const reply = await provider.report(
      run(),
      { kind: 'accepted' },
      reply0,
      ctx({ fetch: slack.fetchFn }, logs),
    );
    expect(reply).toEqual(reply0);
    expect(logs).toContainEqual([
      'automation.slack.report_failed',
      { run: 'run_1', code: 'not_in_channel' },
    ]);
    expect(slack.calls[1]!.url).toBe(reply0.response_url);
    expect(slack.calls[1]!.body.response_type).toBe('ephemeral');
    expect(JSON.stringify(logs)).not.toContain(TOKEN);
  });

  it('a network error is logged, not thrown', async () => {
    const logs: Array<[string, Record<string, unknown>]> = [];
    const reply = await provider.report(
      run(),
      { kind: 'accepted' },
      { team: TEAM, channel: 'C0CHAN', thread_ts: '1.1' },
      ctx(
        {
          fetch: (async () => {
            throw new Error('boom');
          }) as typeof fetch,
        },
        logs,
      ),
    );
    expect(reply).toEqual({ team: TEAM, channel: 'C0CHAN', thread_ts: '1.1' });
    expect(logs[0]).toEqual([
      'automation.slack.report_failed',
      { run: 'run_1', code: 'network' },
    ]);
  });

  it('no connection: logged, nothing sent', async () => {
    const logs: Array<[string, Record<string, unknown>]> = [];
    const slack = fakeSlack();
    await provider.report(
      run(),
      { kind: 'accepted' },
      { team: 'TOTHER', channel: 'C0CHAN', thread_ts: '1.1' },
      ctx({ fetch: slack.fetchFn }, logs),
    );
    expect(slack.calls).toEqual([]);
    expect(logs[0]![1].code).toBe('not_connected');
  });

  it('words for every update', async () => {
    const texts: string[] = [];
    const slack = fakeSlack();
    const updates: Array<[RunUpdate, Partial<RunView>]> = [
      [
        {
          kind: 'started',
          device_name: 'Cloud',
          space_url: 'https://theodore.cloud/s/1',
        },
        {},
      ],
      [
        {
          kind: 'started',
          device_name: 'Ana’s Mac',
          space_url: 'https://theodore.cloud/s/1',
        },
        { device: { id: 'd', kind: 'computer', name: 'Ana’s Mac' } },
      ],
      [
        {
          kind: 'question',
          text: 'Which branch?',
          space_url: 'https://theodore.cloud/s/1',
        },
        {},
      ],
      [
        {
          kind: 'finished',
          summary: 'Fixed the redirect.',
          pr_url: 'https://github.com/acme/web/pull/7',
        },
        {},
      ],
      [{ kind: 'finished', summary: '', pr_url: null }, {}],
      [{ kind: 'failed', code: 'fleet.offline' }, {}],
      [
        {
          kind: 'refused',
          code: 'automation.not_linked',
          link: 'https://theodore.cloud/link?x=1',
        },
        {},
      ],
      [{ kind: 'refused', code: 'automation.not_allowed', link: null }, {}],
      [
        {
          kind: 'refused',
          code: 'automation.not_enabled',
          link: 'https://theodore.cloud/settings',
        },
        {},
      ],
      [
        { kind: 'refused', code: 'automation.not_enabled', link: null },
        { repo: '' },
      ],
      [{ kind: 'refused', code: 'automation.no_target', link: null }, {}],
      [
        {
          kind: 'refused',
          code: 'plan.limit_reached',
          link: 'https://theodore.cloud/pricing',
        },
        {},
      ],
    ];
    for (const [u, r] of updates) {
      await provider.report(
        run(r),
        u,
        { team: TEAM, channel: 'C0CHAN', thread_ts: '1.1' },
        ctx({ fetch: slack.fetchFn }),
      );
      texts.push(String(slack.calls.at(-1)!.body.text));
    }
    expect(texts).toEqual([
      '⚙️ Running in the cloud — <https://theodore.cloud/s/1|open in Theodore>',
      '⚙️ Running on Ana’s Mac — <https://theodore.cloud/s/1|open in Theodore>',
      '❓ Waiting for an answer: Which branch? — <https://theodore.cloud/s/1|answer in Theodore>',
      '✅ Fixed the redirect.\n<https://github.com/acme/web/pull/7|https://github.com/acme/web/pull/7>',
      '✅ Done.',
      '❌ Failed (`fleet.offline`)',
      '🔗 Link your Slack account to Theodore first: <https://theodore.cloud/link?x=1|link it>, then ask again.',
      "🚫 You can't start work on `acme/web`.",
      '⚪ Automation is off for `acme/web`. <https://theodore.cloud/settings|Turn it on>, then ask again.',
      '⚪ No repo for this channel. Use `/theodore owner/repo <task>` or map this channel to a repo.',
      '💤 Nowhere to run this: no cloud host and no computer online.',
      '⭐ Automation needs Theodore Pro or Team. <https://theodore.cloud/pricing|Upgrade>',
    ]);
  });
});

describe('slack connect', () => {
  it('builds the OAuth v2 authorize URL', () => {
    const url = new URL(provider.connectUrl('signed.state', ctx()));
    expect(url.origin + url.pathname).toBe(
      'https://slack.com/oauth/v2/authorize',
    );
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: '123.456',
      scope:
        'commands,app_mentions:read,chat:write,channels:history,channels:read',
      redirect_uri: 'https://api.theodore.test/v1/automation/callback/slack',
      state: 'signed.state',
    });
  });

  it('is not configured without a client id or origin', () => {
    expect(() =>
      provider.connectUrl(
        's',
        ctx({ env: { AUTOMATION_PUBLIC_ORIGIN: 'https://a' } }),
      ),
    ).toThrow(/not configured/);
    expect(() =>
      provider.connectUrl('s', ctx({ env: { SLACK_CLIENT_ID: '1' } })),
    ).toThrow(/not configured/);
  });

  it('exchanges the code through oauth.v2.access', async () => {
    const slack = fakeSlack({
      'oauth.v2.access': [
        {
          ok: true,
          access_token: 'xoxb-fake-oauth-bot-token',
          token_type: 'bot',
          scope:
            'commands,app_mentions:read,chat:write,channels:history,channels:read',
          bot_user_id: 'U0KRQLJ9H',
          app_id: 'A0KRD7HC3',
          team: { name: 'Slack Softball Team', id: 'T9TK3CUKW' },
          enterprise: null,
          authed_user: { id: 'U1234' },
        },
      ],
    });
    const conn = await provider.completeConnect(
      new URLSearchParams({ code: 'c0de', state: 's' }),
      ctx({ fetch: slack.fetchFn }),
    );
    expect(conn).toEqual({
      provider: 'slack',
      account_id: 'T9TK3CUKW',
      account_name: 'Slack Softball Team',
      secret: {
        bot_token: 'xoxb-fake-oauth-bot-token',
        bot_user_id: 'U0KRQLJ9H',
      },
    });
    expect(slack.calls[0]).toMatchObject({
      method: 'oauth.v2.access',
      body: {
        client_id: '123.456',
        client_secret: 'shh',
        code: 'c0de',
        redirect_uri: 'https://api.theodore.test/v1/automation/callback/slack',
      },
    });
  });

  it('a denied install or a Slack error is a CloudError', async () => {
    await expect(
      provider.completeConnect(
        new URLSearchParams({ error: 'access_denied', state: 's' }),
        ctx(),
      ),
    ).rejects.toMatchObject({ code: 'automation.connect_denied', status: 400 });
    await expect(
      provider.completeConnect(new URLSearchParams({ state: 's' }), ctx()),
    ).rejects.toMatchObject({ code: 'cloud.bad_request' });
    const logs: Array<[string, Record<string, unknown>]> = [];
    const slack = fakeSlack({
      'oauth.v2.access': [{ ok: false, error: 'invalid_code' }],
    });
    await expect(
      provider.completeConnect(
        new URLSearchParams({ code: 'bad' }),
        ctx({ fetch: slack.fetchFn }, logs),
      ),
    ).rejects.toMatchObject({ code: 'automation.connect_failed', status: 502 });
    expect(logs).toEqual([
      ['automation.slack.connect_failed', { code: 'invalid_code' }],
    ]);
  });

  it('authorize is always true (identity is the core’s)', async () => {
    expect(await provider.authorize({} as Trigger, ctx())).toBe(true);
  });
});

describe('listBotChannels', () => {
  it('pages through users.conversations', async () => {
    const slack = fakeSlack({
      'users.conversations': [
        {
          ok: true,
          channels: [
            { id: 'C1', name: 'dev', is_private: false },
            { id: 'C2', name: 'ops', is_private: false },
          ],
          response_metadata: { next_cursor: 'dGVhbTpDMDYxRkE1UEI=' },
        },
        {
          ok: true,
          channels: [{ id: 'C3', name: 'web' }],
          response_metadata: { next_cursor: '' },
        },
      ],
    });
    expect(await listBotChannels(slack.fetchFn, TOKEN)).toEqual([
      { id: 'C1', name: 'dev', is_private: false },
      { id: 'C2', name: 'ops', is_private: false },
      { id: 'C3', name: 'web', is_private: false },
    ]);
    expect(slack.calls[0]!.auth).toBe(`Bearer ${TOKEN}`);
    expect(slack.calls[0]!.body).toMatchObject({
      types: 'public_channel',
      exclude_archived: 'true',
    });
    expect(slack.calls[1]!.body.cursor).toBe('dGVhbTpDMDYxRkE1UEI=');
  });

  it('throws a SlackApiError with only Slack’s code', async () => {
    const slack = fakeSlack({
      'users.conversations': [{ ok: false, error: 'missing_scope' }],
    });
    await expect(listBotChannels(slack.fetchFn, TOKEN)).rejects.toMatchObject({
      slackCode: 'missing_scope',
    });
  });
});

describe('title', () => {
  it('is the first 80 characters, one line', () => {
    expect(title('a\nb')).toBe('a b');
    const t = title('x'.repeat(200));
    expect(t).toHaveLength(80);
    expect(t.endsWith('…')).toBe(true);
  });
});
