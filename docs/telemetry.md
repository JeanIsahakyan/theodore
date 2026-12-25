# Telemetry

One structured stream in the core (`tracing`), one redaction step, several sinks.
Code: `crates/telemetry`.

```text
core tracing ────────────┐
UI errors (log_client) ──┼─▶ one record ─▶ redaction ─┬─▶ file   everything, always on, local
panics (panic hook) ─────┘    (fields,                ├─▶ stderr dev builds / THEODORE_LOG_STDERR=1
                               op_id, kind)           ├─▶ OTLP   warn + error, panics, traces
                                                      │          only with "Send error reports"
                                                      └─▶ PostHog product events only
                                                                 only with "Share usage data"
```

## What leaves the machine

| | Local file | Error reports (OTLP) | Usage data (PostHog) |
|---|---|---|---|
| Levels | info+ (or `THEODORE_LOG`) | warn, error | info (product events) |
| Kinds | all | logs, panics, UI errors, traces | `kind="product"` only |
| Repository names, paths, logins | kept | hashed | never present |
| Debug / trace | if enabled | never | never |
| Identifier | — | install id, plus the account id signed in and agreed ("The choice") | account id signed in and agreed, else an anonymous id |
| On by default | yes | no | no |

Remote sinks need two things: an endpoint (env, setting or compiled in) **and** the user's
recorded choice. Until onboarding (or Settings) records a choice, nothing is sent and nothing is
queued — records are dropped. Sandbox and fixture runs never have remote sinks; tests and the
CLI never start telemetry at all.

### Who a record is from

So a problem can be traced to who has it and which version they run, a signed-in record carries
the Theodore account's opaque id: the account provider's user id (`user_…`), which only someone
with access to the provider's dashboard can resolve to a person. One id per person, across
installs and versions. Only for a choice agreed under the terms that say so; see "The choice".

```text
never signed in ─▶ PostHog distinct_id = anon id (= the install id), no person profile
sign-in         ─▶ PostHog distinct_id = user_…   $identify { $anon_distinct_id, $set: version… }
                   New Relic logs and spans: enduser.id = user_…
app start, or sharing turned on, signed in ─▶ $identify again: a new version reaches the person
sign-out        ─▶ a NEW anon id: later events aren't linked to that person
                   New Relic: no enduser.id
account switch  ─▶ the active account's user_… (several accounts, docs/cloud.md): leaving
                   the old one renews the anon id as a sign-out does, then $identify as the new
```

With several accounts signed in, only the **active** one is the identity;
the others' ids never leave the machine.

| | PostHog | New Relic |
|---|---|---|
| Signed in | `distinct_id` is `user_…`, with a person profile | `enduser.id` on every log and span |
| Signed out | a random anonymous id, `$process_person_profile: false` | none; `service.instance.id` only |
| What runs | `app_version`, `channel`, `os`, `arch`, `commit`, `build_env` on every event and in `$set` | `service.version`, `theodore.update_channel`, `os.type`, `host.arch`, `vcs.ref.head.revision`, `deployment.environment.name` |

- **Never** the email, name, host login or token. `set_account` refuses anything not shaped like a
  provider id, so one passed by mistake is treated as signed out.
- **Consent**: the sinks can only read the id through `Identity::usage_account` /
  `Identity::errors_account`, which are `None` unless that choice is on at consent version 2
  (`telemetry.*_consent`), so a sink off or a choice from before the terms changed carries nothing.
  Each choice covers its own sink: "Send error reports" alone never reaches PostHog.
- **Only the remote sinks** add it, after redaction. The local log doesn't have it, so a problem
  report (its logs come from there) doesn't either. Other fields naming an account or user stay
  hashed.
- **Anon id**: `<data dir>/telemetry/anon_id`, absent (so the install id) until the first sign-out
  or the moment linking starts: what the old one sent stays unlinked, so `$identify` names a new
  one. The install id itself (`<data dir>/telemetry/install_id`) never changes: repository names and
  paths are hashed with a key unique to it, and it stays `service.instance.id`.

PostHog events set `$geoip_disable: true`; PostHog still sees the request's IP address — turn on
"Discard client IP data" in the project settings. What the UI promises (to whoever agreed to the current terms): *linked to your Theodore
account's id when you're signed in, never to your email, name or code; repository names are
hashed; you can turn this off any time in Settings.*

## The choice

- **Onboarding**, right after sign-in: "Help improve Theodore" with two checkboxes, both checked —
  "Share usage data" and "Send error reports" — and a "What's collected" link (the event
  list and what's never sent, from the core's own catalog). The step only appears when the build
  has at least one remote sink; the choice is saved before Next advances.
- **Once, after sign-in**, for an install that onboarded before its build could send anything
  (so it never saw that step): the same choice in a dialog, Save or Don't share. It shows only
  while an available sink has no recorded choice, and never in sandbox mode.
- **Settings → About & updates → Privacy**: the same two switches, each independent.
- Stored as settings `telemetry.usage` and `telemetry.errors` (absent = no choice yet). Turning one
  off stops its sink at once and drops what it had queued.

### Asking again when the terms change

The first terms said "not linked to your account", over both switches. Whoever agreed to that keeps
it until they agree to something else, so linking is opt-in per switch:

```text
telemetry.usage absent ─▶ the first-run choice, current words; a yes is consent 2
yes, consent older than 2 ─▶ keeps sending on the anonymous id, never user_…
                             └─ one prompt, once signed in (the app needs that first in any build
                                with an account) and when no other dialog is open:
                                  Keep sharing, linked to my account ─▶ consent 2, identity on
                                  Stop sharing ──────────────────────▶ that switch off
                                  closed, Esc ───────────────────────▶ stays anonymous; asked again
                                                                       on a later launch, not now
no ─▶ never asked, nothing sent
```

- `telemetry.usage_consent`, `telemetry.errors_consent`: the version each switch was agreed under
  (absent = old terms). `Choice::links_usage` / `links_errors` read them.
- Consent is per switch. The prompt only names, and only changes, switches at the old terms.
- Turning a switch on anywhere is consent 2; leaving one on is not, so flipping "Send error
  reports" in Settings doesn't agree to anything for "Share usage data". Turning one off clears its
  version.
- The first-run choice, onboarding and the "Once, after sign-in" dialog show the current words, so
  whatever they leave on is consent 2.
- Linking starts from a new anonymous id. `service.instance.id` (the install id) doesn't move, so
  New Relic can still tie old and new records from one install together.

## Product events

Typed (`ProductEvent`), fixed field names, emitted as `tracing` records on target
`theodore::product` with `kind="product"`. Fields are counts, durations, flags or values from a
fixed set — never code, paths, titles or comment text. The wire shape is pinned by
`crates/telemetry/tests/product_events.json`.

| Event | Fields | Answers |
|---|---|---|
| `app_started` | `version`, `channel` | Is the product used, on what version? |
| `signed_in` | — | Do people get past sign-in? |
| `onboarding_step` | `step` (`account`, `telemetry`, `github`, `agents`, `projects`, `done`) | Where does onboarding lose people? |
| `pr_opened` | `host` (`github`, `gitlab`, `bitbucket`, `local`) | Is review used, on which hosts? |
| `grouping_done` | `ms`, `valid_first_try`, `groups`, `hunks`, `agent`, `chunks` | Is grouping good and fast? |
| `grouping_failed` | `code` (an error code below) | Why does grouping fail? |
| `skill_run` | `skill` (a built-in id, else `custom`), `agents`, `findings`, `ms`, `outcome` | Which skills run, and do they finish? |
| `chat_asked` | `scope` (`pr`, `group`, `hunk`; `hunk` is a hunk's Ask agent) | Is the AI panel used, from where? |
| `chat_answered` | turn facts (below) | Do AI panel questions get an answer? |
| `task_delegated` | `agent` | Is delegating used? |
| `task_decided` | `accepted` | Is delegated work any good? |
| `review_submitted` | `comments`, `review_event` (`approve`, `request_changes`, `comment`) | Do reviews finish here? |
| `merge` | `method` | Do merges happen here? |
| `space_created` | `mode`, `from` (`blank`, `issue`, `branch`, `pr`) | Where does work start? |
| `space_turn` | `ms`, `mode`, `ok`, turn facts | Which agents and models, how do turns end, how long, how much do they do? |
| `space_action` | `action` (`stop`, `stop_task`, `send_now`, `plan_approved`, `plan_revised`, `undo`, `back_to_here`) | When do people step in or take work back? |
| `queue_held` | `reason` (`stopped`, `failed`, `checkpoint_skipped`, `start_failed`, `restart`), `messages` | How often does queued work stall, and why? |
| `space_shipped` | `how` (`open_pr`, `open_draft_pr`, `push`, `merge_locally`, `keep_branch`, `merge_pr`) | Does work leave the space? |
| `config_saved` | `where` (`global`, `repo`, `local`) | Is config edited, at which layer? |
| `report_opened` | `from` (`app`, `chat`, `agent`) | With `problem_reported`: who starts a report and gives up? |
| `problem_reported` | `mode` (`issue`, `issue_with_logs`, `logs_only`) | How do reports get sent? |
| `ui_counts` | `tool_rows`, `file_hovers` (uses since the last flush) | Are tool details and file previews looked at? |
| `update_installed` | `version` (the update now on disk; the running one is `app_version`) | Do updates arrive? |
| `update_failed` | `reason` (`read_only`, `network`, `signature`, `other`) | Why don't they? |
| `move_to_applications` | `choice` (`moved`, `declined`, `failed`), `from` (`volume`, `translocated`, `folder`) | Does the first-launch move work? |

**Turn facts**, the same fields wherever a run is described (`TurnFacts`):

| Field | Values |
|---|---|
| `agent` | the agent's id |
| `model` | the name, if in a known family (`claude…`, `gpt…`, `gemini…`, …); `custom` otherwise, so a private deployment's name stays home; `default` when the CLI picked; `unknown` on a reply from before the model was recorded |
| `effort` | `minimal` … `max`, `default`, `custom` |
| `outcome` | `ok`, `failed`, `stopped` |
| `duration` | `under_10s`, `10s_1m`, `1m_5m`, `5m_15m`, `over_15m`, `unknown` |
| `tools`, `files` | tool calls and changed files; an AI panel reply has neither stored, so 0 |

`merge_pr` in `space_shipped` comes with the `merge` event of the same
merge. `ui_counts` is sent 5 minutes after the first use, or when the window hides, never per use.

Every PostHog event also carries `app_version`, `os`, `arch`, `channel` (the update channel),
`commit` and `build_env` (`production`, `staging`, `nightly`, `dev`; docs/releasing.md "Build
stamp"). The UI can report only `onboarding_step`, `plan_revised` (as `space_action`),
`report_opened` and `ui_counts` (`track_ui`, `api.trackUi`, `core/useCounts.ts`), and the core
drops values it doesn't know.

## Error codes

Failures are logged with a stable dotted `error.code`, plus context: `agent` and
`agent_version`, `duration_ms`, `attempt`, the PR (hashed remotely), `exit_code`.

| Area | Codes |
|---|---|
| Grouping | `grouping.invalid_output`, `grouping.agent_failed`, `grouping.repaired` (a repair round or the Other fallback was needed) |
| Host | `host.unauthorized` (401), `host.forbidden` (403), `host.rate_limited` (see below), `host.not_found`, `host.conflict`, `host.validation`, `host.network`, `host.server_error`, `host.protocol`, `host.auth` (as the app sees 401/403), `host.forbidden` also for a GraphQL mutation refused as `FORBIDDEN` |
| Agent | `agent.crashed` (non-zero exit / error, with `stderr_tail` ≤ 2 KB), `agent.timed_out` (a turn hit a time limit: `cap` = `inactivity` (no output for `agents.inactivity_cap_ms`, 60 min) or `absolute` (`agents.max_runtime_ms`, 8 h); docs/spaces.md "Turn time limits"), `agent.stalled`, `agent.stdout_held` (the CLI exited and something it started kept its stdout open: killed after 2 s), `agent.spawn_failed`, `agent.not_installed`, `agent.offline` (info: the CLI couldn't reach its servers — a run, a grouping, a space turn), `agent.signed_out` (info: the CLI has no valid credentials; the user sees "Codex isn't signed in. Run `codex login` in a terminal.", the raw error stays in `stderr_tail`), `agent.limited` (info: the account hit its usage limit; the CLI's own message stays the error, and the space goes on on another account or pauses: docs/spaces.md "Usage limits") |
| Git | `git.command_failed`, `git.auth`, `git.network` (the remote can't be reached; expected, logged at info), `git.not_installed`, `git.refused`, `git.not_a_worktree` (a space dir git wouldn't resolve as its worktree), `git.busy` (a rebase or conflict unfinished in a space; expected, logged at info), `git.unsupported`, `git.commit_not_found` (a stale sha, force-pushed away; expected, logged at info), `git.parse`, `git.io` |
| Store | `store.db`, `store.serde`, `store.migration` |
| Outbox | `outbox.gave_up` |
| Spaces | `space.command_failed`, `space.command_timed_out`, `space.turn_failed`, `sub_spaces.stop_timed_out` (a forced `space_archive` waited for a stopped sub-space and its turn didn't end within 45 s), `space.worktree_moved_aside` (a space dir that wasn't its worktree, moved to `spaces/.moved-aside/`), `space.checkpoint_failed` and `space.auto_archive_failed` (recorded for the space's agent, docs/spaces.md "Theodore's errors reach the agent"; the ship, merge and attachment codes land there too) |
| Fleet token | `fleet.unauthorized` is logged (warn) only when the cloud refused a token **after** it was refreshed, or the refresh itself was rejected ("sign in again"). The first refusal of a token (a 401 on the upgrade, "access token expired") is expected: the link refreshes and redials at once, silently (docs/fleet.md "A refused token") |
| Account | `account.refresh_rejected`, `account.rejected`, `account.network`, `account.invalid_token`, `account.config`, `account.protocol`, `account.required`; the phone's `account.delete_failed` (Settings → Delete account) |
| Plan | `plan.limit_reached` (the cloud refused over a plan limit, docs/plans.md: an account call's 402/403, a fleet refusal; the UI offers Upgrade) |
| Team | `team.network` (offline, a 5xx or 429: the cached state keeps applying; info), `team.plan_required` (`402 plan.limit_reached`), `team.no_org`, `team.personal_org`, `team.forbidden`, `team.last_owner`, `team.already_member`, `team.not_found` (an unknown member, invite or assignment), `team.refused` (any other cloud error), `team.protocol`, `team.unavailable`, `team.cache` (the org's files couldn't be written), `team.policy_blocked` (info: the org's policy refused a space start or a turn; docs/spaces.md "Org policy"). None signs anyone out |
| Chat | `chat.failed` (an AI panel question whose run failed) |
| Other | `skill.failed`, `app.not_found`, `app.invalid`, `app.internal`, `app.start_failed`, `app.offline_not_cached`, `app.offline` (offline and the project was never cloned), `panic` |
| Desktop | A panic inside a macOS webview callback (e.g. `wry …/drag_drop.rs`: a drag whose pasteboard has no readable file list) aborts the app; fixed by wry ≥ 0.57.4 (native drag-drop stays off, `dragDropEnabled: false`). The panic hook still records it (`theodore::panic`). |
| UI | `ui.uncaught`, `ui.unhandled_rejection`, `ui.render_crash` |

A grouping run also logs `grouping done` (local file) with `duration_ms`, `first_group_ms`
(when its first group was shown: the preview groups, at once, on every run and regroup) and
`first_agent_group_ms` (when the agent's own first group came out of a streamed answer; absent
for a run that doesn't stream, as Codex). The same `first_group_ms` is recorded on the run's
`grouping` span. See docs/grouping-eval.md "Time to the first group".

`AppError::code()` maps every app error; command failures are logged once, at the command
boundary, inside the command's span.

**`host.rate_limited`** is one warning per rate-limit episode, logged by the app
when the first read or write is refused and not again until a host read gets
through (the HTTP client's own per-request line is info, without the code):

| Field | Value |
|---|---|
| `limit` | `primary` (the window is spent: `x-ratelimit-remaining` 0), `secondary` (a 403/429 with quota left: concurrency or content-creation limits) or `unknown` |
| `reset_at` | when the host lets calls through again (ms since the epoch; from `retry-after`, `x-ratelimit-reset`, or 60 s for a secondary limit) |
| `top_call_sites` | the five call sites that spent the last 10 minutes, `site xN (M not modified) Kpt`: a REST endpoint template (`GET repos/{owner}/{repo}/pulls/{n}`) or a GraphQL operation (`query repository.reviewThreads`); identical reads answered from one request (`shared`) are not counted as requests |

While it lasts, the pollers make no host calls and the UI says when refreshing
resumes (docs/plan.md §6.6.1). A quota that is merely low (< 10 % left) only
slows background refresh and logs nothing.

### The fleet host: why a phone timed out

A computer that answers another device's request (docs/fleet.md "This
device as the target") logs one line per request, after the reply is sent:

| Event | Level | Fields |
|---|---|---|
| `fleet request handled` | info (local file) | `req_id`, `op`, `queued_ms` (request arrived → handler starts: the gate, the claim's round trip through the cloud, the store writes), `run_ms` (the handler), `total_ms`, `reply_bytes`, `code` (a refusal's) |
| `a fleet request was slow or its reply is big` | warn, `error.code=fleet.slow_request` | the same; `total_ms ≥ 3000` or `reply_bytes ≥ 96 KiB` |

Read it with the phone's and the cloud's side of the same request:

```
phone  fleet request failed  (op, ms≈15000, fleet.timeout)
cloud  fleet request routed ─▶ fleet reply (ms) / fleet reply slow or undelivered
host   fleet request handled (queued_ms ─ run_ms ─ reply_bytes)
```

`queued_ms` large ─▶ the machine was busy before the handler ran (store
connection, blocking pool, CPU); `run_ms` large ─▶ the handler itself (a
big list, git); `reply_bytes` near 128 KiB ─▶ a big space, already cut.
A `list_spaces` or `read_space` still running after 10 s is answered
`fleet.busy`, so the phone sees a refusal instead of a silence.

## What a flow logs

Info for each state change (the local file), warn with `error.code` for each failure (also remote).
Nothing per streamed chunk.

| Flow | Lines |
|---|---|
| Space turn | `space turn started` (`agent`, `model`, `effort`, `mode`, `resumed`), `space turn finished` (`outcome`, `duration_ms`, `tools`, `files`), `space turn failed` |
| AI panel | `chat question started`, `chat question finished` (`outcome`, `duration_ms`, `tools`), `chat question failed` |
| Agent CLI | `agent run failed` (`agent.crashed`, `exit_code`, `stderr_tail`), and the timeout and spawn codes above |
| Queue | `queue held` (`reason`, `messages`), `the queued message didn't start` |
| Tool payloads | `couldn't store a tool payload` (once per run), `couldn't prune tool payloads` |
| File preview | the command's `command failed` line (`cmd=file_preview`, `error.code`), like any command |
| Reconcile | `PR row removed` (`why`: `host_not_found`, `project_removed`) |
| Account | `signed in to…`, `signed out of the Theodore account` |

## Operation ids

Every IPC call carries an `op_id` (16 hex chars made in `ui/src/core/api.ts`, sent as the
`x-theodore-op` invoke header). The command runs in an `op` span with `op_id` and `cmd`; agent
runs, grouping and host requests it starts stay in that span, so one failure stitches together
from UI to core to agent to host. `CommandFailure.opId` in the UI is the same id. Outbox writes run
later, in their own `outbox_item` span.

Every command ends with one `command done` line carrying `ok` and `ms` (and `error_code` when it
failed); the same fields land on the exported trace, so New Relic shows each command's duration
and outcome. Info level, debug for the chatty ones (sync, polls, passive reads); a chatty command
isn't exported as a trace either. Why a command failed is logged once, where its error is mapped.

## Redaction

Shared, unit-tested (`crates/telemetry/src/redact.rs`), applied to every record before any sink —
the file included.

- **Secrets in any text:** GitHub tokens (`gh[pousr]_…`, `github_pat_…`), GitLab (`glpat-…` and
  the other `gl…-` prefixes), Atlassian/Bitbucket (`ATBB…`, `ATATT…`), passwords in URLs
  (`https://user:pass@…`), `Bearer …`/`Basic …`, WorkOS keys (`sk_…`), model-provider keys
  (`sk-…`), AWS key ids (`AKIA…`), Slack (`xox…-`), Google (`AIza…`) and npm (`npm_…`) tokens,
  JWTs, private keys, `Authorization`/`Cookie`/`Private-Token` headers,
  `code=`/`state=`/`token=`/`key=`… query parameters, `token=`/`"secret": …`/`password: …`
  pairs, and env-style `*_KEY=`/`*_PAT=`/`*_PASS=`/`*_AUTH=`/`*_DSN=` assignments.
- **Stored secrets:** every value Theodore holds as a project secret
  (docs/spaces.md "Secrets") is registered with the redactor when stored or put in an
  environment and masked as `[redacted:secret]` wherever it appears, whatever its shape
  (`register_secret`, `scrub_secrets`; also on the space command logs and stored tool output).
  A value registered with its name (`register_named_secret`) reads `••••$NAME` in what people and
  the agent see (`mask_named`: the transcript, tool results, file previews, report contexts);
  `[redacted:secret]` stays for logs and telemetry. A report (`report_problem`, "Report this")
  never carries a value either way.
- **Credential fields:** any field named or segmented `token`, `secret`, `password`,
  `authorization`, `cookie`, `code_verifier`, `api_key`, `credential(s)` → `[redacted]`.
- **Content fields:** `diff`, `hunk(s)`, `patch`, `body`, `comment(s)`, `content(s)`,
  `file_content(s)`, `prompt`, `markdown`, `snippet`, `blob`, `title`, `description`, `reply`,
  `suggestion`, `stdout`, `transcript`, `text` → `[omitted: N bytes]` (numbers stay: counts).
- **Emails** → `<email:hash>`; `git@host:…` remotes are kept.
- **Home directory** → `~`.
- **Length:** fields over 2 KB (stacks and backtraces: 8 KB, messages: 4 KB) are cut with
  `…[truncated N bytes]`; `*_tail` fields keep their end.
- **Remote only:** fields naming a repo, PR, branch, project, space, path, URL, login, user or
  account → `h:<hash>`; URLs keep scheme and host, their path becomes `<url:hash>`; paths become
  `<path:hash>`, except our own source in backtraces (`…/crates/…`). The local file keeps names.

## Settings and environment

| Setting | Env | Meaning |
|---|---|---|
| `telemetry.usage` | — | "Share usage data" (bool; absent = not chosen) |
| `telemetry.errors` | — | "Send error reports" (bool; absent = not chosen) |
| `telemetry.usage_consent`, `telemetry.errors_consent` | — | The terms each was agreed under: `2` = may carry the account id; absent = the old terms, anonymous ("Asking again") |
| `telemetry.otlp.endpoint` | `THEODORE_OTLP_ENDPOINT` | OTLP/HTTP base URL; `/v1/logs` and `/v1/traces` are appended |
| `telemetry.otlp.headers` | `THEODORE_OTLP_HEADERS` | `k=v,k2=v2`, e.g. `api-key=…` |
| `telemetry.posthog.host` | `THEODORE_POSTHOG_HOST` | default `https://us.i.posthog.com` |
| `telemetry.posthog.key` | `THEODORE_POSTHOG_KEY` | the project API key |
| `log.level` | `THEODORE_LOG` | `info` by default; a level or `tracing` directives (`info,theodore_app=debug`); the env wins |
| — | `THEODORE_LOG_STDERR` | mirror the log to stderr outside debug builds |
| `report.github_repo` | `THEODORE_FEEDBACK_REPO` (build time only) | where "Report a problem" opens issues, `owner/name`; default `JeanIsahakyan/theodore`; the setting wins |
| `report.agent_auto` | — | `user` scope, bool, default `true`: an agent's `report_problem` files the issue itself; `false`: it opens the review window |

Each sink resolves from the first source that sets it — env, then setting, then compiled in
(`option_env!` of the same `THEODORE_*` names; the release workflow passes repository variables
and the `THEODORE_OTLP_HEADERS` secret). Endpoint and credentials come from the same source. No
keys are committed. Both sinks batch through bounded queues, never block the UI, drop on overflow
or after their retries, and flush on quit.

### New Relic

```sh
THEODORE_OTLP_ENDPOINT=https://otlp.nr-data.net \
THEODORE_OTLP_HEADERS="api-key=<ingest license key>" \
cargo run -p theodore-desktop
```

EU accounts use `https://otlp.eu01.nr-data.net`. Logs arrive with `service.name=theodore`,
`service.instance.id=<install id>`, `service.version`, `vcs.ref.head.revision` (the commit),
`deployment.environment.name` (the build environment), `theodore.update_channel`, `os.type` and
`host.arch`, signed in also `enduser.id` ("Who a record is from"), and correlate with traces by
trace id.

### PostHog

```sh
THEODORE_POSTHOG_HOST=https://eu.i.posthog.com THEODORE_POSTHOG_KEY=phc_… cargo run -p theodore-desktop
```

Events go to `/batch/` in batches of up to 50 (or every 30 s), retried with backoff on 5xx/429
and network errors, dropped on another 4xx or after 4 attempts.

Either way, choose "Help improve Theodore" in onboarding or flip the switches in Settings —
nothing is sent before that.

### Account deletion: the PostHog person

Deleting a Theodore account (docs/cloud.md "Account deletion") deletes its PostHog person and
events too, from the cloud, since the apps hold only the public project key:

```text
DELETE /v1/account ─▶ … ─▶ POSTHOG_PERSONAL_API_KEY + POSTHOG_PROJECT_ID set? no ─▶ skipped
  ─▶ GET  <POSTHOG_API_HOST>/api/projects/<project>/persons/?distinct_id=<user_…>
  ─▶ each: DELETE …/persons/<uuid>/?delete_events=true        (5 s each; 404 = done)
  ─▶ any failure ─▶ log `cloud.account_delete posthog <kind>`, the deletion goes on
  ─▶ WorkOS user deleted, last
```

| Worker setting | Kind | Value |
| --- | --- | --- |
| `POSTHOG_PERSONAL_API_KEY` | secret | a personal API key with the `person:write` scope |
| `POSTHOG_PROJECT_ID` | var | the project the apps send to |
| `POSTHOG_API_HOST` | var, optional | default `https://us.posthog.com` (EU: `https://eu.posthog.com`) |

Without them nothing reaches PostHog and the person stays until deleted by hand. Events sent
anonymously, before a sign-in or without usage consent 2, were never linked to the user and
aren't touched. New Relic has no per-person delete: its records carry `enduser.id` only with
error-report consent 2 and age out with the account's retention.

## Cloud

The Worker in `cloud/` (`docs/cloud.md`) has the same shape in miniature:
one structured record, one redaction, two sinks. Code: `cloud/src/telemetry/`
(`log.ts` the logger, `redact.ts` the rules, `otlp.ts` the export,
`relay.ts` the app's relay, `http.ts` the request line).

```text
Worker, OrgHub ─▶ log.info / warn / error / exception ─▶ redaction ─┬─▶ console (Workers Logs)   everything, always
                                                                    └─▶ OTLP ─▶ New Relic        warn, error, and the
                                                                        service.name theodore-cloud   info events below
phone / web app ─▶ POST /v1/telemetry/logs ─▶ checked, redacted again ─▶ OTLP ─▶ New Relic
                                                                        the app's own resource (service.name theodore-mobile)
```

Both need `THEODORE_OTLP_ENDPOINT` (a `wrangler.toml` var per environment,
`https://otlp.nr-data.net`) **and** the Worker secret `THEODORE_OTLP_HEADERS`
(`api-key=<ingest license key>`; set per environment with `wrangler secret
put`, or by the deploy steps pending in `docs/cloud.md` "Environments and
secrets"). Either missing: nothing leaves the Worker, the
relay still answers `202` and drops, so local dev needs no key. Records are
batched (at most 200 queued, the oldest dropped) and sent on
`ctx.waitUntil` after each request, socket message or alarm, coalesced over
500 ms; a failed send is logged locally and not retried.
`deployment.environment.name` is the `THEODORE_ENV` var (`staging`,
`production`, `local`); `cloud.region` is the Cloudflare colo that handled a
relayed request.

### What the cloud logs

Info for the operational picture, warn and error for failures; every line
lists ids, kinds, codes and numbers, nothing a person wrote.

| Event | Level | Fields | Remote |
|---|---|---|---|
| `http request` | info | `route` (a fixed label, `other` for unknown paths), `method`, `status`, `ms`, `device_kind` (`mobile`, `web`, `desktop`, `mcp`, from the origin, user agent or path), `error.code` on a 4xx/5xx | yes |
| `auth failed` | info | `code`, `reason` (the cloud's own static words) | yes |
| `rate limited` | info | `bucket` (`public`, `user`, `telemetry`, `fleet`), the connection's ids on `fleet` | yes |
| `quota hit` | info | `code` (`fleet.too_many_devices`, `fleet.too_many_connections`, `fleet.too_many_spaces`, `fleet.busy`), `op`, the connection's ids | yes |
| `fleet connected` | info | `user_id`, `org_id`, `device_id`, `device_kind`, `protocol`, `os`, `app_version`, `new_device` | yes |
| `fleet disconnected` | info | the same ids, `by` (`device` with its `close_code`; `cloud` with `code` and `close_code`), `phase` | yes |
| `fleet device adopted` | info | the same ids, `previous` (earlier ids taken over), `spaces` (moved to the new id; docs/fleet.md "A device id changes") | yes |
| `fleet request` | info | `op`, `via` (`ws`, `http`), `outcome` (`routed`, `refused`, `error`), `code`, `origin_kind`, `ms` | yes |
| `fleet reply` | info | `user_id`, `op`, `ms` (routed → replied: what the target took), `outcome` (`ok`, `err`), `delivered`, `reply_bytes` | no |
| `fleet reply slow or undelivered` | warn | the same, with `code`: `fleet.slow_reply` (the target took ≥ 5 s; the phone waits 15 s) or `fleet.reply_undelivered` (the origin was offline; kept for its next welcome) | yes |
| `fleet reply not routed` | warn | `user_id`, `code` (`fleet.reply_unmatched`), `reason` (`no such request`: usually a reply after the request's 2 min window) | yes |
| `push sent` | info | `provider` (`expo`), `kind` (`ask`, `finished`, `confirm`), `sent`, `ok`, `unregistered`, `failed` | yes |
| `push failed` | warn / error | `provider`, `count`, `status` or the exception | yes |
| `telemetry relayed` | info | `service`, `records`, `dropped`, `signed_in`, `forwarded` | yes |
| `telemetry export failed`, `telemetry relay failed` | warn | `records`, `status`, `kind` (local only for the export: it can't send itself) | — |
| `request failed` | warn | `code`, `status`, `reason` (a 5xx the cloud answered) | yes |
| `fleet alarm stuck` | warn | `terms` (the hub tables still due after an alarm, comma-separated), `late_ms`, `code`; the alarm retries in 30 s instead of at once | yes |
| `fleet alarm step failed` | error | `step` (`close expired connection`, `escalate question`, …), `error.kind`, `error.message`, `error.stack`, `code` | yes |
| `internal error`, `fleet internal error`, `http request failed` | error | `error.kind`, `error.message`, `error.stack`, `code` | yes |

Only warn, error and the info events marked remote reach New Relic
(`REMOTE_INFO` in `log.ts`); other info lines stay in Workers Logs.

### Redaction, cloud side

`redact.ts` applies to every record before either sink, and to what the
relay forwards:

- **Credential fields** (`token`, `*_token`, `secret`, `password`,
  `authorization`, `cookie`, `nonce`, `signature`, `api_key`, `*_key` but
  `public_key` / `target_key`) → `[redacted]`.
- **Content fields** (`body`, `text`, `message`, `goal`, `envelope`,
  `question(s)`, `answer(s)`, `title`, `description`, `prompt`, `reply`,
  `content`, `data`, `info`, `name`, `email`, `options`, …) →
  `[omitted: N bytes]`; `error.message` is kept, redacted.
- **Secrets in any text** (JWTs, `Bearer …`, GitHub / GitLab / Atlassian /
  WorkOS / model-provider / AWS / Slack / Google / npm tokens, Expo push
  tokens, passwords in URLs, `code=` / `token=` / `key=` … pairs, private
  keys) → `[redacted]`; **emails** → `<email:hash>`; strings cut at 2 KB
  (stacks 8 KB).
- **Remote only:** fields naming a user, account or org (`user_id`,
  `org_id`, `enduser.id`, `sub`) → `h:<FNV-1a 64 hash>`, the same hash for
  the same id, so one user's lines still group and an operator who knows
  an id can look it up. Device ids stay. Workers Logs keep the ids.

`test/telemetry-log.test.ts` and `test/telemetry-hub.test.ts` check that a
token, a nonce, a public key, an email or a goal never reaches a sink.

### The relay: `POST /v1/telemetry/logs`

The phone and web app hold no New Relic key: their error log goes through
the cloud, which checks every field and never trusts the client.

```text
{ records: [{ ts (ms), level: warn | error, msg ≤ 2000, attrs: ≤ 30 keys ≤ 64 chars,
              values string ≤ 2000 | number | boolean }] 1–100,
  resource: { service.name: theodore-mobile | theodore-web, service.version, os.type,
              os.version, deployment.environment.name, service.instance.id, enduser.id? } }
  ≤ 64 KiB, Authorization: Bearer <access JWT> optional
  ─▶ a token given: verified as for /v1/fleet/request (401 if bad), RL_USER
     none: RL_TELEMETRY, 10 / min per client IP
  ─▶ body not an object, no / empty / > 100 records, unknown service.name ─▶ 400 cloud.bad_request
  ─▶ a record with another level, a non-string msg, not an object ─▶ dropped (counted)
     ts missing, not a number, > 5 min ahead or > 30 days back ─▶ now
     unknown record / resource fields, oversized keys or values, non-primitive values ─▶ dropped
     msg and strings ─▶ the same secret and email redaction as the cloud's own lines
     enduser.id ─▶ kept only when it equals the token's user (and is a user_… id), else dropped
  ─▶ + theodore.relay = true, cloud.region = <colo> on every record
  ─▶ 202 { accepted: N } at once; the batch goes on ctx.waitUntil as OTLP logs under
     the app's resource (scope theodore-relay); no OTLP target ─▶ dropped
```

CORS as the other web app routes (`WEB_ORIGINS`). The app never retries: a
`202` is final, a `4xx` means the batch was malformed. Tests:
`test/telemetry-relay.test.ts`, `test/telemetry-otlp.test.ts`.

## The local log

`<data dir>/logs/theodore.jsonl` (`~/.theodore/logs/` in production, `~/.theodore-<env>/logs/` in
other builds, `~/.theodore-sandbox/logs/` in sandbox mode): one JSON object per line — `ts`, `level`, `target`, `kind`, `msg`, `spans`, then
the fields (`op_id`, `cmd`, `error.code`, …). Rotated daily and at 10 MB into
`theodore-<date>-<time>.jsonl`, at most 9 old files and 50 MB in total.

```sh
cd ~/.theodore/logs
jq -c 'select(.level == "error" or .level == "warn")' theodore.jsonl     # problems
jq -c 'select(."error.code" == "agent.crashed") | {ts, agent, exit_code, stderr_tail}' theodore.jsonl
jq -c 'select(.op_id == "3f9c0a1b2c3d4e5f")' theodore*.jsonl              # one operation, end to end
jq -r 'select(.kind == "product") | .event' theodore.jsonl | sort | uniq -c
tail -f theodore.jsonl | jq -c '{ts, level, msg, "error.code"}'
```

## Report a problem

Settings → About & updates, Help → Report a Problem…, the account menu, the "Something went
wrong" screen, or a chat ("Report from a chat" below). One dialog, three modes:

| Mode | Sends | Where |
|---|---|---|
| **Open an issue** | title, comment, app-info table | a **public** issue on GitHub, as you |
| **Open an issue with logs** | the same + the newest redacted log lines, folded in `<details>` | the same |
| **Save logs only** | nothing | a zip on disk for you to attach yourself |

```text
issue_target ─▶ repo + @login, or why not ─▶ modes 1–2 enabled / disabled with that reason
preview_issue(title, comment, with_logs) ─▶ draft id + the exact body  (app info, log lines kept)
submit_issue(…, draft) ─▶ POST /repos/{owner}/{repo}/issues, label from-app ─▶ #N + link
                          └─ label refused (422/403) ─▶ once more without it
```

- **Issues** go to `JeanIsahakyan/theodore` — or `THEODORE_FEEDBACK_REPO` (`owner/name`) at build
  time, or the `report.github_repo` setting (for a scratch repo). They are posted with your own
  GitHub token (keychain → `gh` → `GITHUB_TOKEN`, as everywhere); the dialog says "Posted publicly
  as @login on github.com/…" and requires a title and a comment.
- **App info** in an issue: version, update channel, commit, build environment and date, macOS
  version, architecture. No install id, no account, no agent CLIs, no paths.
- **Logs** in an issue are the zip's lines — the same files, the same remote-rule redaction
  (`report::log_tail`) — but only the newest ones: GitHub caps a body at 65,536 characters, so
  the logs get what the comment and table leave, and the summary says how many older lines were
  cut. A fence longer than any backtick run in them keeps a log line from closing it.
- **Preview** shows the body exactly as posted (logs folded). The post reuses the preview's draft,
  so it sends the app info and log lines the preview showed; the draft is dropped after posting.
- **No GitHub sign-in, sandbox or fixture runs**: modes 1–2 are disabled with a one-line reason;
  sandbox and fixture runs have no issue tracker at all, so they can't reach GitHub even if asked.
  Errors show inline: an expired token reads "GitHub sign-in expired …".
- **GitHub can't be checked** (rate limit, network, a 5xx, signed out): modes 1–2 wait with the
  reason — a rate limit says how long, from GitHub's reset time ("… Try again in 12 minutes.") —
  and **Retry**, which asks again and keeps the title, comment, files and a chat's draft. The
  cause is logged as a warning (`error.code`, e.g. `host.rate_limited`).
- **The zip** (`Save logs only`): `<tmp>/theodore-reports/theodore-report-<stamp>.zip` with
  `app-info.json` (version, commit, build environment and date, OS, agent CLI versions) and the
  newest logs up to 20 MB, redacted again with the remote rules (repository names and paths
  hashed). The dialog lists the files for review, then **Reveal in Finder** or **Copy summary**.
- Either way, `problem_reported` records only the mode, never the text or the issue.

### My reports

An issue the dialog opened is remembered, then followed with the same GitHub token: Settings →
About & updates lists it under **My reports** (status, comments, last activity; a click opens
the issue), and a change says so.

```text
submit_issue ─▶ #N ─▶ `report` row (synced, keyed owner/name#N), status open
poller: 20 s after start, then every 30 min (online, signed in)
  issue_status (GraphQL): state, close reason, comments, last commenter, ClosedEvent.closer
    closer = merged PR (its merge commit) or a commit ─▶ fix commit
  fixed + fix commit ─▶ first_release_with: v* releases oldest first (REST),
                        compare <sha>...<tag> = ahead|identical ─▶ released in <tag>
                        (the newest one first: one compare while none has it)
  changed ─▶ row written ─▶ ReportUpdate ─▶ toast "Open"; window in the background:
                                            a notification, a click opens the issue
```

| Change | Says |
|---|---|
| A comment by anyone but the reporter | New reply on your report #N |
| Closed as completed | Your report #N is fixed in #57 (or "was closed as fixed") |
| Its fix in a release newer than this build | Your report #N is fixed in 0.1.7: update to get it |
| Its fix in this build | Your report #N is fixed in this version — said once per version, also after an update, offline too |
| Its fix in an older build | Your report #N was fixed in 0.1.7: you have it |
| Closed as not planned / duplicate | Your report #N was closed as not planned / as a duplicate |
| Reopened | Your report #N was reopened |

- Followed: open reports; closed ones for 30 days after closing; a fix with a commit but no
  release yet for 180 days.
- Only reports filed from this install, from the version that added this on: older issues aren't
  matched. Sandbox and fixture runs post none, so they follow none.
- Nothing about it is a product event; the log has `report changed` with the number and status.

### Report from a chat

The same dialog, opened on one conversation — a space's chat or a PR's AI panel — instead of the
whole app. Three ways in, one path:

```text
"Report this" under a reply ─┐
/report <what went wrong>  ──┴─▶ draft_report ─▶ ReportDraft (memory) ─▶ report_draft event
                                    nothing sent                          └─▶ the dialog, prefilled
dialog ─▶ preview_issue / submit_issue { context: <draft id> } ─▶ the conversation, read now

agent ─▶ report_problem (MCP) ─▶ report.agent_auto on (default)
           │                       limits ─▶ draft (redacted, memory) ─▶ the same body as Send
           │                       ─▶ an open issue, same problem?  yes ─▶ comment on it
           │                                                        no  ─▶ new issue (label from-app)
           │                       ─▶ #N + link back to the agent; toast "Open" for you
           └─ report.agent_auto off, or no tracker (sandbox, fixtures) ─▶ draft_report: the dialog
```

- **"Report this"** sits under every stored agent reply (next to Retry on a failed one; not on
  one you stopped); `/report …` in either composer drafts about the chat's latest reply with
  the rest of the line as the comment — it never reaches the agent (a skill of yours named
  `report` still does).
- **`report_problem { title, description, scope, include_logs }`** is a tool on Theodore's MCP
  server for chats only: a space turn (`space-tools`) or an AI panel question (`review-tools`
  with an `ask:` run); skill and fix runs never see it. **It files the issue itself**: the
  same `submit_issue` body (app info, the conversation, that run's redacted logs), posted
  publicly with your GitHub token, and returns `{ number, url, existing }` for the agent to tell
  you. Title and description are required. **A toast** (`report_update`: "Your agent reported
  the problem: #N", **Open**; a system notification when the window is in the background) shows
  the link, and the issue lands in **My reports**. Setting **`report.agent_auto`** (Settings →
  "Let agents report problems directly", `user` scope, default on): off brings back the review
  window — the agent drafts, the dialog opens with its title and comment ("drafted by the
  agent"), the agent is told it cannot send, and only **Open issue** posts. The window is also
  what a run without a tracker (sandbox, fixtures) gets. Against a prompt injection that tells
  the agent to report:

  | Guard | How |
  |---|---|
  | One report per turn | a run reports once; a second call is refused (the last 256 runs remembered). A refused call (no title or comment, daily limit) doesn't spend it; a failed filing does |
  | A daily limit | at most 5 filed (or added) per chat per rolling day (`MAX_FILED_PER_DAY`), in memory: a restart resets it |
  | No duplicates | before posting, open issues are searched: an error code (`app.start_failed`) in the report's title or comment, else the title's words, in `in:title,body` / `in:title`. A hit whose title or body names the code, or shares 60% of the title words, gets the report as a comment (`Seen again — …`, the same body) instead of a new issue, and the agent is told it was already reported. Nothing is merged or closed. The window's own Send never does this |
  | Nothing partial | the search, the redaction and the body come first; the one write (the issue or the comment) is last. A failed search, an over-long body or a network error returns `nothing was filed: …` to the agent and posts nothing |
  | No secrets in its text | title and comment redacted (`Redactor::text`) and stored secrets masked (`••••$NAME`) before they reach the body, like the conversation and the logs |
  | No pings | its comment's `@login`, `#12`, `owner/repo#12`, `GH-12` and issue links become inline code |
  | Bounded | title 256 chars, comment 20,000 |
  | Never over your window | in the review mode, with any dialog open the draft waits: a toast offers it now (**Review**), and it opens by itself when that dialog closes. Several wait in turn |
- **Scope**: `turn` (default) — your message as the agent got it (a `/skill` expanded, attached
  files listed by path), the reply, its tool calls one line each (folded), the error; `message`
  — that message alone; `space` / `review` — the conversation's header only, no message text.
- **The context table**: where (`Space turn 3 of 5`, `AI panel reply 2 of 4`), scope, who
  drafted it, agent CLI and version, model, effort, mode, status, when sent, how long it took,
  files changed and tool calls (counts), the run id. No space, project, repo or branch names.
  The model is the one the run was sent — the space's, else the `agents.<id>.model` setting at
  the time, else the CLI's default — recorded on its reply when the run starts, so a later
  settings change doesn't rewrite it; a reply from before that was recorded says `unknown`.
  Each value is inline code, so nothing in one (a model name, a space's error) mentions, links
  or cross-references.
- **Logs** in a chat report are that run's only: every record of a space turn or an AI panel
  question carries `run_id` from its span (`space_turn`, `chat_run`), and `report::run_logs`
  keeps just those, redacted like the other issue logs. A reply from before runs were recorded
  has none, and no app logs stand in for them.
- **Redaction and caps**: the conversation keeps paths and names readable, as in the chat, but
  secrets, emails and the home directory are redacted (`Redactor::text`); every text is fenced
  (nothing in it renders or @mentions anyone; backticks or tildes, whichever the text can't
  close with less) and capped (prompt 4 KB, reply 8 KB, error 2 KB, 40 tool calls of 200 bytes,
  24 table rows). The whole block stays under 40 KB whatever is in it (`issue::MAX_CONTEXT`),
  so the comment and logs keep room under GitHub's 65,536; a comment that doesn't fit next to
  it is refused with "shorten the comment or leave the conversation out", never cut or sent
  over the cap.
- **What you see is what goes**: the preview opens at once with the conversation unfolded;
  **Include the conversation** unticked makes it the plain report. The draft is read when the
  dialog first previews it — a turn still running when the agent drafted shows how far it got —
  and the post sends exactly that preview: while the preview is open, **Open issue** waits
  until it shows the current mode. Drafts live in memory (the last 16) and expire.

### Attachments

Screenshots and files go with a report the way they go with a chat message — 📎, paste (⌘V)
or drop on the comment, saved by `save_attachment`, shown as chips (hover an image for the photo) — but
Theodore never uploads them. GitHub has no API for issue attachments, and the other ways cost
the reporter more than they give:

| Option | Why not |
|---|---|
| GitHub's own upload (`user-attachments`) | web only: needs a browser session, not a token |
| A gist under the reporter's account | the gist API takes text only; binary needs a git push and the `gist` scope, which Theodore's sign-in (`repo`, `read:org`) doesn't ask for; and secret gists are public by URL |
| A branch or repo | no write access to Theodore's repo; a public fork or repo in the reporter's account just for screenshots is a lasting public side effect |
| **The browser, after the issue opens** | chosen: works for every reporter, no new scope, and the user sees each file in GitHub's own editor before it goes |

```text
📎 / ⌘V / drop ─▶ save_attachment ─▶ chips in the dialog ("Theodore doesn't upload these")
preview ─▶ "Not in the issue: N files (…)"
Open issue ─▶ the text, as today ─▶ "Add your N files" ─▶ Show files and open the issue
   └─▶ stage_report_files(ids) ─▶ <tmp>/theodore-reports/theodore-files-<id>/ ─▶ Finder
   └─▶ the issue in the browser ─▶ the user drops them into a comment ─▶ GitHub renders them
```

- Nothing is copied or opened before **Show files and open the issue**; `stage_report_files`
  copies only saved attachments by id, into the reports folder (`reveal_report` shows nothing
  else).
- Not in **Save logs only**'s zip, and not available signed out (`save_attachment` waits for
  sign-in like every local write).

## Mobile

The Expo app (`mobile/`, docs/mobile.md) does the same in TypeScript:
`mobile/src/telemetry/`. One record (`log.ts`), one redaction step
(`redact.ts`), three sinks, every remote one behind the user's choice.

```text
log.info / warn / error(msg, fields) ─┐
track(event, props)   kind="product"  ─┼─▶ redact (local) ─▶ ring   always, on the device
reportError(code, e)  kind="error"    ─┘       │             (files on native, IndexedDB on web)
JS errors: ErrorUtils / window.onerror /       ├─▶ redact (remote: names and paths hashed)
unhandledrejection / ErrorBoundary             │     ├─▶ PostHog  product, "Share usage data"
                                               │     └─▶ cloud relay ─▶ New Relic
                                               │          warn + error, "Send error reports"
no choice recorded ─▶ nothing sent, nothing queued; a switch off ─▶ its queue dropped
```

| | Local log (`ring.ts`) | Error reports (`relay.ts`) | Usage data (`posthog.ts`) |
|---|---|---|---|
| Levels | info+ (debug in dev builds) | warn, error, JS errors | product events |
| Where | the last 2000 records, ≤ 1 MB, in the app's data storage; leaves the device only through Settings → About → Copy / Share diagnostics | `POST <cloud>/v1/telemetry/logs`, the cloud adds the New Relic key (docs/cloud.md) | `POST <host>/batch/`, plain HTTPS, no SDK |
| Names (project, computer, branch, paths) | kept | `h:<hash>` / `<path:hash>` (hashed with the install id) | never present (the catalog has no such property) |
| Identifier | none | `service.instance.id` = install id; `enduser.id` = `user_…` only with error-report consent 2 | `distinct_id` = `user_…` with usage consent 2, else an anonymous id |
| Batches | written 2 s after a change, at once in the background | ≤ 25 records or 10 s, ≤ 64 KB a request, `Authorization: Bearer <session JWT>` when signed in | 50 or 30 s |
| Retries | — | backoff on 5xx / 429 / network, 4 attempts; dropped on another 4xx, over 300 queued or after 30 min offline | the same, 500 queued |

- **Catalog**: `mobile/src/telemetry/catalog.ts` lists every product event with
  the properties it may carry; `track()` drops anything else at runtime and a
  test checks every call names a listed event. Values are counts, durations,
  flags, codes or values from a fixed set; no property may carry text. The list
  is what Settings → Privacy → What's collected shows. Every event also carries
  `app_version`, `channel` (`store`, `web`, `dev`), `platform`, `os`, `os_version`,
  `build` (the commit, when CI passed `EXPO_PUBLIC_THEODORE_GIT_SHA`), `build_env`
  and `$geoip_disable: true`.
- **What is instrumented**: app start (cold / warm), sign-in and out, org switch,
  the fleet link (connect with the welcome latency and attempts, disconnect with
  its reason, protocol), every fleet request (op, target kind, latency, outcome
  `ok` / `refused` / `timeout` + code, over the socket or HTTP; never the text),
  push registration and notification actions, screen views (route names only),
  the Home start flow (computer kind, mode, agent, model, effort, latency,
  refusal code), sends (queued or not, latency, retries, surface), answers, plan
  approvals, picks, sheets, the activity strip, sub-space opens and read
  failures, saved-spaces restore (count, ms), the cloud's list of this
  device's spaces after a welcome (`my_spaces_listed`: count, added),
  archived spaces that never got a title dropped (`untitled_archived_dropped`:
  count), trust changes, archive from the
  phone (`space_archived`: `action` archive / unarchive, `surface` `row_menu`:
  the drawer row's long-press menu, or `merged_chip`: the space screen's
  "Merged #n" chip, whether the space was stopped first,
  outcome, code), diagnostics exports,
  JS errors (`ui.uncaught`, `ui.unhandled_rejection`, `ui.render_crash`), and
  the device's fleet identity at warn: `fleet.key_generated` (a device key
  made, with `reason` and whether two stores raced) and
  `fleet.device_id_changed` (the cloud gave this device another id than it
  had, once per change: ids already adopted into the current id don't repeat it: `previous` ids named in its `adopt`, `spaces` kept, `reason`), and
  at info `fleet.pin_moved` (a pinned device listed under a new id with the
  same key: the pin follows it, `device_id`, `previous`; the desktop logs
  the same code). The
  file flows (protocol v8) have their events in the catalog (`file_attached`,
  `file_uploaded`, `file_viewed`: kind, size, chunks, latency, outcome, and for
  `file_viewed` the `surface`: `viewer` or `step_thumbnail`, an image the agent
  read drawn in its step row; never a name).
- **Redaction** (`redact.ts`, tested): the desktop's rules in TypeScript. Secrets
  in any text (GitHub, GitLab, Atlassian, WorkOS, model-provider, AWS, Slack,
  Google, npm and PostHog keys, Expo push tokens, JWTs, private keys, `Bearer`,
  header and query-parameter values, `token=`-style pairs, `*_KEY=` assignments),
  emails → `<email:hash>`, credential fields → `[redacted]`, content fields
  (`text`, `goal`, `message`, `title`, `name`, `email`, `reply`, …) →
  `[omitted: N bytes]`, long values cut. Remote only: fields naming a project,
  space, device, host, branch, path, URL, login, user or account → `h:<hash>`;
  our own ids (`dev_…`, `rs_…`, `req_…`, `user_…`) stay.
- **Operation ids**: a fleet request's `req_…` is its `op_id` from "fleet request
  sent" to "fleet request done / failed"; a start from Home uses its pending
  route id.
- **The choice**: the same words as the desktop ("Help improve Theodore", "Share
  usage data", "Send error reports", "What's collected"), asked once after
  sign-in as a card on Home while a sink can send and no choice is recorded;
  changeable under Settings → Privacy, each switch independent; stored per
  install (`theodore.telemetry.choice`), kept across sign-out. Turning a switch
  on is consent 2; the app never had older words, so there is no "ask again"
  prompt.
- **Identity**: `theodore.telemetry.install_id` (never changes: the hashing key,
  `service.instance.id`), `theodore.telemetry.anon_id` (absent, so the install
  id, until linking starts or the first sign-out; sign-out makes a new one),
  the account's `user_…` from the session (`set_account` refuses anything else).
  Sign-in with usage consent 2 ─▶ `$identify {distinct_id: user_…,
  $anon_distinct_id, $set: build facts}`, once per account and run.
- **Config**: `EXPO_PUBLIC_THEODORE_POSTHOG_KEY` / `_HOST` at build time (empty
  key: no usage sink, the switch reads "Not configured in this build"); the relay
  is `EXPO_PUBLIC_CLOUD_URL`, so error reports are always available;
  `EXPO_PUBLIC_THEODORE_BUILD_ENV`. CI passes the repository's
  `THEODORE_POSTHOG_KEY` / `_HOST` to the web build (`mobile-web.yml`) and into
  the EAS production profile's env (`release.yml` `ios`); by hand,
  `eas env:create` or the same env on `eas build` (docs/releasing.md "Mobile and
  web"). No key is committed; the New Relic key never reaches the app.
- **Export**: Settings → About → Copy diagnostics / Share diagnostics: an
  app-info header and the ring as JSONL, redacted again with the remote rules.

## UI errors

`window.onerror`, `unhandledrejection` and the top-level error boundary forward to `log_client`
(deduped and rate-limited in the UI and again in the core): message, stack, React component stack,
the route name only, and the failed command's `op_id` when there is one.
