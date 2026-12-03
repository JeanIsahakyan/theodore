# Self-hosting the cloud

`cloud/` (the account server, the fleet relay, MCP, Team) can run on your
own Cloudflare account, in front of your own WorkOS environment. The apps
then talk to your Worker instead of `api.theodore.cloud`.

```
your desktops ─┐                          your Cloudflare account
your phones* ──┼─HTTPS/WSS─▶ your Worker (cloud/) ─▶ OrgHub, OrgTeam DOs, R2, KV
Claude (MCP) ──┘                  │
                                  └─▶ your WorkOS environment (sign-in, orgs, invites)
* the web build of mobile/ you deploy yourself; store builds point at theodore.cloud
```

## Licence

The rest of the repository is MIT. `cloud/` is
[FSL-1.1-ALv2](../cloud/LICENSE.md): each version becomes Apache 2.0 two
years after its release.

| You want to | Licence |
| --- | --- |
| Run it for your own company, team or yourself (internal use) | FSL allows it, no request needed |
| Change it for that internal use | FSL allows it |
| Non-commercial education or research | FSL allows it |
| Run it for a client as professional services, for that client's own use | FSL allows it |
| Offer it to others as a hosted or commercial product (a Competing Use) | needs a commercial licence |
| Anything you're unsure about, or a contract with support, an invoice, terms your legal team needs | ask for a commercial licence |

### Requesting a commercial licence

Email `hello@theodore.cloud` with the subject "Commercial licence for
Theodore cloud" and:

1. the company's legal name and country;
2. what you will run (relay only, or Team features too) and for whom
   (internal, your customers, a product);
3. the number of users (seats) and devices you expect;
4. whether you need support or a security review.

```
request ─▶ reply with terms ─▶ signed licence ─▶ you deploy your own Worker
```

The FSL text in `cloud/LICENSE.md` stays the licence of the public code; a
commercial licence is a separate agreement on top of it.

## Running your own relay

What you need:

| | |
| --- | --- |
| Cloudflare | a Workers Paid account (Durable Objects with SQLite), an R2 bucket, a KV namespace (MCP), rate-limiting bindings |
| WorkOS | an environment with AuthKit: Magic Auth, device authorization, the redirect URIs below, roles `owner`, `admin`, `member` for Team (`docs/team.md` "One-time setup") |
| A host name | e.g. `theodore-api.example.com`, a Workers custom domain on your zone |

Steps (on your account, with your own keys; never Theodore's):

1. Fork the repository; in `cloud/wrangler.toml`, add an environment for
   yourself: `name`, `routes` (your host), `WORKOS_CLIENT_ID` (your
   client id), `WEB_ORIGINS` (your web app's origin, if any), the `OAUTH_KV`
   id, the `BLOBS` bucket name. Keep the `[[migrations]]` as they are.
2. Create the bucket and its lifecycle rule (`docs/cloud.md` "One-time
   setup", step 6, with your bucket name) and the KV namespace
   (`wrangler kv namespace create OAUTH_KV --env <yours>`).
3. Secrets on your Worker: `WORKOS_API_KEY` (your environment's key) and
   `MCP_KEY_WRAP` (`openssl rand -base64 48`, keep it stable). The others
   (`docs/cloud.md` "Accounts") are optional; telemetry stays off without
   `THEODORE_OTLP_HEADERS`.
4. Deploy: `pnpm -C cloud install && pnpm -C cloud exec wrangler deploy --env <yours>`.
   Check `GET https://<your host>/v1/health` ─▶ `{ "ok": true }`.
5. WorkOS redirects: `theodore://callback` (and the staging/nightly schemes
   if you use those builds), `http://127.0.0.1:47823/callback`,
   `https://<your host>/oauth/callback` (MCP), your web app's `/callback`.
6. Point the desktop app at it, per Mac (the user settings, or the env
   for a managed rollout):

   | Setting (scope `user`) | Env | Value |
   | --- | --- | --- |
   | `account.cloud_url` | `THEODORE_CLOUD_URL` | `https://<your host>` |
   | `account.workos.client_id` | `THEODORE_WORKOS_CLIENT_ID` | your client id |

   Both win over what the release build has compiled in (plan §6.12
   "Configuration"). Updates still come from GitHub releases.
7. Phones: the store apps are built for theodore.cloud. Deploy the web
   build of `mobile/` with `EXPO_PUBLIC_CLOUD_URL` and
   `EXPO_PUBLIC_WORKOS_CLIENT_ID` set to yours (`docs/mobile.md` "Web"), or
   build the native apps yourself the same way.
8. Claude (MCP): `claude mcp add --transport http theodore https://<your host>/mcp`.

## What changes when you self-host

- Plans and billing: your Worker has no Stripe keys. Set `TEAM_ORGS` (var)
  to the org ids that get Team features, or `*` for every non-personal org
  (`docs/team.md` "Gate"); other plan limits use the plans module's
  defaults (`docs/plans.md`).
- Cloud spaces need the container image and their own setup
  (`docs/cloud-spaces.md`); the relay works without them.
- Diagnostics: nothing reaches Theodore's New Relic or PostHog unless you
  configure your own keys.
- Updates: you pull new versions of `cloud/` and deploy them yourself;
  protocol changes are listed in `docs/fleet.md`. Keep the Worker no older
  than your desktops' release.
