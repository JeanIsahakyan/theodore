/**
 * Run updates ─▶ Linear (docs/automation.md "Reporting back").
 *
 * ```text
 * update ─▶ session_id?  yes ─▶ agentActivityCreate (thought / elicitation /
 *                                 response / error)
 *                         no  ─▶ one comment: commentCreate, then commentUpdate
 *        ─▶ started: session link to the space; issue ─▶ first `started` state
 *                    (only from triage / backlog / unstarted)
 *        ─▶ pr:      PR link on the session and as an attachment;
 *                    issue ─▶ a `started` state named like "In Review"
 *        never closes the issue; errors are logged, never thrown
 * ```
 */

import type { ProviderContext, RunUpdate, RunView } from '../types';
import {
  ACTIVITY_MUTATION,
  ATTACH_LINK,
  COMMENT_CREATE,
  COMMENT_UPDATE,
  ISSUE_STATES_QUERY,
  ISSUE_STATE_UPDATE,
  LinearApiError,
  SESSION_LINKS,
  type WorkflowState,
  gql,
  refreshAccess,
} from './api';

/** The optional hook the core may give to persist a refreshed secret. */
export type LinearContext = ProviderContext & {
  updateSecret?: (
    account_id: string,
    secret: Record<string, string>,
  ) => Promise<void>;
};

const REFRESH_EARLY_MS = 5 * 60_000;

function str(v: unknown): string | null {
  return typeof v === 'string' && v !== '' ? v : null;
}

function errKind(e: unknown): Record<string, unknown> {
  return e instanceof LinearApiError
    ? { status: e.status, kind: e.kind }
    : { kind: e instanceof Error ? e.name : 'unknown' };
}

/**
 * The connection's access token, refreshed when it is about to expire
 * (Linear: 24 h tokens, rotating refresh tokens).
 */
export async function accessToken(
  ctx: LinearContext,
  org: string,
): Promise<string | null> {
  const conn = await ctx.connection(org);
  const secret = conn?.secret;
  if (!secret?.access_token) return null;
  const expires = Number(secret.expires_at ?? NaN);
  const refresh = secret.refresh_token;
  const id = ctx.env.LINEAR_CLIENT_ID;
  const key = ctx.env.LINEAR_CLIENT_SECRET;
  if (
    !Number.isFinite(expires) ||
    ctx.now() < expires - REFRESH_EARLY_MS ||
    !refresh ||
    !id ||
    !key
  ) {
    return secret.access_token;
  }
  try {
    const t = await refreshAccess(ctx.fetch, {
      refresh_token: refresh,
      client_id: id,
      client_secret: key,
    });
    const next: Record<string, string> = {
      ...secret,
      access_token: t.access_token,
      refresh_token: t.refresh_token ?? refresh,
    };
    if (t.expires_in) {
      next.expires_at = String(ctx.now() + t.expires_in * 1000);
    }
    await ctx.updateSecret?.(org, next);
    return t.access_token;
  } catch (e) {
    ctx.log('automation.linear.refresh_failed', errKind(e));
    return secret.access_token;
  }
}

type Activity = 'thought' | 'elicitation' | 'response' | 'error';

const REFUSED: Record<Extract<RunUpdate, { kind: 'refused' }>['code'], string> =
  {
    'automation.not_linked': 'Link your Linear account to Theodore first',
    'automation.not_allowed': "You can't run Theodore on this repository",
    'automation.not_enabled':
      "Theodore isn't turned on for this team's repository",
    'automation.no_target':
      'No cloud host or computer is available to run this',
    'plan.limit_reached': 'Automation needs a Pro or Team plan',
    'team.policy_blocked':
      "Your organization's policy caps your cloud hours: ask an admin",
  };

export function message(
  run: RunView,
  u: RunUpdate,
): { type: Activity; body: string } {
  switch (u.kind) {
    case 'accepted':
      return { type: 'thought', body: '👀 On it.' };
    case 'started':
      return {
        type: 'thought',
        body:
          (run.device?.kind === 'cloud'
            ? 'Running in the cloud'
            : `Running on ${u.device_name}`) +
          ` — [open in Theodore](${u.space_url})`,
      };
    case 'question':
      return {
        type: 'elicitation',
        body: `Waiting for an answer: ${u.text}\n\nAnswer here or [in Theodore](${u.space_url}).`,
      };
    case 'pr':
      return { type: 'thought', body: `Opened ${u.pr_url}` };
    case 'finished':
      return {
        type: 'response',
        body: u.pr_url ? `${u.summary}\n\n${u.pr_url}` : u.summary,
      };
    case 'failed':
      return { type: 'error', body: `Failed (\`${u.code}\`).` };
    case 'stopped':
      return { type: 'response', body: 'Stopped.' };
    case 'refused': {
      const why = REFUSED[u.code] ?? `Can't start (\`${u.code}\`)`;
      return {
        type: 'error',
        body: u.link ? `${why}: ${u.link}` : `${why}.`,
      };
    }
  }
}

export async function report(
  run: RunView,
  update: RunUpdate,
  reply: Record<string, unknown>,
  ctx: LinearContext,
): Promise<Record<string, unknown>> {
  const org = str(reply.organization_id);
  const issue = str(reply.issue_id);
  if (!org || !issue) {
    ctx.log('automation.linear.report_skipped', { reason: 'no_issue' });
    return reply;
  }
  let token: string | null;
  try {
    token = await accessToken(ctx, org);
  } catch (e) {
    ctx.log('automation.linear.report_failed', {
      step: 'token',
      ...errKind(e),
    });
    return reply;
  }
  if (!token) {
    ctx.log('automation.linear.report_skipped', { reason: 'not_connected' });
    return reply;
  }
  const next = { ...reply };
  const session = str(reply.session_id);
  const step = async (name: string, f: () => Promise<void>) => {
    try {
      await f();
    } catch (e) {
      ctx.log('automation.linear.report_failed', {
        step: name,
        update: update.kind,
        ...errKind(e),
      });
    }
  };
  const call = <T>(q: string, v: Record<string, unknown>) =>
    gql<T>(ctx.fetch, token, q, v);

  const msg = message(run, update);
  if (session) {
    await step('activity', async () => {
      await call(ACTIVITY_MUTATION, {
        input: { agentSessionId: session, content: msg },
      });
    });
  } else {
    await step('comment', async () => {
      const id = str(next.comment_id);
      if (id) {
        try {
          await call(COMMENT_UPDATE, { id, input: { body: msg.body } });
          return;
        } catch {
          // Deleted or not ours any more: post a fresh one below.
        }
      }
      const r = await call<{ commentCreate: { comment: { id: string } } }>(
        COMMENT_CREATE,
        { input: { issueId: issue, body: msg.body } },
      );
      next.comment_id = r.commentCreate.comment.id;
    });
  }

  if (update.kind === 'started') {
    if (session) {
      await step('session_link', async () => {
        await call(SESSION_LINKS, {
          id: session,
          input: {
            addedExternalUrls: [{ label: 'Theodore', url: update.space_url }],
          },
        });
      });
    }
    await step('state', () => moveState(call, issue, 'started'));
  }
  if (update.kind === 'pr') {
    if (session) {
      await step('session_link', async () => {
        await call(SESSION_LINKS, {
          id: session,
          input: {
            addedExternalUrls: [{ label: 'Pull request', url: update.pr_url }],
          },
        });
      });
    }
    await step('attachment', async () => {
      await call(ATTACH_LINK, {
        issueId: issue,
        url: update.pr_url,
        title: 'Pull request',
      });
    });
    await step('state', () => moveState(call, issue, 'review'));
  }
  return next;
}

interface IssueStates {
  issue: {
    state: { id: string; type: string } | null;
    team: { states: { nodes: WorkflowState[] } };
  } | null;
}

/** The state to move to, or null to leave the issue where it is. */
export function pickState(
  current: { id: string; type: string } | null,
  states: WorkflowState[],
  to: 'started' | 'review',
): string | null {
  const type = current?.type ?? '';
  if (type === 'completed' || type === 'canceled') return null;
  const started = states
    .filter((s) => s.type === 'started')
    .sort((a, b) => a.position - b.position);
  let target: WorkflowState | undefined;
  if (to === 'started') {
    if (type === 'started') return null;
    target = started[0];
  } else {
    target = started.find((s) => /\breview\b/i.test(s.name));
  }
  return target && target.id !== current?.id ? target.id : null;
}

async function moveState(
  call: <T>(q: string, v: Record<string, unknown>) => Promise<T>,
  issue: string,
  to: 'started' | 'review',
): Promise<void> {
  const r = await call<IssueStates>(ISSUE_STATES_QUERY, { id: issue });
  if (!r.issue) return;
  const target = pickState(r.issue.state, r.issue.team.states.nodes, to);
  if (!target) return;
  await call(ISSUE_STATE_UPDATE, { id: issue, input: { stateId: target } });
}
