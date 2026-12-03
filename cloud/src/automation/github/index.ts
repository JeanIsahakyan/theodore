/**
 * The GitHub provider (docs/automation.md): the `theodore-cloud` GitHub App's
 * webhooks start runs; the run reports back as one comment on the issue or
 * PR, edited in place. `githubProvider()` is what the core registers.
 *
 * Env (`ProviderContext.env`): `GITHUB_APP_ID`, `GITHUB_APP_SLUG`,
 * `GITHUB_APP_PRIVATE_KEY` (PKCS#8 PEM), `GITHUB_WEBHOOK_SECRET`; optional
 * `GITHUB_APP_CLIENT_ID` + `GITHUB_APP_CLIENT_SECRET` (verify who installed,
 * see `completeConnect`) and `GITHUB_API_URL` (tests, GHES).
 */
import { CloudError } from '../../errors';
import type {
  Provider,
  ProviderContext,
  RunUpdate,
  RunView,
  Trigger,
} from '../types';
import {
  apiBase,
  errorKind,
  gh,
  GitHubError,
  sharedTokens,
  TokenCache,
} from './api';
import { remember, render, type GitHubReply } from './report';
import { canWrite, handleWebhook } from './webhook';

export { TokenCache } from './api';
export { parseMention, MAX_TASK } from './mention';
export type { GitHubReply } from './report';

export interface GitHubProviderOptions {
  /** Installation tokens; default: one cache per isolate. */
  tokens?: TokenCache;
}

export function githubProvider(opts: GitHubProviderOptions = {}): Provider {
  const tokens = opts.tokens ?? sharedTokens;
  return {
    id: 'github',
    handleWebhook: (req, ctx) => handleWebhook(req, ctx, tokens),
    authorize: (t: Trigger, ctx) => canWrite(t, ctx, tokens),
    report: (run, update, reply, ctx) =>
      report(run, update, reply, ctx, tokens),
    connectUrl,
    completeConnect: (params, ctx) => completeConnect(params, ctx, tokens),
  };
}

// ─── Report ──────────────────────────────────────────────────────────────

function asReply(r: Record<string, unknown>): GitHubReply | null {
  return typeof r.installation_id === 'string' &&
    typeof r.repo === 'string' &&
    /^[\w.-]+\/[\w.-]+$/.test(r.repo) &&
    typeof r.number === 'number'
    ? (r as unknown as GitHubReply)
    : null;
}

/**
 * Post the run's comment (first update) or edit it (every later one).
 * Returns the reply state with `comment_id`; on failure, the state as it
 * was (plus what the update taught), so the next update tries again.
 */
export async function report(
  run: RunView,
  update: RunUpdate,
  reply: Record<string, unknown>,
  ctx: ProviderContext,
  tokens: TokenCache = sharedTokens,
): Promise<Record<string, unknown>> {
  const r0 = asReply(reply);
  if (!r0) {
    ctx.log('github.report_no_thread', { run: run.id, update: update.kind });
    return reply;
  }
  const r = remember(r0, update);
  const auth = { installation: r.installation_id, tokens };
  if (update.kind === 'accepted') await react(r, ctx, tokens);
  const body = render(run, update, r);
  if (r.comment_id !== undefined) {
    try {
      await gh(
        ctx,
        auth,
        'PATCH',
        `/repos/${r.repo}/issues/comments/${r.comment_id}`,
        { body },
      );
      return { ...r };
    } catch (e) {
      if (!(e instanceof GitHubError && e.status === 404)) {
        ctx.log('github.report_failed', {
          run: run.id,
          update: update.kind,
          ...errorKind(e),
        });
        return { ...r };
      }
      // Someone deleted our comment: post a new one.
    }
  }
  try {
    const res = await gh(
      ctx,
      auth,
      'POST',
      `/repos/${r.repo}/issues/${r.number}/comments`,
      { body },
    );
    const { id } = (await res.json()) as { id?: unknown };
    const next: GitHubReply = { ...r };
    if (typeof id === 'number') next.comment_id = id;
    else delete next.comment_id;
    return { ...next };
  } catch (e) {
    ctx.log('github.report_failed', {
      run: run.id,
      update: update.kind,
      ...errorKind(e),
    });
    const next: GitHubReply = { ...r };
    delete next.comment_id;
    return { ...next };
  }
}

/** 👀 on the triggering comment, or on the issue / PR for a label. */
async function react(
  r: GitHubReply,
  ctx: ProviderContext,
  tokens: TokenCache,
): Promise<void> {
  const c = r.trigger_comment;
  const path = !c
    ? `/repos/${r.repo}/issues/${r.number}/reactions`
    : c.kind === 'review'
      ? `/repos/${r.repo}/pulls/comments/${c.id}/reactions`
      : `/repos/${r.repo}/issues/comments/${c.id}/reactions`;
  try {
    await gh(ctx, { installation: r.installation_id, tokens }, 'POST', path, {
      content: 'eyes',
    });
  } catch (e) {
    ctx.log('github.reaction_failed', errorKind(e));
  }
}

// ─── Connect ─────────────────────────────────────────────────────────────

/** The App's install page; GitHub sends `state` back to the Setup URL. */
export function connectUrl(state: string, ctx: ProviderContext): string {
  const slug = ctx.env.GITHUB_APP_SLUG;
  if (!slug) {
    throw new CloudError(500, 'cloud.config', 'GITHUB_APP_SLUG is not set');
  }
  return `https://github.com/apps/${encodeURIComponent(slug)}/installations/new?state=${encodeURIComponent(state)}`;
}

/**
 * The Setup URL callback: `installation_id` + `setup_action`.
 *
 * ```text
 * setup_action=request       ─▶ 400 automation.install_pending (an admin must approve)
 * no / bad installation_id   ─▶ 400 cloud.bad_request
 * client id + secret set?    ─▶ code ─▶ user token ─▶ GET /user/installations
 *                               has installation_id?  no ─▶ 403 automation.not_allowed
 * GET /app/installations/{id} (App JWT) ─▶ {account_id, account_name: account.login}
 * ```
 *
 * `installation_id` arrives as a query parameter anyone can edit. With
 * "Request user authorization (OAuth) during installation" on and the
 * client id/secret set, GitHub also sends `code`, and the install is checked
 * against the installing user's own installations.
 */
export async function completeConnect(
  params: URLSearchParams,
  ctx: ProviderContext,
  tokens: TokenCache = sharedTokens,
) {
  if (params.get('setup_action') === 'request') {
    throw new CloudError(
      400,
      'automation.install_pending',
      'The install waits for an organization owner to approve it',
    );
  }
  const id = params.get('installation_id') ?? '';
  if (!/^\d{1,20}$/.test(id)) {
    throw new CloudError(400, 'cloud.bad_request', 'installation_id missing');
  }
  if (ctx.env.GITHUB_APP_CLIENT_ID && ctx.env.GITHUB_APP_CLIENT_SECRET) {
    await checkInstaller(id, params.get('code'), ctx);
  } else {
    ctx.log('github.install_unverified', { installation_id: id });
  }
  let account: { id?: unknown; login?: unknown } | undefined;
  try {
    const res = await gh(
      ctx,
      { app: true, tokens },
      'GET',
      `/app/installations/${id}`,
    );
    account = ((await res.json()) as { account?: typeof account }).account;
  } catch (e) {
    ctx.log('github.connect_failed', errorKind(e));
    if (e instanceof GitHubError && e.status === 404) {
      throw new CloudError(400, 'cloud.bad_request', 'No such installation');
    }
    throw new CloudError(
      502,
      'automation.github',
      'GitHub could not be reached',
    );
  }
  return {
    provider: 'github' as const,
    account_id: id,
    account_name: typeof account?.login === 'string' ? account.login : id,
    secret: {},
  };
}

/** The installing user (OAuth `code`) must see the installation. */
async function checkInstaller(
  installation: string,
  code: string | null,
  ctx: ProviderContext,
): Promise<void> {
  const denied = () =>
    new CloudError(
      403,
      'automation.not_allowed',
      'This installation is not yours to connect',
    );
  if (!code) throw denied();
  let token: string;
  try {
    const res = await ctx.fetch('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        'user-agent': 'theodore-cloud',
      },
      body: JSON.stringify({
        client_id: ctx.env.GITHUB_APP_CLIENT_ID,
        client_secret: ctx.env.GITHUB_APP_CLIENT_SECRET,
        code,
      }),
    });
    const b = (await res.json()) as { access_token?: unknown };
    if (!res.ok || typeof b.access_token !== 'string') throw denied();
    token = b.access_token;
  } catch (e) {
    if (e instanceof CloudError) throw e;
    ctx.log('github.oauth_failed', errorKind(e));
    throw denied();
  }
  // The user's installations, paginated; stop once found.
  for (let page = 1; page <= MAX_PAGES; page++) {
    const res = await ctx
      .fetch(`${apiBase(ctx)}/user/installations?per_page=100&page=${page}`, {
        headers: {
          accept: 'application/vnd.github+json',
          authorization: `Bearer ${token}`,
          'user-agent': 'theodore-cloud',
        },
      })
      .catch(() => null);
    if (!res?.ok) {
      ctx.log('github.oauth_failed', { status: res?.status ?? 0 });
      throw denied();
    }
    const b = (await res.json()) as { installations?: Array<{ id: number }> };
    const list = b.installations ?? [];
    if (list.some((i) => String(i.id) === installation)) return;
    if (list.length < 100) break;
  }
  throw denied();
}

// ─── Repos (for GET /v1/automation/repos) ────────────────────────────────

const MAX_PAGES = 50;

export interface InstallationRepo {
  /** GitHub's numeric repo id (the `thread_key` uses it). */
  id: number;
  /** "owner/repo". */
  repo: string;
  private: boolean;
  default_branch: string | null;
}

/**
 * Every repo the installation can see (`GET /installation/repositories`,
 * 100 a page, at most 5 000). Throws `GitHubError` when GitHub fails.
 */
export async function listInstallationRepos(
  installation_id: string,
  ctx: ProviderContext,
  tokens: TokenCache = sharedTokens,
): Promise<InstallationRepo[]> {
  const out: InstallationRepo[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const res = await gh(
      ctx,
      { installation: installation_id, tokens },
      'GET',
      `/installation/repositories?per_page=100&page=${page}`,
    );
    const b = (await res.json()) as {
      total_count?: number;
      repositories?: Array<{
        id: number;
        full_name: string;
        private?: boolean;
        default_branch?: string;
      }>;
    };
    const list = b.repositories ?? [];
    for (const r of list) {
      out.push({
        id: r.id,
        repo: r.full_name,
        private: r.private ?? false,
        default_branch: r.default_branch ?? null,
      });
    }
    if (list.length < 100) break;
    if (typeof b.total_count === 'number' && out.length >= b.total_count) break;
  }
  return out;
}
