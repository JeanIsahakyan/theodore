/**
 * Linear webhooks ─▶ triggers (docs/automation.md "Triggers").
 *
 * ```text
 * POST /v1/automation/webhooks/linear
 *   Linear-Signature = hex HMAC-SHA256(raw body, LINEAR_WEBHOOK_SECRET)
 *   webhookTimestamp within 60 s            else 401 automation.bad_signature
 *   AgentSessionEvent created  (assigned / @mention)   ─▶ start | stop ("stop")
 *   AgentSessionEvent prompted (a reply in the session) ─▶ start | stop
 *   Issue create/update, label `theodore` added         ─▶ start
 *   Issue update, unassigned / undelegated from the app ─▶ stop
 *   anything else, or the app's own doing               ─▶ 200, nothing
 * ```
 */

import { CloudError, errorResponse, json } from '../../errors';
import type { Actor, ProviderContext, Trigger, WebhookResult } from '../types';

export const MAX_AGE_MS = 60_000;
export const TRIGGER_LABEL = 'theodore';
const TITLE_MAX = 200;
const TASK_MAX = 16_000;

// Real-shaped, every field optional: Linear adds fields freely.
interface LinearUser {
  id?: string;
  name?: string;
  displayName?: string;
}
interface LinearIssue {
  id?: string;
  identifier?: string;
  title?: string;
  description?: string | null;
  url?: string;
  teamId?: string;
  team?: { id?: string; key?: string; name?: string };
  labelIds?: string[];
  labels?: Array<{ id?: string; name?: string }>;
  assigneeId?: string | null;
  delegateId?: string | null;
  updatedAt?: string;
  createdAt?: string;
}
interface LinearPayload {
  type?: string;
  action?: string;
  organizationId?: string;
  webhookId?: string;
  webhookTimestamp?: number;
  createdAt?: string;
  appUserId?: string;
  url?: string;
  actor?: LinearUser & { type?: string };
  data?: LinearIssue;
  updatedFrom?: Record<string, unknown>;
  agentSession?: {
    id?: string;
    issue?: LinearIssue;
    issueId?: string;
    comment?: {
      id?: string;
      body?: string;
      userId?: string;
      user?: LinearUser;
    };
    creator?: LinearUser;
    creatorId?: string;
  };
  agentActivity?: {
    id?: string;
    signal?: string | null;
    body?: string;
    content?: { type?: string; body?: string };
    user?: LinearUser;
    userId?: string;
  };
}

const enc = new TextEncoder();

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/** Constant-time: `crypto.subtle.verify` compares the MAC itself. */
export async function verifySignature(
  secret: string,
  rawBody: string,
  signatureHex: string | null,
): Promise<boolean> {
  if (!signatureHex) return false;
  const sig = hexToBytes(signatureHex.trim());
  if (!sig || sig.length !== 32) return false;
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify'],
  );
  return crypto.subtle.verify('HMAC', key, sig, enc.encode(rawBody));
}

function unauthorized(message: string): WebhookResult {
  return {
    response: errorResponse(
      new CloudError(401, 'automation.bad_signature', message),
    ),
    triggers: [],
  };
}

export async function handleWebhook(
  req: Request,
  ctx: ProviderContext,
): Promise<WebhookResult> {
  const secret = ctx.env.LINEAR_WEBHOOK_SECRET;
  if (!secret) {
    return {
      response: errorResponse(
        new CloudError(404, 'cloud.not_found', 'not found'),
      ),
      triggers: [],
    };
  }
  const raw = await req.text();
  if (
    !(await verifySignature(secret, raw, req.headers.get('linear-signature')))
  )
    return unauthorized('bad signature');
  let payload: LinearPayload;
  try {
    payload = JSON.parse(raw) as LinearPayload;
  } catch {
    return unauthorized('bad payload');
  }
  if (
    typeof payload !== 'object' ||
    payload === null ||
    typeof payload.webhookTimestamp !== 'number' ||
    Math.abs(ctx.now() - payload.webhookTimestamp) > MAX_AGE_MS
  ) {
    return unauthorized('stale or missing webhookTimestamp');
  }
  const triggers = await parse(payload, ctx);
  ctx.log('automation.linear.webhook', {
    type: payload.type ?? null,
    action: payload.action ?? null,
    triggers: triggers.map((t) => t.kind),
  });
  return { response: json({ ok: true }), triggers };
}

async function parse(
  p: LinearPayload,
  ctx: ProviderContext,
): Promise<Trigger[]> {
  const org = p.organizationId;
  if (!org) return [];
  if (p.type === 'AgentSessionEvent') return agentSession(p, org, ctx);
  if (p.type === 'Issue') return issueEvent(p, org, ctx);
  // Comments: mentions of the app arrive as agent sessions; plain comments
  // (the app's own included) start nothing.
  return [];
}

async function appUserId(
  p: LinearPayload,
  org: string,
  ctx: ProviderContext,
): Promise<string | null> {
  if (p.appUserId) return p.appUserId;
  const conn = await ctx.connection(org);
  return conn?.secret.app_user_id ?? null;
}

function actorOf(u: LinearUser | undefined, id?: string): Actor | null {
  const external_id = u?.id ?? id;
  if (!external_id) return null;
  return {
    external_id,
    login: u?.displayName ?? u?.name ?? external_id,
  };
}

/** `@theodore` / `@Theodore` and Linear's mention links, stripped. */
export function stripMention(text: string): string {
  return text
    .replace(/\[@?theodore\]\([^)]*\)/gi, '')
    .replace(/@theodore\b/gi, '')
    .trim();
}

function isStop(text: string): boolean {
  return /^stop[.!]?$/i.test(text.trim());
}

function issueTask(issue: LinearIssue): string {
  const desc = issue.description?.trim();
  return desc ? `${issue.title ?? ''}\n\n${desc}` : (issue.title ?? '');
}

function clip(s: string, n: number): string {
  return s.length <= n ? s : s.slice(0, n - 1) + '…';
}

function teamId(issue: LinearIssue): string | null {
  return issue.team?.id ?? issue.teamId ?? null;
}

function base(
  p: LinearPayload,
  org: string,
  issue: LinearIssue & { id: string },
  actor: Actor,
  kind: Trigger['kind'],
  task: string,
  delivery: string,
  reply: Record<string, unknown>,
): Trigger | null {
  const url = issue.url ?? p.url ?? '';
  if (!url.startsWith('https://')) return null;
  const title = issue.identifier
    ? `${issue.identifier}: ${issue.title ?? ''}`
    : (issue.title ?? '');
  return {
    provider: 'linear',
    delivery_id: `${p.webhookId ?? 'linear'}:${delivery}`,
    account_id: org,
    actor,
    kind,
    task: kind === 'stop' ? '' : clip(task, TASK_MAX),
    thread_key: `linear:${issue.id}`,
    repo: null,
    source: {
      kind: 'linear',
      url: clip(url, 2000),
      title: clip(title, TITLE_MAX),
      repo: null,
      branch: null,
      base: null,
    },
    reply: {
      organization_id: org,
      issue_id: issue.id,
      team_id: teamId(issue),
      ...reply,
    },
  };
}

async function agentSession(
  p: LinearPayload,
  org: string,
  ctx: ProviderContext,
): Promise<Trigger[]> {
  const s = p.agentSession;
  const issue = s?.issue;
  if (!s?.id || !issue?.id) return [];
  const app = await appUserId(p, org, ctx);
  const withId = { ...issue, id: issue.id };
  const reply = { session_id: s.id };

  if (p.action === 'created') {
    const actor =
      actorOf(s.creator, s.creatorId) ??
      actorOf(s.comment?.user, s.comment?.userId);
    if (!actor || actor.external_id === app) return [];
    const said = stripMention(s.comment?.body ?? '');
    if (isStop(said)) {
      const t = base(
        p,
        org,
        withId,
        actor,
        'stop',
        '',
        `${s.id}:created`,
        reply,
      );
      return t ? [t] : [];
    }
    const task = said ? `${issueTask(issue)}\n\n${said}` : issueTask(issue);
    const t = base(
      p,
      org,
      withId,
      actor,
      'start',
      task,
      `${s.id}:created`,
      reply,
    );
    return t ? [t] : [];
  }

  if (p.action === 'prompted') {
    const a = p.agentActivity;
    const actor =
      actorOf(a?.user, a?.userId) ?? actorOf(s.creator, s.creatorId);
    if (!actor || actor.external_id === app) return [];
    const said = stripMention(a?.body ?? a?.content?.body ?? '');
    const delivery = `${s.id}:prompted:${a?.id ?? p.createdAt ?? p.webhookTimestamp}`;
    if (a?.signal === 'stop' || isStop(said)) {
      const t = base(p, org, withId, actor, 'stop', '', delivery, reply);
      return t ? [t] : [];
    }
    if (!said) return [];
    // A followup when a run is live (the core decides); a cold start
    // still needs the issue, so it follows the prompt.
    const task = `${said}\n\n---\n${issueTask(issue)}`;
    const t = base(p, org, withId, actor, 'start', task, delivery, reply);
    return t ? [t] : [];
  }
  return [];
}

function hasLabel(issue: LinearIssue): string | null {
  const l = issue.labels?.find(
    (x) => x.name?.trim().toLowerCase() === TRIGGER_LABEL,
  );
  return l?.id ?? null;
}

async function issueEvent(
  p: LinearPayload,
  org: string,
  ctx: ProviderContext,
): Promise<Trigger[]> {
  const issue = p.data;
  if (!issue?.id || (p.action !== 'create' && p.action !== 'update')) return [];
  if (p.actor?.type && p.actor.type !== 'user') return [];
  const actor = actorOf(p.actor);
  if (!actor) return [];
  const app = await appUserId(p, org, ctx);
  if (actor.external_id === app) return [];
  const withId = { ...issue, id: issue.id };
  const stamp = issue.updatedAt ?? p.createdAt ?? String(p.webhookTimestamp);
  const from = p.updatedFrom ?? {};
  const out: Trigger[] = [];

  // Label `theodore` added (or the issue created with it).
  const label = hasLabel(issue);
  if (label) {
    const before = from.labelIds;
    const added =
      p.action === 'create' ||
      (Array.isArray(before) && !before.includes(label));
    if (added) {
      const t = base(
        p,
        org,
        withId,
        actor,
        'start',
        issueTask(issue),
        `${issue.id}:label:${stamp}`,
        {},
      );
      if (t) out.push(t);
    }
  }

  // Unassigned / undelegated from the app.
  if (app && p.action === 'update') {
    const removed = (['assigneeId', 'delegateId'] as const).some(
      (k) => k in from && from[k] === app && issue[k] !== app,
    );
    if (removed) {
      const t = base(
        p,
        org,
        withId,
        actor,
        'stop',
        '',
        `${issue.id}:unassign:${stamp}`,
        {},
      );
      if (t) out.push(t);
    }
  }
  return out;
}
