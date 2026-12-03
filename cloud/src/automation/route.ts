/**
 * The automation's HTTP routes (docs/automation.md "HTTP API"), under
 * `/v1/automation/`. Off (`404 cloud.not_found`) unless
 * `AUTOMATION_KEY_WRAP` and the `AUTOMATION` binding exist; a provider
 * whose secrets are missing is `404` on its own routes.
 *
 * ```text
 * user routes:  Bearer JWT with org_id ─▶ RL_USER ─▶ Directory / the org's automation device
 * callback:     no bearer; the signed state (user, org, provider, 10 min) ─▶ RL_PUBLIC
 * webhooks:     no bearer; the provider checks its signature ─▶ response at once,
 *               triggers ─▶ (defer) Directory.trigger
 * ```
 */
import { bearer, type Caller } from '../auth';
import { readJson } from '../body';
import { CloudError, json } from '../errors';
import type { Workos } from '../workos';
import { signToken, verifyToken } from './crypto';
import type { DirectoryApi } from './directory-do';
import type { HubApi } from './org';
import type { Remote } from './rpc';
import type {
  EntitlementsPort,
  Provider,
  ProviderContext,
  ProviderId,
} from './types';

export const AUTOMATION_PREFIX = '/v1/automation/';
/** How long a connect `state` is good for. */
export const STATE_TTL_MS = 10 * 60_000;
/** A webhook body over this is refused unread (GitHub's are mostly far less). */
export const MAX_WEBHOOK_BYTES = 1024 * 1024;
const MAX_BODY_BYTES = 64 * 1024;

export interface AutomationDeps {
  /** `AUTOMATION_KEY_WRAP`. */
  secret: string;
  directory: Remote<DirectoryApi>;
  hub: HubApi;
  providers: ReadonlyMap<ProviderId, Provider>;
  providerEnv: Record<string, string | undefined>;
  entitlements: EntitlementsPort;
  fetch: typeof fetch;
  now(): number;
}

/** What the routes need from the rest of the Worker. */
export interface AutomationRouteDeps {
  automation?: AutomationDeps;
  workos: Workos;
  verify: (token: string) => Promise<Caller>;
  /** Rate limit: throws 429 when over. */
  within: (bucket: 'public' | 'user', key: string) => Promise<void>;
  clientIp: string;
  defer?: (work: Promise<unknown>) => void;
  log?: (event: string, fields: Record<string, unknown>) => void;
}

const PROVIDERS: readonly ProviderId[] = ['github', 'linear', 'slack'];

/** Routes the web app may call from a browser (CORS): not webhooks, not the callback. */
export function automationCorsPath(path: string): boolean {
  return (
    path.startsWith(AUTOMATION_PREFIX) &&
    !path.startsWith(`${AUTOMATION_PREFIX}webhooks/`) &&
    !path.startsWith(`${AUTOMATION_PREFIX}callback/`)
  );
}

const notFound = () => new CloudError(404, 'cloud.not_found', 'no such route');

const methodNotAllowed = (m: string) =>
  new CloudError(405, 'cloud.method', `${m} not allowed`);

function providerOf(d: AutomationDeps, id: string): Provider {
  const p = (PROVIDERS as readonly string[]).includes(id)
    ? d.providers.get(id as ProviderId)
    : undefined;
  if (!p) throw notFound();
  return p;
}

function contextFor(
  d: AutomationDeps,
  id: ProviderId,
  log?: AutomationRouteDeps['log'],
): ProviderContext {
  return {
    fetch: d.fetch,
    now: d.now,
    env: d.providerEnv,
    connection: (account) => d.directory.connection(id, account),
    updateSecret: (account, secret) =>
      d.directory.updateSecret(id, account, secret),
    log: (event, fields) => log?.(event, { provider: id, ...fields }),
  };
}

const seg = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    throw notFound();
  }
};

/** Any `/v1/automation/*` request. */
export async function automationRoute(
  request: Request,
  path: string,
  deps: AutomationRouteDeps,
): Promise<Response> {
  const d = deps.automation;
  if (!d) throw notFound();
  const rest = path.slice(AUTOMATION_PREFIX.length).split('/').map(seg);
  const m = request.method;
  const [head, a, b, c] = rest;

  if (head === 'webhooks') {
    if (m !== 'POST') throw methodNotAllowed(m);
    const id = a ?? '';
    const ok =
      (rest.length === 2 && (PROVIDERS as readonly string[]).includes(id)) ||
      (rest.length === 3 && id === 'slack' && b === 'command');
    if (!ok) throw notFound();
    return webhook(request, d, providerOf(d, id), deps);
  }
  if (head === 'callback' && rest.length === 2) {
    if (m !== 'GET') throw methodNotAllowed(m);
    await deps.within('public', deps.clientIp);
    return callback(request, d, providerOf(d, a ?? ''));
  }

  // Everything else is the signed-in user's, in their org.
  const caller = await deps.verify(bearer(request));
  await deps.within('user', caller.userId);
  const org = caller.organizationId;
  if (!org) {
    throw new CloudError(
      403,
      'automation.no_org',
      'the token has no organization',
    );
  }
  const user = caller.userId;
  const body = async () => {
    const len = Number(request.headers.get('content-length') ?? 0);
    if (len > MAX_BODY_BYTES) {
      throw new CloudError(413, 'cloud.too_large', 'request body too large');
    }
    return readJson(request, MAX_BODY_BYTES);
  };

  switch (head) {
    case 'status':
      if (rest.length !== 1) throw notFound();
      if (m !== 'GET') throw methodNotAllowed(m);
      return json(await status(d, deps, org, user));
    case 'connect': {
      if (rest.length !== 2) throw notFound();
      if (m !== 'POST') throw methodNotAllowed(m);
      const p = providerOf(d, a ?? '');
      const state = await signToken(
        d.secret,
        'connect',
        { user, org, provider: p.id },
        d.now() + STATE_TTL_MS,
      );
      return json({ url: p.connectUrl(state, contextFor(d, p.id, deps.log)) });
    }
    case 'connections': {
      if (rest.length !== 3) throw notFound();
      if (m !== 'DELETE') throw methodNotAllowed(m);
      if (!(await d.directory.removeConnection(org, a ?? '', b ?? ''))) {
        throw new CloudError(404, 'cloud.not_found', 'no such connection');
      }
      return new Response(null, { status: 204 });
    }
    case 'repos':
      if (rest.length === 1) {
        if (m !== 'GET') throw methodNotAllowed(m);
        return json(await d.directory.repos(org));
      }
      if (rest.length !== 3) throw notFound();
      if (m !== 'PUT') throw methodNotAllowed(m);
      return json(await d.directory.putRepo(org, `${a}/${b}`, await body()));
    case 'schedules':
      if (rest.length === 1) {
        if (m === 'GET') return json(await d.directory.schedules(org, user));
        if (m === 'POST') {
          return json(
            await d.directory.createSchedule(org, user, await body()),
            201,
          );
        }
        throw methodNotAllowed(m);
      }
      if (rest.length !== 2) throw notFound();
      if (m === 'PUT') {
        return json(
          await d.directory.updateSchedule(org, user, a ?? '', await body()),
        );
      }
      if (m === 'DELETE') {
        await d.directory.deleteSchedule(org, user, a ?? '');
        return new Response(null, { status: 204 });
      }
      throw methodNotAllowed(m);
    case 'runs':
      if (rest.length === 1) {
        if (m !== 'GET') throw methodNotAllowed(m);
        const limit = Number(
          new URL(request.url).searchParams.get('limit') ?? 50,
        );
        return json(await d.directory.runs(org, user, limit));
      }
      if (rest.length === 3 && b === 'stop') {
        if (m !== 'POST') throw methodNotAllowed(m);
        await d.directory.stopRun(org, user, a ?? '');
        return new Response(null, { status: 204 });
      }
      throw notFound();
    case 'trust': {
      if (rest.length === 2) {
        if (m !== 'DELETE') throw methodNotAllowed(m);
        await d.hub.untrust(org, user, a ?? '');
        return new Response(null, { status: 204 });
      }
      if (rest.length !== 1) throw notFound();
      if (m !== 'POST') throw methodNotAllowed(m);
      const v = await body();
      if (
        typeof v.device_id !== 'string' ||
        typeof v.fingerprint !== 'string'
      ) {
        throw new CloudError(
          400,
          'cloud.bad_request',
          'device_id and fingerprint are required',
        );
      }
      return json(await d.hub.trust(org, user, v.device_id, v.fingerprint));
    }
    case 'link': {
      if (rest.length !== 1) throw notFound();
      if (m !== 'POST') throw methodNotAllowed(m);
      const v = await body();
      if (typeof v.token !== 'string') {
        throw new CloudError(400, 'cloud.bad_request', 'token is required');
      }
      return json(await d.directory.link(v.token, org, user));
    }
    default:
      void c;
      throw notFound();
  }
}

async function status(
  d: AutomationDeps,
  deps: AutomationRouteDeps,
  org: string,
  user: string,
) {
  // The caller's GitHub user id, so their comments map to them.
  if (deps.workos.identities) {
    try {
      for (const i of await deps.workos.identities(user)) {
        if (i.provider === 'GitHubOAuth' && typeof i.idp_id === 'string') {
          await d.directory.recordIdentity('github', i.idp_id, org, user, '');
        }
      }
    } catch {
      deps.log?.('automation identities unavailable', {});
    }
  }
  const plan = await d.entitlements.automation(org, user);
  let device = null;
  try {
    device = await d.hub.card(org, user);
  } catch {
    deps.log?.('automation device unavailable', {});
  }
  const { connections, identities } = await d.directory.status(org, user);
  return {
    entitled: plan.allowed,
    upgrade_url: plan.allowed ? null : plan.upgrade_url,
    device,
    connections,
    identities,
  };
}

async function webhook(
  request: Request,
  d: AutomationDeps,
  provider: Provider,
  deps: AutomationRouteDeps,
): Promise<Response> {
  const len = Number(request.headers.get('content-length') ?? 0);
  if (len > MAX_WEBHOOK_BYTES) {
    throw new CloudError(413, 'cloud.too_large', 'request body too large');
  }
  // TODO(automation-triggers): GitHub `installation.deleted` only logs in
  // the provider; the core would drop the connection if the provider
  // emitted it (no Trigger kind for it yet).
  const result = await provider.handleWebhook(
    request,
    contextFor(d, provider.id, deps.log),
  );
  for (const t of result.triggers) {
    if (t.provider !== provider.id) continue;
    const work = d.directory.trigger(t).catch((e: unknown) => {
      deps.log?.('automation trigger failed', {
        provider: provider.id,
        code: e instanceof CloudError ? e.code : 'internal',
      });
    });
    if (deps.defer) deps.defer(work);
    else void work;
  }
  return result.response;
}

const page = (title: string, text: string, status = 200) =>
  new Response(
    `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>` +
      `<meta name="viewport" content="width=device-width,initial-scale=1"></head>` +
      `<body style="font-family:system-ui;margin:4rem auto;max-width:32rem;text-align:center">` +
      `<h1>${title}</h1><p>${text}</p></body></html>`,
    {
      status,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'content-security-policy':
          "default-src 'none'; style-src 'unsafe-inline'",
        'x-frame-options': 'DENY',
      },
    },
  );

async function callback(
  request: Request,
  d: AutomationDeps,
  provider: Provider,
): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const state = await verifyToken(
    d.secret,
    'connect',
    params.get('state') ?? '',
    d.now(),
  );
  if (!state || state.provider !== provider.id || !state.user || !state.org) {
    return page(
      'Link expired',
      'Start again from Theodore → Settings → Integrations.',
      400,
    );
  }
  let conn;
  try {
    conn = await provider.completeConnect(params, contextFor(d, provider.id));
  } catch {
    return page(
      'Not connected',
      'The provider refused. Try again from Theodore.',
      400,
    );
  }
  if (conn.provider !== provider.id) {
    return page(
      'Not connected',
      'The provider refused. Try again from Theodore.',
      400,
    );
  }
  await d.directory.saveConnection(state.org, state.user, conn);
  return page('Connected', 'You can go back to Theodore now.');
}
