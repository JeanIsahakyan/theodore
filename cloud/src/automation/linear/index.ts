/**
 * The Linear provider (docs/automation.md): an issue delegated to the
 * "Theodore" app user, a mention of it, or the label `theodore` starts a
 * run; progress goes back as agent activities (or one comment) and issue
 * state moves.
 *
 * ```text
 * connect  ─▶ linear.app/oauth/authorize?actor=app&scope=read,write,
 *             app:assignable,app:mentionable
 * callback ─▶ /oauth/token ─▶ viewer (the app user) + organization
 *          ─▶ {account_id: org id, secret: {access_token, refresh_token,
 *              expires_at, app_user_id}}
 * ```
 *
 * Env: LINEAR_CLIENT_ID, LINEAR_CLIENT_SECRET, LINEAR_WEBHOOK_SECRET,
 * AUTOMATION_PUBLIC_ORIGIN (the API origin for the redirect).
 */

import { CloudError } from '../../errors';
import type { Connection, Provider, ProviderContext } from '../types';
import {
  LINEAR_AUTHORIZE,
  LinearApiError,
  TEAMS_QUERY,
  VIEWER_QUERY,
  exchangeCode,
  gql,
} from './api';
import { accessToken, report } from './report';
import { handleWebhook } from './webhook';

export { LinearApiError } from './api';
export { verifySignature, stripMention } from './webhook';
export type { LinearContext } from './report';

export const LINEAR_SCOPES = 'read,write,app:assignable,app:mentionable';

function redirectUri(ctx: ProviderContext): string {
  const origin = ctx.env.AUTOMATION_PUBLIC_ORIGIN?.replace(/\/+$/, '');
  if (!origin) throw notConfigured();
  return `${origin}/v1/automation/callback/linear`;
}

function notConfigured(): CloudError {
  return new CloudError(404, 'cloud.not_found', 'not found');
}

export function connectUrl(state: string, ctx: ProviderContext): string {
  const client = ctx.env.LINEAR_CLIENT_ID;
  if (!client) throw notConfigured();
  const q = new URLSearchParams({
    client_id: client,
    redirect_uri: redirectUri(ctx),
    response_type: 'code',
    scope: LINEAR_SCOPES,
    actor: 'app',
    state,
  });
  return `${LINEAR_AUTHORIZE}?${q.toString()}`;
}

export async function completeConnect(
  params: URLSearchParams,
  ctx: ProviderContext,
): Promise<Omit<Connection, 'org_id' | 'user_id' | 'connected_ms'>> {
  const client_id = ctx.env.LINEAR_CLIENT_ID;
  const client_secret = ctx.env.LINEAR_CLIENT_SECRET;
  if (!client_id || !client_secret) throw notConfigured();
  if (params.get('error')) {
    throw new CloudError(400, 'cloud.bad_request', 'Linear refused access');
  }
  const code = params.get('code');
  if (!code) throw new CloudError(400, 'cloud.bad_request', 'missing code');
  try {
    const t = await exchangeCode(ctx.fetch, {
      code,
      redirect_uri: redirectUri(ctx),
      client_id,
      client_secret,
    });
    const me = await gql<{
      viewer: { id: string; name: string };
      organization: { id: string; name: string };
    }>(ctx.fetch, t.access_token, VIEWER_QUERY);
    const secret: Record<string, string> = {
      access_token: t.access_token,
      app_user_id: me.viewer.id,
    };
    if (t.refresh_token) secret.refresh_token = t.refresh_token;
    if (t.expires_in) {
      secret.expires_at = String(ctx.now() + t.expires_in * 1000);
    }
    return {
      provider: 'linear',
      account_id: me.organization.id,
      account_name: me.organization.name,
      secret,
    };
  } catch (e) {
    if (e instanceof CloudError) throw e;
    ctx.log('automation.linear.connect_failed', {
      ...(e instanceof LinearApiError
        ? { status: e.status, kind: e.kind }
        : { kind: e instanceof Error ? e.name : 'unknown' }),
    });
    throw new CloudError(502, 'automation.provider', 'Linear connect failed');
  }
}

export interface LinearTeam {
  id: string;
  key: string;
  name: string;
}

/** The org's teams, for the settings UI's team ─▶ repo mapping. */
export async function listTeams(
  account_id: string,
  ctx: ProviderContext,
): Promise<LinearTeam[]> {
  const token = await accessToken(ctx, account_id);
  if (!token) return [];
  const out: LinearTeam[] = [];
  let after: string | null = null;
  for (let page = 0; page < 20; page++) {
    const r: {
      teams: {
        nodes: LinearTeam[];
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
      };
    } = await gql(ctx.fetch, token, TEAMS_QUERY, { after });
    out.push(...r.teams.nodes);
    if (!r.teams.pageInfo.hasNextPage || !r.teams.pageInfo.endCursor) break;
    after = r.teams.pageInfo.endCursor;
  }
  return out;
}

export function linearProvider(): Provider {
  return {
    id: 'linear',
    handleWebhook,
    authorize: () => Promise.resolve(true),
    report,
    connectUrl,
    completeConnect,
  };
}
