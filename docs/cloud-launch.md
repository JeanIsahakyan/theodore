# Cloud launch checklist (owner)

What a real launch of cloud spaces, plans and billing, automation and team
needs, in order. **Nothing here has been done.** No agent creates these
resources, sets these secrets or deploys: every step is the owner's, by
hand, staging first.

Design docs: `docs/cloud-spaces.md`, `docs/plans.md`, `docs/automation.md`,
`docs/team.md`; the Worker: `docs/cloud.md`.

## Why the order matters

Merging to `staging` runs `cloud.yml`, which deploys the Worker. That deploy
**fails** (and the old Worker keeps serving) while a binding it declares
doesn't exist, and it **creates the new Durable Object classes** the
moment it succeeds. So the resources come first, then the merge, then the
switches.

```
resources (R2, Stripe, apps) ──▶ GitHub secrets ──▶ merge to staging
      │                                               │
      │                                    cloud.yml deploys: migrations
      │                                    plans-v1, v2, v3, team-v1,
      │                                    automation-v1 applied once
      ▼                                               ▼
  nothing live yet ◀── every switch still off ── switches on, one at a time
                                                  (staging, then production)
```

| Switch | Default in `wrangler.toml` | Turns on |
| --- | --- | --- |
| `PLANS_ENFORCE` | `"off"` | relay limits from the plan (devices, history, file size, retention) |
| `CLOUD_SPACES` | `"0"` | the cloud device, containers, the vault routes in use |
| `AUTOMATION_KEY_WRAP` (secret) | unset | automation (directory, device, providers) |
| Stripe secrets | unset | checkout, portal, webhook, seats, overage (else `503 billing.unavailable`) |
| team features | per plan (`limits.teamFeatures`) | Team orgs only; `TEAM_ORGS = "*"` exists in `env.local` only |

Plans themselves (`canStart`, usage, entitlements) are always on once the
`PLANS` class exists: cloud spaces and automation always ask the plan.

## 1. Cloudflare resources (before the merge)

- [ ] R2 buckets, made by hand (a missing one fails the deploy):
      `theodore-cloud-state-staging`, `theodore-cloud-state`.
      Lifecycle on each: prefix `cloud-cache/`, expire 30 days.
- [ ] R2 blobs: the second lifecycle rule for paid plans, prefix
      `blobs-30d/`, expire 30 days, on `theodore-blobs-staging` and
      `theodore-blobs` (docs/cloud.md "Blobs").
- [ ] Workers Paid plan with **Containers** enabled on the account
      (`[[containers]]`: `standard-1`, `standard-2`, `standard-4`;
      `max_instances` 20 / 10 / 5).
- [ ] The CI runner that runs `cloud.yml` has Docker: wrangler builds and
      pushes `cloud/containers/space/Dockerfile` on deploy. Without it the
      deploy fails. Either give the job Docker, or keep the `[[containers]]`
      entries out until the image pipeline exists (decision below).
- [ ] Cron trigger: `*/5 * * * *` is declared per environment; nothing to
      create, but the account's cron limit must allow it.

Durable Object migrations, applied by the first successful deploy, in this
order (all `new_sqlite_classes`, no renames, no deletes):

| Tag | Classes | Binding |
| --- | --- | --- |
| `v1` | `OrgHub` | `ORG_HUB` (live today) |
| `plans-v1` | `Plans` | `PLANS` |
| `v2` | `SpaceContainerSmall`, `SpaceContainerStandard`, `SpaceContainerLarge` | `SPACE_SMALL`, `SPACE_STANDARD`, `SPACE_LARGE` |
| `v3` | `UserVault` | `USER_VAULT` |
| `team-v1` | `OrgTeam` | `ORG_TEAM` |
| `automation-v1` | `AutomationDirectory` | `AUTOMATION` |

- [ ] Check with `pnpm -C cloud exec wrangler deploy --dry-run --env staging`
      (and `--env production`) before the merge: both pass on this branch.

## 2. Secrets

Each is a GitHub secret per environment (`_STAGING` / `_PRODUCTION`) that
`cloud.yml` pushes as a Worker secret. **`cloud.yml` passes only
`WORKOS_API_KEY`, `MCP_KEY_WRAP`, PostHog, Expo and OTLP today**: extend its
"Worker secrets" step with the names below (optional ones skipped when
empty) before relying on them.

| Secret | For | Make it |
| --- | --- | --- |
| `CLOUD_KEY_WRAP` | wraps each user's cloud device key | `openssl rand -base64 48` |
| `CLOUD_SHARD_SECRET` | HMAC of the containers' shard tokens | `openssl rand -base64 48` |
| `CLOUD_SECRETS_KEK` | the vault's key-encryption key; **losing it loses every stored agent token** | `openssl rand -base64 48`, kept offline too |
| `GITHUB_APP_PRIVATE_KEY` | the App's JWT (cloud spaces' clones and pushes, automation's installation tokens) | the App's PKCS#8 PEM |
| `GITHUB_WEBHOOK_SECRET` | `X-Hub-Signature-256` | random, also set in the App |
| `GITHUB_APP_CLIENT_ID`, `GITHUB_APP_CLIENT_SECRET` | the App's OAuth on install (proves the installer) | from the App |
| `AUTOMATION_KEY_WRAP` | provider tokens and automation device keys; its presence turns automation on | `openssl rand -base64 48` |
| `LINEAR_CLIENT_ID`, `LINEAR_CLIENT_SECRET`, `LINEAR_WEBHOOK_SECRET` | Linear OAuth and `Linear-Signature` | from the Linear app |
| `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET`, `SLACK_SIGNING_SECRET` | Slack OAuth v2 and `X-Slack-Signature` | from the Slack app |
| `STRIPE_SECRET_KEY` | Stripe API (`sk_test_…` on staging, `sk_live_…` on production) | Stripe dashboard |
| `STRIPE_WEBHOOK_SECRET` | the billing webhook's signature (`whsec_…`) | the webhook endpoint below |

Vars (in `wrangler.toml`, per environment):

| Var | Value |
| --- | --- |
| `GITHUB_APP_ID` | `5875809` |
| `GITHUB_APP_SLUG` | `theodore-cloud` |
| `STRIPE_PRICE_PRO`, `STRIPE_PRICE_TEAM`, `STRIPE_PRICE_OVERAGE` | the price ids below |
| `STRIPE_METER_EVENT` | the meter's event name, e.g. `theodore_cloud_minutes` |
| `CLOUD_PUBLIC_URL`, `AUTOMATION_PUBLIC_ORIGIN` | already set: `https://api[-staging].theodore.cloud` |

## 3. Stripe (test mode on staging, live on production)

- [ ] Product **Pro**: monthly price ─▶ `STRIPE_PRICE_PRO`.
- [ ] Product **Team**: monthly per-seat price (quantity = seats) ─▶
      `STRIPE_PRICE_TEAM`.
- [ ] Billing **Meter**: aggregation `sum`, value = minutes, event name ─▶
      `STRIPE_METER_EVENT`; a metered price on it (per hour = 60 units)
      ─▶ `STRIPE_PRICE_OVERAGE`.
- [ ] Webhook endpoint `https://api[-staging].theodore.cloud/v1/billing/webhook`,
      events `checkout.session.completed`, `customer.subscription.created`,
      `customer.subscription.updated`, `customer.subscription.deleted`,
      `invoice.paid`, `invoice.payment_failed` ─▶ its secret is
      `STRIPE_WEBHOOK_SECRET`.
- [ ] Customer portal configured (plan switch, cancel, payment method).
- [ ] Prices in `cloud/src/plans/contract.ts` and the site's pricing page
      match what Stripe charges (they are placeholders: docs/plans.md).

## 4. GitHub App `theodore-cloud` (5875809)

One App serves cloud spaces and automation: the permissions are the union.

- [ ] Repository permissions: Contents **RW**, Pull requests **RW**,
      Issues **RW**, Metadata **R**; organization: Members **R**.
- [ ] Events: Issue comment, Issues, Pull request, Pull request review
      comment, Installation, Installation repositories.
- [ ] Webhook URL `https://api.theodore.cloud/v1/automation/webhooks/github`
      (staging: `api-staging…`), secret = `GITHUB_WEBHOOK_SECRET`.
- [ ] Setup URL `…/v1/automation/callback/github`, "Redirect on update" on,
      "Request user authorization during installation" on.
- [ ] Staging and production: two Apps, or one App with one webhook
      (decision below).

## 5. Linear and Slack apps

- [ ] **Linear**: OAuth app, actor `app` ("Theodore" agent user), scopes
      `read, write, app:assignable, app:mentionable`; redirect
      `…/v1/automation/callback/linear`; webhook
      `…/v1/automation/webhooks/linear` (Agent session events, Issues,
      Comments).
- [ ] **Slack**: from `cloud/src/automation/slack/manifest.yaml`; slash
      command `/theodore` ─▶ `…/v1/automation/webhooks/slack/command`;
      events ─▶ `…/v1/automation/webhooks/slack` (`app_mention`,
      `message.channels`); bot scopes `commands, app_mentions:read,
      chat:write, channels:history, channels:read`; redirect
      `…/v1/automation/callback/slack`.

## 6. WorkOS (team)

- [ ] Each environment: roles `owner`, `admin`, `member` (exact slugs),
      `member` the default; invitations on.

## 7. Turn it on, one switch at a time (staging, then production)

```
merge to staging ─▶ deploy ok? ─no─▶ fix the missing resource, rerun
        │yes
        ▼
PLANS_ENFORCE=on ─▶ watch `plan would refuse` vanish, refusals sane (1 day)
        ▼
Stripe test checkout Pro + Team ─▶ webhook 200, GET /v1/plan shows it
        ▼
CLOUD_SPACES=1 ─▶ one cloud space end to end: start, sleep, wake, ship,
                  usage rows, final record frees the slot
        ▼
AUTOMATION_KEY_WRAP set ─▶ @theodore on a test repo, a Linear issue,
                           /theodore in Slack, one schedule
        ▼
a Team org ─▶ invite (seat sync to Stripe), a policy, the audit log,
              a member cap refusing a cloud start (reason policy)
        ▼
staging ─PR─▶ main (production): the same switches, in the same order
```

- [ ] Image: built by the deploy; check its size (~1.5 GB expected) and a
      cold start (15–60 s) on staging.
- [ ] The phone and desktop builds that speak fleet protocol 15 ship
      before or with `CLOUD_SPACES=1` (older clients never see the cloud
      device; nothing breaks for them).

## Rollback

| Problem | Do | Keeps |
| --- | --- | --- |
| A switch misbehaves | set it back (`PLANS_ENFORCE=off`, `CLOUD_SPACES=0`, delete `AUTOMATION_KEY_WRAP`) and redeploy | all data |
| The Worker itself is bad | `wrangler rollback` to the previous version, or revert the merge on `staging` and let `cloud.yml` deploy | DO storage (classes stay) |
| Stripe charges wrong | disable the webhook endpoint; refunds in Stripe; the Plans DO re-reads subscriptions from the next webhook | the ledger |
| A secret leaked | rotate it: new value, redeploy. `CLOUD_SECRETS_KEK` can't be rotated without re-wrapping: users reconnect their agent tokens | everything else |

- **Never delete a migration or a DO class to roll back**: a
  `deleted_classes` migration destroys that class's storage for good
  (plans' ledger, team audit, automation connections, vault tokens). Roll
  back code, keep classes.
- Containers already running stop on `CLOUD_SPACES=0`'s next sleep; their
  state is in R2 (`cloud-state/`) and comes back when it is on again.

## Open decisions

| # | Question | Built default |
| --- | --- | --- |
| L1 | Ship `[[containers]]` with the first merge (CI needs Docker), or keep them out until the image pipeline is ready? | in, with `CLOUD_SPACES=0` |
| L2 | One GitHub App for staging and production (one webhook URL), or two? | one App id in both vars |
| L3 | Automation on a cloud host only reaches repos the cloud device lists (a computer's or an earlier cloud space's): list the App's installations too? | not yet (docs/cloud-spaces.md "Not yet") |
| L4 | A team policy refusal of an automation start reads as `plan.limit_reached` (same `fleet.quota_exceeded`): give it its own message? | same message |
| L5 | Plan numbers (hours, prices) are placeholders until cost per container hour is measured on staging | placeholders |
