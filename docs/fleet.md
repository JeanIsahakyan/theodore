# Fleet — spaces across your devices

Theodore on one machine starts, steers and answers spaces on another, and an
agent in a space can do the same. Every machine running Theodore (the desktop
app, or `theodore daemon` on a server later) is a **device**; the Theodore
cloud relays between the devices of one organization.

```
Theodore (mac1) ──WSS──▶ cloud Worker ──▶ Durable Object "OrgHub" (one per org_id)
Theodore (mac2) ──WSS──▶      │              ├─ SQLite: devices, spaces, events, asks
agent on mac1 ─space-tools MCP─▶ core mac1 ──┘  ├─ routes requests, claims, replies
                                                └─ routes questions to where you are
```

Wire types: `crates/fleet-protocol` (Rust, the source of truth; TS for the
Worker generated into `cloud/src/gen/fleet.ts`). Core ⇄ adapter: the
`FleetPort` in `crates/ports/src/fleet.rs`. UI: `crates/contract/src/fleet.rs`.

## Trust: the cloud relays, devices decide

The cloud never makes a device run anything on its own word.

| Guard | Where | Holds even if the cloud is compromised |
| --- | --- | --- |
| Device key: ed25519, made on first use, kept in the keychain (`fleet.device_key`) | device | the cloud only ever sees the public half |
| Every signature has a purpose: it signs `"theodore-fleet-<hello\|request\|event\|ask\|reply\|delegate>-v3\0" ‖ bytes` (`Domain`), so one made for one purpose never verifies as another | every device | yes |
| Hello signs only a 32-byte nonce, one challenge per socket (another, or a nonce of any other length ─▶ the socket is dropped unsigned) | adapter | yes: the cloud can't get a request signed |
| Every request (start, send, stop, answer, and the ops on any space: list, read, ask, send_to, answer_space, merge_child) is a `SignedEnvelope` by the origin device's key over the exact body bytes (`Domain::Request`) | origin core | yes |
| **An origin trusted here can read every space on this computer**: `list_spaces`, `read_space` and `ask_space` hand it any space's goal, chat, running text, question and diff stat, and an answer from its agent (not just the spaces it started). Only for a device pinned here, with `accept_remote` on, like any request; nothing asks a person first. Accepted by design: trusting a device means trusting it with this computer's spaces | target core | yes for the cloud itself; but Claude via cloud's key is the cloud's, so trusting it lets whoever runs the cloud read them |
| Every request names its target's public key as pinned on the origin (`target_key`, under the signature); the target runs it only if that is its own key (`fleet.not_yours` otherwise): the cloud assigns device ids, so an id alone can't say which machine a request was signed for | origin + target core | yes |
| Every reply (`ReplyBody{req_id, origin_device, target_device, outcome}`) is signed by the target (`Domain::Reply`); the origin opens it against the key it pinned for the target when it sent the request, and drops one that doesn't verify (the request then times out) | target + origin core | yes |
| The cloud's own refusals (offline, not yours, depth, busy, too many spaces, expiry…) come as `refused{req_id, code, message}`, unsigned: the origin keeps only the code, and only if it looks like one (`fleet.unknown` otherwise); `message` never reaches the UI or an agent | origin core | yes |
| Every event of a hosted space (`SpaceEventBody`) and every question (`RemoteAsk`) is signed by its host (`Domain::Event`, `Domain::Ask`); the origin keeps only those that verify against the host's key pinned there, and the host of a space is the start's target for good | host + origin core | yes |
| A device accepts requests, events and questions only from devices it trusts: their public key pinned locally (`fleet.trusted_devices`), trust given on that device, for exactly the key whose fingerprint (128 bits, 8 groups) the user compared | every core | yes |
| Only trusted devices are targets: the start dialog, `fleet_devices` and `fleet_start_space` list and reach only devices pinned here, and no request (start, send, stop, answer) is signed for a device that isn't pinned | origin core | yes |
| Phones, the web app and Claude via the cloud (`kind` `mobile` / `web` / `mcp`) are never targets: the start dialog, `fleet_devices` and `fleet_start_space` skip them whatever they list, and no request is signed for one | origin core + UI | yes |
| Claude via the cloud (`kind` `mcp`) holds no key of its own: the cloud does. It is trusted like a phone (fingerprint compared, pinned here with its kind), and a request from it that edits or runs (a start or send in Edit or Run, so a plan's approval too; a `send_to` to a space in Edit or Run; a `merge_child`; a sub-space tool of a space hosted for it, in Edit or Run) runs only after a person says Allow, on this device or on a device it delegates to; Deny, or no answer before `issued_at` + 5 min ─▶ `fleet.denied`; a daemon (nobody there) refuses it outright. Ask, Plan, answers and stop need no yes | target core + UI | yes: the cloud can sign as that device, never say yes for you |
| Auto mode (opt-in, per `mcp` pin, on this device only): `edit` lets its Edit through without the yes, `full` Edit and Run; with an end (`auto_until_ms`) or until turned off. It skips only the yes: `accept_remote`, `max_mode`, the pin and freshness still hold, and it's read again right before the request runs. Set here (`fleet_set_auto`) or by a signed `set_mcp_auto` from a trusted device that isn't `mcp` | target core + UI | no, while on: the cloud can make this device edit (and with `full` run) without you; the Devices row and a chip in the tab bar that stays say so |
| A yes from elsewhere is a signed `confirm{confirm_id, allow}` request: taken only from a device pinned here, delegated to (`fleet.delegates`), not `mcp`, while that prompt waits; the first answer wins. The prompt it answers went out signed by this device (`Domain::Confirm`) | target core | yes |
| The `mcp` cap follows the pin's kind or the cloud's listing, whichever is `mcp`: a listing can add the cap, never lift it | target core | yes |
| A delegation (this device's spaces' questions also go to a phone) is signed by this device (`Domain::Delegate`), only for a phone or web app pinned here; one the cloud lists counts only if it verifies (this device's own against its key, another's against that origin's pin) | origin core | yes |
| `issued_at` within 5 min, `req_id` never seen in the last 10 min — kept in the store (`fleet_seen`), so a request that ran is a replay after a restart too; a request the store couldn't record as done doesn't run (`fleet.internal`) | target core | yes |
| `fleet.accept_remote` off by default; `fleet.max_mode` caps the mode (default Edit; Run only if set to Run); both, the pin and `issued_at` are checked again right before a claimed request runs | target core | yes |
| A refusal made before the request verifies carries static words only: nothing the sender claimed (its device id, any field) goes into a reply this device signs | target core | yes |
| Agents act within their turn: start, send and stop only from a turn in Edit or Run, at most in its mode, and only on spaces that space started; never from a space hosted here for another device | origin core + MCP | yes |
| What reaches an agent carries no unsigned free text: device ids only as the cloud issues them (`^dev_[0-9a-f-]{36}$`, other listed devices dropped), device names are the pins' (sanitized when pinned), project ids pass a strict pattern (names never), space names, branches, replies and questions come from signed events and replies, a refusal is its code alone (even a verified target's words stay in the UI) | origin core | yes |
| A space hosted here for another device (and every sub-space under it) runs commands only in Run, ships only in Edit or Run, never merges into the local folder, and gets neither the user's MCP servers nor `approve_tool`; its sub-space tools steer only that device's spaces here, within `max_mode`, while that device is pinned and `accept_remote` is on | host core + MCP | yes |
| Claim with the connection's `generation` before running: one execution per request | cloud + target | — |
| Access JWT (WorkOS, with `org_id`) on connect and on every refresh (`reauth`); fatal only when the token itself is refused, never when the cloud can't fetch the signing keys | cloud | — |

No raw shell over the fleet: a remote device runs **spaces**, in their modes,
with every local guard a space already has (worktree guard, edit guard, trust
for repo commands, secrets stripped).

## Connect

```
core ─GET wss://<cloud>/v1/fleet/ws, Authorization: Bearer <access JWT with org_id>
cloud ─▶ challenge{nonce}
core  ─▶ hello{protocol: 3, device_id?, public_key, sign_hello(nonce), info, spaces:[{space, seq, origin_device}]}
cloud: device_id known ─▶ its pinned public key must match, same user; new ─▶ register
cloud ─▶ welcome{device_id, generation, resume:{space → last seq the cloud has}}
core  ─▶ adapter flushes its outbox (replies, ask_resolved), core replays its journal after `resume`
every access-token refresh ─▶ reauth{access_token}; none by exp + 60 s ─▶ cloud closes
```

Reconnect: backoff 0.5 s doubling to 30 s, jitter ±25 %; after the cloud
answered the upgrade 5xx or 429 (overloaded, out of its daily quota) 5 s
doubling to 5 min instead, so a fleet whose hub is down doesn't redial it
twice a minute per device. Heartbeat: the
device pings every 15 s (WebSocket ping frames; the cloud runtime answers
them without waking the hub); no traffic, pongs included, for 45 s ─▶ drop
and redial.

| Refusal | Cloud sends | Device |
| --- | --- | --- |
| bad or expired token, no `org_id` | `error{fleet.unauthorized \| fleet.no_org}`, close 4001, reason = the code | `fleet.unauthorized`: the token is refreshed once and the link redials at once ("A refused token"); then stops. `fleet.no_org`: stops. A new link after the next sign-in, or the next refreshed access token |
| the token couldn't be checked (JWKS unreachable): a `reauth`, then its deadline | `error{fleet.unavailable}`, close 1011 | redials with backoff (the upgrade answers 503 while the keys stay unreachable) |
| key mismatch, protocol version, too many devices | `error{fleet.key_mismatch \| fleet.version \| fleet.too_many_devices}`, close 4003 | stops (a `fleet.removed` from an older cloud is still handled: the stored device id is dropped; turning the fleet off and on joins as a new device) |
| over a plan limit at the door (the plan's devices, docs/plans.md) | `error{plan.limit_reached}` before the welcome, message `"<limit>: <text> <upgrade_url>"`, or close 4003 with reason `plan.limit_reached` | stops; Settings → Devices says "<text> — Upgrade". A `refused{plan.limit_reached}` of one request keeps the link: the UI shows the words with Upgrade, an agent only the code |
| an event over the per-user byte budget | `error{fleet.busy}`, the event isn't stored | keeps its journal; the event goes out again from `welcome.resume` |
| HTTP 401/403 on the upgrade | — | the token is refreshed once and the link redials at once ("A refused token"); a second refusal stops |
| no hello in 10 s, a frame before hello, bad signature, too many connections or spaces | close 1008 `fleet.bad_message` / `fleet.bad_signature` / `fleet.too_many_connections` / `fleet.too_many_spaces` | redials |
| a challenge that isn't 32 bytes, or a second one | — (the device drops the socket) | redials |
| anything else (5xx, drop) | — | redials |

## Start a space on another device

```
mac1 core ─sign─▶ request{envelope: RemoteRequest{target_key: mac2's pin, op: StartSpace}} ─▶ cloud
cloud ─▶ mac2: request{envelope, generation}       (or ─▶ mac1: refused{req_id, code, message})
mac2 core: verify signature, trust, target_key = own key, freshness, accept_remote,
           mode ≤ max_mode, project known, agent / model / effort listed
         ─▶ claim{req_id, generation} ─▶ claim_result{claimed}
         ─▶ create_space(...) ─▶ reply{seal_as(ReplyBody{req_id, origin, target, ok:{space, name}}, Reply)}
         ─▶ cloud, unchanged ─▶ mac1: open_as(mac2's pin, Reply) ─▶ UI
mac2: space events ─▶ space_event{seal_as(SpaceEventBody{space, seq, host_device, event}, Event)}
         ─▶ cloud ─▶ mac1 (origin) ─▶ verified with mac2's pinned key ─▶ UI
```

Two kinds of refusal, told apart on the wire:

| | Comes as | Origin keeps |
| --- | --- | --- |
| the target's | `reply{envelope}`: a signed `ReplyBody` with `err:{code, message}` | the code, and the message cut to 200 characters for the UI (plain text); an agent gets the code only |
| the cloud's | `refused{req_id, code, message}`, unsigned | the code only (`fleet.unknown` if it doesn't look like one) |

| Code | From | When |
| --- | --- | --- |
| `fleet.remote_off` | target | `fleet.accept_remote` is off on the target |
| `fleet.untrusted_device` | target | origin's key isn't pinned on the target: the target shows "Trust <device>?"; the refusal's words are fixed, never the claimed sender |
| `fleet.bad_signature` | target | signature or body doesn't check out |
| `fleet.not_yours` | target, cloud | `target_key` isn't the target's own key, or the request is for another device |
| `fleet.stale_request` | target | `issued_at` out of window or `req_id` seen |
| `fleet.mode_not_allowed` | target | mode above `fleet.max_mode` |
| `fleet.unknown_project` / `fleet.unknown_space` | target | not on the target |
| `fleet.depth` | target, cloud | deeper than 2 or more than 5 children (starts in flight count) |
| `fleet.invalid` | target, cloud | the op doesn't fit what it acts on (answers that don't answer the set, an empty message, a space id started already); origin = target |
| `fleet.agent_unavailable` | target | a start or send names an agent, model or effort the target doesn't list (`DeviceInfo.agents`): not installed, turned off, not signed in ("Sign-in"), or not that model's ("Agent, model and effort") |
| `fleet.busy` | target, cloud | a send to a running space whose queue already holds 5 messages from other devices ("Sends queue"); a host older than that, any send while it runs; `merge_child` / `archive_space` while the space runs |
| `fleet.internal` | target | the target couldn't record the request, so it didn't run it |
| `fleet.denied` | target | from an `mcp` device, an edit or run the person on the target (or on a device it delegates to) denied, or didn't allow before `issued_at` + 5 min; a daemon's at once, unless auto mode covers it |
| `fleet.offline` | cloud | target not connected within 10 s grace |
| `fleet.too_many_spaces` | cloud | the user's 200 spaces |
| `fleet.attachment_failed` | target | an attachment couldn't be fetched, opened (a tag, the size or the sha256), or written into the space's `.context/`; nothing ran ("Files (blobs)") |
| `fleet.too_large` | target, cloud | over 10 attachments or one over 20 MiB; a `read_file` over `max_bytes` or 50 MiB; a blob chunk the cloud refuses |

### Agent, model and effort

A device that takes remote spaces lists what may run there, and a start or
send from another device picks from that list, as the desktop's own chip
does for its spaces.

```
host: detect + agent_models (cached 10 min: detecting spawns the CLIs)
  ─▶ installed ∩ agents.<id>.enabled ∩ not signed out, agents.chat first
  ─▶ DeviceInfo.agents ─▶ hello / announce (again when an agents.* setting,
     a project or a sign-in changes)
origin UI: FleetDevice.agents ─▶ the chip in New space / the space's box
  ─▶ start{agent?, model?, effort?} / send{agent?, model?, effort?}, signed
host gate: each one named must be listed ─▶ else fleet.agent_unavailable
  ─▶ start: create_space(agent, model, effort)  send: that turn on, as a
     local send with those fields
```

| Wire field | Type | Notes |
| --- | --- | --- |
| `DeviceInfo.agents` | `FleetAgentInfo[]`, default `[]` | empty unless `accepts_remote`, and from an older host: the origin then shows no chip and sends none |
| `FleetAgentInfo` | `{id, label, default_model?, default_effort?, models: FleetModelInfo[]}` | `default_*`: what runs when a request names none (`agents.<id>.model` / `.effort`, else the first current model and its own level) |
| `FleetModelInfo` | `{id, label, efforts: string[], default_effort?}` | current models first, earlier versions after |
| `RemoteOp::StartSpace.effort` | `string?` | next to `agent`, `model` |
| `RemoteOp::Send.agent` / `.model` / `.effort` | `string?` | from that turn on; `null` keeps the space's |
| `RemoteOp::Send.client_id` | `string?` | the sender's id for the message (≤ 64 of `[A-Za-z0-9_.:-]`, else dropped): the host keeps it on the message's row (`ChatMessage.client_id`, also a queued one) and the `chat_message` mirror carries it back. The sender swaps its optimistic copy for the row with that id the moment it is stored, whether the host's reply or its echo comes first: one message, never two. An older host ignores it (the sender falls back to text); no protocol bump |

Caps (`DeviceInfo::fit_agents`, the cloud's wire check the same): ≤ 4
agents, ≤ 12 models each, ≤ 8 levels a model; ids ≤ 32 (agent) / 64
(model), levels ≤ 16, labels ≤ 64 characters. An overlong id or level
isn't listed (it can't be cut), a label is cut; then, while the info's JSON
is over 8 KiB, the last model of the agent listing the most goes (earlier
versions first), then the last agent.

A start never runs on "the CLI's default": one naming no model runs on
the host's default for the agent (`agents.<id>.model`, else its first
current model), stored as that concrete id. `fleet_start_space` from a
space's agent sends that space's own agent, model and effort, as far as
the target lists them (all three, else agent and model, else the agent,
else nothing); a hosted space's sub-spaces inherit as local ones do
(docs/spaces.md "Sub-spaces"). `mirror{sub_space}` carries the child's
`model` (`null` from an older host), shown in the phone's tree.

What the host checks, before the claim:

| Named | Must be |
| --- | --- |
| `agent` | listed |
| `model` | one of that agent's listed models (by id) |
| `effort` | one of the levels of the model in effect: the one named, else the space's own while its agent stays (send), else the agent's default; any listed model's when that one isn't listed. `ultracode` for Claude wherever a model takes a level |
| a model or effort without an agent | the space's agent (send), else the host's default (start: then named explicitly) |

#### Sign-in

A device only offers the agents that can run there: one whose CLI isn't
signed in is left out of `DeviceInfo.agents`, so the phone's pickers and
its "Default (…)" never name it. A start or send naming it is refused with
`fleet.agent_unavailable`: "Codex isn't signed in on this device. Run
`codex login` in a terminal." A start naming no agent runs the first listed
one (`effective_agent` skips a signed-out `agents.chat`).

How each CLI is checked (`crates/agents/src/sign_in.rs`), with the env a
run gets, ≤ 5 s each, all three side by side:

| Agent | Signed in when | Signed out when |
| --- | --- | --- |
| Claude Code | `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`, `CLAUDE_CODE_USE_BEDROCK` / `_VERTEX` set; else `claude auth status` says `"loggedIn": true` | it says `"loggedIn": false` (or "Not logged in") |
| Codex | `CODEX_API_KEY` / `CODEX_ACCESS_TOKEN` set; else `codex login status` says "Logged in using …" | it says "Not logged in" — unless `OPENAI_API_KEY` is set: unknown (the status command doesn't read it) |
| Gemini CLI (no status command) | `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `GOOGLE_GENAI_USE_VERTEXAI`, `GOOGLE_GENAI_USE_GCA` set; `~/.gemini/oauth_creds.json`; an auth type in `~/.gemini/settings.json` (`security.auth.selectedType`, or `selectedAuthType`); a key in `~/.gemini/.env` | none of these |

A timeout, a CLI without the status command or output it can't read is
"unknown": offered, as before. `AgentStatus.signed_in` / `.sign_in_hint`
carry it to the desktop UI.

```
checked ─▶ cached 10 min (unknown: 1 min)
a run fails signed out (agent.signed_out) ─▶ known signed out at once
   ─▶ the host's list drops it ─▶ announce
detect_agents (the UI's pickers, Settings → Agents) ─▶ differs from the
   list ─▶ announce;  "Check again" (recheck) ─▶ cache cleared first
while linked, every 10 min ─▶ checked again ─▶ announce if it changed
   (`codex login` in a terminal reaches the phone without a click)
```

## Events and history

The device hosting a space is the source of truth: it journals the space's
`RemoteSpaceEvent`s with `seq` (last 2000 per space) and signs each one as
it sends it. The cloud keeps the last 500 per space for late subscribers;
older ones replay from the device while it is online. `subscribe{space,
since}` (origin and host only) sends history, then live, in order. What the
cloud no longer has comes as `space_gap{space, from, to}`: unsigned, shown
as a gap line and nothing else.

## Questions go to where you are

```
space on mac2 calls ask_user ─▶ card on mac2 (as today) + ask{seal_as(RemoteAsk, Ask)} ─▶ cloud
cloud: only the space's origin and host ever get it
       you're at the host ─▶ it stays there      else ─▶ the origin
       unanswered 20 s ─▶ escalated to the origin (never to other devices)
mac1: verified with mac2's pinned key ─▶ "<pinned name> · <name from mac2's signed started>"
answer on mac1 ─sign─▶ request{op: Answer} ─▶ mac2 verifies like any request ─▶ turn goes on
  ─▶ mac2's ok reply ─▶ only then the cloud dismisses it elsewhere
answered on mac2 itself ─▶ ask_resolved ─▶ cloud dismisses it on the origin
```

## Agents use it too

Space-tools gains `fleet_devices`, `fleet_start_space`, `fleet_send`,
`fleet_wait`, `fleet_read`, `fleet_stop`. An agent acts with its device's
authority, and no more than its turn's: it reaches only devices trusted
here that trust this one, within their `max_mode` and its own turn's mode.

| Tool | Does | Who gets it |
| --- | --- | --- |
| `fleet_devices` | other computers online, trusted here, that take remote spaces (never a phone or the web app): id, the name pinned here, project ids, `max_mode` | every space turn |
| `fleet_start_space` | a space on `device` (id, or a pinned name only one trusted device has) in `project` (an id) with a `goal` and `mode` ≤ the turn's; returns its `rs_` id | a turn in Edit or Run, of a space not hosted for another device, nor run for one ("A turn for another device") |
| `fleet_send` / `fleet_stop` | a message as its next turn, once the space settled (at most in the turn's mode, never above the space's own) / stop its turn | same as `fleet_start_space` |
| `fleet_wait` | until each space is idle, waiting, stopped or failed (≤ 10 min) | every space turn |
| `fleet_read` | status, last reply, question, history after `since` | every space turn |

Two tool families, one fleet (2026-12-14): `fleet_*` is the fleet's own
view of a space on another device (its status, replies and history by
`rs_` id); `space_*` is a space's view of its sub-spaces, local or remote.
`space_start {device}` starts a *sub-space* on another device — forked from
the caller's state, listed under it, merged back with `space_merge`
("Sub-spaces on another device" below) — and `space_wait`, `space_read`,
`space_send`, `space_stop`, `space_archive` reach it like a local one. Both
reach the same space: a remote sub-space is also a `fleet_*` space (it
shows in `fleet_wait` and `fleet_read`), and `fleet_start_space` is what
starts a space on another device *without* a fork or a parent link beyond
the stable fleet id (another project's base). Its `fleet_send` and
`fleet_stop` stay for those; a sub-space is steered with `space_*`.

Every tool that names a space works only on spaces the calling space (or
one of its children) started: not ones the user started from the UI, not
another space's. The run context carries the turn's mode and whether the
space is hosted here (`FleetTools::Hosted` / `Steer`; `Read` for runs that
aren't space turns); the MCP server neither lists nor runs what it doesn't
allow, and the core checks again.

```
space of this device's own, Edit/Run turn ─▶ children at depth 1 under its
  stable fleet id (kv `fleet.parent:<space>`): ≤ 5, counted by the cloud too
space hosted here for another device ─▶ read-only tools: a device trusted by
  this one but not by the origin can't reach further through it
```

Listed only while the fleet is on and connected; the system prompt names
them then.

Nothing an agent reads from these tools is unsigned free text:

| Field | Source |
| --- | --- |
| device id | as the cloud issues it, `^dev_[0-9a-f-]{36}$`; a listed device with any other id is dropped on receipt |
| device name | the pin here (`fleet.trusted_devices`), never the cloud's listing: kept to `[A-Za-z0-9 ._()-]`, ≤ 40 characters, `device` if nothing is left |
| project | its id, only if it matches `^[A-Za-z0-9._:/@+-]{1,100}$` with at most 4 `:`; names never |
| space name, branch, replies, questions, history | the host's signed `started` / events, or its verified reply |
| error | `the other device refused: <code>` or `refused by the cloud: <code>`; never words, not even a verified target's (those are the UI's) |

### What a hosted space's agent may do

A space hosted here for another device runs on this machine with the
origin's goal. Its own space tools are limited by the space's mode, in the
core (`Core::fleet_hosted_may`, `space_tool_check` / `space_tool_start` /
`space_tool_ship`), and by the MCP listing (`RunContext::hosted_allows`).
The same limits hold for a turn it starts in a space of this computer's
own (below): there in that turn's mode.

| Tool | Ask · Plan | Edit | Run |
| --- | --- | --- | --- |
| `run_check`, `start_app` | refused | refused | allowed |
| `ship` (open PR, push, merge the PR, keep branch) | refused | allowed | allowed |
| `ship` `merge_locally` | refused | refused | refused |
| user MCP servers (`agents.user_mcp`), `approve_tool` | off | off | off |

`merge_locally` writes into the user's own checkout, which is never the
origin's to change; push or a PR is. The limits are the agent's: you can
still ship a hosted space from its page here.

It has the sub-space tools too (docs/spaces.md "Sub-spaces"), within the
origin's rights here (`Core::fleet_hosted_gate`):

```
hosted space (origin D) ─▶ spaces_list / space_read ─▶ any space here
  ─▶ space_ask / space_send / space_answer ─▶ D's spaces here (its sub-spaces,
     other spaces hosted for D) and this computer's own; never a space hosted
     for another device E ≠ D
  ─▶ space_send to a space of this computer's own ─▶ that turn runs for D,
     with D's limits ("A turn for another device" below)
  ─▶ space_answer into a space of this computer's own ─▶ the gate below, in
     that space's mode (an answer steers its turn)
  ─▶ space_start / space_send / space_merge in mode m
       accept_remote on, D still pinned, m ≤ max_mode   (else sub_spaces.hosted / .mode)
       start: a project offered to remote spaces, fleet depth + local depth ≤ 2
       D is mcp and m ≥ Edit (a merge counts as Edit)
         ─▶ auto covers it ─▶ runs, logged "auto (sub-space tool)"
         ─▶ daemon ─▶ sub_spaces.denied
         ─▶ else the FleetConfirm prompt (start / send / merge, its own id,
            ≤ 5 min, delegates too) ─▶ Allow ─▶ runs; Deny / none ─▶ sub_spaces.denied
  ─▶ child: a local space, parent = the hosted space, hosted like it (the
     limits above apply to it and its own children)
  ─▶ the origin sees it: mirror{sub_space, <child id>} on the hosted space
```

#### A turn for another device

A space hosted for D and this computer's own spaces message each other
(`space_send`, `space_answer`, `space_ask`). Into a space of this
computer's own, the turn the message starts runs with D's limits, for that
turn only (`crates/app/src/usecases/space_hosted_turn.rs`):

```
hosted space H (origin D), or a turn already running for D
  ─▶ space_send {L, a space of this computer's own}
  ─▶ the gate above (accept_remote, D pinned, m ≤ max_mode; mcp + Edit/Run:
     auto or a person's yes, a daemon refuses) ─▶ sub_spaces.hosted / .mode / .denied
  ─▶ HostedTurn {D, D's pinned key, m = min(H's turn, L's own), person}
     stored in the local kv (`space.hosted_turn:<message>`) before the message
  ─▶ now, or queued behind L's running turn (a restart keeps it)
L's turn starts (start_turn)
  ─▶ the gate again, as it stands then (the same key; a person's yes stands,
     auto must still cover it) ─▶ refused: not started; queued: dropped, a
     notice in L's chat
  ─▶ runs in min(m, L's own) ─▶ L's stored mode untouched
  ─▶ kv `space.acting:<L>`: L's tool checks act for D (`Core::acting_for`)
  ─▶ a kept CLI of L's own ends first (CliKey.on_behalf ≠); a new one
     without user MCP servers, FleetTools::Hosted
  ─▶ its prompt says so
L's turn continues (usage limit on another account, a restart) ─▶ the same limits
L's next own turn (yours, Fix CI, a plan you approve…) ─▶ on a process of its
  own ─▶ `space.acting:<L>` cleared ─▶ L's own limits again
```

| In that turn | Limited to |
| --- | --- |
| mode | min(the sending turn's, L's own); L's mode never changes |
| user MCP servers, `approve_tool` | off |
| `run_check`, `start_app` | Run only |
| `ship` | Edit or Run; never `merge_locally` |
| `space_start` | refused (`sub_spaces.hosted`): a child would be this computer's own, without D's limits |
| `space_send` / `space_answer` / `space_ask` | as H's: this computer's own and D's spaces; a send into this computer's own carries D's limits on |
| `fleet_start_space` / `fleet_send` / `fleet_stop` | none (unlisted, and refused in the core) |
| `theodore_update` | only when D is the user's own trusted phone, web app or computer |

Why that is safe: same user, same machine, and the limits travel with the
turn. Whatever H gets through L is what H has itself — D's mode cap and
trust, no user connectors, no merge into the local folder — so a space of
this computer's own is never a way around them. The other way, a space of
this computer's own messaging H starts a turn in H with H's own limits,
as any turn of H.

| Sender ╲ target | this computer's own | hosted for D | hosted for E ≠ D |
| --- | --- | --- | --- |
| this computer's own | yes | while accept_remote is on and D is still pinned | the same, for E |
| hosted for D (or a turn for D) | yes, with D's limits on its turn | yes | no: E's trust isn't D's, even when both are the user's devices |

A child isn't a fleet space of its own: no `rs_` id, no journal. Its row is
sent as a `sub_space` mirror of the hosted space at the top of its tree
(`MirroredSubSpace{space, parent, title, status, mode, done, model?}`, `parent` the
hosted `rs_` id or another child's id), on every change, latest kept; the
origin reaches it by its local id through the ops on any space below. An
archived child leaves the tree: its row goes as a delete
(`mirror{sub_space, <child id>, null}`), on archive and on a resync;
unarchived, it's a row again.

A desktop that follows the hosted space keeps each child as a
`remote_sub_space` row and shows the tree under the mirrored space, like
local sub-spaces (docs/spaces.md "Seeing sub-spaces and agents"):

```
mirror{sub_space, c, data} of followed rs_
  data ─▶ space == c, parent ≠ c ─▶ remote_sub_space <rs_>:c upsert
          {root: rs_, space, parent, title, status, mode, done, seq}
       └▶ else dropped (debug log)
  null ─▶ the row deleted (nothing written if none)
  both ─▶ a history line `<c> · <title> · <status>` too
mirror{space, rs_, null} / archive here (forget) ─▶ every <rs_>:* row deleted
```

| | `remote_sub_space` row | `space` row |
| --- | --- | --- |
| a worktree, chat, page, commands | no | yes (or "runs on <host>") |
| `list_spaces`, recovery, sweep, MCP `spaces_list` | not read | read |
| a client transaction may write it | no (core-owned) | no |
| key | `<rs_>:<host-local id>` (unique only on its host) | its id |

## Sub-spaces on another device

Protocol 15, no new version: `space_start {device}` (docs/spaces.md
"Sub-spaces on other devices") starts a space on a trusted device that is a
sub-space of a space here — forked from its state, listed under it, merged
back. It rides what exists: attachments of a `start_space` (protocol 8) and
a `read_file` (protocol 7/8), so the cloud, the phone and the web app see
nothing new, and an older host is told apart by its `app_version`.

```
origin O (parent P)                                            host H
S = space_snapshot(P)            bundle S ^<P's base>, ≤ 20 MiB
seal_blob(H's pin, bundle) ─▶ PUT chunks ─▶ start_space{attachments:[BlobRef{name: "theodore-fork.bundle"}],
                                                parent: P's stable rs_ id, depth, … }
                                 H: gate as any start (trust, accept_remote, mode ≤ max_mode, project)
                                    ─▶ GET + open the blobs ─▶ the one named theodore-fork.bundle
                                       is not a `.context/` file: git fetch it into
                                       refs/theodore/fork/<rs_> ─▶ DELETE its blob
                                    ─▶ create_space on the bundle's tip, base_sha = tip
                                 ◀─ reply ok{space, name, branch}; mirrored rows follow
O: space.fork:<rs_> = {parent: P, from: S, project, device}; a stub row (remote, parent P)
...
space_merge ─▶ request{read_file{space: rs_, path: "@git-bundle/<from>", max_bytes}}
               H (Ask, as any read_file): bundle(from..head_sha) as refs/theodore/bundle/<local>,
                 seal_blob(O's pin) ─▶ reply ok{blob}
               O: GET + open ─▶ git fetch into refs/theodore/fleet/<rs_> ─▶ space_apply(from, to)
                 ─▶ space.fork:<rs_>.merged = {head: to}
space_stop ─▶ stop{rs_}     space_send ─▶ send{rs_}     space_archive ─▶ archive_space{rs_} ─▶ forget here
```

| Wire | |
| --- | --- |
| `start_space.attachments[]` with `name == "theodore-fork.bundle"` | a git bundle of one ref under `refs/theodore/`, built on commits the host has (`FORK_BUNDLE_NAME`); taken in, never written to `.context/`; counts against the 10 attachments and 20 MiB of any start |
| `read_file.path` = `@git-bundle/<hex commit>` | the space's work since that commit as a bundle (`BUNDLE_PATH_PREFIX`); the commit is 7 to 64 hex characters, else `fleet.invalid`. A host that doesn't know it answers `fleet.invalid` (no such file) |
| `DeviceInfo.app_version ≥ 0.1.52` | what an origin needs before it sends a forked start (`FORK_MIN_APP_VERSION`) |
| `start_space.parent`, `depth` | as for `fleet_start_space`: the caller's stable fleet id, depth + 1 |

- The host's hosted space has no local parent: its tree is the origin's.
  The host shows it as a space hosted for the origin, as any (its header
  names the device); only the origin lists it under the parent.
- Followed rows get the origin's parent and fork point over the host's
  (`remote_child_overlay`); the merge mark is the origin's alone.
- The bundle's blob is deleted by whoever fetched it; one a failed start
  leaves is deleted by the origin.
- Failure modes, each leaving both sides as they were: the host lacks the
  base (`fleet.invalid`, nothing made), the host is older (refused before
  anything is sent), no reply in time (the space shows as starting, the
  agent hears it didn't answer), the bundle too large (not sent).

## Settings (per device)

| Key | Default | |
| --- | --- | --- |
| `fleet.enabled` | `false` | connect to the cloud at all |
| `fleet.accept_remote` | `false` | let trusted devices start and steer spaces here |
| `fleet.max_mode` | `edit` | highest mode a remote request may use (`ask`, `plan`, `edit`, `run`) |
| `fleet.trusted_devices` | `[]` | `[{device_id, public_key, name, kind, auto, auto_until_ms}]`, changed only on this device; `name` sanitized when pinned (and when read, for older pins); `kind` as listed when pinned (absent on older pins); `auto` (`off` / `edit` / `full`, absent = `off`) and `auto_until_ms` (absent = until turned off) only on an `mcp` pin, reset to off when trusted again ("Auto mode and remote prompts") |
| `fleet.delegates` | `[]` | device ids of the phones / web apps / desktop computers this device sends its spaces' questions and Claude via cloud prompts to ("Phones and the web app") |
| `fleet.name` | the Mac's computer name | how other devices list this one |

Kept in the local store (kv `fleet.settings`), not as synced `setting`
rows: only `fleet_set_settings`, `fleet_trust_device`,
`fleet_remove_device`, `fleet_delegate` and `fleet_set_auto` (or a
trusted device's `set_mcp_auto`) change them, never a UI transaction.

```
Devices page / "<device> wants to run spaces here" dialog ─▶ Trust ─▶ confirm: the full
  fingerprint, "make sure <device> shows the same fingerprint" ─▶ Trust
  ─▶ fleet_trust_device{device_id, trusted, public_key: the key shown}
  ─▶ refused unless the cloud still lists exactly that key ─▶ pinned
a later key change ─▶ untrusted again; trust has to be given again
Remove (another device, offline only) ─▶ confirm ─▶ fleet_remove_device
  ─▶ remove_device ─▶ the cloud drops it; unpinned here
  online ─▶ refused here ("only an offline device can be removed"); the
  cloud's own error{fleet.invalid} ─▶ a toast saying the same
```

## App side

Core: `crates/app/src/usecases/fleet*.rs`. The socket is the adapter's
(`FleetPort`); everything the messages mean is the core's.

```
enabled + signed in + cloud URL + org_id ─▶ FleetPort::start ─▶ link
  token refresh ─▶ Reauth          org switch ─▶ Close + new link
  sign-out / off ─▶ Close          Fatal ─▶ status error, no redial until
                                     sign-in, org or settings change, or
                                     a refreshed session's new access token
```

### A refused token

The token a link dials with is never the one it was started with. The
core hands the adapter a token source (`FleetConnect.tokens`, the account's
own refresh) and the adapter asks it before **every** dial, so a Mac that
slept past the token's `exp` (the refresher didn't run) refreshes first
instead of dialing with an expired one.

```
dial ─▶ token(None)  ─▶ fresh enough: as is │ about to expire: refreshed
     ─▶ 401 / 403 on the upgrade, or "access token expired" (close 4001)
          first since the last welcome:
            token(Some(refused)) ─▶ rotated even if its exp looks valid
                                    (or the current one, if another caller
                                    rotated it already)
            ─▶ dial again at once: no backoff, no event, no warning
          the refreshed one refused too ─▶ Fatal fleet.unauthorized (warns)
     ─▶ the refresh itself rejected (revoked, invalid_grant)
          ─▶ Fatal "sign in again"; the account's session ends
     ─▶ the refresh failed for any other reason (offline, a 5xx)
          ─▶ Lost: redial with the usual backoff
```

A welcome resets the once. A cloud container's shard has a fixed token and
no source: its refusal stays final. The phone does the same
(`mobile/src/fleet/client.ts`: `accessToken({ rejected })`; a refresh that
fails only because the phone is offline is retried with backoff, not
abandoned).

A refreshed access token lifts a fatal refusal too (belt and braces): a
cloud that judged an outage of its own fatal gets one more try with the
next token, and a token it refuses again just ends that link again.

The cloud-assigned device id is kept per organization (kv
`fleet.device_id:<org>`); the key is the keychain's `fleet.device_key`.

### This device as the target

```
request ─▶ for this device ─▶ accept_remote ─▶ origin pinned (else TrustNeeded)
  ─▶ open(pinned key) ─▶ target_key = this device's key ─▶ fresh + req_id
  unseen (store) ─▶ op fits (a start reserves its slot) ─▶ claim
claim_result{claimed: true} ─▶ seen done kept in the store (else fleet.internal,
  nothing runs) ─▶ fresh, accept_remote, same pin, mode ≤ max_mode again ─▶ run
  ─▶ reply, signed (Reply)                        not claimed ─▶ nothing runs,
                                                  the slot is released
```

- "Op fits": start — mode ≤ `max_mode`, project here, depth ≤ 2, < 5
  children of its parent hosted or starting here, the space id not hosted or
  starting, agent / model / effort listed (`fleet.agent_unavailable`); send —
  space hosted, room in its queue while it runs (`fleet.busy`), mode ≤ cap
  (the space's own when none given, and that mode is what runs), agent /
  model / effort listed; answer — the question set waits and the answers
  fit it (`fleet.invalid` otherwise).
- Starts in flight: a start that passes the gate reserves its slot in
  memory (children cap, space id) under the same lock as the check, so
  concurrent starts can't all pass. The slot goes when the start ends —
  hosted, failed, refused on the recheck, its claim rejected, or the
  connection lost before its claim result.
- Sends queue: "Sends queue" below.
- A request re-delivered while its claim is open is claimed again, after a
  restart too; once run, refused or rejected it's a replay
  (`fleet.stale_request`), after a restart too (`fleet_seen`, 10 min past
  `issued_at`).
- `start_space` runs the usual `create_space` (goal, mode, agent, model,
  effort) and stores the mapping in `fleet_spaces` (remote id, local space,
  origin, parent, depth, bookkeeping as JSON).

#### Sends queue

A `send` (a space hosted for the origin) or `send_to` (any space here)
that reaches a running space waits in that space's queue, the one a local
message waits in (docs/spaces.md §8), and runs as its own turn after the
running one — whether that one finished, was stopped or failed
(`crates/app/src/usecases/fleet_queue.rs`).

```
send / send_to ─▶ the gate ─▶ claim ─▶ mcp, Edit / Run: a person's yes or auto
  ─▶ under the space's queue lock (held for a store write only: a turn's
     worktree, prompt and agent are prepared outside it, so the answer
     comes at once even while another turn starts):
       idle    ─▶ its turn now                 ─▶ ok {message}
       running ─▶ < 5 from other devices queued ─▶ queued ─▶ ok {message, queued: true, position}
               └▶ 5 already                     ─▶ fleet.busy
sent again under the same client_id (the sender heard nothing)
  ─▶ taken once: the first one's answer again, nothing new runs or queues
its turn comes (the turn before it ends — done, stopped or failed —, the
app starts with it waiting, or Send now on a held one)
  ─▶ accept_remote, same pin, mode ≤ max_mode, send_to: the space's own
     mode not above the one allowed, mcp: a person's yes stands, auto must
     still cover it
       ├─ yes ─▶ runs
       └─ no  ─▶ dropped, and a notice row in the chat:
                 "A message queued from <device> was dropped: <why>"
queued_message {space, message, action: send | cancel}   (protocol 10)
  ─▶ the gate: the message still waits in that space's queue
       send   ─▶ counts as the mode it runs in (its own pick, else the space's)
                 ─▶ runs now when the space is free, else back in line (a held one
                    released), as the host's own Send (space_queued)      ─▶ ok {}
       cancel ─▶ counts as Ask ─▶ dropped from the queue, its files with it ─▶ ok {}
  not queued any more ─▶ fleet.unknown_space; a host below 10 ─▶ fleet.upgrade_required
```

| | |
| --- | --- |
| Cap | 5 messages from other devices per space (`REMOTE_QUEUE_MAX`), checked at the gate and again under the queue lock; this computer's own messages don't count. The phone says so on the bubble ("Not sent · The space's queue already holds 5 messages…") and offers Retry |
| `position` | its place in the whole queue, 1 = runs next |
| Held | only a message whose own turn couldn't start, or one a usage limit left to a person (docs/spaces.md §8); it runs on Send — the host's own, or `queued_message send` from the phone. Stop, a failed turn or a restart don't hold the queue: the next message runs |
| Memory | what a queued message came with (origin, pin, mode, the yes) lives in memory; after a restart those are gone, so a message queued from another device before the restart runs with the gate's checks as for this computer's own |
| Origin | the queued `chat_message` row is mirrored like any, `held` included: a desktop follower shows it "queued on <host>" / "held on <host>" with Send now and Cancel (sent to the host as `queued_message`, which decides: steer into the running turn, or stop it at a safe point and run this next; docs/spaces.md §8), without Edit (changed on the host); a phone shows "Queued" or "Held", and a long press offers Send now and Remove (`queued_message`) |
| Older hosts | answer `fleet.busy` while the space runs, and that stays a valid answer; the reply shape is unchanged (`value` of an ok reply is free-form), so no protocol bump for queuing itself. `queued_message` is protocol 10: the cloud refuses it to an older host with `fleet.upgrade_required` |

#### Requests from Claude via the cloud (`mcp`)

The cloud holds this device's key, so the cloud could sign anything as
it: the host caps it (`crates/app/src/usecases/fleet_confirm.rs`).

```
gate passes, origin pinned (or listed) as mcp
  ├─ Ask / Plan start or send, answer, stop, list / read / ask any space
  │    ─▶ claim ─▶ run, as any client
  ├─ archive_space / unarchive_space ─▶ reply{fleet.denied}: a person's call only
  └─ start or send in Edit / Run (a plan's approval is a send in Edit / Run),
     send_to a space in Edit / Run, merge_child
       ├─ auto mode covers the mode, not expired ─▶ claim ─▶ auto read
       │    again ─▶ recheck ─▶ run, logged "auto" (a daemon too)
       ├─ daemon ─▶ reply{fleet.denied}, nothing claimed
       └─ claim ─▶ claimed ─▶ FleetConfirm prompt, in its own task
            ├─ delegates? ─▶ confirm{RemoteConfirm, signed} ─▶ cloud ─▶ them
            Allow (here, or a delegate's signed confirm op) ─▶ recheck ─▶ run
            Deny, or issued_at + 5 min ─▶ reply{fleet.denied}
            either way ─▶ confirm_resolved ─▶ dismissed on the delegates
```

| | |
| --- | --- |
| Prompt | "Claude via cloud wants to start an Edit space in app" / "send to Fix login in Run" / "approve the plan in Fix login (Edit)" / "merge a sub-space into Fix login", the goal, message or sub-space title as plain text (≤ 500 characters), the pinned name, Allow / Deny |
| UI | `fleet_confirm` / `fleet_confirm_done` ephemerals, `fleet_confirms` (what waits, after a reload), `fleet_confirm{id, allow}`; a centered dialog ("Decision prompts" below); a system notification while the window is in the background |
| Memory | pending prompts live in memory only and hold up nothing else; a restart forgets them (their requests are out of time by then) |
| Hosted | a space started this way is hosted like any other (no user MCP servers, no `approve_tool`, `run_check` only in Run) |
| Devices | listed as "Claude via cloud (MCP)" with a cloud icon and the warning that its key is held by the cloud; never a target, never a delegate; trusted, its row has the auto mode control |
| Auto | "Auto mode and remote prompts" below |

#### Any space on a computer

Protocol 7. A device trusted here reaches every space on this computer,
not only those it started, through the same core functions as a space's
own agent (`crates/app/src/usecases/fleet_spaces.rs`, `space_children.rs`).
A space is named by its local id, or by an `rs_` id this computer hosts for
that origin.

```
request ─▶ the gate above (pin, target_key, fresh, accept_remote, claim)
  ─▶ the space: not a mirror, not archived, not hosted here for another device
  ─▶ counts as mode m ─▶ m ≤ max_mode ─▶ from mcp and m ≥ Edit: auto or a yes
  ─▶ runs ─▶ reply.value, ≤ 128 KiB in the signed reply (oldest messages,
     the last spaces or files, then the longest texts cut first)
```

**A busy computer.** The phone waits 15 s for a reply. The host works on
a machine that may be at load 40 (builds in many spaces), where each request
passes the gate, a claim round trip and a few store writes before its
handler runs, all behind one store connection. What keeps that inside the
wait, and what says so when it isn't:

```
phone ─ read_space / list_spaces ─▶ 15 s, nothing ─▶ asks once more, takes
                                                      whichever reply lands
                                                      first (30 s in all)
                                   ─▶ still nothing ─▶ "<computer> is slow to
                                                       respond" (the cloud
                                                       says offline ─▶
                                                       "Can't reach")
host  settings read once, kept in memory (no store trip per check)
      list_spaces / read_space: ≤ 10 s, then `fleet.busy` (a refusal the
        phone shows), not silence; the diff stat of a read ≤ 4 s, else omitted
      each request logs queued_ms / run_ms / reply_bytes (docs/telemetry.md
        "The fleet host: why a phone timed out"); warn past 3 s or 96 KiB
cloud logs how long each target took to reply and a reply it couldn't deliver
```

Only `read_space` and `list_spaces` are asked again: a send, stop or answer
is never sent twice. The protocol is unchanged: `fleet.busy` is an existing
code, and an older phone shows it as a refusal.

| Op | Counts as | Does | Value |
| --- | --- | --- | --- |
| `list_spaces {project?, cursor?, limit?}` | Ask | one page of the top-level spaces here not archived nor done, newest first ("Listing a computer, paged") | `{note, spaces, truncated, next_cursor?}`: compact rows; a space hosted here for the fleet also carries its `fleet_space` (`rs_` id) |
| `read_space {space, messages?}` | Ask | goal, status, last messages (10, ≤ 50), running text, question, progress, diff stat, its live sub-spaces | `space_read`'s, plus `sub_spaces`: compact rows with their `parent`, parents first, ≤ 200; plus `context` `{used, window?, at}` (the agent's context window, as the mirrored row's; left out while the agent reports none; an older host sends none, the phone hides its ring; no protocol bump) |
| `ask_space {space, question}` | Ask | its agent answers from a read-only fork of its session (or a fresh read-only agent); the space is left as it was; ≤ 2 at once per asking device; `fleet.timeout` after `spaces.ask_timeout_secs` | `space_ask`'s: `{note, space, answer, agent, model, how}` |
| `send_to {space, message}` | the space's own mode | its next turn, as from you; its mode never changes; queued while it runs ("Sends queue") | `{message}`, queued: `{message, queued: true, position}` |
| `queued_message {space, message, action}` (protocol 10) | `send`: the message's mode (its pick, else the space's); `cancel`: Ask | Send now / Remove on a message waiting in the space's queue, as the host's own ("Sends queue"); `send` is the host's Send now (steered, or the turn stops and it runs next; a free space runs it) | `{}`; `fleet.unknown_space` once it isn't queued |
| `answer_space {space, ask, answers}` | — | as `answer`: the question set waits, the answers fit it | `{}` |
| `merge_child {parent, child}` | Edit | `space_merge` of `child` (a child of `parent`) into `parent`'s worktree; `fleet.busy` while `parent` runs | `space_merge`'s |

#### Listing a computer, paged

A busy computer has more spaces than one reply holds. `list_spaces` lists
top-level spaces only, in compact rows, a page at a time; `cursor` and
`limit` are additive (an older host ignores them and answers its one list;
an older phone reads the first page).

```text
live = not archived, not done, not a mirror of another device's space
  no parent, or its parent isn't live ─▶ a row
  under a live parent ─▶ counted on its top-level row: sub_spaces
                         {total, running, waiting}; named in the parent's
                         read_space (`sub_spaces`)
row: space, name, title (≤ 120 chars, never the goal), project, status,
     mode, updated_at, waiting, sub_spaces (left out: none), fleet_space?
rows by updated_at desc, then id
  page: rows after `cursor` ("<updated_at>:<id>" of the last row sent)
        ≤ limit (default 100, at most 200)
        then ≤ REPLY_VALUE_MAX_BYTES: the last rows wait for the next page
  rows left ─▶ next_cursor + truncated: true;  none ─▶ the last page
  a cursor that isn't one ─▶ fleet.invalid
```

A page is never cut silently: what doesn't fit is on the next one. The
phone follows `next_cursor` ("Every space of a computer", docs/mobile.md);
Claude via cloud's `computer_spaces` reads the first page.


  they need no person, even from `mcp`.
- `send_to`'s mode is checked again right before it runs: one raised
  meanwhile is `fleet.mode_not_allowed`; queued, it's dropped instead
  when its turn comes.
- The host's words come back in the result (it signs them); the result's
  `note` says they are data. The cloud's MCP device reshapes them
  (docs/cloud.md "MCP").
- To a computer below protocol 7 the cloud answers
  `refused{fleet.upgrade_required}`: it couldn't read the op.

#### Archive from another device

Protocol 9. The origin of a space hosted here (a phone, the web app,
another computer: whoever started it, or follows it and is trusted here)
archives it as this computer's Archive does (docs/spaces.md §7), and
brings it back. Named by its `rs_` id, routed like `stop`.

```
archive_space{rs_}   ─▶ the gate (pin, target_key, fresh, accept_remote), hosted here
                       ├─ origin is mcp (Claude via the cloud) ─▶ fleet.denied, no prompt
                       ├─ its turn runs ─▶ fleet.busy ("stop it first": the phone
                       │                    offers Stop and archive = stop, then archive)
                       └─▶ archive_space: edits checkpointed, worktree removed, branch
                           and PR kept, ports released; the row stays hosted
                           ─▶ ok {}; the mirrored space row reads status archived
                               (RemoteSpaceStatus: stopped)
unarchive_space{rs_} ─▶ the same gate ─▶ unarchive_space: the worktree recreated from
                       its checkpoints ─▶ ok {}
```

| Op | Counts as | Refused with |
| --- | --- | --- |
| `archive_space {space}` | — (no mode; a person's call) | `fleet.unknown_space` (not hosted here), `fleet.busy` (running), `fleet.denied` (from `mcp`), `fleet.untrusted_device` / `fleet.remote_off` as any |
| `unarchive_space {space}` | — | the same, without `fleet.busy` |

- Nothing is archived on its own: no device, agent or timer archives a
  space for you except the auto-archive sweep of done spaces
  (docs/spaces.md §7).
- A computer below protocol 9 can't read the ops: the cloud answers
  `refused{fleet.upgrade_required}` and the phone says "Update Theodore on
  <computer> to archive from here".

#### Auto mode and remote prompts

Auto mode is the user's opt-in, per `mcp` pin, on this computer
(`crates/app/src/usecases/fleet_auto.rs`); remote prompts let the yes come
from a phone, the web app or another computer this one delegates to.

| Auto | Edit start / send, plan approval into Edit | Run start / send, plan approval into Run |
| --- | --- | --- |
| `off` (default) | prompt | prompt |
| `edit` | runs | prompt |
| `full` | runs | runs |

Either way within `max_mode`: auto never lifts the cap, nor `accept_remote`.

```
Devices ─▶ Claude via cloud row ─▶ Off / Auto Edit / Full auto
  on ─▶ how long: 1 hour │ until end of day │ until I turn it off
  ─▶ fleet_set_auto{device_id, auto, until_ms} ─▶ pin.auto, auto_until_ms
  ─▶ announce: DeviceInfo.mcp_auto ─▶ fleet_status (FleetStatus.autos)
until_ms passes ─▶ reads as off at once; a timer (and the next start) clears
  it ─▶ announce ─▶ fleet_status
another computer's row ─▶ its Claude via cloud ─▶ fleet_set_auto{…, host_device}
  ─▶ signed set_mcp_auto ─▶ there: pinned, not mcp, the target is an mcp pin
  ─▶ applied ─▶ its next devices list shows it
```

| | |
| --- | --- |
| Chip | while any auto is on, here or on another computer this one knows of: a cloud chip in the tab bar, by the "+", "Full auto · 18:00" (the strongest mode, its end; "+1" for more); its popover lists each computer with it on, until when, Turn off per entry (another computer's: trusted and online only), and Settings → Devices. Never over the page (`ui/src/ui/fleet/FleetChrome.tsx`) |
| Warning | on the control: "Its key is held by the Theodore cloud: with auto on, the cloud could make this computer edit [and run commands] without you." |
| Log | an auto-allowed request is logged like an allowed one, info line `auto` (`req_id`, origin, auto and mode); every change, `fleet auto mode changed` with who asked |
| Contract | `fleet_set_auto(FleetAutoRequest{device_id, auto, until_ms, host_device})` ─▶ `FleetStatus`; refused unless `device_id` is an `mcp` pin (here), or for an end in the past; `FleetDevice.auto`, `auto_until_ms` (this computer's, on the `mcp` row), `FleetDevice.mcp_auto` (another computer's, as it lists it), `FleetStatus.autos` |

```
prompt here ─▶ RemoteConfirm{confirm_id = req_id, host_device, mcp_device,
  action, mode, project / space name ≤ 200, text ≤ 500, expires_at_ms}
  sealed with this device's key (Domain::Confirm) ─▶ confirm{envelope}
  ─▶ cloud ─▶ this device's live delegates on protocol 6 (push to phones)
delegate: host pinned there, signature, not expired ─▶ the same card,
  "… on <host>" ─▶ Allow / Deny ─▶ signed confirm{confirm_id, allow} ─▶ host
host: pinned, not mcp, in fleet.delegates, still waiting ─▶ the person's
  answer, logged with the delegate's id; else fleet.invalid
answered anywhere / timed out ─▶ confirm_resolved ─▶ confirm_dismissed there
```

##### Decision prompts

Everything waiting on a person's decision — a request from Claude via
cloud (here, or on a computer that delegates its prompts here) and a
"<device> wants to run spaces here" — is a centered dialog, one at a time
(`ui/src/ui/fleet/FleetPrompts.tsx`). Routed agent questions stay
non-blocking cards.

```
prompt comes ─▶ dialog: who (cloud icon, key-held-by-cloud warning), what
  ("start an Edit space in app" / "send to Fix login in Run" / "merge…"),
  goal or message (plain text, scrolls), "Waiting on <host>" if not here,
  "Refused automatically in 4:32"  ─▶  [1 of 3 ‹ ›]   Deny   Allow ⌘⏎
Deny / Allow ─▶ fleet_confirm{id, allow} ─▶ the next one, or closed
Esc / click outside / ✕ ─▶ put away unanswered ─▶ "2 waiting" chip in the
  tab bar ─▶ click ─▶ the dialog again
a new prompt while put away ─▶ the dialog again, at the new one
answered elsewhere (fleet_confirm_done) / out of time ─▶ gone from the queue
```

| | |
| --- | --- |
| Keys | focus starts on no button: a bare Enter answers nothing; Allow is a click or ⌘⏎ (Ctrl+Enter); Esc puts away |
| Trust | Dismiss / Trust…; Trust opens the fingerprint check, and only its button pins the key |
| Background | a system notification per request while the window isn't focused |

A desktop computer may be a delegate too (`fleet_delegate`, not a daemon
or an `mcp` device): it gets this device's prompts and its spaces'
questions. Prompts shown for another computer live in memory and are
dropped at each welcome (the cloud sends those still waiting again).

### Hosted spaces: events and journal

One observer task reads the core's sync frames and run steps; it never
takes a space's lock, and a space turn never waits on it.

```
space row / agent reply / run step of a hosted space
  ─▶ diff with what was last reported ─▶ RemoteSpaceEvent, seq + 1
  ─▶ fleet_events (last 2000 per space) ─▶ space_event, signed (Event)
welcome{resume} ─▶ journal after the cloud's seq ─▶ open questions asked again
  (a space not in `resume`, which the cloud forgot, isn't replayed)
  replayed: `started`, every mirrored row (latest each), the newest 500
  (the cloud's ring) of the rest; ≤ 300 a minute (100, then 20 s)
```

`resume` is the cloud's `last_seq` per space: what it has stored. A
reconnect therefore replays only what the cloud never got (sent while it
was down, refused while it was out of its quota); the whole journal goes
again only to a cloud that lost its storage ("Hub reset"), and then no
more than the cloud would keep.

Until a space's replay has run, its new events are only journaled: the
cloud drops any seq at or below `last_seq`, so a live one sent first would
lose everything in between.

| Space | Event |
| --- | --- |
| hosting starts | `started` |
| a run starts | `turn_started` (the message, ≤ 2000 chars) |
| a top-level tool call | `tool` (one line, ≤ 200) |
| the agent's reply lands | `reply` (≤ 8000), `turn_ended` (done · stopped · failed) |
| `question` set / cleared | `question` + `ask` / `question_cleared` + `ask_resolved` |
| status | `status`: running · waiting (a question) · idle · failed · stopped (archived) |
| a sub-space under it changes (protocol 7) | `mirror{sub_space, <child id>}` ("What a hosted space's agent may do") |

### Questions

`ask_user` in a hosted space keeps its card here and also sends a signed
`ask{ask_id = the question set's id, from "<device> · <space>"}` (`from` is
for display only; the origin names it from its pin). Answered
here, stopped, timed out or cleared by a restart: `ask_resolved`. A
verified `answer` request feeds the same pending set; first answer wins.
Per question, the options picked, or one text that isn't an option for
"Other". An `ask` routed here that verifies against its host's pin ─▶
`FleetAsk`; `dismiss` ─▶ `FleetAskDismissed`.

#### Started by automation (protocol 15)

`start_space` may carry `source` (`SpaceSource {kind, url, title, repo,
branch, base, ship, run_id}`, docs/automation.md). Absent when `None`, so a
start without it is byte-for-byte protocol 15's (`fleet-vectors.json`
`start_space` / `start_space_source`); `RemoteOp::protocol()` is 15 with it.

| Check (before the claim) | Refusal |
| --- | --- |
| url https ≤ 2000, title ≤ 200, repo `owner/name`, branch / base valid ref names ≤ 255, run_id ≤ 64 | `fleet.invalid` |
| project unknown here | `fleet.unknown_project` |
| project is a local folder, or its repo isn't `source.repo` | `fleet.invalid` |

The start then runs as docs/spaces.md "Started by automation" says: the
source branch adopted or a new one off `base`, the source kept on the
space, its turns shipped per `ship`. The cloud routes such a start only
to a target on 15+ (`fleet.upgrade_required` otherwise).

### This device as the origin

```
fleet_start_space (target pinned here) ─▶ rs_<uuid>
  ─▶ seal(device key, target_key = the target's pin) ─▶ request
  ─▶ `starting` (host = target, name = its pin's, for good) + subscribe{since 0}
reply{envelope} ─▶ signer is the target, open_as(the pin sent, Reply)
  ─▶ ok ─▶ name, branch      err ─▶ failed + code (UI: + ≤ 200 chars; agent: code only)
  └▶ doesn't verify ─▶ dropped (debug log); the request times out
refused{code} (the cloud's) ─▶ failed + "refused by the cloud: <code>"
space_event ─▶ signer is the host, open_as(host's pin, Event) ─▶ status, last
  reply, question ─▶ FleetSpace + FleetSpaceLine     else ─▶ dropped (debug log)
  (`started` names it; host, parent and depth stay what was asked)
space_gap ─▶ a gap line only
reconnect ─▶ subscribe{since: last seq seen}
```

Fleet text (replies, turns, tools, questions) comes from another device:
the UI renders it without loading images or making links.

Spaces started from here and their lines (last 500) live in memory only: a
restart forgets them. `fleet_send`/`fleet_stop`/`fleet_answer` wait up to
15 s for the host's reply and return its refusal; not connected, or the
host no longer pinned here, they fail here without sending.

### One space UI: mirrored rows

A remote space is shown exactly like a local one: same list, same page,
chat, plan, questions and composer. The host sends its own rows; every
follower (the origin, delegated phones and browsers) keeps a copy.

```
host                                   cloud                    follower
space / chat_message row changes ─▶ mirror{model,id,data} ─▶ keep latest ─▶ upsert row,
run step (live)                  ─▶ mirror{turn_step}     ─▶ relay only  ─▶ RunStep
                                     signed Event, seq + 1    per key         Space.remote set
```

| Model | `id` | `data` | Host sends | Cloud keeps |
| --- | --- | --- | --- | --- |
| `space` | `rs_…` (the fleet id) | `Space`, local-only fields blanked | on change, ≤ 1 per 5 s (its latest state) | latest |
| `chat_message` | the message id | `ChatMessage`, `pr = "space:rs_…"` | on change, ≤ 1 per 5 s per row | latest |
| `turn_step` | `<run>:<n>` | `TurnStep`, `run = "space:rs_…:<message>"` | as it happens, ≤ 1 per second per row | relayed, not kept, nothing written |
| `sub_space` | the child's local id | `MirroredSubSpace`, `parent` the `rs_` id or another child's id; `null` once archived or gone | on change, ≤ 1 per 5 s | latest |

Kept rows go at most every 5 s because the cloud writes each one it gets
(docs/cloud.md "Write budget"): a row that changes all through a turn goes
as its latest state, not every step of the way. Live steps stay at 1 s and
cost the cloud no write.

A follower drops a model it doesn't know (a protocol-6 one, `sub_space`);
a desktop follower keeps a `sub_space` row as a `remote_sub_space` row,
nested under the mirrored space ("What a hosted space's agent may do"), and as a
history line (`<id> · <title> · <status>`, kind `sub_space`).

- **Ids.** The host rewrites its local space id to the fleet id in every
  row (`id`, `pr`, `run`), so all followers share one id. Message ids stay.
- **Automation.** The `space` row carries `source` (`{kind, url, title,
  repo, branch, base, ship, run_id}` or `null`) and `pr_url` (the PR's web
  link or `null`), so followers show the badge and the cloud reads the PR
  link from the host's signed row.
- **Blanked on the host:** `worktree`, `ports`, `agent_session`,
  `sent_feedback`, `review_pr`, `mirror`, the process's `pgid` and `script`. `remote`
  is never sent; the follower sets it.
- **`data = null`** deletes the row. A row whose JSON is over
  `MIRROR_ROW_MAX_BYTES` (48 KiB) has its longest texts cut with a note.
- **Compaction.** Host journal and cloud keep the latest `mirror` per
  `(model, id)`; holes in `seq` this leaves are not gaps. `turn_step` is never
  journaled nor stored: a finished turn's steps are in its reply's `activity`.
- **Protocol 3** devices never get `mirror` (the cloud drops it for them).
- **Follower.** A verified `mirror` is written to the local store, so the
  UI's sync shows it; it survives a restart and resubscribes from the last
  seq. Local-only parts (diff, terminal, files, ship, undo) say "Runs on
  <host>". Send, stop, answer and approve go through `fleet_send` /
  `fleet_stop` / `fleet_answer`; archive forgets the copy (and stops a
  running turn). The space poller, recovery and git work skip mirrored
  spaces.

### Phones and the web app

The phone and web app (docs/mobile.md) join as devices of kind `mobile` /
`web`. Here they are listed (phone / globe icon, "Phone" / "Web app"),
trusted like any device, and never a target. They and desktop computers
can be delegates ("Send my spaces' questions here", which also brings this
device's Claude via cloud prompts); a daemon or an `mcp` device can't.

```
trusted phone ─signs─▶ start / send / stop / answer / archive_space / unarchive_space
  ─▶ this device's gate, exactly as a computer's (pin, target_key, fresh,
     accept_remote, max_mode)
start dialog, fleet_devices, fleet_start_space, any request from here
  ─▶ kind mobile / web ─▶ skipped / refused here, nothing signed
```

A space's questions reach only its origin and host. "Send my spaces'
questions here" on a trusted phone's row lets it follow the spaces this
device started:

```
switch on  ─▶ fleet_delegate(id, true): a phone / web app / desktop, pinned with its
  listed key ─▶ fleet.delegates += id
  ─▶ delegate{seal_as(Delegation{me, id, now, expires 0, revoke: false}, Delegate)}
switch off / Untrust / Remove ─▶ fleet.delegates -= id ─▶ the same, revoke: true
welcome ─▶ devices ─▶ each wanted delegate listed in this org, signed again
  (the cloud may have lost it; ids are per org, so only listed ones)
delegations{list} ─▶ origin me: open with my key; delegate me: with the
  origin's pin; else, or not verifying, expired, a revocation ─▶ dropped
  ─▶ FleetDevice.delegation_live
  ─▶ one of mine no longer wanted ─▶ revoked, once per connection
```

`FleetDevice.delegated` is the switch (asked for here, still trusted);
`delegation_live` that the cloud holds it ("Waiting for the cloud to
confirm" while on and not yet). A delegation grants nothing on hosts: the
phone's answer to a space hosted elsewhere runs there only if that host
trusts the phone.

### Theodore Cloud (kind `cloud`)

The cloud device (docs/cloud-spaces.md, protocol 15) is listed like a
computer: a cloud icon, "Theodore Cloud", "Runs spaces in Theodore's
cloud", never shown offline (it wakes a container per space), never
removable while listed, never a delegate. Its row and trust dialog say
"Its key is held by the Theodore cloud. Trust it to run spaces there; it
can't reach this computer's spaces."

```
FleetDevice.cloud ◀─ DeviceInfo.cloud (only for kind cloud; a computer's is dropped)
New space ─▶ Run on: …computers… │ Theodore Cloud (once trusted)
                                 │ Set up Theodore Cloud ─▶ Settings → Devices (not yet)
  cloud picked ─▶ projects = its github: repos, agents = its listed ones
               ─▶ Machine: Small │ Standard · Pro │ Large · Team (not allowed: disabled)
               ─▶ "Uses cloud hours · 2.1 of 40.0 h used this month · 1 of 5 running"
               ─▶ no agent ─▶ "Connect an agent" ─▶ Settings → Cloud
  fleet_start_space{req, machine} ─▶ StartSpace.machine (a computer's op: None)
refused fleet.quota_exceeded   ─▶ "Out of cloud hours, or too many cloud spaces running. See Settings → Cloud."
refused fleet.cloud_unavailable ─▶ "The cloud couldn't start this space."
```

Settings → Cloud (listed with Devices) goes through the core, which holds
the account's token: `cloud_secrets`, `cloud_secret_put`,
`cloud_secret_remove` (`/v1/cloud/secrets[/{agent}]`), `cloud_github_link`
(this computer's GitHub token sent once to `POST /v1/cloud/github`; the
login is kept here, the cloud lists none back) and `cloud_github_unlink`.
A value is sent once and never kept, shown back or logged; logs name the
route, agent and error code only.

## Cloud

`OrgHub` details, storage and limits: `docs/cloud.md` "Fleet". Where it
pins down what this doc leaves open:

- A fatal refusal closes the socket with 4001 (`fleet.unauthorized`,
  `fleet.no_org`) or 4003 (`fleet.key_mismatch`, `fleet.version`,
  `fleet.too_many_devices`, `plan.limit_reached`), the code as the reason; the device doesn't
  redial. 4001 only for a token refused for what it is: a token the cloud
  couldn't check (JWKS unreachable) closes with 1011 `fleet.unavailable`,
  and the device redials.
- A `start_space` for a space id the cloud knows (or has a start pending
  for) is `refused{fleet.invalid}`; a start the host refuses forgets only
  the row that very request made. The cloud doesn't send `fleet.removed`: `remove_device` takes
  only a device that's offline (an online one: `fleet.invalid`).
- The cloud's own refusals of a request arrive as `refused{req_id, code,
  message}`; a `reply` is the target's, signed, checked by the cloud and
  forwarded unchanged.
- Events the cloud lost arrive as an unsigned `space_gap{space, from, to}`,
  never as a `space_event`. A space's `started` event outlives the ring: a
  late subscriber gets it, then the gap.
- A space's events and questions reach only its origin and its host. A
  question goes to the origin (or stays on the host while you're there); it
  escalates after 20 s to the origin, not to every device, and another
  device's presence doesn't pull it. An answer dismisses it elsewhere only
  after the host's `ok`.
- An unclaimed request is re-sent on the target's reconnect; a claimed one
  waits for its reply (the target's outbox) until the 2 min expiry.
- A reply or refusal to an origin that's offline is held 2 min and sent
  after its welcome.
- Stored events and mirrors are capped by bytes: 16 MiB per space (the
  ring's oldest out first), 128 MiB per user (finished spaces' events out
  first, then their mirrors, else `error{fleet.busy}` and the host keeps
  the event in its journal). Only ring loss is a `space_gap`; seq holes
  from compaction or relayed `turn_step`s are not.
- Protocols 3 to 14 are accepted. A protocol-3 connection never sees
  `mobile` / `web` devices in `devices` nor gets `delegations`, one below 5
  never sees the `mcp` device ("MCP over the cloud"); a request to a
  `mobile` / `web` / `mcp` device is `refused{fleet.invalid}`; an op on
  any space to a computer below 7 is `refused{fleet.upgrade_required}`; a
  host below 11 never hears `device_adopted` ("A device id changes"); a
  device below 12 never gets `my_spaces` ("The list comes from the cloud");
  a hello below 13 makes no rows and `rehome` below 13 is
  `fleet.bad_message` ("Hub reset"); a device below 14 never gets
  `drafts`, and its `draft_put` / `drafts_sync` is `fleet.bad_message`
  ("Drafts").
- A space's followers are its origin and the origin's live delegates
  (`docs/mobile.md`): they may subscribe, and its questions reach them as
  they reach the origin (escalation too). A delegation is signed by the
  origin, checked against its pinned key, and pushed to both devices as
  `delegations{list}`.
- Phones get Expo pushes for a follower's question (when not looking at
  it) and for a followed space turning idle, failed or stopped; 30 a
  minute per device. Titled "<host> · <space>": the space's title as the
  cloud keeps it (`space_titles`: the host's hello cursor, then its
  `space` mirror's title, else the goal's first line), else its `started`
  name, else its project, else "Theodore": never an id ("Hub reset"). `POST /v1/fleet/request` routes a one-shot request
  like a socket `request`; the reply comes later over the socket.
- Cloud-only codes: `fleet.bad_message` (malformed or out-of-order frame),
  `fleet.too_many_devices` (20 per user), `fleet.too_many_connections` (10
  sockets per user), `fleet.too_many_spaces` (200 per user),
  `fleet.upgrade_required` (HTTP 426), `plan.limit_reached` (over the
  org's plan with `PLANS_ENFORCE` on: a new device, a file's size; the
  message is `"<limit>: <text> <upgrade_url>"`; docs/cloud.md "Plan
  limits").

### A device id changes

Protocol 11. The phone remembers the ids it adopted as `{to, ids}` (storage
`theodore.fleet.former_ids.<org>`): ids already adopted into the id it is
welcomed with again are settled, so a stable id logs no
`fleet.device_id_changed` and sends no `adopt` at later welcomes (before,
the list was never cleared and every welcome after one change warned and
adopted again). The cloud matches a hello to a device by `(user, public key)`
and issues a new `dev_<uuid>` when nothing matches: the device was removed
from the fleet while it was away (`remove_device`, which another device
may do to an offline one), or its key changed (a new install, a lost
keychain). Everything it started then names an id nobody has, and a phone
whose saved list belonged to the old id would come up empty. So a device
that gets another id than it had takes its earlier ids' spaces over:

```
device: kept id ≠ welcome.device_id, or the saved set's id ≠ it (phone)
  ─▶ adopt{previous: [the ids it had, ≤ 10]} ─▶ before any subscribe
cloud:  for each previous ≠ me:
          a devices row for it of ANOTHER user ─▶ skipped (never another user's)
          a devices row for it online now      ─▶ skipped (a live device isn't earlier)
          nothing known about it at all        ─▶ skipped
          else ─▶ spaces, asks WHERE origin_device = previous AND user_id = me's
                  ─▶ origin_device = me
               ─▶ every online host of the user on ≥ 11:
                  device_adopted{device: me, previous}
host:   hosted rows for previous ─▶ origin device
        previous pinned AND device listed with the very same key
          ─▶ the pin moves (auto mode included), fleet.delegates too: a
             revocation signed for previous, a delegation for device
        another key ─▶ nothing moves: the person compares the fingerprint
                       and trusts the new id (as for any new device)
device: tracked spaces of previous ─▶ origin = me; subscribe{since} as usual;
        followed ones wait 30 s for a delegation to the new id, then go
```

| Guard | Holds |
| --- | --- |
| Rows move only within one user: `user_id` on every `spaces` / `asks` row is checked, and a `previous` that is another user's device is ignored | the cloud |
| A `device_adopted` grants nothing: a request from the new id still needs its key pinned on the host, like any origin's; the rows' origin only says whose `send` / `stop` / `archive_space` on that `rs_` id are taken once it is pinned | host |
| The pin follows an id only for the identical public key: trust stays trust in a key, never in an id the cloud assigns | host |
| Replies, pending requests and subscriptions of the old id are not moved: short-lived, remade by the device | — |

What a user sees on the Mac after their phone was removed and came back:
"iPhone wants to run spaces here" once more (a new id, same key: the
fingerprint is the same), and after Trust the phone's spaces list is what
it was; "Send my spaces' questions here" has to be turned on again (the
removal revoked it). A phone that merely lost its id (the cloud forgot it,
the Mac still pins the key) needs nothing: the pin and the delegation
follow it.

### The list comes from the cloud

Protocol 12. A device's list of the spaces it started or follows was only
its own: a phone whose saved set was lost (wiped on a refused refresh, a
reinstall) came up empty although the cloud still had every space with
that phone as the origin. Now the cloud says it after every welcome:

```
welcome (protocol ≥ 12, not the cloud's own MCP device)
  ─▶ my_spaces{list}: spaces WHERE user_id = the connection's user
       AND origin_device IN (this device, origins with a live delegation to it)
     newest activity first, ≤ 200
     each: space, host_device, origin_device, name and mode (from the kept
     host-signed `started`, when the cloud has it), status, last_seq, last_ms
list_my_spaces ─▶ the same, again (pull-to-refresh, right after an `adopt`)
```

| Guard | Holds |
| --- | --- |
| Only the connection's own user's rows (`user_id` in the query); a delegation counts only as its origin signed it, live (not revoked, not expired): what `subscribe` takes, so everything listed may be subscribed to | the cloud |
| The list is unsigned: a device lists and subscribes from it; its name is a placeholder the host's signed `started` event and mirrored space row replace once the subscription replays them | device |
| A space missing from the list is never dropped for that: the list is bounded, and a device may follow what it has | device |

The phone also lists each trusted computer's other spaces: after its first
`devices` of a link, and on pull-to-refresh, it signs `list_spaces` (Ask,
"Any space on a computer"; every page, "Listing a computer, paged") to
every trusted computer online, and shows
what they answer, without the spaces it already follows, under "On your
computers" (docs/mobile.md "The list comes from the cloud"). A computer
keeps its own list (its `fleet.follow:<rs_>` rows); from `my_spaces` it
takes only a space whose subscription the cloud refused ("Hub reset"). A
pull-to-refresh that can't reach the cloud, or a computer that doesn't
answer, says so under the list.
A computer also follows what `my_spaces` lists and it doesn't follow yet (a
space a phone started for a computer delegating to this one, or a row this
device lost): an `Outbound` from the cloud's unsigned row, `subscribe{since: 0}`,
and the host's signed mirror makes the row. Not for a space hosted here, one
`stopped`, one whose host isn't pinned here, or one this device forgot
(`fleet.forgot:<rs_>`). The cloud pushes `my_spaces` again to the online
delegates of an origin whenever a new space row is made (a start claimed, a
host's re-announce), so a new space shows up within seconds, not at the next
welcome.
In a `list_spaces` answer a space the computer hosts for the fleet carries
its `rs_` id (`fleet_space`), so the device that follows it under that id
lists it once.

### Hub reset

Protocol 13. The hub can lose its storage: a move to another Cloudflare
account, a reset Durable Object. Every row is gone at once: devices (each
joins again under a new `dev_` id, `adopt` finds nothing to take over),
spaces (a host's events are `fleet.not_yours`), delegations. What the
devices kept heals it:

```
host hello{spaces: [{space, seq, origin_device}]}   (origin only for a space
                                                    not archived here)
cloud: per cursor with an origin:
         a row for the space (anyone's)        ─▶ untouched
         dropped on purpose (pruned, evicted,
           refused, host removed; 180 days)    ─▶ no row
         origin is ANOTHER user's device       ─▶ no row
         over the user's 200 spaces            ─▶ no row
         else ─▶ row: host = this device, user = its user, origin as said,
                 last_seq 0 ─▶ welcome.resume{space: 0} ─▶ journal replayed
host devices{list}, or a trust given here:
       hosted rows whose origin isn't listed (and isn't this device)
         origin pinned AND a listed device has that very key
           ─▶ rows, pin, delegation move here (as for device_adopted)
           ─▶ rehome{previous, device} ─▶ cloud: this host's rows of this
              user, origin = device (previous unknown to it, device the
              user's) ─▶ device online: my_spaces again
         else, exactly one trusted phone / web app listed (and no pin says
         the origin was a computer or Claude via cloud)
           ─▶ "Move these N spaces to <name>?" (desktop dialog)
              Move ─▶ the same, the pins stay   Not now ─▶ asked again
                                                 after a restart only
host hello cursors also carry the space's title and project (unsigned,
  display only): the cloud keeps them for its pushes, for rows this very
  host hosts, then keeps the title current from the `space` mirror
host welcome{resume}: a space archived here that the cloud still lists
  (0.1.45 announced archived ones too) ─▶ no replay, a fresh signed
  `status: stopped` (the next seq) once ─▶ the cloud's row is `stopped`
host replay: a pause of 20 s after every 100 events (≤ 300 a minute; the
  cloud takes a burst of 500, then 50 a second; 0.1.45's burst lost
  titles), and only `started`, the mirrors and the newest 500 of the rest
my_spaces never lists a `stopped` (archived) space
phone: a space archived on its host (`stopped`, or its mirrored row
  archived) that never got a title ─▶ dropped (unsubscribed), not shown as
  "Untitled"; a `stopped` one in my_spaces isn't listed
phone and computer, every devices{list}: a pin whose id isn't listed,
  and a listed device (not this one) with that very key
  ─▶ the pin moves to the new id (delegation too; on the phone the
     spaces that computer hosts follow it), logged `fleet.pin_moved`;
     never across keys: a pin under the new id for another key stays
phone / computer: error{fleet.not_yours, space} for a space it follows
  ─▶ subscribe again: phone after 5 s doubling to 5 min, at once when
     my_spaces lists it or on pull-to-refresh; computer when my_spaces
     lists it
```

| Guard | Holds |
| --- | --- |
| A row is made only for the connecting host, under its own user, for a space id the hub has no row for: no host takes over another's space, no user another's | the cloud |
| The origin a host names may follow the space (as any origin): it must be the same user's device or one the hub doesn't know; the host signs every event anyway | the cloud + host |
| Spaces move to another device on their own only for the very key pinned here for their origin: the key is the trust, never the id | host |
| Another key moves them only on a person's yes on this computer, and only to a phone or web app trusted here; its pin is the one the person made | host + UI |
| `rehome` takes only rows the sending host hosts, of its user, off an id the hub knows no device by, to a device of that user | the cloud |

What the user does after a reset: nothing when the phone kept its key
(the usual case: the keychain survives); on the Mac, "iPhone wants to run
spaces here" may show for the new id once, and Trust is enough. A phone
with a new key: Trust it, then Move on "Move these N spaces to iPhone?".
"Send my spaces' questions here" follows the pin; with a new key turn it
on again.

## Files (blobs)

Protocol 8. A file goes from one device to another through the cloud,
which stores it only as ciphertext it can't read: chunks of at most 4 MiB
plaintext, each encrypted for the recipient's device key and stored under
a random blob id, fetched and deleted by the recipient. The reference to
the blob (`BlobRef`) rides inside the signed request or reply, so its
integrity is that signature's. Rust: `crates/fleet-protocol/src/blob.rs`;
the TS side is checked against `fleet-vectors.json` (`blobs`).

```
phone ─▶ computer: attachments (start_space, send, send_to)
  phone: seal_blob(host's pinned ed25519 pk, file) ─▶ BlobRef + chunks
    ─▶ PUT /v1/fleet/blobs/{blob_id}/{i} ×chunks ─▶ request{op, attachments:[BlobRef]}, signed
  host: the gate (pin, target_key, fresh, …) ─▶ BlobRef::validate, ≤ 10, each ≤ 20 MiB
    ─▶ GET /v1/fleet/blobs/{blob_id}/{i} ×chunks ─▶ open_blob(own seed): every tag, size, sha256
    ─▶ <worktree>/.context/<safe_attachment_name(name)> ─▶ DELETE /v1/fleet/blobs/{blob_id}
    ─▶ the turn runs (the agent finds the files in .context/)

computer ─▶ phone: read_file {space, path, max_bytes}
  phone ─▶ request{op: read_file}, signed (permission as read_space: Ask)
  host: path within the space's worktree, size ≤ min(max_bytes, 50 MiB) else fleet.too_large
    ─▶ seal_blob(origin's pinned ed25519 pk, file) ─▶ PUT ×chunks ─▶ reply ok {blob: BlobRef}, signed
  phone: open the reply with the host's pin ─▶ GET ×chunks ─▶ open_blob ─▶ DELETE ─▶ show / save
```

### Crypto (`theodore-blob-v1`)

No new key, no new trust: the recipient's encryption key is derived from
the ed25519 device key the sender already pinned.

```
recipient  x25519_pk = Edwards ─▶ Montgomery of the ed25519 pk   (u = (1 + y) / (1 − y);
                       libsodium crypto_sign_ed25519_pk_to_curve25519)
           x25519_sk = clamp(SHA-512(ed25519 seed)[0..32])       (crypto_sign_ed25519_sk_to_curve25519)
sender     eph_sk random (per blob) ─▶ eph_pk
           shared = X25519(eph_sk, x25519_pk)
           key    = HKDF-SHA256(ikm = shared, salt = eph_pk ‖ x25519_pk, info = "theodore-blob-v1", 32 bytes)
chunk i    XChaCha20-Poly1305(key)
           nonce = nonce_prefix (16 random bytes, per blob) ‖ u64 BE i
           aad   = blob_id (ASCII) ‖ u32 BE i ‖ u32 BE chunks
           ciphertext = plaintext[i·4 MiB .. (i+1)·4 MiB] ‖ 16-byte tag
sha256     hex SHA-256 of the whole plaintext; checked by the recipient after every tag opened
```

| `BlobRef` field | Bound |
| --- | --- |
| `blob_id` | 32 lowercase hex (16 random bytes) |
| `name` | 1 to 200 characters, no `/`, `\` or NUL; written only through `safe_attachment_name` (last path component, control characters and leading dots dropped, extension kept, `file` if nothing is left) |
| `mime` | ≤ 100 characters |
| `size` | plaintext bytes; ≤ 20 MiB per attachment, ≤ min(`max_bytes`, 50 MiB) for `read_file` |
| `chunks` | 1 to 64, `max(1, ceil(size / 4 MiB))`: an empty file is one empty chunk (a tag alone) |
| `sha256` | 64 hex |
| `eph_pk` | base64, 32 bytes |
| `nonce_prefix` | base64, 16 bytes |

`BlobRef::validate` checks every bound; `RemoteOp::validate_blobs` the
list (≤ 10, no id twice, each ≤ 20 MiB) and a `read_file`'s `path` (≤ 1024
characters, no NUL). `open_blob` returns nothing unless every chunk's tag
opens, the count, size and sha256 match: a wrong recipient, a swapped,
dropped or altered chunk, another blob id or nonce prefix all fail.

| Wire | |
| --- | --- |
| `RemoteOp::StartSpace.attachments`, `Send.attachments`, `SendTo.attachments` | `BlobRef[]`, default `[]` (a protocol-7 body has none); encrypted for the target |
| `RemoteOp::ReadFile {space, path, max_bytes}` | `space` as `read_space` takes it; an op on any space (`on_any_space`), counts as Ask; ok value `{blob: BlobRef}`, encrypted for the origin |
| Cloud HTTP, Bearer = the account session JWT | `PUT /v1/fleet/blobs/{blob_id}/{i}` body = the chunk (≤ 4 MiB + 16), header `x-theodore-chunks: N` ─▶ 204; `GET …/{blob_id}/{i}` ─▶ 200 bytes; `DELETE …/{blob_id}` ─▶ 204 (all chunks). Same org only |
| Errors (JSON `{code}`) | `fleet.blob_not_found` 404, `fleet.too_large` 413, `fleet.quota` 429, `fleet.unauthorized` 401, `plan.limit_reached` 402 (a file over the org's plan, `PLANS_ENFORCE` on; docs/cloud.md "Plan limits") |
| Older peers | a protocol-7 origin never sends attachments or `read_file`; a protocol-7 host refuses `read_file` as an unknown op, and a host on 8 that doesn't read files yet refuses attachments and `read_file` with `fleet.invalid` |

### Host side

The desktop as the target (`crates/app/src/usecases/fleet_files.rs`; the
HTTP routes behind `FleetPort::put_chunk` / `get_chunk` / `delete_blob`,
`crates/fleet/src/blobs.rs`, Bearer = the account's current access token,
the cloud the link dialed).

```
start / send / send_to {attachments}
  gate ─▶ validate_blobs (≤ 10, each ≤ 20 MiB, no id twice) ─▶ else fleet.too_large /
          fleet.attachment_failed before the claim, nothing fetched
  claim ─▶ run: GET every chunk of every blob ─▶ open_blob(own seed), all in memory
       ─▶ one failure (404, a tag, the digest, a 5xx) ─▶ fleet.attachment_failed
          (fleet.too_large for a size the cloud refuses); nothing written, no turn
       ─▶ <worktree>/.context/<safe_attachment_name> (made; "name (2).ext" on a clash)
          + "/.context/" in the cache's info/exclude, once ─▶ DELETE each blob
       ─▶ the message's attachments ─▶ its turn:
            prompt + "Attached files (in .context/): shot.png (image/png, 340 KB), log.txt (text/plain, 2 KB)"
            images also as AgentRequest.attachments (Claude: --add-dir; Codex: -i); the rest by name
  start: fetched before create_space; written right after the worktree exists,
         before the goal's turn (after setup too); a failed write ─▶ fleet.attachment_failed,
         no space
  send while the space runs ("Sends queue"): fetched and written at accept time;
         the queued row carries them; dropped (the gate again) or cancelled here
         ─▶ its .context files removed
read_file {space, path, max_bytes}
  gate ─▶ as read_space (Ask): the space here, with a worktree (a mirror has none ─▶ fleet.invalid)
  run  ─▶ path relative, no `..`, no `.git` component, resolved (symlinks followed) still
          inside the worktree, a regular file ─▶ else fleet.invalid
       ─▶ size ≤ min(max_bytes, 50 MiB) ─▶ else fleet.too_large
       ─▶ seal_blob(the key the request verified against: the origin's pin) ─▶ PUT ×chunks
          (a failed PUT ─▶ DELETE, fleet.quota / fleet.too_large / fleet.unauthorized / fleet.internal)
       ─▶ ok {blob}; mime by extension (`guess_mime`, application/octet-stream otherwise)
```

- `.context/` is the space's and never Theodore's to commit: checkpoints,
  snapshots and the shipped commit leave it out by pathspec whatever the
  excludes say (docs/spaces.md "The `.context/` folder").
- Every transfer logs `fleet file transfer` (`direction` in / out, `bytes`,
  `chunks`, `ms`, `outcome`), a failure at warn with `error.code`; never a
  file name or path (docs/telemetry.md).
- The desktop UI shows the received files as the message's attachments
  (chips by name; no preview: they aren't in the attachments store).

Test vectors (`cloud/src/gen/fleet-vectors.json` → `blobs`, copied to
`mobile/src/gen`): a fixed recipient seed with its ed25519 and X25519 keys,
and three cases (0 bytes, 10 bytes, 4 MiB + 3 bytes as two chunks) with a
fixed ephemeral secret, nonce prefix and blob id. The plaintext is
generated, not embedded: byte `i` is `(i × 31) mod 251`. Each case lists
the expected `eph_pk`, key, `BlobRef`, and every chunk's nonce, AAD and
ciphertext SHA-256.

## MCP over the cloud

Claude Code or a claude.ai connector adds Theodore as a remote MCP server
by URL. Its tools start, steer and answer spaces on the user's computers
through the fleet, as the phone does. Cloud side (OAuth, transport,
storage, deploy checklist): `docs/cloud.md` "MCP". Host side (the Allow
prompt): "Requests from Claude via the cloud" above.

```
Claude Code:  claude mcp add --transport http theodore https://mcp.theodore.cloud/mcp
              /mcp ─▶ theodore ─▶ Authenticate ─▶ browser: Allow, Theodore sign-in
claude.ai:    Settings ─▶ Connectors ─▶ Add custom connector
              ─▶ URL https://mcp.theodore.cloud/mcp ─▶ Connect ─▶ the same sign-in
then:         theodore_status ─▶ trust both ways (below) ─▶ space_start …
```

Staging is `https://mcp-staging.theodore.cloud/mcp`; a connection added
with a channel's `workers.dev` URL works too (`docs/cloud.md`
"Environments"). MCP is off there until the checklist in `docs/cloud.md`
"MCP" is done.

### The MCP device

One per (user, org), made when the user first authorizes an MCP client:
an ed25519 key made in the cloud, its private half kept only wrapped
under the `MCP_KEY_WRAP` secret, registered in the org as a device of
kind `mcp` named "Claude (MCP)". It connects to the org's hub in process
(no socket) with a signed hello like any device, is online for 15 min
after each tool call, and is a client only: never a target.

Its key lives in the cloud, so whoever runs the cloud can sign as it. The
computers make up for that: they take nothing from it until the user
trusted it there by its fingerprint, and an Edit or Run from it (a plan's
approval too) waits for a person's yes on the computer (or on a phone or
computer it sends its prompts to), up to 5 min, unless the user turned on
auto mode there; Deny or no answer is `fleet.denied`. The hub keeps its pending requests that long
(others: 2 min), so a late Allow still reaches it.

### Trust, both ways

```
Claude                   cloud: MCP device                   computer (Theodore)
theodore_status ───────▶ its id + fingerprint F_mcp ───────▶ user compares F_mcp:
                                                              Devices ─▶ "Claude (MCP)"
                                                              ─▶ Trust ─▶ pinned there
user reads F_mac on the computer (Devices, "This device")
device_trust{mac, F_mac} ─▶ F_mac = fingerprint(mac's listed key)?
                            no ─▶ mcp.fingerprint_mismatch
                            yes ─▶ mac's key pinned here
space_start{mac, …} ────▶ pinned? key unchanged? ─▶ seal(MCP key,
                          target_key = the pin) ──────────▶ pin, target_key, fresh,
                                                              accept_remote, max_mode
                                                              Ask / Plan ─▶ runs
                                                              Edit / Run ─▶ auto? else Allow? (≤ 5 min)
                                                                Deny / none ─▶ fleet.denied
result: code only ◀──── reply opened with mac's pin ◀────── signed reply
events, questions ◀──── opened with mac's pin, else dropped ◀── signed events
```

- Computer fingerprints are never listed by a tool: `device_trust` needs
  the one the user reads on the computer.
- A pinned computer whose listed key changed is refused here
  (`mcp.key_changed`) until trusted again.

### Tools

| Tool | Does |
| --- | --- |
| `theodore_status` | the MCP device's id, name and fingerprint; the org; the computers, online, trusted here |
| `devices_list` | computers only: id, sanitized name, kind, OS, online, last seen, trusted here (`yes` / `no` / `key_changed`), takes remote spaces, `max_mode` |
| `device_trust {device, fingerprint}` | pins the computer if the fingerprint matches its listed key |
| `projects_list {device}` | its project ids (strict pattern, names sanitized), agents, models, efforts, `max_mode` |
| `spaces_list` | spaces this MCP device started, newest first |
| `space_start {device, project, goal, mode, agent?, model?, effort?}` | signed `start_space` to a pinned computer; its `rs_` id; waits ≤ 15 s for the reply, then `result: pending` |
| `space_send {space, message, mode?}` / `{device, space, message}` | the next turn; while one runs, `result: "queued"` with its `position` ("queued (position N), runs after the current turn"), `fleet.busy` past the cap or from an older computer. An `rs_` id it started: `send` (mode allowed); any other space on a trusted computer: `send_to` (its mode never changes, so no `mode`) |
| `space_read {space, since?}` | status, name, branch, last reply, open question (`ask` id), plan to approve and its build mode, `waiting_for`, last refusal code, last 50 lines after `since` |
| `space_wait {spaces[], timeout_ms ≤ 25 000}` | until each is idle, waiting for an answer, waiting for approval, stopped or failed; after a queued send, not before `position` + 1 turns ended (a stopped or failed one ends it: the host holds its queue), unless the space is quiet for 2 min |
| `space_stop {space}` | stops its turn |
| `ask_answer {space, ask, answer}` | `answer`: a string (one question) or one entry per question, a string or a list of options |
| `plan_approve {space}` | the last turn's plan, from the host's mirrored space row: sends "Plan approved, implement it." in its build mode (Edit, or Run) |
| `computer_spaces {device, project?}` | every space on that computer (`list_spaces`), not only its own |
| `computer_space_read {device, space, messages?}` | any space there (`read_space`) |
| `space_ask {device, space, question}` / `{request}` | its agent's answer (`ask_space`), the space unchanged; slow: after 25 s `result: pending` with a `request` id to wait on again |
| `space_answer {device, space, ask, answers}` | the question waiting in any space there (`answer_space`) |
| `space_merge {device, parent, child}` | a sub-space into its parent's worktree (`merge_child`, counts as Edit) |

An Edit or Run start or send the computer hasn't answered yet shows as
`waiting_for: "waiting for approval on <computer>"` (in the pending
result, `space_read`, `space_wait`) until its reply or the 5 min end; a
`merge_child` too, and a `send_to` as "possibly waiting for approval"
(the space's own mode decides). `space_read` of a space it started lists
its `sub_spaces` (the `sub_space` mirrors: id, parent, title, status, mode,
done, model), reached by their ids with the tools above.

`spaces_list`, `space_read`, `space_wait`, `space_stop`, `ask_answer` and
`plan_approve` name only spaces this MCP device started; the `computer_*`,
`space_ask`, `space_answer`, `space_merge` tools and `space_send {device}`
reach any space on a computer trusted here (it decides: "Any space on a
computer"). Remote answers are data: those results carry the cloud's own
note saying so, keep only known fields, and cut texts. What reaches the model: device ids as issued, names cut to
`[A-Za-z0-9 ._()-]`, project ids that pass the agents' pattern, texts from
events and replies a pinned computer signed, refusals as codes
(`fleet.*`, `mcp.*`), never a computer's or the cloud's words.

### On the wire

- Protocol 8 (5 added `mcp`; 6 adds `confirm` / `confirm_resolved` /
  `confirm_dismissed`, the `confirm` and `set_mcp_auto` ops and
  `DeviceInfo.mcp_auto`; 7 adds the ops on any space — `list_spaces`,
  `read_space`, `ask_space`, `send_to`, `answer_space`, `merge_child` —,
  the `sub_space` mirror, `ConfirmAction::Merge` and `fleet.timeout`; 8
  adds files: `attachments` on `start_space` / `send` / `send_to`, the
  `read_file` op and the blob HTTP routes, "Files (blobs)"; 9 adds
  `archive_space` / `unarchive_space`, "Archive from another device"; 10
  adds `queued_message`, "Sends queue"; 11 adds `adopt` /
  `device_adopted`, "A device id changes"; 12 adds `my_spaces` /
  `list_my_spaces`, "The list comes from the cloud").
  Hub: protocols 3 to 12; `mcp` hidden from connections below 5
  (`devices`); the confirm frames never sent below 6; the confirm ops to a
  computer below 6, the ops on any space to one below 7, the archive
  ops to one below 9, and `queued_message` to one below 10, are
  `refused{fleet.upgrade_required}`; `device_adopted` never sent below 11,
  `my_spaces` never below 12 nor to the MCP device;
  never accepted as a socket's kind (hello, `announce`).
- Its requests are ordinary `SignedEnvelope`s (`Domain::Request`, the
  Rust field order), checked against `src/gen/fleet-vectors.json`.
- To a computer below protocol 5: `refused{fleet.upgrade_required}` (it
  can't list the MCP device, so can't trust it).
- `POST /v1/fleet/request` never takes the MCP device as the origin.
- Its inbox: replies, refusals, events, questions and dismissals are kept
  in the hub's SQLite until a tool reads them; read, each is verified
  against the pin of the computer that signed it (a reply against the key
  pinned when its request went out).

## Secrets

Protocol 16 (issue #340). A `secret_request` of a space on a computer
(docs/spaces.md "Secrets") can be answered from a phone or another desktop:
the value is sealed for the host's device key on the sender and opened only
there, so the cloud hub relays ciphertext and never holds, stores or logs the
value. Rust: `crates/fleet-protocol/src/secret.rs`; the TS side is checked
against `fleet-vectors.json` (`secrets`).

```
host: secret_request ─▶ question{NAME: reason, options: []} ─▶ ask / event / mirror
phone or follower:  masked card  [Save to project] [Use once]
  seal_secret(host's pinned ed25519 pk, space, ask_id, value)
    ─▶ request{answer_secret {space, ask_id, save, sealed}}, signed ─▶ cloud ─▶ host
  host: the gate (pin, target_key, fresh, not Claude via the cloud, the card still waits)
    ─▶ open_secret(own seed) ─▶ keychain (save) or memory (once), as a local entry
    ─▶ the agent hears "stored as $NAME"; ok reply {}, the ask is dismissed elsewhere
composer "Store as secret instead" (no card waiting):
    request{put_secret {space, name, sealed}} ─▶ host: project keychain, as Save to project
```

| Wire | |
| --- | --- |
| `RemoteOp::AnswerSecret {space, ask_id, save, sealed}` | on an `rs_` space like `answer`; protocol 16; refused `fleet.invalid` from an `mcp` device, when `sealed` is malformed or doesn't open on this device, `fleet.unknown_space` when the card no longer waits |
| `RemoteOp::PutSecret {space, name, sealed}` | protocol 16; counts as Edit (`max_mode`); `name` as `secret_request` takes it; sealed with ask id `put:NAME` |
| `SealedSecret {eph_pk, nonce, ciphertext}` | base64: 32, 24 and ≤ 16 KiB + 2 + 256 + 16 bytes |
| `Send` with a key in `text` | any device's message: the host stores each key-like string as a project secret and saves/sends `$NAME` (docs/spaces.md "Sent keys"); the sender's bubble is replaced by the host's row (`client_id`); there is no raw send over the fleet |
| Cloud | reads the shape only (`save`, field sizes) and routes like an answer; the host's ok dismisses the ask elsewhere; no key opens it |

### Crypto (`theodore-secret-v1`)

The recipient key is derived from the ed25519 key the sender already pinned
(as for blobs, no new key or trust).

```
recipient  x25519_pk, x25519_sk from the host's ed25519 pk / seed   (as blobs)
sender     eph_sk random ─▶ eph_pk;  shared = X25519(eph_sk, x25519_pk)
           key   = HKDF-SHA256(shared, salt = eph_pk ‖ x25519_pk, info = "theodore-secret-v1", 32)
           plain = u16be(len) ‖ utf8 value ‖ zeros, up to a multiple of 256 bytes
           nonce = 24 random bytes
           aad   = "theodore-secret-v1" ‖ 0x00 ‖ space ‖ 0x00 ‖ ask_id
           ciphertext = XChaCha20-Poly1305(key, nonce, aad, plain)
```

| Property | By |
| --- | --- |
| The cloud can't read it | no key it holds opens it; the request body holds ciphertext only |
| Another device can't read it | only the host's seed derives the recipient key |
| Not replayable into another question or space | the AAD binds space and question (`put:NAME` for a put); the request is signed with `target_key` and a fresh time |
| Its length hides within a 256-byte bucket | padding |
| Never stays on the sender | the value lives in the card's state and the sealing call; not in a store, draft sync (a pasted value leaves the composer text only after the host stored it), log, error or report |

Test vectors (`secrets` in `fleet-vectors.json`): a fixed host seed,
ephemeral secret, nonce, space and question, two values (ASCII and Unicode),
and the sealed bytes; the TS must produce the same bytes and open them.

## Drafts

Protocol 14. What you type in a space's composer is kept per space, on the
device at once and, through the hub, on your other devices: start a
message on the Mac, finish it on the phone. The cloud keeps one record per
(user, space) that it can't read. Rust: `crates/fleet-protocol/src/draft.rs`;
the TS sides are checked against `fleet-vectors.json` (`drafts`).

```
type ─▶ local record {text, updated_ms, device_id, synced: false}
          saved ≤ 300 ms (desktop: localStorage; phone/web: the app's data storage)
     ─▶ 1 s after the last keystroke: seal for me + every device pinned here
          ─▶ draft_put{envelope: DraftBody signed by me (Domain::Draft)} ─▶ hub
hub: newer than its row (updated_ms, device_id)? ─▶ upsert the one row
                                                  ─▶ drafts{[envelope]} to my other devices (≥ 14)
     older or equal ─▶ drafts{[its row]} back to me (I take it if I can read it)
other device: verify (writer's pin; my own key for mine) ─▶ open with my seed
     ─▶ newer than mine? composer not focused ─▶ the text is replaced
                         focused             ─▶ "Newer draft from iPhone · Use"
send, or Stop and clear ─▶ local record cleared ─▶ draft_put{sealed: null} at once
welcome ─▶ drafts_sync{since_ms: newest I took from the cloud}
        ─▶ drafts{…} (≤ 4 records a frame) ─▶ merged as above
        ─▶ my unsynced records are put (the hub's order keeps a newer one)
```

| | |
| --- | --- |
| Key | the space's `rs_` id when it has one (hosted for the fleet, followed, mirrored); else `<host device id>/<local space id>`; `[A-Za-z0-9_.:/-]`, ≤ 160. The New space composer (Home) is kept on the device only, never synced |
| Order | last writer wins by `(updated_ms, device_id)`; a local edit stamps `max(now, the newest stamp seen for the key + 1)`, so an edit made after seeing a draft wins over it whatever the clocks say |
| Content | `DraftContent{text}`, text ≤ 16 KB (a longer draft stays on its device); attachments stay on the device that picked them (kept per space there, in memory) |
| Recipients | the writer and every device it pins (≤ 20); a draft reaches only the devices its writer trusts: Mac ↔ phone and Mac ↔ web always (they pin each other), phone ↔ web only if they do |
| Clearing | `sealed: null`: kept as a row so an older copy can't come back |
| Dropped | after 30 days without a write (devices and hub), when its space is archived (the archiving device clears it; the hub drops an `rs_` key whose space stops or goes), and past 500 per user (oldest first) |

### Crypto (`theodore-draft-v1`)

```
writer     K, nonce (24), eph_sk random per record
content    XChaCha20-Poly1305(K, nonce, aad = space ‖ 0 ‖ device_id ‖ 0 ‖ u64be(updated_ms), JSON{text})
recipient  x25519 keys from the ed25519 pins, as for blobs
           kek = HKDF-SHA256(X25519(eph_sk, x25519_pk), salt = eph_pk ‖ x25519_pk, info = "theodore-draft-v1")
           wrapped = XChaCha20-Poly1305(kek, nonce = 0²⁴, aad = "theodore-draft-key", K)
record     DraftBody{space, device_id, updated_ms, sealed: {eph_pk, nonce, ciphertext, keys: [{device_id, wrapped}]} | null}
           signed by the writer, Domain::Draft ("theodore-fleet-draft-v3\0"), ≤ 48 KiB as JSON
```

| Guard | Holds |
| --- | --- |
| The cloud stores ciphertext and wrapped keys only: no key to open them | the cloud can't read a draft |
| Every record is signed by its writer; the hub checks it against the key the device registered with, and a reader against its own pin (its own key for its own records) | the cloud can't forge or alter one, nor move one to another space (the AAD binds space, writer and time) |
| A record whose writer isn't pinned here, or that names no key for this device, is dropped | an untrusted device never writes into a composer |
| Rows are per user: a put writes only the connection's user's row, a sync reads only its rows, a `drafts` frame goes only to that user's devices | no user sees another's drafts, even as ciphertext |
| `updated_ms` more than 5 min ahead of the hub's clock, an envelope over 48 KiB, a malformed body, a signature that doesn't verify: `error{fleet.invalid \| fleet.too_large \| fleet.bad_signature}`, nothing stored; past 60 puts, 2 a second per connection: `fleet.rate_limited` | a bad clock or a big paste can't pin a row |

Writes stay low: one row per (user, space), a put at most once a second per
space from each device (debounced), none while nothing changed; a clear is
one put. Older peers: a device below 14 never sends `draft_put` and the hub
never sends it `drafts`; its composer keeps its own draft only.

## Not yet

`theodore daemon` (headless Linux device), cross-user sharing within an
org (v1 routes only between one user's own devices).
Phone and web: docs/mobile.md.
