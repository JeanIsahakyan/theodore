/**
 * Slack payloads ─▶ `Trigger`s. Pure: no network, no clock.
 *
 * ```text
 * Events API (JSON)
 *   url_verification                       ─▶ echo the challenge
 *   event_callback
 *     app_mention  "<@BOT> fix the login"  ─▶ start  "fix the login"
 *     app_mention  "<@BOT> stop"           ─▶ stop
 *     message in a thread, "stop"          ─▶ stop  (no mention needed)
 *     message mentioning the bot           ─▶ nothing: app_mention covers it
 *     bot_id / subtype / not ours          ─▶ nothing
 * Slash command (form)
 *   /theodore [owner/repo] <task>          ─▶ start, 200 ephemeral "On it…"
 * ```
 *
 * `thread_key` is `slack:<team>:<channel>:<thread_ts or ts>` for events.
 * A slash command has no message yet: its key is
 * `slack:<team>:<channel>:cmd:<trigger_id>`, and `report(accepted)` posts the
 * root message and returns the real key in the reply state (`thread_key`),
 * so the core can move the run to it and later thread replies find the run.
 */

import type { Trigger } from '../types';

type Json = Record<string, unknown>;

/** A title is the task's first 80 characters. */
export const TITLE_MAX = 80;

const REPO_RE = /^([A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100})(?:\s+|$)/;

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

export function title(task: string): string {
  const one = task.replace(/\s+/g, ' ').trim();
  return one.length > TITLE_MAX ? one.slice(0, TITLE_MAX - 1) + '…' : one;
}

/** Where a thread can be opened when no permalink is known. */
export function channelUrl(team: string, channel: string): string {
  const q = new URLSearchParams({ team, channel });
  return `https://slack.com/app_redirect?${q.toString()}`;
}

/** `<@U123>` or `<@U123|name>` of this user. */
function mentionRe(user: string): RegExp {
  return new RegExp(`<@${user}(?:\\|[^>]*)?>`, 'g');
}

/**
 * The task text: the bot's mentions removed, Slack's link markup
 * (`<https://x|x>`, `<#C1|general>`) left as the person wrote it, entities
 * (`&amp;` `&lt;` `&gt;`) decoded, whitespace trimmed.
 */
export function stripMention(text: string, botUser: string | null): string {
  let t = text;
  if (botUser) {
    t = t.replace(mentionRe(botUser), ' ');
  } else {
    // Unknown bot id: the leading mention is the one that woke us.
    t = t.replace(/^\s*<@[A-Z0-9]+(?:\|[^>]*)?>/, ' ');
  }
  return t
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

function isStop(task: string): boolean {
  return /^stop[.!]?$/i.test(task.trim());
}

/** The bot user this event was delivered for (`authorizations[].user_id`). */
export function eventBotUser(payload: Json): string | null {
  const auths = Array.isArray(payload.authorizations)
    ? (payload.authorizations as Json[])
    : [];
  const bot = auths.find((a) => a.is_bot === true) ?? auths[0];
  const id = str(bot?.user_id);
  return id || null;
}

/** An Events API `event_callback` ─▶ at most one trigger. */
export function eventTrigger(
  payload: Json,
  botUser: string | null,
): Trigger | null {
  const event = (payload.event ?? {}) as Json;
  const team = str(payload.team_id) || str(event.team);
  const eventId = str(payload.event_id);
  const channel = str(event.channel);
  const user = str(event.user);
  const ts = str(event.ts);
  const threadTs = str(event.thread_ts);
  const text = str(event.text);
  if (!team || !eventId || !channel || !user || !ts) return null;
  // Bots (ours included), edits, joins, deletions: never a trigger.
  if (event.bot_id || event.subtype || event.bot_profile) return null;
  if (botUser && user === botUser) return null;

  let kind: Trigger['kind'];
  let task: string;
  if (event.type === 'app_mention') {
    task = stripMention(text, botUser);
    if (!task) return null;
    kind = isStop(task) ? 'stop' : 'start';
  } else if (event.type === 'message') {
    // A thread reply. One that mentions the bot also arrives as
    // app_mention (another event_id): handle it there only.
    if (!threadTs || threadTs === ts) return null;
    if (botUser ? mentionRe(botUser).test(text) : /<@[A-Z0-9]+/.test(text)) {
      return null;
    }
    if (!isStop(stripMention(text, botUser))) return null;
    kind = 'stop';
    task = '';
  } else {
    return null;
  }
  if (kind === 'stop') task = '';

  const root = threadTs || ts;
  return {
    provider: 'slack',
    delivery_id: eventId,
    account_id: team,
    actor: { external_id: `${team}:${user}`, login: user },
    kind,
    task,
    thread_key: `slack:${team}:${channel}:${root}`,
    repo: null,
    source: {
      kind: 'slack',
      url: channelUrl(team, channel),
      title: title(task || 'stop'),
      repo: null,
      branch: null,
      base: null,
    },
    reply: { team, channel, thread_ts: root },
  };
}

export type CommandResult =
  | { trigger: Trigger }
  | { ephemeral: string } // answered, nothing to run
  | null; // not a usable command body

export const USAGE =
  'Usage: `/theodore [owner/repo] <task>`, e.g. `/theodore acme/web fix the login redirect`. Without a repo, the channel’s repo is used.';

/** A slash command form body ─▶ a start trigger or an ephemeral answer. */
export function commandTrigger(form: URLSearchParams): CommandResult {
  const team = form.get('team_id') ?? '';
  const channel = form.get('channel_id') ?? '';
  const user = form.get('user_id') ?? '';
  const triggerId = form.get('trigger_id') ?? '';
  const responseUrl = form.get('response_url') ?? '';
  if (!team || !channel || !user || !triggerId) return null;

  let text = (form.get('text') ?? '').replace(/\s+/g, ' ').trim();
  let repo: string | null = null;
  const m = REPO_RE.exec(text);
  if (m?.[1]) {
    repo = m[1];
    text = text.slice(m[0].length).trim();
  }
  if (!text) return { ephemeral: USAGE };
  if (isStop(text)) {
    return {
      ephemeral: 'To stop a run, reply `stop` in its thread.',
    };
  }

  return {
    trigger: {
      provider: 'slack',
      delivery_id: triggerId,
      account_id: team,
      actor: {
        external_id: `${team}:${user}`,
        login: form.get('user_name') || user,
      },
      kind: 'start',
      task: text,
      thread_key: `slack:${team}:${channel}:cmd:${triggerId}`,
      repo,
      source: {
        kind: 'slack',
        url: channelUrl(team, channel),
        title: title(text),
        repo,
        branch: null,
        base: null,
      },
      reply: {
        team,
        channel,
        user,
        task: text,
        ...(responseUrl.startsWith('https://')
          ? { response_url: responseUrl }
          : {}),
      },
    },
  };
}
