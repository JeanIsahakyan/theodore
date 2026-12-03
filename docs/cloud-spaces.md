# Cloud spaces — a space that runs in Theodore's cloud

A space whose agent runs in a Cloudflare Container instead of on one of
your computers, so it keeps going while your Mac is off or away. To every
other device it is a space on one more computer: **Theodore Cloud**, a
fleet device of kind `cloud` (protocol 15). Mirrors, questions, the queue,
checkpoints and shipping are the ones `docs/fleet.md` and `docs/spaces.md`
already describe.

```
phone / desktop ─WSS─▶ Worker ─▶ OrgHub (one per org)
                                   ├─ CloudDevice: the user's cloud device (kind cloud), in process
                                   │    start_space ─▶ checks ─▶ CloudPlans.canStart ─▶ CloudLauncher.launch
                                   │                                                       │
                                   │    SpaceContainer DO (one per cloud space, idFromName(rs_…)) ◀┘
                                   │      ├─ env: shard token, device key, repo token, agent tokens
                                   │      ├─ start / sleep / stop, usage segments ─▶ CloudPlans.usage
                                   │      ▼
                                   │    container (cloud/containers/space/Dockerfile)
                                   │      theodore-host (apps/host: crates/app, no Tauri, no keychain)
                                   │      ├─ git clone github.com/<owner>/<repo> (App installation token)
                                   │      ├─ claude / codex / gemini with the user's own token
                                   │      └─ checkpoints ─▶ refs/theodore/cloud/<rs_…> on GitHub
                                   │                       state bundle ─▶ R2 (CLOUD_STATE)
                                   └─ shard socket ◀── WSS, Bearer tcs1.… (one space only) ──┘
```

Status: built and tested against fakes (see "Parts", and "Not yet" for
what's left). Nothing is deployed: the Worker needs the secrets, buckets
and image in "Turning it on" first, and `CLOUD_SPACES` is off by default.
How the container's host works: `docs/cloud-host.md`; the Worker's
container, hub and vault routes: `docs/cloud.md`.

## The cloud device

One per (user, org), made the first time the cloud lists it: an ed25519
key made in the cloud, its private half kept only wrapped under
`CLOUD_KEY_WRAP` (as the MCP device's under `MCP_KEY_WRAP`, docs/fleet.md
"The MCP device"), registered in the hub as a device of kind `cloud` named
"Theodore Cloud". Its "socket" is in process, like the MCP device's.

| | Computer | MCP device | Cloud device |
| --- | --- | --- | --- |
| Target of requests | yes | never | yes |
| Key | the computer's keychain | wrapped in the cloud | wrapped in the cloud, unwrapped into the space's container |
| A person there | yes (desktop) | — | never: a daemon's rules (an `mcp` Edit / Run is `fleet.denied`) |
| Hosts spaces | its own processes | — | one container per space, each a **shard** |
| `DeviceInfo.projects` | its projects | — | `github:<owner>/<repo>` the App can reach and the user can push to |
| `DeviceInfo.cloud` | `null` | `null` | `CloudOffer`: sizes, plan hours, running, agents connected |
| Listed to | protocol ≥ 3 | protocol ≥ 5 | protocol ≥ 15 only, and only with `CLOUD_SPACES=1` |

### Trust

The cloud runs the host, so a cloud space is exactly as trustworthy as
the cloud. The fleet's guards still hold for everything *else*: the cloud
device can't reach a computer that doesn't trust it, and its spaces can't
read your computers' spaces.

```
your device ─▶ Devices: "Theodore Cloud" (cloud icon), fingerprint shown,
               "Its key is held by the Theodore cloud" ─▶ Trust ─▶ pinned
               (the pickers offer "Run in the cloud" only once pinned)
container host ─▶ trusts the user's devices as the hub lists them when the
               container starts (kinds desktop / daemon / mobile / web, same
               user; never mcp, never another user's): THEODORE_TRUSTED_DEVICES
             ─▶ and the user's automation device, once automation asked for
               the cloud host (ensureHost): kind mcp, auto "edit", never Run
```

| Guard | Holds |
| --- | --- |
| A computer never trusts the cloud device on its own: it's a device like any other, pinned by a person, and `fleet.accept_remote` / `max_mode` still apply. The cloud device makes no requests of its own in v1 (its spaces' fleet tools are read-only, as a hosted space's) | the computer |
| One container per space, never shared: the DO is `idFromName(<rs_ id>)`, the space id is a 128-bit random the origin made, and the shard token names exactly that (user, org, space, device) | the cloud |
| A shard socket may host only the space its token names: a hello with another `shard`, a `space_event` / `reply` / `ask` for another space ─▶ `fleet.not_yours`, closed | the hub |
| The user's agent tokens live only in the vault (encrypted), in the container's env and in the agent's process; never in a log, a route's answer, the state bundle or a mirrored row | vault + host |
| The host strips its own secrets (`THEODORE_SHARD_TOKEN`, `THEODORE_DEVICE_SEED`, `THEODORE_GIT_TOKEN`) from every child's env; agents get only their own provider's token | host |
| Egress: `allowedHosts` = the cloud's own host, `github.com`, `*.githubusercontent.com`, `api.github.com`, the agents' APIs (`api.anthropic.com`, `claude.ai`, `console.anthropic.com`, `statsig.anthropic.com`, `api.openai.com`, `chatgpt.com`, `auth.openai.com`, `generativelanguage.googleapis.com`, `oauth2.googleapis.com`, `cloudcode-pa.googleapis.com`) and the package registries (`registry.npmjs.org`, `crates.io`, `static.crates.io`, `index.crates.io`, `pypi.org`, `files.pythonhosted.org`); everything else answers 520 | Containers egress (`enableInternet = false` + `allowedHosts`) |

## Shards: one device, one socket per space

The hub keeps one `devices` row for the cloud device and, per cloud space,
one shard connection. Routing that names a space goes to its shard; the
rest is the CloudDevice's (in process).

```
container ─GET /v1/fleet/ws, Authorization: Bearer tcs1.<claims>.<hmac>─▶ Worker
  verifyShardToken(CLOUD_SHARD_SECRET) ─▶ claims {user, org, space, device, exp_ms}
  ─▶ OrgHub(org) + caller {userId: user, shard: space}
  ─▶ challenge ─▶ hello{protocol 15, device_id = claims.device, kind cloud,
                        shard = claims.space, public key = the cloud device's}
  ─▶ welcome{device_id, generation (per shard), resume{space: last seq}}
  ─▶ pending requests for that space (start included) delivered, claimed by
     the shard's generation, replies signed with the cloud device key
token near exp ─▶ host POST /v1/cloud/shard/refresh (Bearer the current one)
               ─▶ a new token ─▶ reauth{access_token} on the socket
```

| Frame from a shard | Hub |
| --- | --- |
| `hello` | only with a shard token; `device_id`, `public_key` = the cloud device's; `shard` = the token's space |
| `space_event`, `ask`, `ask_resolved`, `reply`, `claim` | only for its own space (`fleet.not_yours` otherwise) |
| `request` (an agent's fleet tool) | refused `fleet.invalid`: a cloud space starts nothing on other devices in v1 |
| `announce` | ignored: the CloudDevice owns `DeviceInfo` |

A request to the cloud device:

| Op | Goes to |
| --- | --- |
| `start_space` | the CloudDevice: "Start" below |
| `send`, `stop`, `answer`, `queued_message`, `archive_space`, `read_file`, `read_space`, `ask_space`, `send_to`, `answer_space` naming an `rs_` space it hosts | that space's shard; not connected ─▶ the CloudDevice wakes it (`launch`), the request waits as for a device in its 10 s grace, extended to `CLOUD_WAKE_MS` (90 s) |
| `unarchive_space` | the CloudDevice: wakes the container with `resume` |
| `list_spaces` | the CloudDevice answers from the hub's rows (its cloud spaces, newest first), signed with the cloud key |
| `merge_child`, `confirm`, `set_mcp_auto` | `fleet.invalid` |

The device is "online" to the user's devices while cloud spaces are on:
its `devices` row shows online whenever `CLOUD_SPACES=1`, with
`last_seen_ms` = now; a shard's socket coming and going changes nothing
there.

## Start

```
origin ─sign─▶ request{target_key = cloud pin, op: start_space{space, project_id,
               goal, mode, agent?, model?, effort?, machine?}}
hub ─▶ CloudDevice:
  origin is the same user, not mcp (mcp ─▶ fleet.denied, as a daemon)
  project_id = github:<owner>/<repo>, an installation of the App reaches it,
    the user's GitHub login (vault) has push there ─▶ else fleet.unknown_project
  agent (named, or the first connected) has a token in the vault ─▶ else fleet.agent_unavailable
  machine (named, else the plan's default) ─▶ running (the user's live containers)
  ─▶ CloudPlans.canStart{user, org, machine, running} ─▶ {ok: false} ─▶ refused{fleet.quota_exceeded}
  ─▶ CloudLauncher.launch(LaunchSpec) ─▶ {ok: false} ─▶ refused{code}
  ─▶ the request stays pending for the space (grace CLOUD_WAKE_MS)
SpaceContainer(idFromName(rs_)) ─▶ env (below) ─▶ container start ─▶ usage segment opens
container: theodore-host ─▶ restore (none: a fresh clone) ─▶ dial the hub as the shard
hub ─▶ shard: request{envelope, generation} ─▶ the host's usual gate (pin of the origin
       from THEODORE_TRUSTED_DEVICES, target_key = its key, fresh, accept_remote on,
       max_mode run, project = the clone, agent listed) ─▶ claim ─▶ create_space
       ─▶ reply, signed ─▶ origin ─▶ "runs on Theodore Cloud"
```

The host's `DeviceInfo.agents` lists only the agents whose token reached
its env, so a send naming another agent is `fleet.agent_unavailable`
there, as on any host.

## Lifecycle

```
            launch                    shard hello            status running
  (none) ─────────▶ starting ───────────────────▶ connected ─────────────────▶ busy
                       │ 90 s, no hello                ▲  status idle / failed /  │
                       ▼                               │  waiting                 ▼
                    failed (fleet.offline to the       └──── a request ◀──── idle (sleep timer)
                    waiting requests, container        (cancels timer)     │ CLOUD_IDLE_MS (10 min)
                    stopped as archived)                                         │ waiting: CLOUD_WAIT_MS (30 min)
                                                                                 ▼
  request for a sleeping space ─▶ launch (resume) ◀──────────────── stopped ◀── SIGTERM ─▶ host: checkpoint,
                                                                                 push ref, upload state, exit 0
                                                                                 (SIGKILL after 60 s)
```

- The hub tells the launcher each status the host signed
  (`CloudLauncher.activity`); the SpaceContainer runs the sleep timer
  (its DO alarm). Containers' own `sleepAfter` counts inbound requests,
  and a shard only dials out, so it's set long (2 h) as a backstop.
- Waiting on a question keeps the container up `CLOUD_WAIT_MS`, then it
  sleeps like an idle one. The question is cleared by that stop (the host
  sends `ask_resolved`); your answer afterwards goes as a new message
  ("Answer later" on the card says so).
- Archive (`archive_space`): stop with `archived`, state bundle and
  clone cache dropped, the checkpoint ref and branch kept. Unarchive
  restores from the ref (a fresh state: chat history from the mirror is
  what the followers have; the agent session starts over with the
  handoff summary).
- Account deletion: every container of the user stopped (`deleted`), its
  `cloud-state/` objects and vault row purged (docs/cloud.md "Account
  deletion").

### Container env

| Var | What |
| --- | --- |
| `THEODORE_CLOUD_URL` | the Worker's own origin |
| `THEODORE_SHARD_TOKEN` | `tcs1.…`, 1 h, refreshed by the host |
| `THEODORE_DEVICE_ID`, `THEODORE_DEVICE_SEED` | the cloud device's id and key seed (base64) |
| `THEODORE_SPACE` | the `rs_` id this container hosts |
| `THEODORE_TRUSTED_DEVICES` | JSON `[{device_id, public_key, kind, name}]` |
| `THEODORE_PROJECT` | `github:<owner>/<repo>` |
| `THEODORE_GIT_TOKEN` | the App's installation token for that repo (1 h; refreshed through `POST /v1/cloud/shard/git-token`) |
| `THEODORE_GIT_AUTHOR_NAME`, `THEODORE_GIT_AUTHOR_EMAIL` | the user's, for shipped commits |
| `THEODORE_MACHINE` | `small` / `standard` / `large` |
| `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN`, `CODEX_API_KEY` + `OPENAI_API_KEY`, `GEMINI_API_KEY` | the connected agents' tokens (vault) |

## Persistence

Container disk is ephemeral: every start is a fresh disk from the image.
What a space needs back after sleep:

| What | Where | Written | Read |
| --- | --- | --- | --- |
| The worktree's committed state | the space's checkpoint ref, pushed as `refs/theodore/cloud/<rs_…>` to the repo on GitHub (installation token, `contents: write`) | after every checkpoint (turn end, archive) | start: `git fetch origin refs/theodore/cloud/<rs_…>` ─▶ worktree at it |
| The host's store (spaces, chat, journal, `fleet_spaces`, settings) and the agent's session (`~/.claude/projects/…`, `~/.codex/sessions/…`, `~/.gemini/…`) | state bundle: `tar.zst` ─▶ `PUT /v1/cloud/state/<rs_…>` ─▶ R2 `cloud-state/<org>/<user>/<rs_…>.tar.zst` (≤ 512 MiB) | on SIGTERM, and every 5 min while busy | start: `GET /v1/cloud/state/<rs_…>` ─▶ unpacked before the host opens its store |
| The clone | `git bundle` of the default branch ─▶ R2 `cloud-cache/<org>/<owner>/<repo>.bundle`, refreshed when older than 24 h | after a fresh clone | start: bundle ─▶ `git clone` ─▶ `git fetch` the rest from GitHub |

- Uncommitted edits at a stop are checkpointed first (the host's own
  checkpoint on shutdown, docs/spaces.md §7), so nothing lives only on
  the dying disk.
- The state routes take only the shard token, and only for its space.
- No state bundle but a ref (a bundle lost, an unarchive): the space comes
  back from the ref with a fresh store; the followers keep the history
  they mirrored.
- Containers snapshots (beta, `durable_object` policy) could replace the
  bundle later; the bundle works on any policy and moves between sizes.

## Agent tokens: the vault

Your own Claude / Codex / Gemini token, stored encrypted per user, put in
the env of your containers only.

| Route | Auth | Does |
| --- | --- | --- |
| `GET /v1/cloud/secrets` | access JWT | `{agents: [{agent, kind, updated_ms}]}`: what is connected, never a value |
| `PUT /v1/cloud/secrets/{agent}` | access JWT | `{kind, value}` ─▶ stored ─▶ `204`. `claude`: `api_key` (`sk-ant-api…`) or `oauth_token` (`claude setup-token`, `sk-ant-oat…`); `codex`: `api_key`; `gemini`: `api_key` |
| `DELETE /v1/cloud/secrets/{agent}` | access JWT | `204` (none: `204`) |
| `POST /v1/cloud/github` | access JWT | `{token}`: a GitHub token of the user's, used once for `GET /user`, never kept ─▶ `{login}` stored as the user's GitHub identity |
| `DELETE /v1/cloud/github` | access JWT | forgets it |

```
PUT ─▶ DEK = 32 random bytes
       value_ct = AES-256-GCM(DEK, iv₁, aad = "theodore-vault-v1" ‖ user ‖ agent ‖ kind)
       KEK = HKDF-SHA256(ikm = CLOUD_SECRETS_KEK, salt = user, info = "theodore-vault-kek-v1")
       dek_ct = AES-256-GCM(KEK, iv₂, aad = "theodore-vault-dek-v1" ‖ user ‖ agent)
     ─▶ UserVault(idFromName(user)) row {agent, kind, value_ct, iv₁, dek_ct, iv₂, kek_v, updated_ms}
launch ─▶ CloudVault.envFor(user) ─▶ decrypt each ─▶ env map ─▶ the container only
```

- Per user, not per org: the same tokens serve every org the user is in.
- Values are checked for shape (prefix, ≤ 4 KiB, no whitespace) but never
  called against the provider by the cloud.
- Logs name the route, agent and outcome, never a value or its length.

## Machines and plans

| Size | Instance type | vCPU | Memory | Disk | Plans |
| --- | --- | --- | --- | --- | --- |
| small | `standard-1` | ½ | 4 GiB | 8 GB | Free, Pro, Team |
| standard | `standard-2` | 1 | 6 GiB | 12 GB | Pro, Team |
| large | `standard-4` | 4 | 12 GiB | 20 GB | Team |

One container class per size (`SpaceContainerSmall` / `Standard` /
`Large`, each its own `[[containers]]` with its `instance_type`); a space
keeps the size it started with.

`CloudPlans` (`cloud/src/cloud/contract.ts`) is `createPlans(env)`
(`cloud/src/plans/cloud-adapter.ts`, docs/plans.md) over the `PLANS`
binding; without it every org is Free. In a Team org the member's own
cloud-hours cap (`memberCapCheck`, docs/team.md) runs first and refuses
with its own code `team.policy_blocked` (no upgrade link).

```
before every start (a wake too) ─▶ canStart{user, org, machine, running, space} ─▶ ok | quota_exceeded{hours | parallel | machine} | team.policy_blocked
every run ─▶ segments of ≤ 15 min ─▶ usage{user, org, space, machine, started_ms, stopped_ms, final?} ─▶ {continue}
             the last segment (the container stopped): final ─▶ the lease is freed at once
             continue: false ─▶ stop (quota): the turn is stopped, the space says "Out of cloud hours"
pickers ─▶ DeviceInfo.cloud = offer{plan, minutes_used, minutes_included, parallel_limit, machines}
```

| Plan | Hours | At once | Sizes |
| --- | --- | --- | --- |
| Free | 3 h / month | 1 | small |
| Pro | ~40 h / month, then overage | 5 | small, standard |
| Team | 60 h / seat / month, pooled | 10 / seat | small, standard, large |

### What an hour costs us

Cloudflare Containers, Workers Paid, published rates (2026-12):
memory $0.0000025 / GiB-s and disk $0.00000007 / GB-s, both on the
provisioned size; CPU $0.000020 / vCPU-s on **active** use only. An agent
mostly waits on its model's API, so CPU is the variable:

| Size | Memory + disk / h | CPU / h at 100 % | Total at 20 % CPU | Total at 100 % CPU |
| --- | --- | --- | --- | --- |
| small | $0.036 + $0.002 | $0.036 | **$0.045** | $0.074 |
| standard | $0.054 + $0.003 | $0.072 | **$0.071** | $0.129 |
| large | $0.108 + $0.005 | $0.288 | **$0.171** | $0.401 |

Not in the table: the account's monthly included pool (25 GiB-h memory,
375 vCPU-min, 200 GB-h disk), egress ($0.025 / GB in NA/EU after 1 TB:
a 500 MB clone is ~$0.01), the DO's own requests and the R2 state
(~$0.015 / GB-month). The 20 % figure is an estimate, not a measurement:
measure it on staging before pricing overage.

## Desktop and phone

```
New space ─▶ computer picker: …your computers… │ ☁ Theodore Cloud (once trusted)
  Cloud picked ─▶ project: github: repos (DeviceInfo.projects of the cloud device)
              ─▶ size: Small │ Standard │ Large (not allowed by the plan: shown, disabled, "Pro")
              ─▶ hint: "Uses cloud hours · 2.1 of 40 h used this month · 1 of 5 running"
              ─▶ agents: only the connected ones; none ─▶ "Connect an agent" (Settings → Cloud)
Settings → Cloud: agent tokens (connect / replace / remove, never shown back),
                  GitHub account (linked from the desktop's own GitHub sign-in),
                  usage this month
refused{fleet.quota_exceeded} ─▶ "Out of cloud hours" / "Too many cloud spaces running" / "Standard needs Pro"
refused{fleet.cloud_unavailable} ─▶ "The cloud couldn't start this space"
```

## Local dev

```
cd cloud && pnpm dev            # wrangler dev; with Docker running it builds
                                 # cloud/containers/space and runs containers locally
scripts/cloud-host-dev.sh       # or: theodore-host natively against wrangler dev
                                 # (fake shard token minted with the dev secret)
pnpm test                        # FakeContainerRuntime, fake GitHub, fake vault, hub over node:sqlite
```

`.dev.vars`: `CLOUD_SPACES=1` and dev values for `CLOUD_KEY_WRAP`,
`CLOUD_SHARD_SECRET`, `CLOUD_SECRETS_KEK` (any 48 random bytes, base64);
without `GITHUB_APP_*` the launcher clones from `THEODORE_DEV_REPO` (a
local path or public URL) instead.

## Turning it on (owner, later)

The whole launch, in order, with the other parts: `docs/cloud-launch.md`.
Nothing below is done, and none of it is run by an agent:

1. R2 buckets `theodore-cloud-state[-staging]` (lifecycle: `cloud-cache/`
   30 days).
2. Worker secrets `CLOUD_KEY_WRAP`, `CLOUD_SHARD_SECRET`,
   `CLOUD_SECRETS_KEK`, `GITHUB_APP_PRIVATE_KEY` as GitHub secrets for
   `cloud.yml`; var `GITHUB_APP_ID` (5875809).
3. The GitHub App: `contents: write`, `pull_requests: write`,
   `metadata: read`, `members: read`.
4. `cloud.yml` builds and pushes the image (wrangler does it on deploy
   when `[[containers]].image` is a Dockerfile; the CI runner needs
   Docker).
5. `CLOUD_SPACES=1` per environment, staging first.

## Parts

| Part | Code | Owns |
| --- | --- | --- |
| Protocol 15 | `crates/fleet-protocol`, `cloud/src/gen`, `mobile/src/gen` | `DeviceKind::Cloud`, `MachineSize`, `CloudOffer`, `Hello.shard`, `StartSpace.machine`, `fleet.quota_exceeded`, `fleet.cloud_unavailable` |
| Contracts | `cloud/src/cloud/contract.ts`, `ports.ts` | the interfaces between the cloud parts, the shard token |
| Headless host | `apps/host` (`theodore-host`), `crates/app` (kind cloud, shard hello), `crates/secrets` (env store) | config from env, restore / checkpoint push / state bundle, single-space hosting |
| Containers | `cloud/containers/space/`, `cloud/src/cloud/` (launcher, SpaceContainer, state and shard routes, GitHub App), `wrangler.toml` | image, lifecycle, sleep, usage segments, egress, persistence routes, local dev |
| Hub | `cloud/src/fleet/` (`cloud-device.ts`, hub routing for shards) | the cloud device, shard sockets, start / wake routing, protocol 15 |
| Vault | `cloud/src/vault/` | secrets routes, envelope encryption, GitHub identity |
| Clients | `ui/`, `crates/contract`, `crates/app` (origin side), `mobile/` | "Run in the cloud", sizes, cost hint, Settings → Cloud |

## Not yet

| What | Why / where |
| --- | --- |
| Automation repos | an automation start passes the same project check as any start: the repo must be one the cloud device lists (a computer's `github:` project, or an earlier cloud space's). A repo only the GitHub App reaches is `fleet.unknown_project` until the cloud device lists the App's installations |
| Team audit | the host doesn't mark its audit events `where: 'cloud'` yet (the team core's flag exists; the host doesn't set it) |
| Unarchive with a fresh store | the host restores the worktree from the ref only when a `start_space` for the space comes again; the hub doesn't resend one on unarchive yet |
| Sub-spaces inside a cloud space | kept in the store, but only the top space's checkpoint ref is pushed: a child's worktree doesn't survive a sleep |
| Android machine step | the Android computer sheet lists the cloud but starts on the plan's default size |
| Image | not built end to end yet (it needs `theodore-host` from this PR); expected ~1.5 GB |
| Shards per user | a constant 20 sockets; the plan caps what runs |

## Risks

| Risk | Why it matters | Mitigation |
| --- | --- | --- |
| Disk: 8–20 GB per instance, image included | a large monorepo plus `node_modules` / `target/` won't fit on small | image kept small (Debian slim + git + node + the CLIs, ~1.5 GB); shallow + partial clone (`--filter=blob:none`); refuse with a clear message when the clone fails for space |
| Memory: 4 GiB on small | a Rust or TS build next to the agent can OOM | small is for light repos; the size picker says so; OOM ─▶ the turn fails with `cloud.oom` |
| Cold start | Cloudflare's own figure is 1–3 s for the container; ours adds the clone (or bundle), the state bundle and the CLI's start: estimated 15–60 s on a mid-size repo | the clone cache; a "Starting in the cloud…" status on the space; the request's grace is 90 s |
| A waiting question costs container time | a question unanswered overnight would run all night | `CLOUD_WAIT_MS` (30 min), then sleep; the answer comes back as a message |
| The cloud holds a device key that hosts spaces | anyone running the cloud can sign as the cloud device | it only reaches what the user trusted it with (its own spaces); never a computer that didn't pin it |
| Agent tokens in a container env | a malicious repo's scripts in Run mode can read them | Run mode is the user's call, as on a computer; egress allowlist limits where they can go; per-user, never shared |
| Pricing is per provisioned memory | an idle-but-up container still costs ~$0.04–0.11 / h | the 10 min idle sleep; usage segments make overruns visible |
