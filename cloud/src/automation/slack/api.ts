/**
 * The few Slack Web API methods the provider uses, over an injected `fetch`
 * (tests put a fake Slack behind it). Slack answers 200 with `{ok: false,
 * error}` for most failures: that becomes a `SlackApiError` carrying only
 * Slack's error code, never the token or the body.
 */

export const SLACK_API = 'https://slack.com/api/';

export class SlackApiError extends Error {
  constructor(
    readonly method: string,
    /** Slack's `error` (`not_in_channel`, `invalid_auth`, …) or `http_<status>`. */
    readonly slackCode: string,
  ) {
    super(`slack ${method}: ${slackCode}`);
    this.name = 'SlackApiError';
  }
}

type Fetch = typeof fetch;
type Json = Record<string, unknown>;

async function readSlack(method: string, res: Response): Promise<Json> {
  if (!res.ok) throw new SlackApiError(method, `http_${res.status}`);
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    throw new SlackApiError(method, 'bad_json');
  }
  if (body === null || typeof body !== 'object') {
    throw new SlackApiError(method, 'bad_json');
  }
  const o = body as Json;
  if (o.ok !== true) {
    throw new SlackApiError(
      method,
      typeof o.error === 'string' ? o.error : 'not_ok',
    );
  }
  return o;
}

/** A bot-token call with a JSON body. */
export async function slackCall(
  fetchFn: Fetch,
  token: string,
  method: string,
  args: Json,
): Promise<Json> {
  const res = await fetchFn(SLACK_API + method, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json; charset=utf-8',
    },
    body: JSON.stringify(args),
  });
  return readSlack(method, res);
}

/** A form-encoded call (OAuth, read methods that take query-style args). */
export async function slackForm(
  fetchFn: Fetch,
  method: string,
  args: Record<string, string>,
  token?: string,
): Promise<Json> {
  const headers: Record<string, string> = {
    'content-type': 'application/x-www-form-urlencoded',
  };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetchFn(SLACK_API + method, {
    method: 'POST',
    headers,
    body: new URLSearchParams(args).toString(),
  });
  return readSlack(method, res);
}

export interface SlackChannel {
  id: string;
  name: string;
  is_private: boolean;
}

/**
 * Channels the bot is a member of (`users.conversations`), for the
 * settings UI's channel ─▶ repo picker. Public channels only (the app
 * asks for `channels:read`, not `groups:read`), archived ones left out, at
 * most `max`.
 */
export async function listBotChannels(
  fetchFn: Fetch,
  token: string,
  max = 1000,
): Promise<SlackChannel[]> {
  const out: SlackChannel[] = [];
  let cursor = '';
  for (let page = 0; page < 20 && out.length < max; page++) {
    const args: Record<string, string> = {
      types: 'public_channel',
      exclude_archived: 'true',
      limit: '200',
    };
    if (cursor) args.cursor = cursor;
    const res = await slackForm(fetchFn, 'users.conversations', args, token);
    const channels = Array.isArray(res.channels) ? res.channels : [];
    for (const c of channels as Json[]) {
      if (typeof c.id !== 'string') continue;
      out.push({
        id: c.id,
        name: typeof c.name === 'string' ? c.name : c.id,
        is_private: c.is_private === true,
      });
      if (out.length >= max) break;
    }
    const meta = res.response_metadata as Json | undefined;
    cursor = typeof meta?.next_cursor === 'string' ? meta.next_cursor : '';
    if (!cursor) break;
  }
  return out;
}
