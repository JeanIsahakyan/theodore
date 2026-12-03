/**
 * GitHub webhooks ─▶ triggers (docs/automation.md "Triggers").
 *
 * ```text
 * POST /v1/automation/webhooks/github
 *   ─▶ X-Hub-Signature-256 = sha256=HMAC(raw body)?  no ─▶ 401 automation.bad_signature
 *   ─▶ X-GitHub-Event
 *        ping, installation*           ─▶ 200, no trigger (installation*: logged)
 *        issue_comment.created         ─┐ bot / our own comment ─▶ ignored
 *        pull_request_review_comment   ─┤ `@theodore …`  ─▶ start
 *          .created                     │ `@theodore stop` ─▶ stop
 *        issues.labeled, pull_request  ─┤ label `theodore` ─▶ start (title + body)
 *          .labeled                     │
 *        a PR from a fork              ─┘ ─▶ no trigger; a note on the PR
 *        anything else                 ─▶ 200, ignored
 * ```
 *
 * A mention on a thread whose run is still live is emitted as `start` too:
 * the core finds the live run by `thread_key` and sends the task to it as a
 * follow-up (this provider can't know which runs are live).
 */
import { CloudError, errorResponse, json } from '../../errors';
import type { ProviderContext, Trigger, WebhookResult } from '../types';
import { errorKind, gh, type TokenCache } from './api';
import { cut, MAX_TASK, parseMention } from './mention';
import { MARKER_RE, type GitHubReply } from './report';

/** The label that starts a run. */
export const LABEL = 'theodore';
const MAX_TITLE = 200;

// ─── Payload shapes (only what we read) ──────────────────────────────────

interface User {
  id: number;
  login: string;
  type?: string;
}
interface Repo {
  id: number;
  full_name: string;
}
interface Issue {
  number: number;
  title: string;
  body?: string | null;
  html_url: string;
  pull_request?: unknown;
}
interface PullRequest {
  number: number;
  title: string;
  body?: string | null;
  html_url: string;
  head: { ref: string; repo: Repo | null };
  base: { ref: string; repo: Repo };
}
interface Comment {
  id: number;
  body?: string | null;
  user?: User;
  performed_via_github_app?: { id: number } | null;
  path?: string;
  line?: number | null;
}
interface Payload {
  action?: string;
  sender?: User;
  repository?: Repo;
  installation?: { id: number };
  issue?: Issue;
  pull_request?: PullRequest;
  comment?: Comment;
  label?: { name: string };
  repositories_added?: unknown[];
  repositories_removed?: unknown[];
}

// ─── Signature ───────────────────────────────────────────────────────────

function hexBytes(hex: string): Uint8Array | null {
  if (!/^[0-9a-f]{64}$/i.test(hex)) return null;
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/** `sha256=<hex>` over the raw body; `subtle.verify` compares in constant time. */
export async function verifySignature(
  secret: string,
  raw: Uint8Array,
  header: string | null,
): Promise<boolean> {
  if (!header?.startsWith('sha256=')) return false;
  const sig = hexBytes(header.slice('sha256='.length));
  if (!sig) return false;
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify'],
  );
  return crypto.subtle.verify('HMAC', key, sig, raw);
}

// ─── Webhook ─────────────────────────────────────────────────────────────

const ok = (fields: Record<string, unknown> = {}) =>
  json({ ok: true, ...fields });

export function isBot(user: User | undefined): boolean {
  return !user || user.type === 'Bot' || user.login.endsWith('[bot]');
}

export async function handleWebhook(
  req: Request,
  ctx: ProviderContext,
  tokens?: TokenCache,
): Promise<WebhookResult> {
  const secret = ctx.env.GITHUB_WEBHOOK_SECRET;
  if (!secret) {
    return fail(new CloudError(404, 'cloud.not_found', 'Not found'));
  }
  const raw = new Uint8Array(await req.arrayBuffer());
  if (
    !(await verifySignature(
      secret,
      raw,
      req.headers.get('x-hub-signature-256'),
    ))
  ) {
    ctx.log('github.bad_signature', {});
    return fail(
      new CloudError(401, 'automation.bad_signature', 'Bad signature'),
    );
  }
  const event = req.headers.get('x-github-event') ?? '';
  const delivery = req.headers.get('x-github-delivery') ?? '';
  if (!event || !delivery || delivery.length > 200) {
    return fail(
      new CloudError(400, 'cloud.bad_request', 'Missing GitHub headers'),
    );
  }
  let p: Payload;
  try {
    p = JSON.parse(new TextDecoder().decode(raw)) as Payload;
    if (!p || typeof p !== 'object') throw new Error('not an object');
  } catch {
    return fail(new CloudError(400, 'cloud.bad_request', 'Body is not JSON'));
  }

  switch (event) {
    case 'ping':
      return { response: ok(), triggers: [] };
    case 'installation':
    case 'installation_repositories':
      ctx.log('github.installation', {
        event,
        action: p.action ?? null,
        installation_id: p.installation?.id ?? null,
        added: p.repositories_added?.length ?? 0,
        removed: p.repositories_removed?.length ?? 0,
      });
      return { response: ok(), triggers: [] };
    case 'issue_comment':
    case 'pull_request_review_comment':
    case 'issues':
    case 'pull_request':
      break;
    default:
      return { response: ok({ ignored: event }), triggers: [] };
  }

  const ev: Event = { event, delivery, p };
  try {
    const trigger = await toTrigger(ev, ctx, tokens);
    return { response: ok(), triggers: trigger ? [trigger] : [] };
  } catch (e) {
    // Reading the PR failed: let GitHub mark the delivery failed (it can be
    // redelivered) rather than drop the request silently.
    ctx.log('github.webhook_failed', { event, ...errorKind(e) });
    return fail(
      new CloudError(502, 'automation.github', 'GitHub could not be reached'),
    );
  }
}

function fail(e: CloudError): WebhookResult {
  return { response: errorResponse(e), triggers: [] };
}

interface Event {
  event: string;
  delivery: string;
  p: Payload;
}

/** Where the run works: the issue or PR, and the PR's branches. */
interface Thread {
  number: number;
  title: string;
  body: string;
  url: string;
  pr: PullRequest | null;
}

async function toTrigger(
  { event, delivery, p }: Event,
  ctx: ProviderContext,
  tokens?: TokenCache,
): Promise<Trigger | null> {
  const repo = p.repository;
  const installation = p.installation?.id;
  if (!repo || installation === undefined || !p.sender) return null;
  if (isBot(p.sender)) return null;
  const account_id = String(installation);

  let kind: 'start' | 'stop';
  let task: string;
  let thread: Thread;
  let trigger_comment: GitHubReply['trigger_comment'];

  if (event === 'issues' || event === 'pull_request') {
    // Only adding the label starts; edits, unlabels and the rest don't.
    if (p.action !== 'labeled') return null;
    if (p.label?.name.toLowerCase() !== LABEL) return null;
    const it = event === 'issues' ? p.issue : p.pull_request;
    if (!it) return null;
    thread = {
      number: it.number,
      title: it.title,
      body: it.body ?? '',
      url: it.html_url,
      pr: event === 'pull_request' ? (p.pull_request ?? null) : null,
    };
    kind = 'start';
    task = titleAndBody(thread);
  } else {
    // issue_comment / pull_request_review_comment: new comments only.
    if (p.action !== 'created') return null;
    const c = p.comment;
    if (!c || isBot(c.user)) return null;
    if (c.performed_via_github_app) {
      if (String(c.performed_via_github_app.id) === ctx.env.GITHUB_APP_ID) {
        return null;
      }
    }
    const body = c.body ?? '';
    if (MARKER_RE.test(body)) return null;
    const mention = parseMention(body);
    if (!mention) return null;
    if (event === 'issue_comment') {
      const issue = p.issue;
      if (!issue) return null;
      thread = {
        number: issue.number,
        title: issue.title,
        body: issue.body ?? '',
        url: issue.html_url,
        // An issue comment on a PR: read the PR for its branches.
        pr: issue.pull_request
          ? await pullRequest(
              repo.full_name,
              issue.number,
              account_id,
              ctx,
              tokens,
            )
          : null,
      };
      trigger_comment = { id: c.id, kind: 'issue' };
    } else {
      const pr = p.pull_request;
      if (!pr) return null;
      thread = {
        number: pr.number,
        title: pr.title,
        body: pr.body ?? '',
        url: pr.html_url,
        pr,
      };
      trigger_comment = { id: c.id, kind: 'review' };
    }
    kind = mention.kind;
    task = '';
    if (mention.kind === 'start') {
      task = mention.task || titleAndBody(thread);
      if (mention.task && c.path) {
        // A review comment sits on a line: tell the agent which.
        const at = c.line ? `${c.path}:${c.line}` : c.path;
        task = cut(`(Review comment on ${at})\n\n${mention.task}`);
      }
    }
  }

  const fork =
    thread.pr !== null && thread.pr.head.repo?.id !== thread.pr.base.repo.id;
  const reply: GitHubReply = {
    installation_id: account_id,
    repo: repo.full_name,
    number: thread.number,
    ...(trigger_comment ? { trigger_comment } : {}),
  };
  const trigger: Trigger = {
    provider: 'github',
    delivery_id: delivery,
    account_id,
    actor: { external_id: String(p.sender.id), login: p.sender.login },
    kind,
    task,
    thread_key: `github:${repo.id}:${thread.number}`,
    repo: repo.full_name,
    source: {
      kind: 'github',
      url: thread.url.slice(0, 2000),
      title: cut(
        `${repo.full_name}#${thread.number}: ${thread.title}`,
        MAX_TITLE,
      ),
      repo: repo.full_name,
      branch: thread.pr && !fork ? thread.pr.head.ref : null,
      base: thread.pr ? thread.pr.base.ref : null,
    },
    reply: { ...reply },
  };
  if (fork && kind === 'start') {
    await refuseFork(trigger, ctx, tokens);
    return null;
  }
  return trigger;
}

function titleAndBody(t: Thread): string {
  return cut(
    t.body.trim() ? `${t.title}\n\n${t.body.trim()}` : t.title,
    MAX_TASK,
  );
}

async function pullRequest(
  repo: string,
  number: number,
  installation: string,
  ctx: ProviderContext,
  tokens?: TokenCache,
): Promise<PullRequest> {
  const res = await gh(
    ctx,
    { installation, tokens },
    'GET',
    `/repos/${repo}/pulls/${number}`,
  );
  return (await res.json()) as PullRequest;
}

export const FORK_NOTE =
  "I can't work on pull requests from forks: I can only push to branches " +
  'in this repository. Open the pull request from a branch here, or ' +
  'mention me on an issue instead.';

/**
 * A fork PR can't be pushed to, so no run. Say so on the PR, but only to
 * someone who could have started one (else anyone could make us comment).
 */
async function refuseFork(
  t: Trigger,
  ctx: ProviderContext,
  tokens?: TokenCache,
): Promise<void> {
  ctx.log('github.fork_refused', { installation_id: t.account_id });
  if (!(await canWrite(t, ctx, tokens))) return;
  const r = t.reply as unknown as GitHubReply;
  try {
    await gh(
      ctx,
      { installation: t.account_id, tokens },
      'POST',
      `/repos/${r.repo}/issues/${r.number}/comments`,
      { body: `🚫 ${FORK_NOTE}` },
    );
  } catch (e) {
    ctx.log('github.fork_note_failed', errorKind(e));
  }
}

const WRITE_ROLES = new Set(['admin', 'maintain', 'write']);

/** Write access to the trigger's repo (admin / maintain / write). */
export async function canWrite(
  t: Trigger,
  ctx: ProviderContext,
  tokens?: TokenCache,
): Promise<boolean> {
  if (!t.repo || !/^[\w.-]+\/[\w.-]+$/.test(t.repo)) return false;
  if (!/^[A-Za-z0-9-]+$/.test(t.actor.login)) return false;
  try {
    const res = await gh(
      ctx,
      { installation: t.account_id, tokens },
      'GET',
      `/repos/${t.repo}/collaborators/${t.actor.login}/permission`,
    );
    const b = (await res.json()) as {
      permission?: string;
      role_name?: string;
    };
    // `permission` folds maintain into write and triage into read;
    // `role_name` is the exact role (or a custom role's name).
    return (
      WRITE_ROLES.has(b.role_name ?? '') || WRITE_ROLES.has(b.permission ?? '')
    );
  } catch (e) {
    // 404: not a collaborator. Anything else: no, and say why in the log.
    ctx.log('github.permission_failed', errorKind(e));
    return false;
  }
}
