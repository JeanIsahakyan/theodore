/**
 * The Slack provider (docs/automation.md): `/theodore [owner/repo] <task>`
 * and `@Theodore <task>` start a run; the run's status is one message in
 * the thread, posted once and edited after.
 *
 * ```text
 * POST …/webhooks/slack          (JSON, Events API) ─┐
 * POST …/webhooks/slack/command  (form, slash cmd)  ─┴▶ handleWebhook
 *    verify v0 signature + timestamp ─▶ 401 automation.bad_signature
 *    url_verification ─▶ the challenge
 *    event / command  ─▶ 200 at once (command: ephemeral "On it…")
 *                        + triggers (delivery_id = event_id / trigger_id)
 * report: reply {team, channel, thread_ts?, ts?}
 *    no ts ─▶ chat.postMessage (in thread_ts; none: a new root message)
 *    ts    ─▶ chat.update
 * ```
 *
 * Env: `SLACK_SIGNING_SECRET`, `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET`,
 * `AUTOMATION_PUBLIC_ORIGIN` (the API origin the OAuth redirect points at).
 */

import { CloudError, errorResponse, json } from '../../errors';
import type {
  Connection,
  Provider,
  ProviderContext,
  RunUpdate,
  RunView,
  Trigger,
  WebhookResult,
} from '../types';
import { SlackApiError, slackCall, slackForm } from './api';
import { esc, updateText } from './messages';
import { commandTrigger, eventBotUser, eventTrigger } from './parse';
import { verifySlackSignature } from './verify';

export { listBotChannels, type SlackChannel } from './api';
export { slackSignature } from './verify';

/** Slack bodies are small; anything bigger isn't Slack. */
export const MAX_BODY = 256 * 1024;

export const SLACK_SCOPES = [
  'commands',
  'app_mentions:read',
  'chat:write',
  'channels:history',
  'channels:read',
];

type Json = Record<string, unknown>;

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function fail(status: number, code: string, message: string): WebhookResult {
  return {
    response: errorResponse(new CloudError(status, code, message)),
    triggers: [],
  };
}

const ok = (): WebhookResult => ({
  response: new Response(null, { status: 200 }),
  triggers: [],
});

async function readText(req: Request, max: number): Promise<string | null> {
  const reader = req.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    bytes.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

function isCommand(req: Request): boolean {
  const path = new URL(req.url).pathname;
  const type = req.headers.get('content-type') ?? '';
  return (
    path.endsWith('/command') ||
    type.startsWith('application/x-www-form-urlencoded')
  );
}

async function handleWebhook(
  req: Request,
  ctx: ProviderContext,
): Promise<WebhookResult> {
  const secret = ctx.env.SLACK_SIGNING_SECRET;
  if (!secret) return fail(404, 'cloud.not_found', 'not found');
  if (req.method !== 'POST') {
    return fail(405, 'cloud.bad_request', 'POST only');
  }
  const body = await readText(req, MAX_BODY);
  if (body === null) {
    return fail(413, 'cloud.too_large', 'request body too large');
  }
  if (!(await verifySlackSignature(secret, req.headers, body, ctx.now()))) {
    ctx.log('automation.slack.bad_signature', {});
    return fail(401, 'automation.bad_signature', 'bad signature');
  }

  if (isCommand(req)) {
    const result = commandTrigger(new URLSearchParams(body));
    if (!result) return fail(400, 'cloud.bad_request', 'not a slash command');
    if ('ephemeral' in result) {
      return {
        response: json({ response_type: 'ephemeral', text: result.ephemeral }),
        triggers: [],
      };
    }
    ctx.log('automation.slack.command', {
      account_id: result.trigger.account_id,
      with_repo: result.trigger.repo !== null,
    });
    return {
      response: json({
        response_type: 'ephemeral',
        text: 'On it… I’ll post updates in this channel.',
      }),
      triggers: [result.trigger],
    };
  }

  let payload: Json;
  try {
    const parsed: unknown = JSON.parse(body);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('not an object');
    }
    payload = parsed as Json;
  } catch {
    return fail(400, 'cloud.bad_request', 'body is not a JSON object');
  }

  if (payload.type === 'url_verification') {
    return {
      response: new Response(str(payload.challenge), {
        status: 200,
        headers: { 'content-type': 'text/plain' },
      }),
      triggers: [],
    };
  }
  if (payload.type !== 'event_callback') return ok();

  let botUser = eventBotUser(payload);
  if (!botUser) {
    const conn = await ctx.connection(str(payload.team_id));
    botUser = conn?.secret.bot_user_id || null;
  }
  const trigger = eventTrigger(payload, botUser);
  const retry = req.headers.get('x-slack-retry-num');
  if (trigger) {
    // A retry carries the same event_id: the core's (provider,
    // delivery_id) idempotency drops it if the first one got through.
    ctx.log('automation.slack.event', {
      account_id: trigger.account_id,
      kind: trigger.kind,
      retry: retry ? Number(retry) : 0,
    });
  }
  return { response: ok().response, triggers: trigger ? [trigger] : [] };
}

/** Post a new message or edit the one in `reply.ts`. */
async function report(
  run: RunView,
  update: RunUpdate,
  reply: Json,
  ctx: ProviderContext,
): Promise<Json> {
  const team = str(reply.team);
  const channel = str(reply.channel);
  if (!team || !channel) {
    ctx.log('automation.slack.report_failed', {
      run: run.id,
      code: 'no_channel',
    });
    return reply;
  }
  let token = '';
  try {
    token = (await ctx.connection(team))?.secret.bot_token ?? '';
  } catch {
    token = '';
  }
  if (!token) {
    ctx.log('automation.slack.report_failed', {
      run: run.id,
      code: 'not_connected',
    });
    return reply;
  }

  let text = updateText(run, update);
  const ts = str(reply.ts);
  const threadTs = str(reply.thread_ts);
  // A slash command's message is the thread's root: it says what was asked.
  if (str(reply.user) && str(reply.task)) {
    text = `<@${str(reply.user)}>: ${escTask(str(reply.task))}\n${text}`;
  }

  try {
    if (ts) {
      try {
        await slackCall(ctx.fetch, token, 'chat.update', { channel, ts, text });
        return reply;
      } catch (e) {
        // Deleted by someone: post a fresh one below.
        if (!(
          e instanceof SlackApiError && e.slackCode === 'message_not_found'
        )) {
          throw e;
        }
      }
    }
    const args: Json = { channel, text, unfurl_links: false };
    if (threadTs) args.thread_ts = threadTs;
    const res = await slackCall(ctx.fetch, token, 'chat.postMessage', args);
    const newTs = str(res.ts);
    const next: Json = {
      ...reply,
      channel: str(res.channel) || channel,
      ts: newTs,
    };
    if (!threadTs && newTs) {
      // The slash command's message is now the thread's root.
      next.thread_ts = newTs;
      next.thread_key = `slack:${team}:${str(next.channel)}:${newTs}`;
    }
    return next;
  } catch (e) {
    const code = e instanceof SlackApiError ? e.slackCode : 'network';
    ctx.log('automation.slack.report_failed', { run: run.id, code });
    if (code === 'not_in_channel' || code === 'channel_not_found') {
      await tellViaResponseUrl(ctx, reply, text);
    }
    return reply;
  }
}

function escTask(task: string): string {
  return `_${esc(task.length > 300 ? task.slice(0, 299) + '…' : task)}_`;
}

/** The bot isn't in the channel: tell the person who ran the command. */
async function tellViaResponseUrl(
  ctx: ProviderContext,
  reply: Json,
  text: string,
): Promise<void> {
  const url = str(reply.response_url);
  if (!url.startsWith('https://hooks.slack.com/')) return;
  try {
    await ctx.fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        response_type: 'ephemeral',
        text: `${text}\n_Invite @Theodore to this channel to get updates here._`,
      }),
    });
  } catch {
    ctx.log('automation.slack.report_failed', { code: 'response_url' });
  }
}

function redirectUri(ctx: ProviderContext): string {
  const origin = (ctx.env.AUTOMATION_PUBLIC_ORIGIN ?? '').replace(/\/+$/, '');
  if (!origin.startsWith('https://') && !origin.startsWith('http://')) {
    throw new CloudError(404, 'cloud.not_found', 'slack is not configured');
  }
  return `${origin}/v1/automation/callback/slack`;
}

function connectUrl(state: string, ctx: ProviderContext): string {
  const clientId = ctx.env.SLACK_CLIENT_ID;
  if (!clientId) {
    throw new CloudError(404, 'cloud.not_found', 'slack is not configured');
  }
  const q = new URLSearchParams({
    client_id: clientId,
    scope: SLACK_SCOPES.join(','),
    redirect_uri: redirectUri(ctx),
    state,
  });
  return `https://slack.com/oauth/v2/authorize?${q.toString()}`;
}

async function completeConnect(
  params: URLSearchParams,
  ctx: ProviderContext,
): Promise<Omit<Connection, 'org_id' | 'user_id' | 'connected_ms'>> {
  const clientId = ctx.env.SLACK_CLIENT_ID;
  const clientSecret = ctx.env.SLACK_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    throw new CloudError(404, 'cloud.not_found', 'slack is not configured');
  }
  if (params.get('error')) {
    throw new CloudError(
      400,
      'automation.connect_denied',
      'the Slack install was cancelled',
    );
  }
  const code = params.get('code');
  if (!code) {
    throw new CloudError(400, 'cloud.bad_request', 'missing code');
  }
  let res: Json;
  try {
    res = await slackForm(ctx.fetch, 'oauth.v2.access', {
      client_id: clientId,
      client_secret: clientSecret,
      code,
      redirect_uri: redirectUri(ctx),
    });
  } catch (e) {
    const slackCode = e instanceof SlackApiError ? e.slackCode : 'network';
    ctx.log('automation.slack.connect_failed', { code: slackCode });
    throw new CloudError(
      502,
      'automation.connect_failed',
      `Slack refused the install (${slackCode})`,
    );
  }
  const team = (res.team ?? {}) as Json;
  const teamId = str(team.id);
  const botToken = str(res.access_token);
  const botUser = str(res.bot_user_id);
  if (!teamId || !botToken.startsWith('xoxb-') || !botUser) {
    ctx.log('automation.slack.connect_failed', { code: 'no_bot_token' });
    throw new CloudError(
      502,
      'automation.connect_failed',
      'Slack gave no bot token for a workspace',
    );
  }
  return {
    provider: 'slack',
    account_id: teamId,
    account_name: str(team.name) || teamId,
    secret: { bot_token: botToken, bot_user_id: botUser },
  };
}

export function slackProvider(): Provider {
  return {
    id: 'slack',
    handleWebhook,
    // Identity (Slack user ─▶ Theodore user) is the core's check.
    authorize: async (_trigger: Trigger) => true,
    report,
    connectUrl,
    completeConnect,
  };
}
