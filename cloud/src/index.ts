/**
 * Theodore cloud: the server side of the Theodore account (docs/cloud.md).
 *
 * ```text
 * app ─HTTPS─▶ Worker ─ bearer access JWT ─▶ verify (JWKS) ─▶ route ─▶ WorkOS API (API key)
 * ```
 *
 * | Route | Does |
 * | --- | --- |
 * | GET  /v1/health | liveness, no auth |
 * | GET  /v1/orgs | the caller's organizations (switcher), personal first |
 * | POST /v1/orgs/personal | the caller's personal organization, created once (src/orgs.ts) |
 * | POST /v1/auth/select-organization | finishes a sign-in that needs an org picked (needs the secret) |
 * | DELETE /v1/account | deletes the caller's account and its data, 204 (src/account.ts) |
 * | GET  /v1/fleet/ws | WebSocket to the org's fleet hub (src/fleet/, docs/fleet.md) |
 * | POST /v1/fleet/request | a one-shot signed fleet request, no socket (a push action) |
 * | PUT/GET /v1/fleet/blobs/{blob}/{i}, DELETE /v1/fleet/blobs/{blob} | encrypted file chunks through R2 (src/fleet/blobs.ts) |
 * | GET /v1/cloud/secrets, PUT/DELETE /v1/cloud/secrets/{agent}, POST/DELETE /v1/cloud/github | the user's agent tokens and proven GitHub account (src/vault/) |
 * | POST /mcp, /oauth/*, /.well-known/oauth-* | MCP for Claude, with OAuth (src/mcp/oauth.ts) |
 * | POST /v1/telemetry/logs | the phone / web app's error log, relayed to New Relic (src/telemetry/relay.ts) |
 * | GET  /v1/plan | the caller's org plan, limits and usage (src/plans/, docs/plans.md) |
 * | GET  /v1/plans/catalog | the plan catalog, no auth, cacheable 1 h |
 * | POST /v1/billing/checkout, /v1/billing/portal | Stripe Checkout / portal URL, org admin (src/billing/) |
 * | POST /v1/billing/webhook | Stripe events, signed (src/billing/webhook.ts) |
 * | /v1/team/* | Team: members, invites, repos, assignments, skills, config, policy, audit (src/team/, docs/team.md) |
 * | /v1/automation/* | automation: status, connections, repos, schedules, runs, webhooks (src/automation/route.ts, docs/automation.md) |
 *
 * Rate limits (Cloudflare's rate-limiting bindings; 429 `cloud.rate_limited`):
 * the unauthenticated routes (org selection, the fleet upgrade) per client
 * IP, the authenticated ones per user, the anonymous telemetry relay per
 * client IP much tighter (`RL_TELEMETRY`).
 *
 * CORS: only for the web app's origins (`WEB_ORIGINS`), only on the routes
 * it calls (`/v1/orgs*`, `/v1/auth/select-organization`,
 * `/v1/fleet/request`, `/v1/fleet/blobs/*`, `/v1/account`,
 * `/v1/telemetry/logs`, `/v1/plan`, `/v1/plans/catalog`, `/v1/cloud/secrets*`,
 * `/v1/cloud/github`, `/v1/team/*`, `/v1/automation/*` but webhooks and the
 * callback); no credentials, `Authorization` and `Content-Type` (the blob
 * routes: `x-theodore-chunks` and `PUT` too; the team routes: `PUT`,
 * `PATCH`, `If-None-Match`, and `ETag` / `Content-Disposition` exposed;
 * automation: `PUT` too).
 *
 * Cron (`scheduled`, every 5 min): the automation directory's `tick`.
 *
 * Every request is logged (`http request`: route, status, latency, device
 * kind) through src/telemetry; the records go to Workers Logs and, with
 * `THEODORE_OTLP_ENDPOINT` + `THEODORE_OTLP_HEADERS`, to New Relic.
 *
 * ```text
 * app sign-in ─▶ 403 organization_selection_required {pending_authentication_token, organizations}
 *   ─▶ user picks ─▶ POST /v1/auth/select-organization {pending_authentication_token, organization_id}
 *   ─▶ cloud: authenticate grant organization-selection + client_secret ─▶ session ─▶ app
 *      (the app validates the access token itself, as after a code exchange)
 * ```
 */
import {
  ALL_FEATURES,
  featuresOf,
  type Features,
  type FeatureEnv,
} from './features';
import { deleteAccount } from './account';
import { directoryClient, type AutomationEnv } from './automation/directory-do';
import { hubClient } from './automation/org';
import { plansEntitlements } from './automation/ports';
import { providerEnv, providersFor } from './automation/providers';
import {
  AUTOMATION_PREFIX,
  automationCorsPath,
  automationRoute,
  type AutomationDeps,
} from './automation/route';
import { bearer, verifierFor, type Caller } from './auth';
import type { CloudEnv } from './cloud/ports';
import { field, readJson } from './body';
import { CloudError, errorResponse, json } from './errors';
import {
  BLOBS_PATH,
  blobRoute,
  CHUNKS_HEADER,
  type BlobBucket,
} from './fleet/blobs';
import {
  fleetConnect,
  fleetRequest,
  requestCaller,
  type HubFor,
} from './fleet/route';
import type { BillingEnv } from './billing/config';
import { BILLING_CORS_PATHS, billingRoute } from './billing/route';
import { isMcpPath, mcpFetch, type McpBindings } from './mcp/oauth';
import {
  ensurePersonalOrganization,
  listOrganizations,
  personalExternalId,
} from './orgs';
import { plansClient } from './plans/client';
import type { PlansApi } from './plans/contract';
import {
  CATALOG_PATH,
  catalogRoute,
  PLAN_PATH,
  planRoute,
} from './plans/route';
import {
  posthogForgetter,
  type ForgetPerson,
  type PosthogEnv,
} from './posthog';
import {
  telemetryFor,
  type RelayBatch,
  type TelemetryEnv,
} from './telemetry/cloud';
import { logged, requestRegion } from './telemetry/http';
import { noopLogger, type Logger } from './telemetry/log';
import { parseRelay } from './telemetry/relay';
import {
  isVaultPath,
  vaultFor,
  vaultRoute,
  type VaultBackend,
  type VaultEnv,
} from './vault';
import { TEAM_PATH, teamRoute, type TeamFor } from './team/route';
import { upstream, WorkosClient, WorkosError, type Workos } from './workos';
import type { SpacesEnv } from './cloud/env';
import { githubAppFor } from './cloud/github-app';
import { SpaceDirectory, spaceNamespaces } from './cloud/launcher';
import {
  containerRoute,
  isContainerRoute,
  type ContainerRouteDeps,
} from './cloud/routes';

export interface Env
  extends
    McpBindings,
    TelemetryEnv,
    PosthogEnv,
    BillingEnv,
    SpacesEnv,
    CloudEnv,
    VaultEnv,
    AutomationEnv,
    FeatureEnv {
  WORKOS_API_KEY: string;
  WORKOS_CLIENT_ID: string;
  WORKOS_API_BASE?: string;
  ORG_HUB?: DurableObjectNamespace;
  /** The org's plan, ledger and leases (src/plans/plans-do.ts). */
  PLANS?: DurableObjectNamespace;
  /** "on": plan limits refuse; anything else: only logged. */
  PLANS_ENFORCE?: string;
  /** The R2 bucket for file transfer (`/v1/fleet/blobs/*`). */
  BLOBS?: R2Bucket;
  /** Per client IP: routes without a session, and fleet upgrades. */
  RL_PUBLIC?: RateLimit;
  /** Per signed-in user: the org routes and one-shot fleet requests. */
  RL_USER?: RateLimit;
  /** Per client IP: the telemetry relay without a token (much tighter). */
  RL_TELEMETRY?: RateLimit;
  /** The web app's origins, comma-separated: CORS and browser sockets. */
  WEB_ORIGINS?: string;
  /** Expo access token (secret), if the Expo project requires one. */
  EXPO_ACCESS_TOKEN?: string;
  /** The team store, one Durable Object per org (src/team/). */
  ORG_TEAM?: DurableObjectNamespace;
  /** Local dev only: orgs with team features without a subscription (`*`: all). */
  TEAM_ORGS?: string;
  /** Automation providers' vars and secrets (docs/automation.md). */
  GITHUB_APP_ID?: string;
  GITHUB_APP_SLUG?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  GITHUB_WEBHOOK_SECRET?: string;
  GITHUB_APP_CLIENT_ID?: string;
  GITHUB_APP_CLIENT_SECRET?: string;
  /** The API origin in OAuth redirect URIs (automation providers). */
  AUTOMATION_PUBLIC_ORIGIN?: string;
  LINEAR_CLIENT_ID?: string;
  LINEAR_CLIENT_SECRET?: string;
  LINEAR_WEBHOOK_SECRET?: string;
  SLACK_CLIENT_ID?: string;
  SLACK_CLIENT_SECRET?: string;
  SLACK_SIGNING_SECRET?: string;
}

export { OrgHub } from './fleet/org-hub';
export { Plans } from './plans/plans-do';
// Cloud spaces (docs/cloud.md "Cloud spaces: containers"): one class per
// machine size; ContainerProxy carries the containers' egress allowlist.
export {
  SpaceContainerLarge,
  SpaceContainerSmall,
  SpaceContainerStandard,
} from './cloud/space-container';
export { ContainerProxy } from '@cloudflare/containers';
export { UserVault } from './vault';
export { OrgTeam } from './team/org-team';
export { AutomationDirectory } from './automation/directory-do';

/** A rate-limit bucket: which binding counts the key. */
export type Bucket = 'public' | 'user' | 'telemetry';

export interface Deps {
  /** The feature flags (src/features.ts); absent (tests): every one on. */
  features?: Features;
  /** Stripe billing (src/billing/): a response for a billing path, else null. */
  billing?: (request: Request, log: Logger) => Promise<Response | null>;
  workos: Workos;
  clientId: string;
  /** WorkOS's API (AuthKit's sign-in page for MCP). */
  apiBase?: string;
  verify: (token: string) => Promise<Caller>;
  /** The org's fleet hub; absent: the fleet route answers cloud.config. */
  hub?: HubFor;
  /** The org's plan (`GET /v1/plan`); absent: Free, nothing used. */
  plans?: (orgId: string) => PlansApi;
  /** The blob bucket; absent: the blob routes answer cloud.config. */
  blobs?: BlobBucket;
  /** The cloud spaces' container routes (`/v1/cloud/shard|state|cache/*`); absent: cloud.config. */
  containers?: Omit<ContainerRouteDeps, 'rateLimit' | 'log'>;
  /** The org's team store; absent: the team routes answer cloud.config. */
  team?: TeamFor;
  /** `false`: over the limit for `key` in `bucket`. Absent: no limits. */
  limit?: (bucket: Bucket, key: string) => Promise<boolean>;
  /** Origins of the web app (set by `handle` from its argument). */
  webOrigins?: readonly string[];
  /** `CLOUD_SHARD_SECRET`: cloud space containers' sockets; absent: none. */
  shardSecret?: string;
  /** `CLOUD_STATE`: cloud spaces' state bundles (purged on account deletion); absent: none. */
  cloudState?: Pick<R2Bucket, 'list' | 'delete'>;
  /** The MCP OAuth store (grants revoked on account deletion); absent: none. */
  oauthKv?: KVNamespace;
  /** The cloud's logger (set by `handle`); absent: nothing is logged. */
  log?: Logger;
  /** Keeps work alive past the response (`ctx.waitUntil`); absent: fire and forget. */
  defer?: (work: Promise<unknown>) => void;
  /** Forwards a relay batch to New Relic; absent: the relay accepts and drops. */
  relay?: (batch: RelayBatch) => Promise<void>;
  /** Deletes a PostHog person on account deletion; absent: no key configured. */
  forgetPerson?: ForgetPerson;
  /** The agent-token vault (`USER_VAULT`); absent: its routes answer cloud.config. */
  vault?: VaultBackend;
  /** `fetch` for GitHub's `GET /user` (`POST /v1/cloud/github`); absent: the global one. */
  fetch?: typeof fetch;
  /** Automation; absent (no AUTOMATION_KEY_WRAP or binding): its routes 404. */
  automation?: AutomationDeps;
}

/** `WEB_ORIGINS` as a list: trimmed, empty entries and trailing `/` gone. */
export function parseOrigins(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter((o) => o !== '');
}

/** Routes the web app calls from the browser. */
const corsPath = (path: string) =>
  path === '/v1/orgs' ||
  path.startsWith('/v1/orgs/') ||
  path === '/v1/auth/select-organization' ||
  path === '/v1/fleet/request' ||
  path.startsWith(BLOBS_PATH) ||
  path === '/v1/account' ||
  path === '/v1/telemetry/logs' ||
  BILLING_CORS_PATHS.includes(path) ||
  path === PLAN_PATH ||
  path === CATALOG_PATH ||
  isVaultPath(path) ||
  path.startsWith(TEAM_PATH) ||
  automationCorsPath(path);

/** CORS headers for an allowed origin; none for any other. */
function corsHeaders(
  request: Request,
  path: string,
  webOrigins: readonly string[],
): Record<string, string> | null {
  const origin = request.headers.get('origin');
  if (!corsPath(path) || origin === null || !webOrigins.includes(origin)) {
    return null;
  }
  const out: Record<string, string> = {
    'access-control-allow-origin': origin,
    vary: 'Origin',
  };
  if (path.startsWith(TEAM_PATH)) {
    out['access-control-expose-headers'] = 'ETag, Content-Disposition';
  }
  return out;
}

/** What a preflight may use on `path`: the blob routes PUT with their header. */
const preflight = (path: string) =>
  path.startsWith(BLOBS_PATH)
    ? {
        'access-control-allow-methods': 'GET, PUT, DELETE, OPTIONS',
        'access-control-allow-headers': `Authorization, Content-Type, ${CHUNKS_HEADER}`,
        'access-control-max-age': '600',
      }
    : isVaultPath(path) || automationCorsPath(path)
      ? {
          'access-control-allow-methods': 'GET, PUT, POST, DELETE, OPTIONS',
          'access-control-allow-headers': 'Authorization, Content-Type',
          'access-control-max-age': '600',
        }
      : path.startsWith(TEAM_PATH)
        ? {
            'access-control-allow-methods':
              'GET, POST, PUT, PATCH, DELETE, OPTIONS',
            'access-control-allow-headers':
              'Authorization, Content-Type, If-None-Match',
            'access-control-max-age': '600',
          }
        : {
            'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
            'access-control-allow-headers': 'Authorization, Content-Type',
            'access-control-max-age': '600',
          };

async function within(deps: Deps, bucket: Bucket, key: string): Promise<void> {
  if (deps.limit && !(await deps.limit(bucket, key))) {
    // The key is an IP or a user id: the bucket alone says enough.
    deps.log?.info('rate limited', { bucket });
    throw new CloudError(429, 'cloud.rate_limited', 'too many requests');
  }
}

/** The client's IP as Cloudflare saw it; one bucket for unknowns. */
const clientIp = (request: Request) =>
  request.headers.get('cf-connecting-ip') ?? 'unknown';

/** A declared body over this is refused unread; `readJson` caps the rest. */
const MAX_BODY_BYTES = 64 * 1024;

/** The container routes' bindings; none while `CLOUD_SPACES` isn't `"1"`. */
function containerDeps(env: Env): Deps['containers'] {
  if (env.CLOUD_SPACES !== '1') return undefined;
  const directory = new SpaceDirectory(spaceNamespaces(env), env);
  return {
    shardSecret: env.CLOUD_SHARD_SECRET,
    bucket: env.CLOUD_STATE,
    locate: async (space, hint) =>
      (await directory.locate(space, hint))?.run ?? null,
    github: githubAppFor(env),
  };
}

export function depsFor(
  env: Env,
  ctx?: Pick<ExecutionContext, 'waitUntil'>,
): Deps {
  if (!env.WORKOS_API_KEY || !env.WORKOS_CLIENT_ID) {
    throw new CloudError(500, 'cloud.config', 'cloud is not configured');
  }
  const apiBase = env.WORKOS_API_BASE ?? 'https://api.workos.com';
  const ns = env.ORG_HUB;
  const teams = env.ORG_TEAM;
  const telemetry = telemetryFor(env);
  return {
    features: featuresOf(env),
    workos: new WorkosClient(env.WORKOS_API_KEY, apiBase),
    clientId: env.WORKOS_CLIENT_ID,
    apiBase,
    verify: verifierFor(apiBase, env.WORKOS_CLIENT_ID),
    hub: ns ? (orgId) => ns.get(ns.idFromName(orgId)) : undefined,
    // Fresh on every GET /v1/plan: the 60 s cache is for the hot paths.
    plans: (orgId) => plansClient(env, orgId, { cacheMs: 0 }),
    billing: (request, log) => {
      const workos = new WorkosClient(env.WORKOS_API_KEY, apiBase);
      return billingRoute(request, env, {
        verify: verifierFor(apiBase, env.WORKOS_CLIENT_ID),
        store: (orgId) => plansClient(env, orgId),
        personalOrgId: async (userId) =>
          (await workos.organizationByExternalId(personalExternalId(userId)))
            ?.id ?? null,
        log,
      });
    },
    blobs: env.BLOBS,
    containers: containerDeps(env),
    shardSecret: env.CLOUD_SHARD_SECRET,
    cloudState: env.CLOUD_STATE,
    team: teams ? (orgId) => teams.get(teams.idFromName(orgId)) : undefined,
    oauthKv: env.OAUTH_KV,
    limit: async (bucket, key) => {
      const rl =
        bucket === 'public'
          ? env.RL_PUBLIC
          : bucket === 'telemetry'
            ? env.RL_TELEMETRY
            : env.RL_USER;
      if (!rl) return true;
      return (await rl.limit({ key })).success;
    },
    log: telemetry.log,
    defer: ctx ? (work) => ctx.waitUntil(work) : undefined,
    relay: telemetry.remote ? (batch) => telemetry.relay(batch) : undefined,
    forgetPerson: posthogForgetter(env) ?? undefined,
    vault: vaultFor(env),
    automation: automationFor(env),
  };
}

/** Automation's deps: on only with its secret and both DO bindings. */
export function automationFor(env: Env): AutomationDeps | undefined {
  if (!featuresOf(env).automation) return undefined;
  const secret = env.AUTOMATION_KEY_WRAP;
  const ns = env.AUTOMATION;
  const hubs = env.ORG_HUB;
  if (!secret || !ns || !hubs) return undefined;
  const raw = env as unknown as Record<string, unknown>;
  return {
    secret,
    directory: directoryClient(ns),
    hub: hubClient((org) => hubs.get(hubs.idFromName(org))),
    providers: providersFor(raw),
    providerEnv: providerEnv(raw),
    entitlements: plansEntitlements(env),
    fetch: (input, init) => fetch(input, init),
    now: () => Date.now(),
  };
}

type Route = (request: Request, deps: Deps) => Promise<Response>;

const routes: Record<string, Partial<Record<string, Route>>> = {
  '/v1/health': { GET: async () => json({ ok: true }) },
  // Which features this cloud has on (src/features.ts); public, no token.
  '/v1/features': {
    GET: async (_r, d) => json(d.features ?? ALL_FEATURES),
  },
  '/v1/orgs': {
    GET: async (request, deps) => {
      const caller = await deps.verify(bearer(request));
      await within(deps, 'user', caller.userId);
      return json({
        organizations: await listOrganizations(caller.userId, deps.workos),
      });
    },
  },
  '/v1/orgs/personal': {
    POST: async (request, deps) => {
      const caller = await deps.verify(bearer(request));
      await within(deps, 'user', caller.userId);
      return json(await ensurePersonalOrganization(caller.userId, deps.workos));
    },
  },
  '/v1/account': {
    DELETE: async (request, deps) => {
      const caller = await deps.verify(bearer(request));
      await within(deps, 'user', caller.userId);
      await deleteAccount(caller.userId, deps, new URL(request.url).origin);
      return new Response(null, {
        status: 204,
        headers: { 'cache-control': 'no-store' },
      });
    },
  },
  '/v1/fleet/ws': {
    GET: async (request, deps) => {
      await within(deps, 'public', clientIp(request));
      return fleetConnect(
        request,
        deps.verify,
        deps.hub,
        deps.webOrigins,
        deps.shardSecret,
      );
    },
  },
  '/v1/fleet/request': {
    POST: async (request, deps) => {
      const caller = await requestCaller(request, deps.verify);
      await within(deps, 'user', caller.userId);
      const body = await readJson(request, MAX_BODY_BYTES);
      return fleetRequest(request.url, caller, body, deps.hub);
    },
  },
  [PLAN_PATH]: {
    GET: async (request, deps) =>
      planRoute(request, {
        verify: deps.verify,
        plans: deps.plans ?? ((orgId) => plansClient({}, orgId)),
        rateLimit: (userId) => within(deps, 'user', userId),
        now: () => Date.now(),
      }),
  },
  [CATALOG_PATH]: {
    GET: async (request, deps) => {
      await within(deps, 'public', clientIp(request));
      return catalogRoute();
    },
  },
  // The app's error log, on to New Relic (src/telemetry/relay.ts). A token
  // is optional (errors before sign-in): with one the user's budget counts,
  // without it the client IP's, much tighter. Always 202: the app never
  // retries telemetry, and a missing OTLP target just drops the batch.
  '/v1/telemetry/logs': {
    POST: async (request, deps) => {
      let userId: string | undefined;
      if (request.headers.has('authorization')) {
        userId = (await deps.verify(bearer(request))).userId;
        await within(deps, 'user', userId);
      } else {
        await within(deps, 'telemetry', clientIp(request));
      }
      const body = await readJson(request, MAX_BODY_BYTES);
      const batch = parseRelay(body, {
        userId,
        nowMs: Date.now(),
        region: requestRegion(request),
      });
      deps.log?.info('telemetry relayed', {
        service: batch.service,
        records: batch.records.length,
        dropped: batch.dropped,
        signed_in: userId !== undefined,
        forwarded: deps.relay !== undefined,
      });
      if (deps.relay && batch.records.length > 0) {
        const work = deps.relay(batch);
        if (deps.defer) deps.defer(work);
        else void work;
      }
      return json({ accepted: batch.records.length }, 202);
    },
  },
  // No bearer: the user has no session yet. The pending token is the
  // credential (single use, short-lived, issued by WorkOS to this user).
  '/v1/auth/select-organization': {
    POST: async (request, deps) => {
      await within(deps, 'public', clientIp(request));
      const body = await readJson(request, MAX_BODY_BYTES);
      const session = await deps.workos.selectOrganization({
        clientId: deps.clientId,
        pendingAuthenticationToken: field(
          body,
          'pending_authentication_token',
          4096,
        ),
        organizationId: field(body, 'organization_id', 128),
      });
      return json({
        user: session.user,
        organization_id: session.organization_id ?? null,
        access_token: session.access_token,
        refresh_token: session.refresh_token,
      });
    },
  },
};

/** The web app's origins may read `response` (when `cors` says so). */
function withCors(
  response: Response,
  cors: Record<string, string> | null,
): Response {
  if (!cors) return response;
  const out = new Response(response.body, response);
  for (const [k, v] of Object.entries(cors)) out.headers.set(k, v);
  return out;
}

/**
 * A route of a feature that is off (src/features.ts): 404 as if it didn't
 * exist; `GET /v1/team/state` answers `{team: false}` (clients poll it
 * blindly). Null: the route is on.
 */
function gated(path: string, features: () => Features): Response | null {
  let cached: Features | null = null;
  const f = (): Features => (cached ??= features());
  const notFound = () =>
    errorResponse(new CloudError(404, 'cloud.not_found', 'no such route'));
  if ((isContainerRoute(path) || isVaultPath(path)) && !f().cloud_spaces) {
    return notFound();
  }
  if (path.startsWith(AUTOMATION_PREFIX) && !f().automation) return notFound();
  if (
    (path.startsWith('/v1/billing/') ||
      path === PLAN_PATH ||
      path === CATALOG_PATH) &&
    !f().plans_billing
  ) {
    return notFound();
  }
  if (path.startsWith(TEAM_PATH) && !f().team) {
    return path === `${TEAM_PATH}state` && !f().team
      ? json({ team: false })
      : notFound();
  }
  return null;
}

export async function handle(
  request: Request,
  deps: () => Deps,
  webOrigins: readonly string[] = [],
  log: Logger = noopLogger,
): Promise<Response> {
  const path = new URL(request.url).pathname;
  const cors = corsHeaders(request, path, webOrigins);
  if (request.method === 'OPTIONS' && corsPath(path)) {
    // A preflight from anywhere else gets no CORS headers: the browser stops.
    return new Response(null, {
      status: 204,
      headers: cors ? { ...cors, ...preflight(path) } : {},
    });
  }
  return logged(request, log, webOrigins, async () =>
    withCors(await dispatch(request, path, deps, webOrigins, log), cors),
  );
}

async function dispatch(
  request: Request,
  path: string,
  deps: () => Deps,
  webOrigins: readonly string[],
  log: Logger,
): Promise<Response> {
  try {
    const off = gated(path, () => deps().features ?? ALL_FEATURES);
    if (off) return off;
    if (isContainerRoute(path)) {
      // A state bundle or clone cache streams to R2 (its own caps), so it
      // skips MAX_BODY_BYTES; auth is the container's shard token.
      const d = { ...deps(), log };
      if (!d.containers) {
        throw new CloudError(500, 'cloud.config', 'cloud spaces are off');
      }
      return await containerRoute(request, path, {
        ...d.containers,
        rateLimit: (userId) => within(d, 'user', userId),
        log,
      });
    }
    if (path.startsWith(AUTOMATION_PREFIX)) {
      const d = { ...deps(), webOrigins, log };
      return await automationRoute(request, path, {
        automation: d.automation,
        workos: d.workos,
        verify: d.verify,
        within: (bucket, key) => within(d, bucket, key),
        clientIp: clientIp(request),
        defer: d.defer,
        log: (event, fields) => log.info(event, fields),
      });
    }
    if (path.startsWith(BLOBS_PATH)) {
      // A chunk is far over MAX_BODY_BYTES and never read here: it streams
      // to R2, capped by its own Content-Length check.
      const d = { ...deps(), log };
      return await blobRoute(request, path, {
        verify: d.verify,
        bucket: d.blobs,
        hub: d.hub,
        rateLimit: (userId) => within(d, 'user', userId),
        log,
      });
    }
    if (path.startsWith('/v1/billing/')) {
      const billed = await deps().billing?.(request, log);
      if (billed) return billed;
    }
    if (isVaultPath(path)) {
      const d = { ...deps(), log };
      return await vaultRoute(request, path, {
        verify: d.verify,
        vault: d.vault,
        rateLimit: (userId) => within(d, 'user', userId),
        fetch: d.fetch,
        log,
      });
    }
    if (path.startsWith(TEAM_PATH)) {
      const length = Number(request.headers.get('content-length') ?? 0);
      if (length > MAX_BODY_BYTES) {
        throw new CloudError(413, 'cloud.too_large', 'request body too large');
      }
      const d = { ...deps(), log };
      return await teamRoute(request, path, {
        workos: d.workos,
        verify: d.verify,
        team: d.team,
        rateLimit: (userId) => within(d, 'user', userId),
        maxBody: MAX_BODY_BYTES,
      });
    }
    const methods = routes[path];
    if (!methods) throw new CloudError(404, 'cloud.not_found', 'no such route');
    const handler = methods[request.method];
    if (!handler) {
      throw new CloudError(
        405,
        'cloud.method',
        `${request.method} not allowed`,
      );
    }
    const length = Number(request.headers.get('content-length') ?? 0);
    if (length > MAX_BODY_BYTES) {
      throw new CloudError(413, 'cloud.too_large', 'request body too large');
    }
    return await handler(request, { ...deps(), webOrigins, log });
  } catch (e) {
    const err =
      e instanceof CloudError
        ? e
        : e instanceof WorkosError
          ? upstream(e)
          : undefined;
    if (err) {
      // Why a caller was turned away (its words are static), and what
      // failed on our side; a 4xx is only the request line's error.code.
      if (err.status === 401 || err.status === 403) {
        log.info('auth failed', { code: err.code, reason: err.message });
      } else if (err.status >= 500) {
        log.warn('request failed', {
          code: err.code,
          status: err.status,
          reason: err.message,
        });
      }
      return errorResponse(err);
    }
    // Unexpected: the error, never the request (it carries a token).
    log.exception('internal error', e, { code: 'cloud.internal' });
    return errorResponse(
      new CloudError(500, 'cloud.internal', 'internal error'),
    );
  }
}

export default {
  fetch: async (request, env, ctx) => {
    const telemetry = telemetryFor(env);
    const webOrigins = parseOrigins(env.WEB_ORIGINS);
    const deps = () => depsFor(env, ctx);
    try {
      return isMcpPath(new URL(request.url).pathname)
        ? await logged(request, telemetry.log, webOrigins, () =>
            mcpFetch(request, env, ctx, deps),
          )
        : await handle(request, deps, webOrigins, telemetry.log);
    } finally {
      ctx.waitUntil(telemetry.flush());
    }
  },
  // Every 5 min (wrangler.toml `[triggers]`): due schedules, old
  // deliveries, live runs' devices poked (docs/automation.md).
  scheduled: async (_event, env, ctx) => {
    if (!featuresOf(env).automation) return;
    if (!env.AUTOMATION_KEY_WRAP || !env.AUTOMATION || !env.ORG_HUB) return;
    const telemetry = telemetryFor(env);
    ctx.waitUntil(
      directoryClient(env.AUTOMATION)
        .tick(Date.now())
        .catch((e: unknown) =>
          telemetry.log.exception('automation tick failed', e, {}),
        )
        .finally(() => telemetry.flush()),
    );
  },
} satisfies ExportedHandler<Env>;
