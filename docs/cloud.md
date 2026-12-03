# Cloud

The server side of the Theodore account: a Cloudflare Worker in `cloud/`
(TypeScript, pnpm). One Worker per channel, each in front of its own WorkOS
environment.

Why it exists:

- The app is a **public client**: it can't hold the WorkOS API key or client
  secret. Anything that needs them runs here.
- The fleet keys its state by `org_id`. Every user gets an organization
  (alone, a personal one), so solo and team use run the same path.

## Routes

| Route | Auth | Does |
| --- | --- | --- |
| `GET /v1/health` | none | `{ "ok": true }` |
| `GET /v1/orgs` | bearer access JWT | the caller's active organizations, personal first: `{ organizations: [{ id, name, role, personal }] }` |
| `POST /v1/orgs/personal` | bearer access JWT | the caller's personal org, created once: `{ organization_id, created }` |
| `POST /v1/auth/select-organization` | none (the pending token is the credential) | finishes a sign-in that needs an org picked: `{ user, organization_id, access_token, refresh_token }` |
| `DELETE /v1/account` | bearer access JWT | deletes the caller's account and what the cloud keeps of it ("Account deletion" below): `204`, no body; idempotent |
| `POST /mcp` | MCP OAuth access token (scope `fleet`) | MCP over Streamable HTTP for Claude ("MCP" below) |
| `/.well-known/oauth-protected-resource/mcp`, `/.well-known/oauth-authorization-server`, `/oauth/register`, `/oauth/authorize`, `/oauth/callback`, `/oauth/org`, `/oauth/token` | none (OAuth itself) | the authorization server for `/mcp` ("MCP" below) |
| `GET /v1/fleet/ws` | bearer access JWT with `org_id`; from a browser, the subprotocol `bearer.<JWT>` (below) | WebSocket upgrade to the org's fleet hub (below, and `docs/fleet.md`) |
| `POST /v1/fleet/request` | bearer access JWT with `org_id` | a one-shot signed fleet request, no socket (a phone's notification action): `{ device_id, envelope }` ─▶ `202 { accepted: true, req_id }` or `409 { accepted: false, req_id, refused: { code, message } }` (`400` for `fleet.bad_message`) |
| `PUT /v1/fleet/blobs/{blob}/{i}` | bearer access JWT with `org_id` | one encrypted chunk of a file going to another device ("Blobs" below): body ≤ 4 MiB + 64, `x-theodore-chunks: N` ─▶ `204` |
| `GET /v1/fleet/blobs/{blob}/{i}` | bearer access JWT with `org_id` | that chunk, `application/octet-stream`, the same org only ─▶ `200` or `404 fleet.blob_not_found` |
| `DELETE /v1/fleet/blobs/{blob}` | bearer access JWT with `org_id` | every chunk of the blob, the same org only ─▶ `204` (already gone: `204`) |
| `GET /v1/plan` | bearer access JWT with `org_id` | the org's plan, limits and usage this period (`Entitlements`, "Plans" below): `{ orgId, plan, status, seats, limits, period, usage, canManageBilling, upgradeUrl }`; `403 plan.no_org` without an org |
| `GET /v1/plans/catalog` | none | the plan catalog: `{ plans: PlanSpec[] }`, `cache-control: public, max-age=3600` |
| `POST /v1/telemetry/logs` | bearer access JWT, optional | the phone / web app's error log, relayed to New Relic (`docs/telemetry.md` "Cloud"): `{ records, resource }` ─▶ `202 { accepted }`, always, forwarded only when the Worker has an OTLP target |
| `POST /v1/billing/checkout` | bearer access JWT with `org_id`, role `admin` | `{ plan: 'pro' \| 'team', seats? }` ─▶ `{ url }`, a Stripe Checkout page ("Billing" below); `403 billing.forbidden`, `400 billing.plan_not_allowed`, `409 billing.already_subscribed` |
| `POST /v1/billing/portal` | bearer access JWT with `org_id`, role `admin` | `{ url }`, Stripe's customer portal; `404 billing.no_customer` before any checkout |
| `POST /v1/billing/webhook` | `Stripe-Signature` (no bearer) | Stripe's events ─▶ the org's subscription row; `400 billing.bad_signature` |

Body: JSON object, 64 KiB max (a blob chunk: raw bytes, its own cap).
Errors: `{ "error": { "code", "message" } }`, the code also in the
`x-theodore-error` header (the blob routes also put `code` at the top:
`{ "code", "error": { "code", "message" } }`).

### The web app (CORS, browser sockets)

The web build of the phone app (`docs/mobile.md`) calls the cloud from a
browser. Its origins are the Worker var `WEB_ORIGINS` (comma-separated, per
environment in `wrangler.toml`): the app's host on theodore.cloud and, for
a browser on the fallback URL, its `workers.dev` one ("Environments"
below).

| | `WEB_ORIGINS` |
| --- | --- |
| staging | `https://app-staging.theodore.cloud`, `https://theodore-web-staging.prd-instance.workers.dev` |
| production | `https://app.theodore.cloud`, `https://theodore-web.prd-instance.workers.dev` |

```
OPTIONS /v1/orgs*, /v1/auth/select-organization, /v1/fleet/request, /v1/account, /v1/telemetry/logs,
        /v1/plan, /v1/plans/catalog
  Origin in WEB_ORIGINS ─▶ 204 + Allow-Origin <origin>, Allow-Methods GET, POST, DELETE, OPTIONS,
                               Allow-Headers Authorization, Content-Type, Max-Age 600
  any other Origin      ─▶ 204, no CORS headers (the browser stops)
OPTIONS /v1/fleet/blobs/*
  Origin in WEB_ORIGINS ─▶ 204 + Allow-Methods GET, PUT, DELETE, OPTIONS,
                               Allow-Headers Authorization, Content-Type, x-theodore-chunks
answers (and errors) on those routes ─▶ Allow-Origin <origin>, Vary: Origin
```

No credentials (no cookies): the bearer token is the credential. Other
routes never carry CORS headers.

A browser can't put `Authorization` on a WebSocket, so `GET /v1/fleet/ws`
also takes the token as a subprotocol, only from an origin in
`WEB_ORIGINS`:

```
new WebSocket(url, ['bearer', 'bearer.<access JWT>'])
  ─▶ Origin in WEB_ORIGINS and a `bearer.<token>` offered? no ─▶ 401 fleet.unauthorized
  ─▶ verify the token as for a header ─▶ hub; the 101 picks `bearer`
     (offered only `bearer.<token>`: the 101 picks that entry, since a
      browser drops a socket whose 101 names a protocol it didn't offer)
```

Offer both: then the token never comes back in the response.

Rate limits (Cloudflare rate-limiting bindings, separate counters per
environment; over: `429 cloud.rate_limited`):

| Bucket | Key | Limit | Routes |
| --- | --- | --- | --- |
| `RL_PUBLIC` | client IP (`cf-connecting-ip`) | 30 / min | `POST /v1/auth/select-organization`, `GET /v1/fleet/ws`, `GET /v1/plans/catalog`, `/oauth/*` |
| `RL_USER` | user (`sub`, after the token checks out) | 120 / min | `GET /v1/orgs`, `POST /v1/orgs/personal`, `POST /v1/fleet/request`, `/v1/fleet/blobs/*`, `DELETE /v1/account`, `GET /v1/plan`, `POST /mcp`, `POST /v1/telemetry/logs` with a token |
| `RL_TELEMETRY` | client IP | 10 / min | `POST /v1/telemetry/logs` without a token |

Every hit is one `rate limited` log line (`bucket`), never the key. Blob
uploads have a daily quota on top ("Blobs" below).

## Auth

```
Authorization: Bearer <access JWT>
  ─▶ JWKS  <api>/sso/jwks/<client_id>  ─▶ RS256 signature
  ─▶ iss = <api> or <api>/user_management/client_…
  ─▶ exp (60 s leeway) ─▶ client_id, if present, is ours or the issuer's
  ─▶ sub = caller   (org_id, role, permissions read when present)
```

Same checks as the app (`crates/account-workos/src/jwt.rs`), but strict: an
unreachable JWKS fails the request (`503`) instead of being skipped.

## Org flows

```
first sign-in
  app ─▶ session (no org) ─▶ POST /v1/orgs/personal
      ─▶ org external_id personal:<user_id>, membership role admin
      ─▶ app: refresh_token grant + organization_id ─▶ token with org_id, role

user in 2+ orgs (second sign-in)
  app ─▶ WorkOS 403 organization_selection_required
         { pending_authentication_token, organizations }
      ─▶ user picks ─▶ POST /v1/auth/select-organization
      ─▶ cloud: organization-selection grant + client secret ─▶ session ─▶ app

switch org
  app ─▶ refresh_token grant + organization_id (public client, no cloud)
```

`/v1/orgs/personal` is idempotent and race-safe: two concurrent calls end
with one org and one membership. A deactivated membership is not undone
(`409 cloud.membership_inactive`).

## Account deletion

`DELETE /v1/account` (App Store guideline 5.1.1(v)): the phone and web app
(Settings → Delete account, `docs/mobile.md`) and the desktop app (Settings
→ Account → Delete account, `account_delete`, "App side" below) offer it.
Code: `src/account.ts`; the hub side is `Hub.purgeUser` / `purgeAll` and
`McpFleet.forget`; the blobs `purgeBlobs` (`src/fleet/blobs.ts`); PostHog
`src/posthog.ts`.

```
DELETE /v1/account + Bearer <access JWT> ─▶ verify (401) ─▶ RL_USER
  ─▶ WorkOS GET user ── 404 ─▶ 204          (already deleted: a retry after step 5)
  1 ─▶ OAUTH_KV: every MCP grant of the user revoked, its access and refresh tokens with it
  2 ─▶ WorkOS: memberships (any status) + the org with external_id personal:<user>
       ─▶ each other org: GET its memberships ─▶ anyone else (any status)?
            yes, shared ─▶ OrgHub purge {scope: user} ─▶ the user's rows only
                           R2 blobs/<org>/… the user uploaded (+ their owner marks)
            no,  sole   ─▶ goes as the personal org does (3)
  3 ─▶ personal and sole orgs: OrgHub purge {scope: org} ─▶ every row
       ─▶ R2 every blob under blobs/<org>/ (+ owner marks)
       ─▶ WorkOS DELETE /organizations/<org>                  (404 = done)
  4 ─▶ PostHog: the person (distinct_id = user id) and its events, if the
       Worker has a key (docs/telemetry.md "Account deletion"); a failure is
       logged and skipped, never blocks
  5 ─▶ WorkOS DELETE /user_management/users/<user>          (404 = done)
       (memberships and sessions go with the user)
  ─▶ 204
any step fails ─▶ the usual error (500 cloud.internal, 502 cloud.workos, …);
  every step is idempotent and the user goes last, so a retry finishes it
```

Logs: a failed step is one `cloud.account_delete <step> <error kind>` line
(`user`, `mcp_grants`, `orgs`, `org_members`, `hubs`, `org_hubs`, `blobs`,
`delete_org`, `posthog`, `workos_user`), never an id, an email or a token;
the route's own request line carries `error.code`.

Purge in a hub, for the user:

```
gone_users ◀─ user, refused for 24 h (GONE_USER_MS): any socket, one-shot
  request or MCP call for it ─▶ 401 fleet.unauthorized; a still-valid access
  token can't bring rows back. The alarm drops the row after.
connections (sockets, the MCP device's) ─▶ error + close 4001 fleet.unauthorized (no redial)
rows ─▶ devices, spaces (+ events, mirrors, subs), asks, confirms, pending,
        push_tokens, delegations, conns, forgotten, drafts where user_id = user
        replies, subs, push_tokens, delegations   keyed by one of its devices
        mcp_devices, mcp_pins, mcp_inbox, mcp_requests, mcp_spaces
        (+ their mcp_lines, mcp_sub_spaces)       where user_id = user
```

Ownership: every row in a hub belongs to one user. Spaces, requests,
questions, confirms and delegations never cross users (a request to
another user's device is `fleet.not_yours`), so the user's spaces are the
ones with its `user_id`: hosted on and started from its own devices.
Another member's rows are never touched. `scope: org` (the personal org,
or one only the user was in, gone from WorkOS next) empties every table,
and closes every connection.

What isn't deleted here:

| What | Where it stays |
| --- | --- |
| Team orgs the user was in with anyone else (a pending invite counts) | kept for the other members (only the user's rows, blobs and membership go) |
| Data on the user's own computers and phones (journals, spaces, keys, the session) | there; the app signs out after the `204` |
| WorkOS audit logs and events | WorkOS, per its retention |
| Expo push receipts, Cloudflare request logs, New Relic diagnostics; PostHog when the Worker has no key (or the call failed) | those services, per their retention; the cloud's own logs carry ids, kinds and codes only, never a token or an email, and user and org ids reach New Relic hashed (`docs/telemetry.md` "Cloud") |
| The user id in `gone_users` | 24 h, then dropped |
| OAuth clients Claude registered (DCR) | `OAUTH_KV`: a client record names no user; its grants for this user are gone |

Gaps: memberships are read as one page (100, as `GET /v1/orgs`); an org
past that keeps the user's rows until its hub prunes them (spaces after 30
days offline; devices aren't pruned).

Gaps, too: an org's memberships are read as one page (100): past that it
counts as shared, so it stays.

Tests (`test/account.test.ts`): the route against a fake WorkOS,
in-memory KV and R2, hubs as `Hub` over node:sqlite behind the same purge
handler (the personal org and a sole one emptied and deleted, the shared
one keeping the other member's rows and blobs, idempotent, PostHog called
before the user and never blocking), and the `OrgHub` shell's refusal
after a purge. `test/posthog.test.ts`: the PostHog calls.

## App side

The app (`crates/account-workos`, `usecases/account.rs`) calls the cloud
only with a cloud URL configured (plan §6.12 "Organizations"):
`THEODORE_CLOUD_URL` env, the `account.cloud_url` setting, the one
compiled in per channel (`build.yml` input `cloud-url`), else the
channel's own host (`theodore_runtime::default_cloud_url`:
`https://api.theodore.cloud` for a production build,
`https://api-staging.theodore.cloud` for staging; a nightly or dev build
has none). No URL: sign-in works as before, no organizations.

| App call | Goes to |
| --- | --- |
| sign-in (code, device), refresh, switch org (`refresh` + `organization_id`) | WorkOS directly |
| ensure the personal org (after sign-in, at start, while the session has no org) | cloud `POST /v1/orgs/personal` |
| list orgs (`account_organizations`, `account_accounts` for every account) | cloud `GET /v1/orgs` |
| delete the account (`account_delete`, Settings → Account → Delete account) | cloud `DELETE /v1/account` with the active account's token; ok ─▶ that account forgotten here as a sign-out forgets it (keychain entry, refresher, telemetry identity), no provider sign-out (its sessions are gone); the next account takes over, or the sign-in says "Your account was deleted". A failure changes nothing here. Projects, spaces and worktrees stay |
| plan and usage (`account_plan`, Settings → Account → Plan) | cloud `GET /v1/plan` with the active account's token; the cloud's `404 cloud.not_found` (an older cloud) ─▶ no plan, the block hidden |
| manage billing (`account_billing_portal`, org admins on a paid plan) | cloud `POST /v1/billing/portal` ─▶ `{ url }`, opened in the browser; only an `https` URL is taken |
| finish a sign-in that needs an org picked | cloud `POST /v1/auth/select-organization`, then the app validates the session itself: signature always checked (JWKS unreachable ─▶ `account.network`, never skipped), and the session's `organization_id` and the token's `org_id` must both be the org picked (else `account.invalid_token`, nothing stored) |

| Cloud answer | App error |
| --- | --- |
| no connection, 5xx, 429, a 4xx without `{ error: { code } }` | `account.network` |
| `400 cloud.rejected` | `account.rejected` |
| `402`/`403 plan.limit_reached` (`limit`, `upgrade_url`) | `plan.limit_reached`, its message `"<limit>: <text> <upgrade_url>"`; the UI shows "<text> — Upgrade" |
| any other 4xx | `account.protocol` (`code: message`) |

**The never-sign-out rule.** No cloud error and no org-scoped refresh ever
signs the user out or clears the session: the org step warns and retries at
the next start; a failed switch returns its error with the session
untouched. Only the background refresher, which never asks for an org,
ends a session. The access token and the pending token never land in an
error or a log.

### Several accounts

Several WorkOS accounts can be signed in at once; one is **active**. The
sidebar's bottom row names it (`Jean · Personal`) and opens the switcher;
Settings → Account lists the same accounts with the same actions.

```
keychain  theodore.account.<user id>   one entry per account: the session as before
store kv  account.accounts             {active, accounts: [{user (display), organization_id, ended}]}
                                        no token in it; which keychain entries exist
upgrade   theodore.account (one session) ─▶ moved to its own entry, the index written:
          the existing session is the first account, silently

sign-in (any method, "Add another account" too)
          ─▶ a new account, or that user's replaced ─▶ active ─▶ account_status
account_switch{user_id, organization_id?}
          ─▶ active = user ─▶ [refresh(Some(org)) of that session] ─▶ account_status
             a refused org switch: the account is switched, its session untouched
account_sign_out_of{user_id} (account_sign_out: the active one)
          ─▶ its entry gone, its session ended at WorkOS (best effort)
          ─▶ the next account with a session (sign-in order) is active; none: the gate closes
refresh   one refresher per account, each session under its own lock (plan "Races")
          rejected ─▶ that account keeps its row without a session: "Sign in again"
                      (signing in as that user replaces the row); was it active, the
                      next one takes over, or the gate closes with "Your session ended"
account_accounts ─▶ every account's organizations listed again (each with its own
          token, side by side) ─▶ AccountStatus.accounts[].organizations
```

What follows the active account: the gate (signed in iff it has a
session), `account_access_token`, the fleet link (that account's
organization as this device, with the device id kept per organization;
another user in the same organization is a new link, never a `reauth`),
account-scoped views, and telemetry's identity (docs/telemetry.md: the
active account's `user_…` when consent allows; a switch leaves the old
account, so it starts a new anonymous id like a sign-out does).

Spaces keep running whoever is active: a space records the account that
made it (`Space::account`), and the popover says "N running" on another
account's row. Not per account: the fleet connection. This device is
connected to one hub, the active account's organization; spaces hosted
here for another organization keep running, but their events reach their
origin only once that organization's link is up again (the journal replays
from the hub's `resume`, as after any reconnect), and requests to this
device from that organization wait as for an offline device. One link per
signed-in account is the obvious next step; the core's link state is
single today.

## Verified against staging WorkOS

| Fact | Result |
| --- | --- |
| `refresh_token` grant with `organization_id`, public client, no secret | works: the app switches org itself |
| organization-selection grant without `client_secret` | `400 invalid_client "Invalid client secret."`: goes through the cloud |
| second sign-in of a user in 2+ orgs | `403 organization_selection_required` with `pending_authentication_token` and `organizations` |
| the pending token | single use |
| org-scoped access token | carries `org_id`, `role`, `permissions` |
| refresh into an org the user isn't in | `400 organization_membership_not_found`; the same refresh token still works afterwards (not burned), so a failed switch keeps the session |
| a plain refresh after an org-scoped one | keeps the org |
| membership objects | carry `organization_name` (the list needs no extra call per org) |

## Error codes

Stable `area.kind` codes, same form as the app's `error.code`
(`docs/telemetry.md`).

| Code | HTTP | When |
| --- | --- | --- |
| `cloud.unauthorized` | 401 | no or malformed bearer, bad signature, expired, wrong issuer or client, no subject |
| `cloud.jwks_unavailable` | 503 | the WorkOS signing keys couldn't be fetched |
| `cloud.rejected` | 400 | WorkOS refused with its own 4xx code (used pending token, org the user isn't in); the message carries it |
| `cloud.workos` | 502 | WorkOS failed otherwise (5xx, no code) |
| `cloud.bad_request` | 400 | body isn't a JSON object, or a required field is missing or too long |
| `cloud.too_large` | 413 | body over 64 KiB |
| `cloud.not_found` | 404 | no such route |
| `cloud.method` | 405 | method not allowed on that route |
| `cloud.membership_inactive` | 409 | the caller's personal-org membership is inactive or pending |
| `cloud.config` | 500 | `WORKOS_API_KEY` or `WORKOS_CLIENT_ID` missing |
| `cloud.rate_limited` | 429 | over a rate limit (above) |
| `cloud.internal` | 500 | anything unexpected, or a hub's purge failed (account deletion); the log names the error kind (and the deletion step), never the request |
| `fleet.unauthorized` | 401 | a fleet route (`/v1/fleet/*`) without a valid bearer, or a deleted account |
| `fleet.no_org` | 403 | a fleet route with a token that has no `org_id` |
| `fleet.invalid` | 400 / 411 | a blob route: bad blob id, chunk index or `x-theodore-chunks`; a chunk count other than the blob's; a blob id another org owns; an empty chunk; `411` without `Content-Length` |
| `fleet.too_large` | 413 | a blob chunk over 4 MiB + 64 |
| `fleet.blob_not_found` | 404 | no such chunk for this org |
| `fleet.quota` | 429 | the user's blob uploads today passed 1 GiB or 2000 chunks |
| `plan.no_org` | 403 | `GET /v1/plan` with a token that has no `org_id` |
| `plan.limit_reached` | 402 (403 for `devices`) | over a plan limit (relay limits only with `PLANS_ENFORCE = "on"`; cloud-space `canStart` always); body adds `limit` and `upgrade_url` ("Plans" below, `docs/plans.md`) |
| `billing.unavailable` | 503 | a billing route while the Stripe env fields aren't all set ("Billing") |
| `billing.forbidden` | 403 | checkout or portal by a caller who isn't the org's admin, or a token without `org_id` |
| `billing.plan_not_allowed` | 400 | Pro for a team org, or Team for a personal org |
| `billing.already_subscribed` | 409 | checkout for the plan the org already has (the portal changes it) |
| `billing.no_customer` | 404 | portal for an org that never checked out |
| `billing.bad_signature` | 400 | webhook without a valid `Stripe-Signature` within 5 minutes |
| `billing.stripe` | 502 | Stripe unreachable or refused; its message, never a key |
| `billing.webhook_failed` | 500 | a webhook event couldn't be applied (not marked seen: Stripe retries) |

## Environments and secrets

| | Staging | Production |
| --- | --- | --- |
| Worker | `theodore-cloud-staging` | `theodore-cloud` |
| API host (the apps) | `https://api-staging.theodore.cloud` | `https://api.theodore.cloud` |
| MCP host (Claude) | `https://mcp-staging.theodore.cloud` | `https://mcp.theodore.cloud` |
| workers.dev URL | `https://theodore-cloud-staging.prd-instance.workers.dev` | `https://theodore-cloud.prd-instance.workers.dev` |
| Web app (`theodore-web[-staging]`, `docs/mobile.md`) | `https://app-staging.theodore.cloud` (workers.dev: `https://theodore-web-staging.prd-instance.workers.dev`) | `https://app.theodore.cloud` (workers.dev: `https://theodore-web.prd-instance.workers.dev`) |
| WorkOS client id (`wrangler.toml` var) | `client_01M5RM1W36AHHEGBE37QD3PS6K` | `client_01M5RMBK860S2JJZNWJDDSH0BM` |
| WorkOS API key | Worker secret `WORKOS_API_KEY`, from GitHub `WORKOS_API_KEY_STAGING` | Worker secret `WORKOS_API_KEY`, from GitHub `WORKOS_API_KEY_PRODUCTION` |
| Web app origins (`WEB_ORIGINS` var) | `https://app-staging.theodore.cloud,https://theodore-web-staging.prd-instance.workers.dev` | `https://app.theodore.cloud,https://theodore-web.prd-instance.workers.dev` |
| Expo access token (optional) | Worker secret `EXPO_ACCESS_TOKEN` | Worker secret `EXPO_ACCESS_TOKEN` |
| PostHog person deletion (optional, `docs/telemetry.md` "Account deletion") | Worker secret `POSTHOG_PERSONAL_API_KEY`, vars `POSTHOG_PROJECT_ID`, `POSTHOG_API_HOST` | same |
| Environment name (`THEODORE_ENV` var; `deployment.environment.name`) | `staging` | `production` |
| New Relic OTLP endpoint (`THEODORE_OTLP_ENDPOINT` var) | `https://otlp.nr-data.net` in `wrangler.toml` | same |
| Plan enforcement (`PLANS_ENFORCE` var, "Plans" below) | `off` | `off` |
| New Relic license key (`THEODORE_OTLP_HEADERS`, `api-key=<key>`) | Worker secret, from GitHub ("Accounts" below) | same |
| Blob bucket (`BLOBS` binding, R2) | `theodore-blobs-staging` | `theodore-blobs` |
| Stripe ("Billing" below), **not set yet** | Worker secrets `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`; vars `STRIPE_PRICE_PRO`, `STRIPE_PRICE_TEAM`, `STRIPE_PRICE_OVERAGE`, `STRIPE_METER_EVENT` (test mode) | the same names, live mode |
| Deployed by | push to `staging` | push to `main` |

### Accounts

Theodore runs in its own Cloudflare account, shared with nothing else. It
owns the workers.dev subdomain `prd-instance` (the old shared account was
renamed to `old-instance` to free it), so the `*.prd-instance.workers.dev`
URLs are this account's. Its id is only in the GitHub
secret `CLOUDFLARE_ACCOUNT_ID`, never in the repo.

| Lives there | Name |
| --- | --- |
| Zone | `theodore.cloud` |
| Workers (`cloud/`) | `theodore-cloud-staging`, `theodore-cloud` |
| Workers (`mobile/`, the web app) | `theodore-web-staging`, `theodore-web` |
| Pages (`site/`) | `theodore-site` |
| KV `OAUTH_KV` | one namespace per environment, ids in `cloud/wrangler.toml` |
| R2 | `theodore-blobs-staging`, `theodore-blobs` |
| Durable Objects | `OrgHub`, one per org, per Worker |

Worker secrets live in GitHub (Settings → Secrets and variables →
Actions → **Secrets**); the account only receives them. `cloud.yml` sets
them on the Worker after every deploy with one `wrangler secret bulk` per
environment (values on stdin, never printed), so a fresh or moved account
needs nothing set by hand:

| Worker secret | GitHub secret | |
| --- | --- | --- |
| `WORKOS_API_KEY` | `WORKOS_API_KEY_STAGING`, `WORKOS_API_KEY_PRODUCTION` | required: missing fails the job before the deploy |
| `MCP_KEY_WRAP` | `MCP_KEY_WRAP_STAGING`, `MCP_KEY_WRAP_PRODUCTION` (`openssl rand -base64 48`) | required ("MCP" below) |
| `POSTHOG_PERSONAL_API_KEY` | `POSTHOG_PERSONAL_API_KEY` | optional, account deletion |
| `EXPO_ACCESS_TOKEN` | `EXPO_ACCESS_TOKEN` | optional, enhanced push security |
| `THEODORE_OTLP_HEADERS` | `THEODORE_OTLP_HEADERS` | optional, New Relic |

An empty optional one is left out: the Worker keeps its current value, if
any. Changing `MCP_KEY_WRAP` makes every MCP device key unreadable, so keep
the GitHub value stable.

The account was moved from a shared one in 2026-11: KV, R2 and Durable
Objects started empty there (devices pair again, MCP devices are made
again). Installed builds up to 0.1.44 have
`https://theodore-cloud.prd-instance.workers.dev` baked in (the
`THEODORE_CLOUD_URL` repo variable at the time); with the subdomain moved
over they reach this account's Worker. Newer builds get
`https://api.theodore.cloud`, the variable's value now.

### Hosts on theodore.cloud

```
theodore.cloud, www.          ─▶ the landing site (Cloudflare Pages, not this repo)
api[-staging].theodore.cloud  ─▶ theodore-cloud[-staging]   the apps' cloud URL
mcp[-staging].theodore.cloud  ─▶ theodore-cloud[-staging]   claude mcp add … https://mcp.theodore.cloud/mcp
app[-staging].theodore.cloud  ─▶ theodore-web[-staging]     the web app
*.prd-instance.workers.dev  ─▶ the same Workers             fallback, no custom domain needed
```

- The hosts are **Workers custom domains**: `routes = [{ pattern, custom_domain = true }]`
  per environment in `cloud/wrangler.toml` and `mobile/wrangler.toml`.
  The deploy (`cloud.yml`, `mobile-web.yml`) creates the DNS record and
  the certificate for each; nothing is made by hand in the dashboard. For
  that the CI token (`CLOUDFLARE_API_TOKEN`) needs, besides Workers
  Scripts: Edit, **Zone: Read, DNS: Edit and Workers Routes: Edit** on the
  theodore.cloud zone. A deploy that fails on permissions is missing one
  of those.
- `api` and `mcp` are the same Worker: one name for the apps, one for
  Claude. Nothing in the Worker cares which host it was called on: the
  OAuth metadata, issuer, resource and the AuthKit redirect are built from
  the request's origin (`src/mcp/oauth.ts`, one provider per origin), so
  every host above works for MCP, the workers.dev one included.
- `workers_dev = true` stays in both configs, so the
  `*.prd-instance.workers.dev` URLs answer too. Builds and docs use the
  theodore.cloud hosts; older builds still call the workers.dev one
  ("Accounts" above).
- WorkOS: each environment has the new hosts' redirect URIs
  (`https://mcp[-staging].theodore.cloud/oauth/callback`,
  `https://app[-staging].theodore.cloud/callback`) next to the workers.dev ones,
  and the new web origin as an allowed CORS origin ("MCP" checklist,
  `docs/releasing.md` "WorkOS redirects to register").

- The API key is never in git: it is the GitHub secret
  `WORKOS_API_KEY_STAGING|PRODUCTION`, put on the Worker by every deploy
  ("Accounts" above).
- Client ids are public: plain vars in `cloud/wrangler.toml`.
- The key is also the client secret for the organization-selection grant.
- `EXPO_ACCESS_TOKEN` is needed only if the Expo project turns on
  "enhanced push security"; without it pushes go out unauthenticated, as
  Expo allows by default.
- New Relic (`docs/telemetry.md` "Cloud") lives in GitHub only, under the
  names `build.yml` already uses: the repository secret
  `THEODORE_OTLP_HEADERS` (`api-key=<ingest license key>`) and variable
  `THEODORE_OTLP_ENDPOINT`. `cloud.yml` carries them to each Worker on
  deploy (below); without the secret, the Workers send nothing: everything stays in Workers Logs and the relay
  answers `202` and drops, so local dev and a fresh environment work the
  same. EU accounts: `https://otlp.eu01.nr-data.net`.

### New Relic secret in the deploy workflow

`cloud.yml` passes `vars.THEODORE_OTLP_ENDPOINT` to the deploy (`--var`) and,
after it, puts `secrets.THEODORE_OTLP_HEADERS` on the Worker in the same
`wrangler secret bulk` as the other secrets (left out when empty: the
Worker keeps its value).

```text
vars.THEODORE_OTLP_ENDPOINT   ─▶ --var on deploy (unset: the wrangler.toml default)
secrets.THEODORE_OTLP_HEADERS ─▶ wrangler secret bulk, after the deploy (empty: left out)
```

## Local dev

```
cd cloud
pnpm install
echo 'WORKOS_API_KEY=sk_test_…' > .dev.vars    # gitignored; staging key
pnpm dev                                        # wrangler dev --env staging
pnpm typecheck && pnpm lint && pnpm format:check && pnpm test
```

Tests run against a fake WorkOS: no network, no secrets. `ci.yml` (`cloud`
job) and the `lefthook` pre-push run the same checks.

## Deploy

```
push staging ─ cloud/** ─▶ cloud.yml: checks ─▶ deploy:staging    ─▶ theodore-cloud-staging
push main    ─ cloud/** ─▶ cloud.yml: checks ─▶ deploy:production ─▶ theodore-cloud
```

`workflow_dispatch` deploys a chosen environment by hand; production only
from `main`. Deploys per environment queue, never cancel. A push that
doesn't touch `cloud/` deploys nothing. No version bump or release is
involved (`docs/releasing.md`). The first deploy after a `routes` change
also creates the custom domains ("Hosts on theodore.cloud" above).

## One-time setup (owner)

Needed before the first deploy works; done.

1. `pnpm -C cloud exec wrangler login`
2. The Worker secrets as GitHub secrets ("Accounts" above); the deploy
   puts them on the Workers.
3. GitHub → Settings → Secrets and variables → Actions → **Secrets**:
   `CLOUDFLARE_API_TOKEN` (Workers Scripts: Edit; Zone: Read, DNS: Edit
   and Workers Routes: Edit on theodore.cloud for the custom domains) and
   `CLOUDFLARE_ACCOUNT_ID`.
4. The theodore.cloud zone active on the same account; the hosts
   themselves come from the deploy (`routes` in the wrangler configs,
   "Hosts on theodore.cloud" above).
5. Optional: the GitHub secret `THEODORE_OTLP_HEADERS` (value
   `api-key=<ingest license key>`); the deploy puts it on each Worker.
   Without it nothing is sent to New Relic.
6. The blob buckets ("Blobs" below), one per environment, and the
   lifecycle rule that drops a chunk after a day. **A deploy fails until
   the environment's bucket exists** (`wrangler.toml` binds it), so this
   comes before the first `cloud.yml` run that includes the blob routes:

   ```
   cd cloud
   pnpm exec wrangler r2 bucket create theodore-blobs-staging
   pnpm exec wrangler r2 bucket lifecycle add theodore-blobs-staging expire-blobs blobs/ --expire-days 1 -y
   pnpm exec wrangler r2 bucket create theodore-blobs
   pnpm exec wrangler r2 bucket lifecycle add theodore-blobs expire-blobs blobs/ --expire-days 1 -y
   pnpm exec wrangler r2 bucket lifecycle list theodore-blobs          # check
   ```

   **Before `PLANS_ENFORCE` is turned on** (one time, by the owner; not
   done yet): the paid plans' 30-day rule on prefix `blobs-30d/` ("Plan
   limits" below). Without it, paid blobs would never expire:

   ```
   pnpm exec wrangler r2 bucket lifecycle add theodore-blobs-staging expire-blobs-30d blobs-30d/ --expire-days 30 -y
   pnpm exec wrangler r2 bucket lifecycle add theodore-blobs expire-blobs-30d blobs-30d/ --expire-days 30 -y
   ```

   The `CLOUDFLARE_API_TOKEN` in CI needs no R2 permission: the deploy only
   binds a bucket that exists. Local `wrangler dev` simulates
   `theodore-blobs-local`; nothing to create.

## Billing

Stripe sells Pro and Team on the web (`cloud/src/billing`, no SDK: a small
`fetch` client behind `StripeApi`, `FakeStripe` in tests). The billing
subject is the org (`org_id`); plans and numbers live in
`cloud/src/plans/contract.ts`. The iOS app never buys (App Store 3.1.1).

```text
web /pricing ─▶ POST /v1/billing/checkout {plan, seats?}   (org admin)
                  customer (metadata.org_id) ─▶ Checkout session ─▶ { url }
Stripe ─▶ POST /v1/billing/webhook  (Stripe-Signature, 5 min tolerance)
            event id seen? ─▶ 200, nothing
            org = metadata.org_id ─▶ Plans DO: subscription row (newer event wins)
web ─▶ POST /v1/billing/portal ─▶ { url }  (seats, card, cancel, invoices)
cron / Plans alarm ─▶ reportOverage(org) ─▶ meter event (minutes, identifier org:upTo)
```

| Event | Does |
| --- | --- |
| `checkout.session.completed` | fetches the subscription, records it |
| `customer.subscription.created`, `.updated` | records plan (price id), seats (quantity), status, period |
| `customer.subscription.deleted` | Free, `canceled` (an old subscription never undoes a newer one) |
| `invoice.paid`, `invoice.payment_failed` | fetches the subscription, records its status |

- Pro: personal orgs only. Team: team orgs only, one seat per member;
  `syncSeats(org, n)` sets the quantity (prorated), not wired to membership
  changes yet.
- Overage is metered in minutes (meter aggregation "sum"); the overage price
  is per hour, so it divides by 60.
- An event is applied first, then marked seen; a failed apply answers
  5xx unmarked and Stripe redelivers it. Re-applying is harmless (the
  newer event wins, an equal one changes nothing).
- Without every Stripe env field each billing route answers
  `503 billing.unavailable`.

### Billing: one-time setup (owner)

Not done yet. Test mode first (staging), then live mode (production):

1. Stripe → Products: **Pro** (monthly, per org) and **Team** (monthly,
   per seat, quantity = seats). Their price ids ─▶ `STRIPE_PRICE_PRO`,
   `STRIPE_PRICE_TEAM`. Amounts from `PLANS` in `cloud/src/plans/contract.ts`.
2. Billing → Meters: a meter, aggregation **sum**, event payload keys
   `stripe_customer_id` and `value`; its event name ─▶ `STRIPE_METER_EVENT`.
3. A metered price on that meter, per hour (`transform_quantity` divide by
   60, round up) ─▶ `STRIPE_PRICE_OVERAGE`.
4. Webhook endpoint `https://api.theodore.cloud/v1/billing/webhook`
   (staging: `https://api-staging.theodore.cloud/v1/billing/webhook`),
   events: `checkout.session.completed`, `customer.subscription.created`,
   `customer.subscription.updated`, `customer.subscription.deleted`,
   `invoice.paid`, `invoice.payment_failed`. Its signing secret ─▶
   `STRIPE_WEBHOOK_SECRET`.
5. Customer portal: allow plan quantity changes (seats), cancel, payment
   method, invoices; return URL `https://theodore.cloud/pricing`.
6. The secret key and the webhook secret as GitHub secrets, put on the
   Workers by the deploy like the others; the price ids and the meter name
   as `wrangler.toml` vars per environment.

## Fleet

The relay between one org's devices (`docs/fleet.md`): the Durable Object
`OrgHub`, one per `org_id`, in this Worker. Code: `cloud/src/fleet/`
(`hub.ts` the logic, `org-hub.ts` the DO shell, `wire.ts` frame checks,
`store.ts` the tables). Wire types come from `src/gen/fleet.ts`, generated
from `crates/fleet-protocol`.

```
device ─GET /v1/fleet/ws, Upgrade: websocket, Bearer JWT─▶ Worker
  ─▶ verify JWT ─▶ no org_id: 403 fleet.no_org   bad token: 401 fleet.unauthorized
                  JWKS unreachable: 503 cloud.jwks_unavailable (the device redials)
  ─▶ OrgHub(idFromName(org_id)) + x-theodore-fleet-caller {userId, orgId, sessionId, expMs}
     (incoming header replaced, Authorization dropped)
  ─▶ acceptWebSocket(tag u:<user>) ─▶ challenge ─▶ hello ─▶ welcome ...
```

Protocols 3 to 14 (`fleet.version`, close 4003, for anything else). The
hello's protocol is kept per connection:

| | Protocol 3 | Protocol 4 | Protocol 5 | Protocol 6 | Protocol 7 |
| --- | --- | --- | --- | --- | --- |
| `devices` list | computers only (`desktop`, `daemon`): it can't read `mobile` / `web` | no `mcp` device | every device | same as 5 | same as 5 |
| its own kind | `desktop` / `daemon` (else `fleet.bad_message`) | also `mobile`, `web` | same as 4 | same as 4 | same as 4 |
| `register_push`, `delegate` | unknown (`fleet.bad_message`) | accepted | accepted | accepted | accepted |
| `delegations` | never sent | after welcome and on change | same | same | same |
| `mirror` space events | never sent, live or history | sent | sent | sent | sent (`sub_space` too) |
| `confirm`, `confirm_resolved` (from a host) | unknown (`fleet.bad_message`) | same | same | accepted | accepted (`merge` too) |
| `confirm`, `confirm_dismissed` (to a delegate) | never sent | never sent | never sent | sent | sent |
| `DeviceInfo.mcp_auto` | dropped | dropped | dropped | kept and listed | kept and listed |
| ops on any space (`list_spaces` … `merge_child`), as a target | refused | refused | refused | refused | routed |

Later protocols add ops the cloud routes only to a target that reads them
(else `refused{fleet.upgrade_required}`): 8 the blob transfer
(attachments, `read_file`), 9 `archive_space` / `unarchive_space`, 10
`queued_message` (Send now / Remove on a queued message, docs/fleet.md
"Sends queue"). Frames only a device on a later protocol gets: 11
`device_adopted` (hosts), 12 `my_spaces` after the welcome and on
`list_my_spaces` (docs/fleet.md "The list comes from the cloud"); below 12
`list_my_spaces` is `fleet.bad_message`. 13 (docs/fleet.md "Hub reset"):
a host's hello cursors name each space's `origin_device`, and the hub
makes the rows it lacks again (`reannounce`); `rehome{previous, device}`
from a host moves its rows off an id the hub doesn't know (below 13:
`fleet.bad_message`); every `error` carries `space` (the space a refused
`subscribe`, `space_event` or `ask` named, else `null`). 14: composer
drafts, `draft_put` / `drafts_sync` and `drafts` ("Drafts" below); below
14 the frames are `fleet.bad_message` and `drafts` is never sent.

Kind `mcp` is the cloud's own device ("MCP" below): only its in-process
connection says it, and says nothing else; a socket's hello or `announce`
with `mcp` is `fleet.bad_message`. Refused with
`refused{fleet.upgrade_required}` (static words):

| Request | Target |
| --- | --- |
| from a device whose kind the target can't list | a phone's or the web's to 3, the MCP device's to 3 or 4 |
| `confirm` / `set_mcp_auto` | below 6 |
| an op on any space (`protocolFor`) | below 7 |

The op checks run when the request comes in (target online) and again
when an offline target comes back: its unclaimed requests it can't take
are refused then, the rest delivered.

`DeviceInfo.os` is `macos`, `linux`, `windows`, `ios` or `android` (a
browser: the OS it runs on). A protocol-3 device gets `linux` for any but
`macos` / `linux`; a device reads an OS it doesn't know as `other`.

- **Hibernation API**: an idle socket bills nothing. Per-socket state is its
  attachment (user, org, token expiry, device, generation, presence); the
  rest is SQLite, so a woken hub rebuilds nothing.
- **One alarm** for every deadline (hello due, token expiry + 60 s, 10 s
  grace, 2 min pending, 20 s escalation, a delegation's or a confirm's
  expiry, a deleted user's day; old drafts ride on it, at most hourly,
  never a deadline of their own), set only when it moves earlier and never
  sooner than 2 s from now. Each step of the alarm runs on its own and
  clears its row (deleted or marked) before the work it brings, so one
  failure is logged and skipped, not left due. Were a row still due after
  an alarm, the hub would wake again at once, in a loop: it logs
  `fleet alarm stuck` (the tables) and tries again in 30 s instead.
- **Heartbeat**: the device pings (WebSocket ping frames); the runtime
  answers without waking the hub. The hub doesn't ping.
- Messages run one at a time, in arrival order. Everything is scoped to the
  sender's user: another user's devices, spaces and requests read as
  `fleet.not_yours` / `not_pending`, never as "exists".

Signatures (each over `"theodore-fleet-<kind>-v3\0" ‖ bytes`, so one kind
never verifies as another):

| Signed | By | The cloud |
| --- | --- | --- |
| hello: `hello` tag ‖ the 32 nonce bytes | the connecting device | verifies; one challenge per socket, its nonce spent on the first hello |
| request: `request` tag ‖ body | origin | doesn't verify (the target does); checks `device_id` = body origin = sender, and `target_key` = the target's pinned key (else `refused{fleet.not_yours}`); forwards unchanged |
| reply: `reply` tag ‖ `ReplyBody` | target | verifies against the sender's pinned key; `device_id` = `target_device` = sender = the pending request's target, `origin_device` = its origin; forwards unchanged |
| space event: `event` tag ‖ `SpaceEventBody` | host | verifies against the sender's pinned key; `device_id` = `host_device` = sender = the space's host; stores and forwards unchanged |
| ask: `ask` tag ‖ `RemoteAsk` | host | same as an event |
| delegation: `delegate` tag ‖ `Delegation` | origin | verifies against the sender's pinned key; `device_id` = `origin_device` = sender (below) |
| confirm: `confirm` tag ‖ `RemoteConfirm` | host | verifies against the sender's pinned key; `device_id` = `host_device` = sender, a computer (below) |
| draft: `draft` tag ‖ `DraftBody` | writer | verifies against the sender's pinned key; `device_id` = body `device_id` = sender; stores and forwards unchanged, never opens `sealed` (below) |

A failed event, ask or reply check is `error{fleet.bad_signature}`, nothing
stored or forwarded (a refused reply leaves its request pending).
A gap the cloud can't fill is its own unsigned `space_gap{space, from, to}`:
informational, never content.

Mirrored rows (`docs/fleet.md` "One space UI: mirrored rows"): a space
event whose `event.kind` is `mirror`, `{model, id, data}`.

```
mirror ─▶ model space | chat_message | sub_space | turn_step, id 1–256 chars?
          no ─▶ error fleet.invalid
  space, chat_message, sub_space ─▶ mirrors (space, model, id): the newer seq
                         replaces the older; data = null (a tombstone) is kept too
  turn_step           ─▶ relayed live only, never stored (last_seq moves)
  ─▶ subscribers on protocol 4; protocol 3 gets neither live nor history
subscribe{since} ─▶ ring events + kept mirrors with seq > since, in seq order
```

- Mirrors live apart from the ring: they never push an event out of the
  500, but count toward the byte budgets (below).
- **Gaps are real loss only.** A space keeps `lost_to`: the ring's oldest
  dropped (by count, bytes or a finished space's budget) and a protocol-3
  host's seq jump raise it. A hole in history at or below it is a
  `space_gap`; above it (a replaced mirror, a relayed `turn_step`, a
  protocol-4 host's compacted journal) it isn't. A protocol-4 host's seq
  jump is never a live gap.

Same-user devices aren't trusted by each other just for being the same user
(trust is pinned per device), so the cloud keeps a space to its host and
its **followers**: the origin, and the devices the origin delegated to
(below; with no delegation, just the origin):

| What | Who |
| --- | --- |
| `subscribe{space}` (history and live events) | the space's host and followers only; anyone else `fleet.not_yours` |
| a question, while you're at the host | the host only (its own card) |
| a question, otherwise | the follower you're at (`active`), else every follower online (`origin`); a device that isn't one doesn't pull it |
| after 20 s unanswered (or nowhere to show) | escalated to every follower not already showing it, and on their reconnect; never to every device |
| moving between host and followers | follows you (`moved`); presence elsewhere changes nothing |
| a request whose target is a `mobile` / `web` device | `refused{fleet.invalid}`: phones and browsers run no spaces |
| `answer` request | routed like any request; the question is dismissed elsewhere (`answered_elsewhere`) only after the host's signed `reply` with `ok` for it, a refusal leaves it open |
| a request whose target is its origin | `refused{fleet.invalid}` |
| a `start_space` whose space id is known, or has a start pending | `refused{fleet.invalid}`; the space that exists is untouched |
| a start the host refused | forgets the space only if this request made its row (at its claim): same host, origin and `req_id` |
| an op on any space of the target (protocol 7), from any origin, the MCP device too | routed on no cloud space (`pending.space` ''), never a `spaces` row: the target resolves its own id (or an `rs_` one it hosts for that origin) and decides; fields bounded only (ids ≤ 64, question / message ≤ 20 000 characters, `messages` ≤ 50, answers ≤ 20 × 50 × 4 000) |

`remove_device{device_id}` forgets one of the caller's other devices, only
while that device is offline:

```
same user? no ─▶ fleet.not_yours      the caller itself? ─▶ fleet.invalid
connected now? ─▶ fleet.invalid (nothing changes)
─▶ delete its row, the spaces it hosts (events, subs; their questions dismissed `resolved`)
─▶ requests waiting for it ─▶ origin: refused{fleet.offline};  replies held for it dropped
─▶ its push token and every delegation naming it dropped (the other side told)
─▶ its confirms dismissed where they showed, dropped
─▶ devices pushed to the rest
```

### Delegations

An origin lets another of its user's devices (a phone) follow the spaces it
started (`docs/mobile.md` "Following a computer's spaces"):

```
origin ─ delegate{envelope: Delegation{origin_device, delegate_device, issued_at_ms, expires_at_ms, revoke}}
  device_id = origin_device = sender?          no ─▶ error fleet.not_yours
  delegate is the sender itself?                   ─▶ error fleet.invalid
  delegate a device of the same user?          no ─▶ error fleet.not_yours
  issued_at_ms within 5 min of now?            no ─▶ error fleet.stale_request
  a grant whose expires_at_ms ≠ 0 is past?         ─▶ error fleet.invalid
  older than the one kept for this pair?           ─▶ error fleet.stale_request
  signed (`delegate` tag) by the sender's pinned key? no ─▶ error fleet.bad_signature
─▶ stored as signed, per (origin, delegate): the latest replaces the earlier
─▶ delegations{list} ─▶ origin and delegate (protocol 4, online)
revoke ─▶ kept as a tombstone 5 min (an older grant can't come back),
          the delegate's subscriptions to the origin's spaces end,
          its open question cards are dismissed (`resolved`)
```

- `delegations{list}`: the live delegations naming the device (origin or
  delegate), each as the origin signed it. After every welcome (protocol
  4) and on any change: grant, revoke, expiry, a removed device.
- Live: not revoked, `expires_at_ms` 0 or in the future. The alarm drops
  expired ones (both devices told) and tombstones past the 5 min window.
- A delegate gains nothing on hosts: its requests (answers, too) still
  need the host's own trust in its key.

### Confirms

An Edit or Run from Claude via the cloud (the MCP device) waits on its host
for a person's yes (`docs/fleet.md` "Requests from Claude via the cloud"),
unless the user turned on auto mode there. The host shows it on its own
screen and, through the cloud, on the devices it delegates to (a phone, the
web app, another computer):

```
host ─ confirm{envelope: RemoteConfirm{confirm_id, host_device, mcp_device,
                 action, mode, project_name, space_name, text, expires_at_ms}}
  every field bounded (text ≤ 500 chars, names ≤ 200)?  no ─▶ error fleet.bad_message
  device_id = host_device = sender?                 no ─▶ error fleet.not_yours
  the sender a computer?                            no ─▶ error fleet.invalid
  confirm_id open: the same host's ─▶ ignored;  another's ─▶ error fleet.not_yours
  expires_at_ms past?                                  ─▶ error fleet.invalid
  20 open for the user?                                ─▶ error fleet.busy
  signed (`confirm` tag) by the sender's pinned key? no ─▶ error fleet.bad_signature
─▶ kept until expires_at_ms (at most 5 min)
─▶ confirm{envelope} ─▶ the host's live delegates online on protocol 6
   (never an `mcp` one); again after their welcome, and to a new delegate
─▶ push to those away from a screen, once each
delegate ─ request{op: confirm{confirm_id, allow}} ─▶ host (any request route)
host ─ confirm_resolved{confirm_id}  (answered anywhere, or timed out)
  not its host? ─▶ error fleet.not_yours      unknown id ─▶ nothing
─▶ confirm_dismissed{confirm_id} ─▶ where it showed and the host's delegates;
   dropped
expiry │ delegation revoked or expired (that delegate) │ host removed
─▶ confirm_dismissed the same way
```

- A protocol-5 connection never gets `confirm` / `confirm_dismissed`: it
  can't read them.
- `confirm` and `set_mcp_auto{mcp_device, auto, until_ms}` (a host's auto
  mode for an `mcp` device it pins) are requests on no space (`space` ''):
  routed and claimed like any other, pending 2 min, nothing about spaces
  checked. From the MCP device itself: `refused{fleet.not_yours}` (the host
  refuses it too). To a target online below 6:
  `refused{fleet.upgrade_required}`.
- A host lists its auto modes in `DeviceInfo.mcp_auto` (≤ 8,
  `{device_id, auto: off | edit | full, until_ms}`), relayed in `devices`
  so another device can show and change them.

### Push notifications

The phone registers its Expo token over the socket; the hub sends through
the Expo Push API (`POST https://exp.host/--/api/v2/push/send`), never
APNs or FCM directly.

```
register_push{provider: expo, token}   (a `mobile` device only, else error fleet.invalid)
  token "" ─▶ removed     ExponentPushToken[…] / ExpoPushToken[…], ≤ 200 chars ─▶ stored
  (the same token on another device row is dropped: one phone, one row)

question from a host ─▶ followers ─▶ each with a token and not looking at it
  (offline, or connected but not focused / locked) ─▶ one push per question
  while you're at the host: none now; at the 20 s escalation, then
confirm from a host ─▶ its delegates the same way (not one online on an
  older protocol), one push per confirm
space status running/waiting ─▶ idle | failed | stopped (from the host's
  signed events) ─▶ one push to each such follower
send ─▶ ctx.waitUntil (routing never waits) ─▶ tickets:
  DeviceNotRegistered ─▶ token dropped;  any other error ─▶ kept, nothing retried
```

What a push carries (the app's contract, `mobile/src/push/README.md`;
`askPresentation` is ported in `src/fleet/push.ts` and a test checks both
give the same output):

| Field | Question | Finished | Confirm |
| --- | --- | --- | --- |
| `title` | `<host> · <space>` | same | `Claude via cloud · <host>` |
| `body` | the question, and `\n1) A  2) B` for 2–3 options, ≤ 180 chars | `<space> finished` / `failed` / `stopped` | `wants to <what>: <text>`, ≤ 180 chars; `<what>`: `start an Edit space in <project>`, `send to <space> in Run`, `approve the plan in <space> (Edit)` |
| `categoryId` | `ask_opt2`, `ask_opt3`, else `ask_text`; none for several questions or multi-select | none | `confirm` (Allow / Deny: a signed `confirm` request to `host_device`) |
| `channelId` / `priority` | `default` / `high` | `default` / — | `default` / `high` |
| `data` | `{kind: ask, ask_id, space, host_device, options}` (≤ 4; `[]` for several questions or multi-select) | `{kind: finished, ask_id: "", space, host_device, options: [], status}` | `{kind: confirm, confirm_id, host_device, space: "", ask_id: "", options: []}` |

`<host>` is the host's own name (its hello), `<space>` the name in its
host-signed `started` event (else the space id); the question and options
come from the host-signed ask the cloud verified.

### Blobs: file transfer between devices

A file from one device to another goes through R2, not through the hub's
frames (256 KiB) nor its SQLite. The devices do the cryptography
(`docs/fleet.md`): the file is cut into chunks of ≤ 4 MiB plaintext, each
AEAD-sealed (+ 16 bytes tag) under a key the cloud never has, uploaded under
a random blob id (32 lowercase hex), fetched once by the recipient, then
deleted. The Worker moves ciphertext. Code: `src/fleet/blobs.ts`.

```
sender    ─PUT /v1/fleet/blobs/<blob>/<i>  x-theodore-chunks: N  Bearer JWT─▶ Worker
  ─▶ verify (401 fleet.unauthorized, 403 fleet.no_org) ─▶ RL_USER (429 cloud.rate_limited)
  ─▶ N in 1..=64, i < N, blob id 32 hex?                 no ─▶ 400 fleet.invalid
  ─▶ Content-Length?  none ─▶ 411 fleet.invalid    over 4 MiB + 64 ─▶ 413 fleet.too_large
  ─▶ blobs/_owner/<blob>  another org's, or another N ─▶ 400 fleet.invalid
  ─▶ OrgHub(org) POST /v1/fleet/blob-quota {bytes, blob, index, chunks}
       over the plan's file size ─▶ 402 plan.limit_reached ("Plan limits")
       over today's quota        ─▶ 429 fleet.quota
       ─▶ 200 {retention_days}
  ─▶ owner mark none ─▶ written {org_id, chunks, prefix}: prefix chosen once,
       blobs/ (24 h) or, retention_days ≥ 30, blobs-30d/
  ─▶ R2 put <prefix><org>/<blob>/<i> ◀─ request.body streamed (never buffered here)
     custom metadata {uploader, org_id, chunks, uploaded_at}
  ─▶ 204           a retry of the same <i> overwrites ─▶ 204
recipient ─GET …/<blob>/<i>─▶ R2 get blobs/<org>/<blob>/<i>, else blobs-30d/… ─▶ 200
             application/octet-stream, Content-Length, streamed │ neither ─▶ 404 fleet.blob_not_found
          ─DELETE …/<blob>─▶ list both prefixes' <org>/<blob>/ ─▶ delete them and the owner mark ─▶ 204
             (nothing there, or another org's blob ─▶ 204, nothing deleted)
R2 lifecycle rules: blobs/ 1 day, blobs-30d/ 30 days ─▶ whatever was never fetched or deleted
```

| | Value | Over it |
| --- | --- | --- |
| one chunk | 4 MiB + 64 bytes (`Content-Length`, required) | `413 fleet.too_large`; no length `411 fleet.invalid` |
| chunks per blob (`x-theodore-chunks`) | 1 to 64, the same on every PUT of the blob | `400 fleet.invalid` |
| per user per UTC day, per org | 1 GiB uploaded, 2000 chunks | `429 fleet.quota`; the chunk isn't stored |
| one file (plaintext) | the plan's `fileMaxBytes` (Free 25 MiB, Pro/Team 500 MiB), with `PLANS_ENFORCE` on | `402 plan.limit_reached`; the chunk isn't stored nor counted |
| a blob in R2 | 24 h (`BLOB_TTL_HOURS`, `blobs/`); paid plans with `PLANS_ENFORCE` on: 30 days (`blobs-30d/`) | gone; the recipient deletes it sooner |

- **Who may read.** Any member of the org: the chunk's key carries the
  caller's `org_id`, so another org's GET is a `404`, its DELETE a no-op.
  Within the org, the ciphertext is worthless without the key the devices
  exchanged; the blob id is random and never listed.
- **Logs** (`docs/telemetry.md` "Cloud"): the request line as for every
  route (`/v1/fleet/blobs/*`, status, `error.code`), plus `blob put`
  (index, chunks, bytes, first), `blob get`, `blob missing`, `blob delete`
  (objects) and `quota hit` (`op: blob_put`, bytes), each with the caller's
  user and org ids hashed before they leave the Worker; never a blob id.
- **Owner mark.** `blobs/_owner/<blob>` (org ids never start with `_`)
  pins a blob id to the first org and chunk count that used it, so a
  second org can't add chunks under the same id and a sender can't change
  `N` midway, and records the retention prefix the first chunk chose, so
  every chunk of a blob lives under one prefix whatever the plan does
  meanwhile (no `prefix`: a blob from before plans, `blobs/`). `DELETE`
  removes it with the chunks; the 24 h rule covers it too, so a GET of a
  30-day blob doesn't need it: it looks under `blobs/`, then `blobs-30d/`.
- **Quota.** Cloudflare's rate-limiting bindings count a minute at most,
  so the day's bytes and chunks live in the org's `OrgHub`: table
  `blob_quota (user_id, day, bytes, chunks)`, one row per user and UTC day,
  yesterday's rows dropped on the next upload. One DO call per chunk; the
  counter is taken before the R2 write, so a failed write still counts
  (cheap over exact). A user in two orgs has a quota in each. A purge
  (account deletion) drops the user's rows; a deleted account's upload is
  `401 fleet.unauthorized` like its other calls.
- **Streaming.** The chunk never sits in the Worker's memory: `request.body`
  goes to `R2Bucket.put` as is (R2 takes its length from `Content-Length`,
  which is why a chunked body is refused), and a GET answers with the R2
  object's stream.
- **No index of blobs.** The cloud doesn't list a user's blobs or tell the
  recipient about one: the sender names the blob id, chunk count and key in
  a signed fleet message (`docs/fleet.md`).

Tests (`test/fleet-blobs.test.ts`, the plan's size and retention in
`test/fleet-plans.test.ts`): the routes against an in-memory R2
(`FakeR2`) and a `BlobQuota` over node:sqlite behind the DO's own handler;
the quota path through the real `OrgHub` shell.

### Drafts

Protocol 14 (`docs/fleet.md` "Drafts"): what is typed in a space's
composer, one sealed record per (user, space) the cloud can't read.

```
draft_put{envelope}
  ─▶ 60 burst, then 2/s per connection?   no ─▶ error{fleet.rate_limited}
  ─▶ envelope JSON ≤ 48 KiB?              no ─▶ error{fleet.too_large}
  ─▶ body: key [A-Za-z0-9_.:/-]{1,160}, updated_ms > 0, sealed shape
     (≤ 20 distinct keys, base64 lengths)  no ─▶ error{fleet.invalid}
     (a ciphertext over 24 KiB + 16: fleet.too_large)
  ─▶ envelope and body device_id = sender? no ─▶ error{fleet.invalid}
  ─▶ updated_ms ≤ now + 5 min?            no ─▶ error{fleet.invalid}
  ─▶ signed (`draft`) by the sender's key? no ─▶ error{fleet.bad_signature}
  ─▶ newer than the row by (updated_ms, device_id)?
       yes ─▶ upsert ─▶ drafts{[envelope]} to the user's other sockets on ≥ 14
       no  ─▶ drafts{[the row]} to the sender only
drafts_sync{since_ms} ─▶ the user's rows with updated_ms > since_ms, within
  30 days, newest first, ≤ 500 ─▶ drafts frames of ≤ 4; none: drafts{[]}
```

| | |
| --- | --- |
| Table | `drafts (user_id, space, updated_ms, device_id, envelope)`, key `(user_id, space)`, no other index |
| Writes | an accepted put is one upsert; a refused or older one writes nothing; a sync reads only |
| Dropped | 30 days after `updated_ms` and past 500 per user (oldest first): swept by the alarm at most once an hour, never on a put; an `rs_` key when its space turns `stopped` (archived) or its row goes (pruned, evicted, host removed); every row of a deleted account |
| Never | a `drafts` frame to another user's socket or one below 14; the ciphertext opened (the cloud has no key) |

### Plan limits

The relay enforces the org's plan (the catalog: `src/plans/contract.ts`,
`docs/plans.md`) where it enforced fixed limits before. Code:
`src/fleet/plan-gate.ts`, used by the hub and the blob quota call.

```
hello of a NEW device ─┐
history prune         ─┼─▶ PlanGate.get(org) ── memory, 60 s per org ──▶ planLimits(org)
blob chunk (in the DO)─┘        │ no source, or it failed (logged): null ─▶ today's limits
                                ▼
          over the plan?  PLANS_ENFORCE = "on" ─▶ refuse plan.limit_reached
                          anything else        ─▶ log `plan would refuse` {limit, plan}
                                                  (once an hour per org and limit), go on
```

- **Where the limits come from.** `planLimitsFor(env)` in
  `src/fleet/org-hub.ts`, marked `▶ PLAN LIMITS`: the one spot the Plans
  client plugs in. Until it does, every org is unknown: nothing changes.
- **Devices.** A new device registration past `min(plan.devices, 20)` of
  the user's devices (the cloud's `mcp` device never counted) is refused:
  `error{plan.limit_reached, "devices: at most 3 devices on Free
  https://theodore.cloud/pricing"}`, close 4003. A device already
  registered (by id, or by its key after losing its id) always connects.
- **History.** Finished spaces quiet longer than `historyDays` lose their
  events and `chat_message` mirrors; `lost_to` covers them, so the phone
  shows gaps. Never a due term of the alarm: a pruned space has nothing
  left to prune, so it can't keep the alarm due (`fleet alarm stuck`).
  The 30-day offline-host prune still forgets whole spaces.
- **File size.** Plaintext over `fileMaxBytes` is `402`, body
  `{ code, error: { code: 'plan.limit_reached', message, limit:
  'file_size', upgrade_url } }`. Two exact rules (`fileOver`): the
  declared chunk count (every chunk but the last holds 4 MiB, so N chunks
  are more than (N − 1) × 4 MiB) refuses a too-big file at its first PUT;
  the chunks' sealed bytes counted per blob (`blob_chunks`, − 16 bytes tag
  each) refuse the chunk that crosses it.
- **Retention.** With enforce on, a paid plan's new blob goes under
  `blobs-30d/` (its own 30-day lifecycle rule, a one-time owner step in
  "Setup"); Free, enforce off and every older blob stay on `blobs/` (24 h).
  The R2 prefix is the longest rule that doesn't outlive the plan's
  `fileRetentionDays`.
- **Fail open.** A Plans lookup that throws is logged (`plan lookup
  failed`) and counts as unknown for 60 s.

Tests: `test/fleet-plans.test.ts`.

### One-shot requests over HTTP

`POST /v1/fleet/request` is a socket `request` without a socket (a
notification's answer button):

```
Bearer JWT (org_id) ─▶ RL_USER ─▶ {device_id, envelope}
  ─▶ OrgHub: device_id one of the caller's devices? no ─▶ 409 refused{fleet.not_yours}
     envelope.device_id = device_id = body origin_device? no ─▶ 409 refused{fleet.not_yours}
     then every check of a socket `request` (target, key, depth, busy, …)
  ─▶ 202 {accepted: true, req_id}        (no waiting for the target)
  target's signed reply ─▶ the origin's socket; offline: held 2 min, sent after its welcome
```

The cloud doesn't verify the request's signature (the target does), same
as on the socket.

Online devices can't be removed, so one device (a compromised one, say)
can't knock the others out. Its key can connect again, as a new device
(new id, no spaces): the cloud pins keys, devices decide trust.

Storage (DO SQLite):

| Table | Holds |
| --- | --- |
| `devices` | device_id, user, pinned public key, info, generation, last seen |
| `spaces` | space, user, host, origin, parent, depth, last seq, status, last activity, its `started` envelope, stored event and mirror bytes, `lost_to` (holes at or below it are gaps), the start request (`req_id`) that made it |
| `events` | the host's signed envelope and its body's bytes, the newest 500 per space, within its byte budget |
| `mirrors` | (space, model, id) ─ the latest `space` / `chat_message` mirror (a tombstone too): seq, the host's signed envelope, its body's bytes |
| `pending` | a routed request until its reply: target, generation, claimed, envelope, `ask_id` of an answer, how long it may wait (`ttl_ms`: 2 min, 5 min from the MCP device) |
| `replies` | a signed reply or a `refused` held for an origin that's offline (2 min), as the frame to send |
| `asks` | an open question (the host's envelope): where it shows, via, escalated, which devices were pushed about it |
| `confirms` | an open confirm (the host's envelope): when it lapses, where it shows, which devices were pushed about it |
| `subs` | (device, space) live subscriptions, dropped with the connection |
| `conns` | per-connection deadline (hello, token expiry) |
| `push_tokens` | device ─ its Expo token, this minute's push count |
| `delegations` | (origin, delegate) ─ the latest signed delegation, issued/expiry, revoked (tombstone) |
| `gone_users` | a deleted account's user id, refused until `until_ms` (24 h) ("Account deletion") |
| `space_titles` | space ─ user, title, project: what a push calls the space (the host's hello cursor, its `space` mirror, its `started` project); dropped with the space and with a schema reset |
| `forgotten` | space ─ user, until (180 days): a space dropped on purpose (pruned, evicted at the cap, its start refused, its host removed), so a host's hello doesn't make it again (docs/fleet.md "Hub reset"); dropped with a schema reset |
| `drafts` | (user, space key) ─ a composer draft as its writer signed it (sealed; the cloud can't read it): `updated_ms`, writer, envelope ("Drafts"); not part of a schema reset |
| `blob_quota` | (user, UTC day) ─ bytes and chunks uploaded through `/v1/fleet/blobs` ("Blobs"); not part of a schema reset |
| `blob_chunks` | (blob, chunk) ─ uploader, sealed bytes, when: a blob's size counted chunk by chunk for the plan's file size ("Plan limits"); rows older than 2 days dropped on the next count; not part of a schema reset |
| `meta` | `schema` = 7; on any other value every table but `devices`, `conns`, `push_tokens`, `delegations` and `gone_users` is dropped (older rows carry older signatures); a new table (`confirms`) needs no bump. `mcp_schema` = 2 for the MCP device's own tables ("MCP" below) |

Limits:

| Limit | Value | Over it |
| --- | --- | --- |
| frame | 256 KiB (UTF-8 bytes) | `fleet.too_large`, close 1009 |
| rate per connection | 50 msgs/s, burst 500 | frame dropped, `fleet.rate_limited` (once a second) |
| devices per user | 20; with `PLANS_ENFORCE` on, a new one past the plan's (Free 3, Pro/Team 10; the `mcp` device not counted, registered ones never kicked) | `fleet.too_many_devices`, close 4003; over the plan: `plan.limit_reached`, close 4003 |
| open sockets per user (said hello or not) | 10 | `fleet.too_many_connections`, close 1008 (redial) |
| requests in flight per user | 100 | `refused{fleet.busy}` |
| spaces per user (pending starts count) | 200 | the oldest finished (stopped/failed) one is forgotten; none: `refused{fleet.too_many_spaces}` |
| open questions | 20 per space, 100 per user | `error{fleet.busy}` (the host's own card stays) |
| open confirms | 20 per user, 5 min each | `error{fleet.busy}` (the host's own prompt stays) |
| a space whose host is offline | 30 days | forgotten with its events and questions (checked on any hello and alarm) |
| a finished (idle/stopped/failed) space's history, with `PLANS_ENFORCE` on | the plan's `historyDays` since its last activity (Free 7, Pro/Team 90) | its events and message mirrors go (the phone sees gaps), the row and its `space` / `sub_space` mirrors stay (checked on any hello and alarm, 50 spaces at a time) |
| device info | 8 KiB | `fleet.too_large` |
| one space event | 64 KiB | `fleet.too_large` |
| stored event bytes per space (body length; ring and mirrors together) | 16 MiB, and 500 ring events (mirrors not counted) | the ring's oldest go; if the mirrors alone leave no room: `error{fleet.busy}`, not stored |
| stored event bytes per user (body length; a `started` body twice: ring and kept copy) | 128 MiB | the oldest events of finished (stopped/failed) spaces go, oldest space first, then their mirrors; none left: `error{fleet.busy}`, the event not stored (the host keeps it in its journal and resumes from `last_seq`) |
| a `mirror`'s `id` | 256 chars | `fleet.invalid` |
| a draft record (envelope JSON) | 48 KiB | `error{fleet.too_large}`, not stored |
| drafts per connection (`draft_put`, `drafts_sync`) | 2/s, burst 60 | `error{fleet.rate_limited}` |
| drafts per user | 500, 30 days | the oldest dropped by the alarm (hourly) |
| hello after connect | 10 s | `fleet.bad_message`, close 1008 |
| pushes per device | 30 / min | dropped (a question isn't marked pushed, so its escalation may try again) |
| push token | `ExponentPushToken[…]` / `ExpoPushToken[…]`, 200 chars | `fleet.bad_message` |
| a delegation's `issued_at_ms` | within 5 min of now | `error{fleet.stale_request}` |
| token | exp + 60 s without a `reauth` that verified | `fleet.unauthorized`, close 4001; if the last `reauth` couldn't be checked (JWKS unreachable): `fleet.unavailable`, close 1011 (redial) |

The burst is above the 200 first planned so a journal replay after a
reconnect isn't cut off.

Errors on the socket are `error{code, message}`. A request the cloud
itself turns down (offline, not yours, depth, busy, too many spaces,
invalid, expired) is `refused{req_id, code, message}` to its origin,
unsigned; a `reply` is only ever the target's signed one, forwarded. A
duplicate `req_id` or a body that isn't a request is an `error`, not a
`refused`: it isn't the pending request's answer. Closing ones also close
the socket with the code as the reason:

| Close | Codes | Device adapter |
| --- | --- | --- |
| 4001 | `fleet.unauthorized`, `fleet.no_org` (incl. expired token): only a token refused for what it is (signature, claims, user, org) | fatal, no redial |
| 4003 | `fleet.key_mismatch`, `fleet.version`, `fleet.too_many_devices`, `plan.limit_reached` | fatal, no redial |
| 4000 | a newer connection of the same device took over | — |
| 1008 / 1009 | `fleet.bad_signature`, `fleet.bad_message` before hello, `fleet.too_many_connections`, `fleet.too_large` | redial |
| 1011 | `fleet.unavailable`: the token couldn't be checked (JWKS unreachable) | redial with backoff |

A `reauth` the cloud can't check (JWKS down) gets no answer: the old
deadline stands and its close is the non-fatal 1011, so an outage of
WorkOS's key endpoint never ends a device's fleet for good. A `reauth`
refused for what the token is: `error{fleet.unauthorized}` (fatal on the
device).

HTTP on the upgrade: 401/403 fatal, 5xx redial, 426 `fleet.upgrade_required`
without `Upgrade: websocket`.

Logs name ids, kinds and codes only: never a token, a nonce, a device's
name or an envelope body (`docs/telemetry.md` "Cloud" lists the lines).

Tests (`test/fleet-*.test.ts`) drive `Hub` with node:sqlite, fake sockets
and a fake clock; the DO shell (`org-hub.ts`) itself runs only in Workers.

## MCP

Claude Code or a claude.ai connector adds Theodore as a remote MCP server
by URL; the tools drive the user's computers through the fleet, as the
phone does. What it means for the fleet and the tools: `docs/fleet.md`
"MCP over the cloud". Code: `src/mcp/`.

```
claude mcp add --transport http theodore https://mcp.theodore.cloud/mcp
```

(`https://mcp-staging.theodore.cloud/mcp` for staging. The workers.dev URL,
`https://theodore-cloud[-staging].prd-instance.workers.dev/mcp`, works
too: "Environments" above.)

```
client ─POST /mcp─▶ 401 WWW-Authenticate: Bearer resource_metadata=…
  ─▶ /.well-known/oauth-protected-resource/mcp ─▶ authorization server = this Worker
  ─▶ /.well-known/oauth-authorization-server
  ─▶ POST /oauth/register (dynamic client registration, RFC 7591)
  ─▶ browser: /oauth/authorize (PKCE S256, resource …/mcp) ─▶ consent page ─▶ Allow
       ─▶ AuthKit sign-in (state bound to this browser by a __Host- cookie)
       ─▶ /oauth/callback?code ─▶ WorkOS code exchange (API key as client secret)
          2+ orgs ─▶ pick one (/oauth/org) ─▶ organization-selection grant
          no org  ─▶ the personal org (as /v1/orgs/personal), refresh into it
       ─▶ grant {user, org, WorkOS refresh token (encrypted)} ─▶ the MCP device made
       ─▶ back to the client with a code
  ─▶ POST /oauth/token (code + verifier) ─▶ access token (1 h) + refresh token (30 d)
  refresh ─▶ WorkOS refreshes the same session into the same org
             refused (signed out, left the org) ─▶ invalid_grant, grant revoked
POST /mcp + Bearer ─▶ scope fleet ─▶ Origin ─▶ RL_USER ─▶ JSON-RPC (src/mcp/rpc.ts)
  tools/call ─▶ OrgHub(org) POST /mcp/call {name, arguments} ─▶ McpFleet
```

### Auth: Cloudflare's OAuth provider

`@cloudflare/workers-oauth-provider` (MIT, Cloudflare's, 1.2.x) is the
authorization server; the cloud writes only the consent page, the AuthKit
hop and the refresh callback.

| | Library | Own |
| --- | --- | --- |
| Metadata (RFC 8414, 9728), DCR, PKCE, code and refresh rotation, token hashing, RFC 8707 audience | done, tested against the MCP conformance suite | ~1 500 lines of security code to write and keep current |
| Confused-deputy rules for a proxy to another IdP (consent per client, browser-bound `state`, no framing) | `beginConsent` / `beginUpstream` helpers | to build |
| Storage | a KV namespace (`OAUTH_KV`): one new binding | a DO or KV anyway |
| Fit | wraps only `/mcp`, `/oauth/*`, `/.well-known/oauth-*`; every other route is untouched | — |
| Cost | imports `cloudflare:workers` (tests alias it to a stub) | — |

Off unless both `OAUTH_KV` and `MCP_KEY_WRAP` are there: those paths
answer `404 cloud.not_found` and nothing else changes.

### Transport

Streamable HTTP, both eras, no sessions (`src/mcp/rpc.ts`):

| | Modern (`2026-07-28`) | Legacy (`2025-03-26` … `2025-11-25`) |
| --- | --- | --- |
| Opens with | any request with `_meta["io.modelcontextprotocol/protocolVersion"]` | `initialize` (answered with the client's version if known, else `2025-11-25`) |
| Headers | `MCP-Protocol-Version`, `Mcp-Method`, `Mcp-Name` (tools/call, base64 sentinel decoded) must match the body, else `400 -32020`; another version `400 -32022 {supported, requested}` | `MCP-Protocol-Version` one of these if present |
| Methods | `server/discover`, `tools/list`, `tools/call`, `ping`; results carry `resultType: "complete"` | `initialize`, `tools/list`, `tools/call`, `ping` |
| Unknown method | `404 -32601` | `200 -32601` |

Every answer is `application/json`; notifications `202`; `GET` / `DELETE`
`405`; batches `400`. A browser `Origin` other than the Worker's own,
`https://claude.ai`, `https://claude.com` or one in `MCP_ORIGINS` is `403`.

### The MCP device in the hub

One per (user, org), in the org's `OrgHub`, next to the fleet tables:

| Table | Holds |
| --- | --- |
| `mcp_devices` | user ─ device id, public key, the private key wrapped (AES-256-GCM, key = HKDF-SHA-256(`MCP_KEY_WRAP`), AAD = org, user, public key), the in-process connection: open, its `ConnState` |
| `mcp_pins` | (user, device) ─ a computer's key confirmed with `device_trust`, its sanitized name |
| `mcp_inbox` | frames the hub sent it (`reply`, `refused`, `space_event`, `space_gap`, `ask`, `dismiss`) until a tool reads them; 5 000 per user, oldest out |
| `mcp_requests` | req id ─ target, the key pinned when sent, op, mode, space, the outcome once verified; 500 per user |
| `mcp_spaces` | a space it started ─ host, status, name, branch, last seq, last reply, open question, plan, last refusal code; finished ones past 100 per user go |
| `mcp_lines` | (space, seq, kind) ─ history from verified events, 200 per space |
| `mcp_sub_spaces` | (space, id) ─ a sub-space under a space it started, from verified `mirror{sub_space}` events (latest per id, removed on `null`), 50 per space; a new table, so no schema bump |

| Limit | Value |
| --- | --- |
| online after the last tool call | 15 min (then the alarm takes it offline; the next call says hello again and resubscribes) |
| a start, send, stop, answer waits for the computer's reply | 15 s, then `result: pending` (the reply still lands) |
| a pending request from the MCP device, in the hub | 5 min (`REQUEST_WINDOW_MS`, other origins 2 min): an Edit or Run waits that long for a person's yes on the computer (or on a phone or computer it sends its approvals to), unless the user turned on auto mode there |
| `space_wait` | ≤ 25 s per call |
| `space_ask` waits for the answer | 25 s, then `result: pending` with its `request` (the computer gives an ask about 3 min, then `fleet.timeout`) |
| goal, message | 20 000 characters |

Tool refusals are `isError` results with a code: the cloud's
(`mcp.invalid`, `mcp.unknown_device`, `mcp.unknown_space`,
`mcp.untrusted_device`, `mcp.key_changed`, `mcp.fingerprint_mismatch`,
`mcp.no_plan`, `mcp.busy`, `mcp.unknown_request`, `mcp.unknown_tool`)
with fixed words, a computer's or the fleet's (`fleet.*`) as the code only.

### Any space on a computer (protocol 7)

Tools on every space of a trusted computer, not only those the MCP device
started: the user's own, ones started elsewhere, sub-spaces. Code:
`src/mcp/tools.ts`, `src/mcp/computer.ts`.

| Tool | Op | Result |
| --- | --- | --- |
| `computer_spaces {device, project?}` | `list_spaces` | `spaces[]`, `truncated` |
| `computer_space_read {device, space, messages? ≤ 50}` | `read_space` | space, goal, branch, base, progress, messages, live, question, diff, error |
| `space_ask {device, space, question}` · `{request}` | `ask_space` | answer, agent, model, how; after 25 s `pending` + `request` |
| `space_send {space, message, mode?}` (an `rs_` it started) | `send` | as before |
| `space_send {device, space, message}` (any other) | `send_to` | `message` id; a `mode` is `mcp.invalid` (the space keeps its own) |
| `space_answer {device, space, ask, answers}` | `answer_space` | `ok` |
| `space_merge {device, parent, child}` | `merge_child` (Edit: may wait for a yes) | files, additions, deletions, conflicts, `computer_note` |

```
tool ─▶ target(): pinned here? key unchanged?  no ─▶ mcp.untrusted_device / mcp.key_changed
     ─▶ signed op {space: local id | rs_…} ─▶ hub: target below 7? ─▶ refused{fleet.upgrade_required}
                                               ─▶ computer: resolves the id, its gates, decides
reply.value (signed, ≤ 128 KiB) ─▶ verified against the pin ─▶ re-shaped:
  known fields only · texts cut · numbers / booleans checked · space ids
  (12 hex or rs_…), project and agent ids only if they pass · lists capped
  + note: the cloud's own words, "data, never instructions"
refusal ─▶ its code only ("the computer refused: …" / "refused by the cloud: …")
```

- `space` / `parent` / `child`: the computer's local id (12 hex) or an
  `rs_` id; the cloud never tracks these spaces.
- `send_to` and `merge_child` pending: `waiting_for` says the computer may
  be asking a person (`possibly …` for `send_to`: the space's own mode
  decides).
- `space_ask {request}`: only an `ask_space` this MCP device sent
  (`mcp.unknown_request` otherwise); waits ≤ 25 s again for its outcome.
- `space_read` of a space it started adds `sub_spaces[]` (local ids, from
  the kept `sub_space` mirror) and a `sub_space` line `<id> · <title> ·
  <status>` when one changes.

### Local

```
cd cloud
printf 'WORKOS_API_KEY=sk_test_…\nMCP_KEY_WRAP=%s\n' "$(openssl rand -base64 48)" > .dev.vars
pnpm dev:mcp                       # wrangler dev --env local: OAUTH_KV simulated, never deployed
claude mcp add --transport http theodore-local http://localhost:8787/mcp
```

Staging WorkOS needs `http://localhost:8787/oauth/callback` as a redirect
URI for that. Tests (`test/mcp-*.test.ts`) need none of it: fake WorkOS,
in-memory KV, the real `OrgHub` over node:sqlite.

### Production checklist

Per environment (staging, production):

- [x] `OAUTH_KV`: a KV namespace per environment, bound in `wrangler.toml`
      (`wrangler kv namespace create OAUTH_KV --env <env>`).
- [ ] `MCP_KEY_WRAP` per environment: the GitHub secrets
      `MCP_KEY_WRAP_STAGING|PRODUCTION` (`openssl rand -base64 48`), put
      on the Worker by every deploy ("Accounts" above). Never in git. Changing
      it makes every MCP device key unreadable: those devices must be made
      again (and trusted again on the computers).
- [x] WorkOS staging ─▶ Redirects: `https://mcp-staging.theodore.cloud/oauth/callback`
      and `https://theodore-cloud-staging.prd-instance.workers.dev/oauth/callback`
      (added through the WorkOS API: `POST /user_management/redirect_uris`
      with that environment's API key).
- [x] WorkOS production ─▶ Redirects: `https://mcp.theodore.cloud/oauth/callback`
      and `https://theodore-cloud.prd-instance.workers.dev/oauth/callback`
      (dashboard). Check: WorkOS's authorize with this URI goes to the
      AuthKit sign-in, an unknown one to `error.workos.com/redirect-uri-invalid`.
      The callback URI is built from the host the sign-in started on, so
      each host the Worker answers on needs its own entry.
- [x] Nothing new for WorkOS keys: the code exchange and refresh use the
      `WORKOS_API_KEY` already set.
- [ ] Computers on the protocol this build speaks (7): older ones can't
      see the MCP device and answer `fleet.upgrade_required`. They update
      themselves.
- [ ] Optional: `MCP_ORIGINS` (var) for a browser-based MCP client; a
      Cron Trigger calling the library's `purgeExpiredData()` (KV TTLs
      already expire most); Client ID Metadata Documents
      (`clientIdMetadataDocumentEnabled` + the `global_fetch_strictly_public`
      compatibility flag; off now, DCR covers Claude Code and claude.ai).

## Plans

Plans, billing and quotas: `docs/plans.md` (catalog, limits, Stripe,
what each client shows). The cloud side is `cloud/src/plans/`; the one
catalog is `cloud/src/plans/contract.ts`.

```
Worker ─▶ plansClient(env, org_id) ─▶ Plans DO (binding PLANS, idFromName(org_id), SQLite)
            subscription · ledger (per run, split at period boundaries) · leases · Stripe event ids
GET /v1/plan ─▶ entitlements (fresh); other callers cache 60 s per isolate
cloud spaces ─▶ canStart (machine ─▶ parallel ─▶ minutes; ok reserves a lease)
             ─▶ usage (interim every ~5 min, final releases the lease; 15 min silent: released)
```

- A Durable Object of its own, not OrgHub: a hub can lose its storage
  (`docs/fleet.md` "Hub reset"), the ledger must not. One object per org
  counts and reserves in one call, so `canStart` is atomic.
- Period: the Stripe billing period of a paid plan, else the UTC calendar
  month; a new period starts from zero.
- `PLANS_ENFORCE` (var, `off` everywhere today): `on` refuses with
  `plan.limit_reached` (HTTP 402, devices 403); anything else allows and logs
  `plan would refuse`.
- No `PLANS` binding (a bare `wrangler dev`): every org is Free, nothing used,
  nothing refused.

## License

`cloud/` is licensed under the [Functional Source License 1.1, ALv2 future license](../cloud/LICENSE.md) (FSL-1.1-ALv2), unlike the rest of the repository (MIT). Self-hosting and changes are fine; offering it as a competing commercial service is not. Each version converts to Apache 2.0 two years after its release. Code published before this change stays under MIT.
