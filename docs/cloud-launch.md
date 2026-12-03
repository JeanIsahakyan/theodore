# Cloud launch checklist (owner)

What a real launch of cloud spaces, plans and billing, automation and team
needs, in order. Done so far: the R2 buckets. No agent creates these resources, sets
these secrets or deploys: every step is the owner's, staging first.

Design docs: `docs/cloud-spaces.md`, `docs/plans.md`, `docs/automation.md`,
`docs/team.md`; the Worker: `docs/cloud.md`.

## Flags: safe to merge with everything off

Every new feature is behind a flag, a Worker var in `cloud/wrangler.toml`,
`"0"` in staging and production (`"1"` in `env.local`). With all four off,
a merge to `staging` deploys today's product: no new route answers, no
client shows anything new, no limit changes, nothing calls Stripe, the
GitHub App, Linear or Slack. A flag goes on by a PR that sets it to `"1"`
for one environment.

| Flag | Off (default) | On |
| --- | --- | --- |
| `CLOUD_SPACES` | deploy **without** `[[containers]]` (`cloud/scripts/deploy-config.mjs`: no Docker, no Containers needed); no cloud device listed, so no "Cloud" in pickers or Settings; `/v1/cloud/secrets*`, `/v1/cloud/github` and the container routes 404 | containers deployed (Workers Paid + Containers, Docker on the runner); the cloud device, vault, starts |
| `PLANS_BILLING` | `/v1/plan`, `/v1/plans/catalog`, `/v1/billing/*` 404 (desktop and phone hide the plan: they treat 404 as "no plans"); relay limits as today; `billingConfig` is null, so no Stripe call anywhere (checkout, webhook, overage alarm, seat sync); automation and team aren't refused by a plan; the site's /pricing says "coming soon" unless the repo variable `PRICING_LIVE` is `1` (pages.yml) | plans and Stripe; `PLANS_ENFORCE = "on"` then also applies the plan to the relay limits |
| `AUTOMATION_ENABLED` | `/v1/automation/*` 404 (desktop: Settings → Integrations / Automation runs hidden, the status 404 reads as unavailable); no automation device in the hub; the cron tick returns at once; no GitHub App, Linear or Slack call | triggers, the directory, the device (also needs `AUTOMATION_KEY_WRAP`) |
| `TEAM` | `/v1/team/*` 404 except `GET /v1/team/state` = `{team: false}` (what clients already poll: Organization pages hidden); no member cap on cloud starts | team orgs, policies, audit, the member cap (`team.policy_blocked`) |

(`AUTOMATION_ENABLED`, not `AUTOMATION`: that name is the directory's DO
binding.) `GET /v1/features` answers the four flags, without a token.

Cloud spaces always ask the plan (`canStart`) even with `PLANS_BILLING`
off: without a subscription everyone is Free (3 h, 1 small container), so
a cloud start never runs unmetered.

```
merge to staging (all flags "0") ──▶ cloud.yml: deploy-config.mjs drops
      │                              [[containers]] ──▶ deploy: migrations
      │                              plans-v1, v2, v3, team-v1,
      │                              automation-v1 applied once (v1 exists)
      ▼
today's product ──▶ PR: one flag "1" for staging ──▶ check ──▶ next flag
                                                     ──▶ same for production
```

## 1. Cloudflare resources

- [x] R2 buckets `theodore-cloud-state-staging`, `theodore-cloud-state`
      (exist). Lifecycle on each: prefix `cloud-cache/`, expire 30 days.
- [ ] R2 blobs: the second lifecycle rule for paid plans, prefix
      `blobs-30d/`, expire 30 days, on `theodore-blobs-staging` and
      `theodore-blobs` (docs/cloud.md "Blobs"). Needed before
      `PLANS_BILLING` + `PLANS_ENFORCE`.
- [ ] Before `CLOUD_SPACES = "1"`: Workers Paid with **Containers**
      (`standard-1`, `standard-2`, `standard-4`; `max_instances` 20 / 10 /
      5). Docker is on `ubuntu-latest`; wrangler builds the image
      (`cloud/containers/space/Dockerfile`, repo root as context) on that
      deploy.
- [ ] Cron trigger: `*/5 * * * *` is declared per environment (a no-op
      while `AUTOMATION_ENABLED` is off); the account's cron limit must
      allow it.
- [ ] Unverified until the first real deploy: Cloudflare accepting the
      three `SpaceContainer*` DO classes (and their migration `v2`) without
      a `[[containers]]` entry. `wrangler deploy --dry-run` passes; if the
      real deploy refuses them, keep the containers on (Workers Paid) or
      move those classes and `v2` out until then.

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

Each is a GitHub secret `<NAME>_STAGING` / `<NAME>_PRODUCTION`. `cloud.yml`
pushes every one that is set as a Worker secret after each deploy
(`wrangler secret bulk`); all are **optional**: an empty one is skipped,
never fails the deploy, and the Worker keeps its current value. A secret
alone turns nothing on; the flags do.

| Secret | For | Make it |
| --- | --- | --- |
| `CLOUD_KEY_WRAP` | wraps each user's cloud device key | `openssl rand -base64 48` |
| `CLOUD_SHARD_SECRET` | HMAC of the containers' shard tokens | `openssl rand -base64 48` |
| `CLOUD_SECRETS_KEK` | the vault's key-encryption key; **losing it loses every stored agent token** | `openssl rand -base64 48`, kept offline too |
| `GITHUB_APP_PRIVATE_KEY` | the App's JWT (cloud spaces' clones and pushes, automation's installation tokens) | the App's PKCS#8 PEM |
| `GITHUB_WEBHOOK_SECRET` | `X-Hub-Signature-256` | random, also set in the App |
| `GITHUB_APP_CLIENT_ID`, `GITHUB_APP_CLIENT_SECRET` | the App's OAuth on install (proves the installer) | from the App |
| `AUTOMATION_KEY_WRAP` | provider tokens and automation device keys | `openssl rand -base64 48` |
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
      (D1 below).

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
merge to staging (flags "0") ─▶ deploy ok, today's product unchanged
        ▼
PLANS_BILLING=1 (Stripe test keys) ─▶ checkout Pro + Team, webhook 200,
        │                             GET /v1/plan shows it
        ▼
PLANS_ENFORCE=on ─▶ watch `plan would refuse` vanish, refusals sane (1 day)
        ▼
CLOUD_SPACES=1 ─▶ one cloud space end to end: start, sleep, wake, ship,
                  usage rows, final record frees the slot
        ▼
AUTOMATION_ENABLED=1 + AUTOMATION_KEY_WRAP ─▶ @theodore on a test repo,
                  a Linear issue, /theodore in Slack, one schedule
        ▼
TEAM=1 ─▶ a Team org: invite (seat sync to Stripe), a policy, the audit
          log, a member cap refusing a cloud start (`team.policy_blocked`)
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
| A feature misbehaves | its flag back to `"0"` (or `PLANS_ENFORCE="off"`) by PR; the deploy hides it again | all data |
| The Worker itself is bad | `wrangler rollback` to the previous version, or revert the merge on `staging` and let `cloud.yml` deploy | DO storage (classes stay) |
| Stripe charges wrong | disable the webhook endpoint; refunds in Stripe; the Plans DO re-reads subscriptions from the next webhook | the ledger |
| A secret leaked | rotate it: new value, redeploy. `CLOUD_SECRETS_KEK` can't be rotated without re-wrapping: users reconnect their agent tokens | everything else |

- **Never delete a migration or a DO class to roll back**: a
  `deleted_classes` migration destroys that class's storage for good
  (plans' ledger, team audit, automation connections, vault tokens). Roll
  back code, keep classes.
- `CLOUD_SPACES` back to `"0"` also deploys without `[[containers]]`:
  running containers stop; their state is in R2 (`cloud-state/`) and
  comes back when it is on again.

## Decisions for the owner

**D1. One GitHub App or two?** The App `theodore-cloud` (5875809) serves
cloud spaces and automation; it has one webhook URL.

| | One App (built default) | Two Apps (staging, production) |
| --- | --- | --- |
| Webhook | production only: staging gets no GitHub events, so automation from GitHub can't be tried on staging | each its own URL: staging tested end to end |
| Users install | once | staging testers install the staging App too |
| Vars and secrets | same `GITHUB_APP_ID` and key in both environments | per environment (`GITHUB_APP_ID` in each `[env]`, `GITHUB_APP_*_STAGING`) |

Recommended: two Apps; the secrets are already per environment, only the
staging `GITHUB_APP_ID` var changes.

**D2. Plan hours and prices are placeholders.** `cloud/src/plans/contract.ts`
(Free 3 h, Pro ~40 h then overage, Team 60 h per seat; the prices) and the
site's /pricing read the same catalog. They must be set from measured
container cost on staging before `PLANS_BILLING` goes on in production,
and the Stripe prices must match them.

## Other open questions

| # | Question | Built default |
| --- | --- | --- |
| L3 | Automation on a cloud host only reaches repos the cloud device lists (a computer's or an earlier cloud space's): list the App's installations too? | not yet (docs/cloud-spaces.md "Not yet") |
