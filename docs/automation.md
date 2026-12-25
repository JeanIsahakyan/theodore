# Automation

An agent picks up work from GitHub, Linear, Slack and schedules, and runs it
in a cloud space (default) or on the user's own computer. Pro and Team only.
Code: `cloud/src/automation/` (contracts in `types.ts`), the host side in
`crates/app` (`source` on `start_space`), the UI in `ui/` and `mobile/`.

```
GitHub  "@theodore fix it" / label theodore ─┐
Linear  issue assigned to Theodore / label ──┤
Slack   /theodore <task>, @Theodore mention ─┼─▶ POST /v1/automation/webhooks/<provider>
Cron    Cloudflare Cron Trigger (*/5)  ──────┘        │ verify signature, 2xx at once
                                                      ▼
                         AutomationDirectory DO (one, "global"): connections,
                         identities, repo opt-in, idempotency, runs, schedules
                           │ actor ─▶ Theodore user?   no ─▶ refused automation.not_linked
                           │ write access (GitHub)?     no ─▶ refused automation.not_allowed
                           │ repo opted in?             no ─▶ refused automation.not_enabled
                           │ entitlements: Pro/Team?    no ─▶ refused plan.limit_reached
                           │ delivery seen?            yes ─▶ dropped (idempotent)
                           ▼
                         OrgHub(org) ─ automation device (in process, wire kind `mcp`)
                           │ cloud_first:    CloudSpacesPort.ensureHost ─▶ cloud device
                           │                 over quota / unavailable ─▶ a computer, if online
                           │ computer_first: the chosen computer online, protocol ≥ 15,
                           │                 trusts us? ─▶ it   else ─▶ cloud
                           ▼
                         signed start_space{…, source} ─▶ host ─▶ space runs (mode Edit)
                           │ turn ends with changes ─▶ host ships per source.ship
space events (host-signed) ─▶ automation device ─▶ RunUpdate ─▶ Provider.report
                                                   (comment / thread reply / Linear state)
```

## Triggers

| Provider | Starts | Stops | Follow-up |
| --- | --- | --- | --- |
| GitHub | comment `@theodore <task>` on an issue or PR; label `theodore` on an issue or PR (task = title + body) | comment `@theodore stop` | another `@theodore …` on a thread with a live run ─▶ sent to its space |
| Linear | issue assigned to the Theodore app user (agent session), or label `theodore` | unassign / `@Theodore stop` comment | `@Theodore …` comment |
| Slack | `/theodore [owner/repo] <task>`; `@Theodore <task>` in a channel | `stop` in the thread | a reply in the thread mentioning @Theodore |
| Schedule | cron per project, e.g. `0 9 * * 1` "update dependencies and open a PR" | — | — |

- **GitHub actor**: only a user with `write`, `maintain` or `admin` on the repo
  (`GET /repos/{o}/{r}/collaborators/{login}/permission`, installation token).
  Bots (`[bot]`, `type: Bot`) and the app itself never trigger.
- **Identity**: GitHub user id ─▶ Theodore user through the WorkOS GitHub
  identity (`GET /user_management/users/{id}/identities`, provider
  `GitHubOAuth`, `idp_id`), recorded when the user opens Settings ─▶
  Integrations (signed in). Slack and Linear users link once through a
  signed link the bot replies with (`automation.not_linked`).
- **Opt-in** per repo (GitHub), per Linear team ─▶ repo, per Slack channel ─▶
  repo (or `owner/repo` in the command). Nothing runs on a repo that isn't on.
- **Idempotency**: `(provider, delivery_id)` kept 7 days; a redelivery is a
  2xx with nothing done.

## Where it runs

| `run_on` | First | Fallback |
| --- | --- | --- |
| `cloud_first` (default) | the user's cloud host (`ensureHost`; `machine: null` on the start: the plan's default) | the chosen computer, if online and trusting the automation device |
| `computer_first` | the chosen computer, online, protocol ≥ 15, trusting us, auto mode Edit | the cloud host |

Neither ─▶ `refused automation.no_target`, told in the thread.

The **automation device** is one per (user, org), like the MCP device
(`docs/fleet.md` "The MCP device"): ed25519 key made in the cloud, wrapped
under `AUTOMATION_KEY_WRAP`, kind `mcp` on the wire (no new kind), named
"Theodore Automation". A computer runs its starts only after the user trusted
it by fingerprint there and gave it auto mode Edit (Settings ─▶
Integrations ─▶ "Run automation on this computer"). The cloud host is
provisioned trusting it (`CloudSpacesPort.ensureHost{trust}`).

## On the wire: `source` (protocol 15)

`RemoteOp::StartSpace` gains `source` after cloud spaces' `machine`
(protocol 15, the same bump as cloud spaces): a flattened `StartSource` wrapper,
so the key is left out when `None` (the TS export reads `source?:
SpaceSource`). The hub routes a start with `source` only to a target on
15+ (else `refused{fleet.upgrade_required}`).

```
SpaceSource { kind: github | linear | slack | schedule, url, title, repo,
              branch: Option<String>, base: Option<String>,
              ship: draft_pr | push | none, run_id }
```

| Host does | With |
| --- | --- |
| project | `project_id` = `github:<owner>/<repo>`; unknown here ─▶ refused `fleet.invalid` (the core falls back) |
| branch | `branch` set: the space works on that existing branch (a PR's head); else a new one off `base` / the default |
| ship | when a turn ends with changes: `draft_pr` ─▶ open a draft PR (body links `url`, "Fixes #N" for a GitHub issue); `push` ─▶ push to `branch`; `none` ─▶ nothing |
| remember | the source is stored on the space and mirrored in the `space` row (`source`, `pr_url`): the desktop and the phone show a badge |

## HTTP API (desktop and web app)

Bearer access JWT with `org_id`, `RL_USER`. Errors as every route
(`{error: {code, message}}`). Off (`404 cloud.not_found`) unless
`AUTOMATION_KEY_WRAP` and the `AUTOMATION` DO binding exist.

| Route | Does |
| --- | --- |
| `GET /v1/automation/status` | `{entitled, upgrade_url, device: {id, name, fingerprint}, connections: [{provider, account_id, account_name, connected_ms}], identities: [{provider, login}]}`; records the caller's GitHub identity |
| `POST /v1/automation/connect/{provider}` | `{url}`: the GitHub App install page / Linear or Slack OAuth, with a signed `state` (user, org, 10 min) |
| `GET /v1/automation/callback/{provider}` | the provider's redirect: completes the connection, then an HTML "connected, back to Theodore" page |
| `DELETE /v1/automation/connections/{provider}/{account_id}` | disconnect, `204` |
| `GET /v1/automation/repos` | `[{repo, provider, enabled, run_on, device_id, agent, model, linear_team, slack_channels}]`: repos the connected installs can see |
| `PUT /v1/automation/repos/{owner}/{repo}` | `{enabled, run_on, device_id?, agent?, model?, linear_team?, slack_channels?}` ─▶ the row |
| `GET /v1/automation/schedules` · `POST` · `PUT /{id}` · `DELETE /{id}` | `{id, repo, cron, timezone, task, enabled, run_on, device_id?, next_run_ms, last_run_id}` (cron: 5 fields, ≥ 1 h apart) |
| `GET /v1/automation/runs?limit=50` | `RunView[]`, newest first |
| `POST /v1/automation/runs/{id}/stop` | stops its space, `204` |
| `POST /v1/automation/webhooks/{github,linear,slack}` | the providers' webhooks (no bearer; their signatures) |
| `POST /v1/automation/webhooks/slack/command` | Slack slash commands |
| `POST /v1/automation/trust` | `{device_id, fingerprint}` ─▶ pins that computer's listed key for the automation device if the fingerprint matches (`automation.fingerprint_mismatch` 409); the desktop calls it from "Run automation on this computer" |
| `DELETE /v1/automation/trust/{device_id}` | forgets that computer's pin (cloud hosts stay); runs no longer go there, `204` |
| `POST /v1/automation/link` | `{token}` from the `automation.not_linked` link (Slack, Linear): the signed-in caller is that actor ─▶ `{provider, login}` |

`GET /v1/automation/repos` lists the repos the org has settings for; the
connected installs' own lists come with the providers. CORS (`WEB_ORIGINS`)
on every route but the webhooks and the callback; webhooks aren't rate
limited (the provider's signature is the gate; GitHub sends from few IPs).

## Reporting back

One message per thread, edited in place where the provider allows (GitHub
comment, Slack thread message `chat.update`, Linear agent activity):

```
accepted ─▶ "👀 On it — <space link>"
started  ─▶ "Running in the cloud / on <computer>"
question ─▶ "Waiting for an answer: <q> — answer in Theodore"
pr       ─▶ "Opened <pr_url>"            finished ─▶ summary + PR link
failed   ─▶ "Failed (<code>)"            stopped  ─▶ "Stopped"
refused  ─▶ why + the link (link your account / upgrade / enable the repo)
```

Linear also moves the issue: started ─▶ the team's "started" state, PR ─▶
"in review"-type state if the team has one; never closes it.

## The core (`cloud/src/automation/`)

| File | Holds |
| --- | --- |
| `directory.ts` | the pipeline below, milestones ─▶ `Provider.report`, schedules, `tick` |
| `directory-do.ts` | the `AutomationDirectory` DO shell (`POST /rpc`, `rpc.ts`) |
| `device.ts` | the automation device in `OrgHub` (`auto_*` tables) |
| `org.ts` | `POST /automation/rpc` on `OrgHub`: dispatch, send, stop, poke, card, trust |
| `route.ts` | the HTTP routes; `providers.ts` which providers are on |
| `source.ts` | the signed `start_space` with `source` (until `src/gen/fleet.ts` has it) |
| `cron.ts`, `crypto.ts`, `store.ts`, `ports.ts` | cron, sealing and tokens, tables, port defaults |

```
trigger ─▶ delivery seen? ─▶ dropped        connection? no ─▶ dropped
  ─▶ start on a thread with a live run ─▶ followup;  followup without one ─▶ start
  ─▶ identity (provider, external_id, org of the connection)  ─▶ not_linked
  ─▶ provider.authorize ─▶ not_allowed
  ─▶ (stop / followup ─▶ the live run's space, done)
  ─▶ repo, or Trigger.scope (Linear team / Slack channel) ─▶ repo; enabled? ─▶ not_enabled
  ─▶ EntitlementsPort.automation ─▶ plan.limit_reached
  ─▶ run (queued, its rs_ id chosen now) ─▶ accepted ─▶ OrgHub dispatch
       no target ─▶ refused automation.no_target    other code ─▶ failed
```

- `automation.not_linked` is told at most once per thread per hour. The
  link: GitHub ─▶ Settings ─▶ Integrations (opening it records the GitHub
  id); Slack / Linear ─▶ `<app>/automation/link?token=…` (HMAC, 24 h).
- A refusal still makes a `refused` run (user `''` when not linked), so
  `Provider.report` has a `RunView`.
- Links (the web app, `mobile/app/(app)/`): `<app>/s/<rs_id>`, `<app>/automation` (where to set it up),
  `<app>/automation?schedule=<id>`, `<app>/automation/link?token=…`; `<app>` = the first `WEB_ORIGINS`
  entry, else `https://app.theodore.cloud`.
- The repo for a trigger without one: `Trigger.scope`, else the
  provider's `reply.team_id` (Linear) / `reply.channel` (Slack).
- `Provider.report` returning a string `thread_key` re-keys the run (a
  Slack slash command's real thread is known only after the first post);
  `ProviderContext.updateSecret` re-seals a connection's rotated secrets.
- GitHub `installation.deleted` doesn't drop the connection yet (TODO in
  `route.ts`): the provider only logs it.
- `ship`: a trigger with `source.branch` (a PR) ─▶ `push`, else
  `draft_pr`; schedules ─▶ `draft_pr`.
- The automation device is online 30 min after each dispatch, send or
  poke; the cron tick pokes every org with a starting / running / waiting
  run, so it reconnects and reads what the hub kept (`subscribe{since}`).
- Milestones from verified host events: start reply ok ─▶ `started`;
  `question` (event or ask, once per ask id); mirrored `space.pr_url` ─▶
  `pr` (once per URL); `turn_ended` done ─▶ `finished` (the turn's reply as
  summary), stopped ─▶ `stopped`, failed ─▶ `failed{automation.turn_failed}`.
  A start the target refuses (at once or by its signed reply) moves to the
  next target with a new `rs_` id, else `failed{<code>}`.
- A computer is a target only if online, protocol ≥ 15, pinned here with
  its listed key unchanged, and its `DeviceInfo.mcp_auto` gives the
  automation device `edit` or `full` (unexpired).
- Cloud host: `ensureHost({org_id, user_id, trust})`, one device per
  (user, org), each space its own container; it trusts the automation
  device for Edit, never Run. The hub's `canStart` runs at each start or
  wake: `refused{fleet.quota_exceeded}` ─▶ the run is refused
  `plan.limit_reached` with `https://theodore.cloud/pricing`.
- Entitlements: `plansEntitlements(env)` (`ports.ts`): the org's
  `limits.automation` (Pro, Team), else the plan's upgrade URL; without a
  `PLANS` binding every org is Free, so automation is off.
- `ensureHost` is the hub's `ensureCloudHost` (the cloud device in the same
  `OrgHub`): `cloud.unavailable` while cloud spaces are off; else the cloud
  device, with the automation device recorded (`cloud_automation`) so the
  hub lets it start and send in Edit (Run: `fleet.denied`) and each
  container's host trusts it with auto mode Edit. A team policy refusal of
  the start is its own `team.policy_blocked` run (no upgrade link), not
  `plan.limit_reached`.

## Desktop

Settings ─▶ Integrations (automation's part), Settings ─▶ Automation runs,
and a project's settings ─▶ Automation. Listed only where a Theodore cloud
and account exist (the fleet's status says so); the Automation section only
on a GitHub project. Code: `crates/app/src/usecases/automation.rs` (core),
`AutomationPort` (`crates/ports`, the HTTP adapter in
`crates/fleet/src/automation.rs`), `ui/src/ui/automation/`,
`ui/src/stores/AutomationStore.ts`.

```
UI ─automation_*─▶ Core ─▶ AutomationPort ─Bearer access token─▶ /v1/automation/*
                     │ signed out ─▶ status{signed_in: false}; other calls account_required
                     │ no cloud in this build ─▶ status{available: false}
                     └ an error ─▶ CommandError{code: the cloud's own, message}
                                   ─▶ the page says it in place (sentence + code), no toast
```

| Command | Route |
| --- | --- |
| `automation_status` ─▶ `AutomationStatus` | `GET /status`, plus this computer (`computer`: fleet id, fingerprint, `runs_automation`, `accepts_remote`) |
| `automation_connect(provider)` ─▶ URL | `POST /connect/{provider}`; https (or loopback http) only; the UI opens it in the browser |
| `automation_disconnect{provider, account_id}` ─▶ status | `DELETE /connections/{provider}/{account_id}` |
| `automation_repos`, `automation_set_repo{repo, enabled, run_on, device_id, agent, model, linear_team, slack_channels}` | `GET /repos`, `PUT /repos/{owner}/{repo}` |
| `automation_schedules`, `automation_save_schedule{id?, …}`, `automation_delete_schedule(id)` | `GET`, `POST` / `PUT /{id}`, `DELETE /{id}` under `/schedules`; five cron fields checked here first |
| `automation_runs(limit)` | `GET /runs?limit=` (≤ 200); a run this computer hosts gets `local_space` |
| `automation_stop_run(id)` | `POST /runs/{id}/stop` |
| `automation_set_local(on)` ─▶ status | see below |

Ids and repos are checked before they go into a route (`owner/name`,
`[A-Za-z0-9._:-]`). An unknown run status, source or device kind from a
newer cloud reads as `other`.

### Run automation on this computer

```
on  ─▶ GET /status ─▶ device {id, fingerprint F}
    ─▶ the fleet lists it, kind mcp, fingerprint(listed key) = F?   no ─▶ refused, nothing pinned
    ─▶ pin it (fleet_trust_device, as "Claude (MCP)" is trusted) ─▶ auto mode Edit (fleet_apply_auto)
    ─▶ POST /trust {device_id: this computer, fingerprint: this computer's}
          refused ─▶ pin and auto mode back as they were ─▶ the error
off ─▶ unpin here first (nothing of it runs without a yes from now on)
    ─▶ DELETE /trust/{this computer} ─▶ 204, the cloud forgets the pin
       (a 404: never pinned there, nothing to undo)
```

The device it pinned is remembered (`automation.device` in the store) so
"off" works while the cloud can't be reached. The page shows both
fingerprints, and warns when this computer doesn't accept spaces from other
devices or the pin's auto mode is off.

### Pages

- Integrations: the plan gate (`entitled: false` ─▶ an upgrade card with
  `upgrade_url`, the rest disabled), signed out ─▶ "Sign in"; per provider
  Connect (the browser), its accounts with Disconnect; the linked GitHub
  login; the toggle; the repos with an on/off switch and their settings.
  The status (and repos) are read again on every window focus, so coming
  back from a connect page shows the new connection.
- A project's Automation: its repo's row (on/off, cloud first / my computer
  first, which computer, agent, model, Linear team, Slack channels) and its
  schedules: a preset ("Every Monday at 9:00", every day / weekday / month)
  or a cron, a timezone (this computer's by default), the task.
- Automation runs: newest first, read every 5 s while open and the window
  visible; source icon, title (opens the issue / thread), status chip,
  where it runs, the refusal or failure as a sentence with its code, PR,
  Open space (when the space is here: mirrored, or hosted by this computer),
  Stop while live.

## Phone and web app

Spaces started by automation show a source badge (GitHub / Linear / Slack /
Scheduled) and a PR chip from the mirrored `space` row (`source`,
`pr_url`; `docs/mobile.md` "Automation source"). The bot's links land in
the web app: `/s/<rs_id>` (the space), `/automation` (where to set it up:
the desktop), `/automation/link?token=…` (a Slack / Linear user links
their account: `POST /v1/automation/link`).

## Storage (`AutomationDirectory`, DO SQLite)

| Table | Holds |
| --- | --- |
| `connections` | (provider, account_id) ─ org, user, name, secret sealed (AES-GCM, HKDF(`AUTOMATION_KEY_WRAP`)) |
| `identities` | (provider, external_id, org) ─ user, login |
| `repos` | (org, repo) ─ enabled, run_on, device, agent, model, Linear team, Slack channels |
| `deliveries` | (provider, delivery_id) ─ seen_ms; 7 days |
| `runs` | `RunView` + thread_key + the provider's `reply` state |
| `schedules` | id ─ org, user, repo, cron, timezone, task, next_run_ms |

The org's `OrgHub` keeps the automation device (`auto_devices`, like
`mcp_devices`; `auto_pins` computers trusted through `/trust` and cloud
hosts from `ensureHost`; `auto_requests`; `auto_runs` each run's space,
host and progress; `auto_inbox` frames until read) and calls the
directory back with `RunUpdate`s.

## Secrets and setup (owner, later)

| Name | Kind | For |
| --- | --- | --- |
| `AUTOMATION_KEY_WRAP` | secret, ≥ 32 chars | wraps provider tokens and the automation device keys |
| `GITHUB_APP_ID` | var `5875809` | App JWT |
| `GITHUB_APP_SLUG` | var `theodore-cloud` | install URL |
| `GITHUB_APP_PRIVATE_KEY` | secret (PKCS#8 PEM) | App JWT ─▶ installation tokens |
| `GITHUB_WEBHOOK_SECRET` | secret | `X-Hub-Signature-256` |
| `GITHUB_APP_CLIENT_ID`, `GITHUB_APP_CLIENT_SECRET` | secrets | the App's OAuth on install ("Request user authorization during installation"): proves the installer owns the installation; without them anyone could bind any `installation_id` |
| `AUTOMATION_PUBLIC_ORIGIN` | var | the API origin in OAuth redirect URIs (`https://api.theodore.cloud`, `https://api-staging.theodore.cloud`) |
| `LINEAR_CLIENT_ID`, `LINEAR_CLIENT_SECRET`, `LINEAR_WEBHOOK_SECRET` | secrets | OAuth (actor `app`), `Linear-Signature` |
| `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET`, `SLACK_SIGNING_SECRET` | secrets | OAuth v2, `X-Slack-Signature` v0 |

A provider whose secrets are missing answers `404 cloud.not_found` on its
routes; the rest works.

**GitHub App** (`theodore-cloud`, settings, owner): Webhook URL
`https://api.theodore.cloud/v1/automation/webhooks/github` (staging:
`api-staging…`), secret = `GITHUB_WEBHOOK_SECRET`; Setup URL
`…/v1/automation/callback/github` ("redirect on update" on); permissions
Issues RW, Pull requests RW, Contents RW, Metadata R; events Issue comment,
Issues, Pull request, Pull request review comment, Installation,
Installation repositories.

**Linear app**: OAuth app with actor `app` (the "Theodore" agent user),
scopes `read, write, app:assignable, app:mentionable`; redirect
`…/v1/automation/callback/linear`; webhook `…/v1/automation/webhooks/linear`
(Agent session events, Issues, Comments).

**Slack app**: slash command `/theodore` ─▶ `…/webhooks/slack/command`;
Event Subscriptions ─▶ `…/webhooks/slack` (`app_mention`, `message.channels`
for thread replies); bot scopes `commands, app_mentions:read, chat:write,
channels:history, channels:read` (manifest: `cloud/src/automation/slack/manifest.yaml`); redirect `…/v1/automation/callback/slack`.

**Cron**: `[triggers] crons = ["*/5 * * * *"]` per environment in
`wrangler.toml`; the `scheduled` handler asks the directory for due schedules.
