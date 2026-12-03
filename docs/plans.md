# Plans, billing and quotas

Three plans. Money is charged for what costs money to run (cloud spaces,
storage) and for team features. Everything local — desktop spaces, PR
review, skills, agents on the user's own Claude / Codex / Gemini
subscription, the phone, web and MCP — stays free. Nothing free today
becomes paid without the owner turning enforcement on (`PLANS_ENFORCE`,
below). Cloud spaces are new compute, so their quotas (`canStart`, `usage`)
always apply.

The numbers are placeholders until cloud spaces measure the cost per
container hour. They live in **one** place: `cloud/src/plans/contract.ts`
(`PLANS`). The site's /pricing, the cloud's limits and the apps all read it;
never retype a number.

## The plans

| | Free | Pro ~$20/mo | Team ~$30/seat |
| --- | --- | --- | --- |
| Local desktop features, own agent subscription, phone / web / MCP | ✓ | ✓ | ✓ |
| Devices per user | 3 | 10 | 10 |
| Space history kept for the phone | 7 days | 90 days | 90 days |
| Files between devices | 25 MB, kept 1 day | 500 MB, 30 days | 500 MB, 30 days |
| Cloud hours / month | 3 | 40 | 60 per seat, pooled |
| Parallel cloud spaces | 1 | 5 | 10 per seat, pooled |
| Cloud machine | small | small, standard | small, standard, large |
| Overage per cloud hour | — (stops) | ✓ | ✓ |
| Automation (GitHub @theodore, Linear, Slack, cron) | — | ✓ | ✓ |
| Team org, roles, shared inbox, shared skills / config, policies, 30-day agent audit log | — | — | ✓ |
| Self-host licence (FSL) | — | — | on request |

No SSO / SCIM. A large machine hour counts as 2 included hours
(`MACHINE_WEIGHT`).

What an hour costs us (estimate from Cloudflare's published Workers Paid
container rates; memory and disk billed on the full size, CPU when used;
details in docs/cloud-spaces.md "What an hour costs us"):

| Machine | Instance | 20% CPU | 100% CPU |
| --- | --- | --- | --- |
| small | standard-1 | ≈ $0.045 / h | ≈ $0.074 / h |
| standard | standard-2 | ≈ $0.071 / h | ≈ $0.129 / h |
| large | standard-4 | ≈ $0.171 / h | ≈ $0.401 / h |

The placeholder overage ($0.50 / included hour, large counting 2×) covers
every size at full CPU. Free's 3 small hours cost us ≈ $0.14–0.22 a month.

## Who has a plan

The billing subject is the **org** (`org_id` in the access JWT). Every user
has a personal org: Free or Pro. A team org is Team, billed per seat. A
user in two orgs has each org's limits there.

```
org ─▶ Plans DO (idFromName(org_id), SQLite)
         subscription   plan, status, seats, Stripe ids, period
         ledger         (space, started_ms) → minutes, period, overage sent
         leases         running cloud spaces
         stripe_events  seen event ids (30 days)
```

Plan = the subscription when `active` / `trialing`, or `past_due` up to 7
days past the period end; else Free.

## Storage: why a Durable Object

| | Durable Object SQLite (chosen) | PlanetScale via Hyperdrive |
| --- | --- | --- |
| `canStart` atomic (lease + minutes) | one object, one transaction | row locks / transactions over the network |
| Latency on the hot path | in-region object, no hop | Worker ─▶ Hyperdrive ─▶ DB region |
| New infrastructure | none (same as `OrgHub`) | DB, branches, Hyperdrive binding, secrets |
| Cross-org reporting (revenue, usage) | no (export needed) | yes, SQL |
| Lost storage | Stripe is the source of subscriptions; usage rebuilds from the ledger only | managed backups |

Not in `OrgHub`: the hub can lose its storage (docs/fleet.md "Hub reset").
The store is an interface (`PlansStore`); a PlanetScale store can replace it
when cross-org reporting is needed (the $2.5k credit).

## Enforcement points

```
relay limits (exist today): PLANS_ENFORCE = "on"?
    no  ─▶ today's limits, log `plan would refuse` (once an hour per org, limit)
    yes ─▶ the plan's limits (hub reads them from Plans, cached 60 s;
           a failed lookup ─▶ today's limits)
cloud spaces (new): always the plan's limits

device hello (new device)    hub   devices        ─▶ close 4003 plan.limit_reached
prune (alarm)                hub   historyDays    ─▶ finished spaces' events dropped
PUT /v1/fleet/blobs          blobs fileMaxBytes   ─▶ 402 plan.limit_reached
                                   fileRetention  ─▶ R2 prefix by retention
cloud space start            Plans canStart       ─▶ machine / parallel / cloud_hours
cloud space running          Plans usage          ─▶ stop: true (Free, minutes spent)
automation trigger           plansEntitlements    ─▶ limits.automation
```

| Refusal | HTTP | Fleet frame |
| --- | --- | --- |
| shape | `{ error: { code: "plan.limit_reached", message, limit, upgrade_url } }`, 402 (devices 403) | code `plan.limit_reached`, message `"<limit>: <text> <upgrade_url>"` |

`limit` is one of `devices`, `history`, `file_size`, `cloud_hours`,
`parallel_cloud_spaces`, `machine`, `automation`, `team`. `upgrade_url` is
`https://theodore.cloud/pricing`.

Devices already registered are never removed when a plan's limit is lower:
only a new one is refused (cap: `min(plan.devices, 20)`; the cloud's `mcp`
device never counts).

| Limit | Exact rule (with `PLANS_ENFORCE = "on"`) |
| --- | --- |
| History | finished spaces (idle, stopped, failed) silent for `historyDays` lose events and chat messages; the row, `started` and `space` mirrors stay. Runs on connect and alarm, 50 at a time; never makes the alarm due |
| File size | refused at the first PUT when `(chunks − 1) × 4 MiB ≥ fileMaxBytes`; bytes counted per chunk in the hub (`blob_chunks`), the chunk that crosses the cap is refused |
| Retention | a paid plan's new blob goes under `blobs-30d/` (owner mark records it); Free, old blobs and enforcement off stay under `blobs/` (1 day). GET tries both |

## Cloud spaces: `canStart` and `usage`

```
cloud space ─▶ canStart{org, user, space, machine}
                 machine not in plan       ─▶ refused machine
                 running leases ≥ parallel ─▶ refused parallel_cloud_spaces
                 minutes spent, no overage ─▶ refused cloud_hours
                 else ─▶ lease(space) ─▶ ok{remainingMinutes, overage}
container runs ─▶ usage{…, final: false} every ~5 min ─▶ {remaining, overage, stop}
container stops ─▶ usage{…, final: true} ─▶ lease released
no usage for 20 min ─▶ lease expires
```

Usage is idempotent per `(space, started_ms)`; minutes are rounded up and
weighted by machine. The period is the Stripe billing period, or the UTC
month on Free; a record that spans a boundary is split. The contract is
`PlansApi` in `contract.ts`; `plansClient(env, orgId)` implements it.
Cloud spaces call it through `createPlans(env)` (`cloud/src/plans/cloud-adapter.ts`),
which speaks their `CloudPlans` shape: refusals become
`fleet.quota_exceeded` with `hours` / `parallel` / `machine`, `stop` becomes
`continue: false`. Their 15 min usage segments refresh the lease (TTL 20 min).
Cloud spaces always send `space` on `canStart` and `final` on the last
segment, so Team's pooled parallel limit is exact and the slot is freed at
once. In a Team org the member's own cap (`memberCapCheck`, docs/team.md)
runs in the client first: refused with its own code `team.policy_blocked`
(not `fleet.quota_exceeded`, no upgrade link).

## Stripe

No keys exist yet. Everything is built against Stripe's API shapes with a
fake in tests.

```
desktop / Android / web  "Upgrade"
  ─▶ app.theodore.cloud/upgrade?plan=pro|team   (web app, signed in)
  ─▶ POST /v1/billing/checkout {plan, seats?}   (org admin)
  ─▶ Stripe Checkout (metadata.org_id) ─▶ pay
  ─▶ theodore.cloud/pricing?checkout=success
Stripe ─▶ POST /v1/billing/webhook  (Stripe-Signature, HMAC-SHA256, 5 min)
  ─▶ event seen? ─▶ 200, nothing
  ─▶ subscription.* / checkout.session.completed / invoice.*
  ─▶ Plans DO putSubscription (newer event wins)
"Manage billing" ─▶ POST /v1/billing/portal ─▶ Stripe customer portal
overage ─▶ Plans DO: usage with overage > 0 ─▶ alarm in ≤ 1 h
        ─▶ unreported minutes ─▶ meter event (identifier org:upToMs) ─▶ metered price
           (failure ─▶ retry in 15 min; the identifier bills a resend once)
```

Webhook order: apply, then mark the event seen. A failed apply answers
`500 billing.webhook_failed` (Stripe errors `502`) and is not marked, so
Stripe's retry applies it; applying twice is harmless (newer `created`
wins).

| Rule | |
| --- | --- |
| Pro | personal org only |
| Team | team org only; seats = subscription quantity |
| Who buys | org admin (JWT `role = admin`) |
| No config | billing routes answer `503 billing.unavailable` |
| Seats | `syncSeats(org, n)`, called by the team module on every member or invite change (`plansTeamPlans`, docs/team.md) |

## iOS, Android, desktop, web

| | Plan + usage | Price, Upgrade, Manage billing |
| --- | --- | --- |
| iOS app | read-only | none: no button, no price, no link to buy (App Store 3.1.1) |
| Android app | ✓ | opens the web checkout / portal |
| Desktop | Settings → Account | opens the web checkout / portal in the browser |
| Web app | ✓ | `/upgrade` starts Checkout |
| Site | /pricing | buttons go to the web app's `/upgrade` |

## Turning it on (owner)

The whole launch, in order: `docs/cloud-launch.md`.

1. Stripe: products Pro, Team (per seat), a metered overage price on a
   meter (sum of minutes), webhook endpoint, secrets on the Worker.
2. R2: a second lifecycle rule for the 30-day prefix (docs/cloud.md
   "Blobs").
3. `PLANS_ENFORCE = "on"` per environment, staging first.
