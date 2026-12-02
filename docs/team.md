# Team

What a Team-plan organization gets on top of Free and Pro: members and
roles, a shared PR inbox with review assignment, shared skills and config
defaults, policies, and a 30-day agent audit log. Prices and limits live in
the plans table (`docs/plans.md`, the plans coordinator's); this doc is the
behaviour and the wire contract every part builds against.

No SSO and no SCIM: members sign in with their own Theodore account (WorkOS
AuthKit, plan §6.12) and are invited by email.

```
admin desktop ──HTTPS──▶ cloud /v1/team/*  ──▶ OrgTeam DO (one per org, SQLite)
member desktop ─poll 60 s─┘   │                    ├ invites cache, roles mirror
member phone ───HTTPS─────────┘                    ├ repos + assignments
                              │                    ├ skills, config defaults
headless host (cloud space) ──┘                    ├ policy
                                                   └ audit (30 days, alarm prunes)
                     WorkOS: organizations, memberships, invitations, roles
                     plans:  entitlements (team on/off, seats), member minutes
```

## Gate

Every `/v1/team/*` route needs a bearer access JWT with `org_id` (as the
fleet routes). Then:

| Check | Refusal |
| --- | --- |
| token has no `org_id` | `403 team.no_org` |
| the org is a personal org (`external_id personal:<user>`) | `403 team.personal_org` |
| the org's plan has no team features (`entitlements.limits.teamFeatures`) | `402 plan.limit_reached`, `limit: "team"`, `upgrade_url` |
| the caller's role is below the route's (below) | `403 team.forbidden` |

Exceptions: `POST /v1/team/orgs` (creating a team org) needs only a signed-in
user; `GET /v1/team/state` never refuses for the plan or a personal org: it
answers `{ "team": false }` so every client can poll it blindly.

The plan check goes through one narrow port in the cloud
(`cloud/src/team/plans.ts`), adapted to the plans module
(`cloud/src/plans/contract.ts`, `PlansApi.entitlements`) when both land:

```ts
export interface TeamPlans {
  /** entitlements.limits.teamFeatures, seats purchased, upgrade url */
  team(orgId: string): Promise<{ enabled: boolean; seats: number; upgradeUrl: string }>;
  /** active members + pending invites changed; billing sets the Stripe quantity */
  seatsChanged(orgId: string, seats: number): Promise<void>;
  /** cloud minutes this member used in the current billing period */
  memberMinutes(orgId: string, userId: string): Promise<number>;
}
```

Until the plans module is merged the default `TeamPlans` reads the Worker var
`TEAM_ORGS` (comma-separated org ids with team on; `*` = every non-personal
org, for local dev), reports 50 purchased seats, records seats used in the
DO only, and counts 0 member minutes (so the cloud-hours rule can't block
yet). Once the plans PR lands the adapter is: `team()` ─▶
`plansClient(env, orgId).entitlements(orgId, now)` (`limits.teamFeatures`,
`seats`, upgrade url `PRICING_URL`), `seatsChanged()` ─▶ `syncSeats(orgId,
seats)` (`cloud/src/billing/seats.ts`); no plan numbers are duplicated here.
`memberCapCheck(teamFor)` returns the `(orgId, userId)` check; the plans
client runs it before the Plans DO reserves a lease
(`plansClient(env, org, { memberCap: memberCapCheck(teamFor) })`), and a
refusal passes through as `team.policy_blocked`. The Plans DO never calls
`ORG_TEAM`, so plans work with team off.

## Roles

WorkOS membership roles, slugs `owner`, `admin`, `member` (made once in the
WorkOS dashboard by the owner: "One-time setup" below). The token's `role`
claim is read for reads; every write re-reads the caller's membership from
WorkOS (cached in the DO for 60 s), so a demoted admin can't keep writing on
a 5-minute token.

| Action | member | admin | owner |
| --- | --- | --- | --- |
| read state, inbox, skills, config, policy, own audit rows | ✓ | ✓ | ✓ |
| assign / unassign a review, claim one | ✓ | ✓ | ✓ |
| invite, revoke an invite, remove a member, set `member`/`admin` roles | — | ✓ | ✓ |
| edit repos, skills, config defaults, policy | — | ✓ | ✓ |
| read and export the whole audit log | — | ✓ | ✓ |
| make or unmake an owner, rename or delete the org | — | — | ✓ |
| leave | ✓ | ✓ | ✓ unless the last owner (`409 team.last_owner`) |

## Seats

`seats used = active members + pending invites`. Every change calls
`TeamPlans.seatsChanged(org, used)`; billing pushes the Stripe quantity
(the plans coordinator's). An invite past the purchased seats is allowed and
grows the subscription (decision D1 below).

## Routes

Body and errors as the rest of the cloud (`docs/cloud.md`): JSON ≤ 64 KiB,
`{ error: { code, message } }`. CORS for `WEB_ORIGINS` (the phone's web
build reads them). Rate limit: `RL_USER`. Times are epoch ms. `rev` is the
org's monotonic revision, bumped by every write except audit posts (else
every member's poll would refetch after each turn). An unknown member,
invite or assignment: `404 team.not_found`.

| Route | Role | Body ─▶ answer |
| --- | --- | --- |
| `POST /v1/team/orgs` | signed in | `{ name }` ─▶ `{ organization_id }`; WorkOS org (no external id), the caller `owner`. The app then switches to it (refresh + `organization_id`). |
| `GET /v1/team/state` | member | ─▶ `TeamState` below; `If-None-Match: "<rev>"` ─▶ `304` |
| `GET /v1/team/members` | member | ─▶ `{ members: Member[], invites: Invite[], seats: { used, purchased } }` |
| `POST /v1/team/invites` | admin | `{ email, role }` ─▶ `{ invite: Invite }`; WorkOS sends the email; already a member: `409 team.already_member` |
| `DELETE /v1/team/invites/{id}` | admin | ─▶ `204` |
| `PATCH /v1/team/members/{user_id}` | admin (owner for `owner`) | `{ role }` ─▶ `{ member }`; the last owner can't be demoted (`409 team.last_owner`) |
| `DELETE /v1/team/members/{user_id}` | admin; anyone for themself (leave) | ─▶ `204`; the membership deleted at WorkOS, the user's assignments unassigned |
| `PUT /v1/team/repos` | admin | `{ repos: string[] }` (`github:owner/name`, ≤ 200) ─▶ `{ rev }` |
| `PUT /v1/team/assignments` | member | `{ pr, assignee }` ─▶ `{ assignment, rev }`; `assignee: null` unassigns |
| `POST /v1/team/assignments/done` | member | `{ pr }` ─▶ `{ assignment, rev }` (the assignee, or the agent run's runner, marks it reviewed) |
| `PUT /v1/team/skills/{name}` | admin | `{ description, body }` (body ≤ 32 KiB, ≤ 100 skills) ─▶ `{ rev }` |
| `DELETE /v1/team/skills/{name}` | admin | ─▶ `{ rev }` |
| `PUT /v1/team/config` | admin | `{ yaml }` (≤ 32 KiB; stored as text, parsed by the app) ─▶ `{ rev }` |
| `PUT /v1/team/policy` | admin | `Policy` ─▶ `{ rev }` |
| `POST /v1/team/audit` | member (the app) | `{ events: AuditEvent[] }` (≤ 100, each `id` a client uuid, idempotent) ─▶ `{ accepted }` |
| `GET /v1/team/audit` | admin (a member: own rows only) | `?from&to&user&cursor&limit≤500` ─▶ `{ events, cursor }`; `&format=csv` or `json` ─▶ a download (`content-disposition: attachment`), every row in range, no cursor |
| `GET /v1/team/policy/check` | member | `?agent&model&mode&effort&where=computer\|cloud` ─▶ `{ ok: true }` or `{ ok: false, blocked: Blocked }` (for the cloud-spaces `canStart`, and phones) |

### Types

```ts
type Role = 'owner' | 'admin' | 'member';
type PrRef = string;            // "github:owner/name#123"

interface TeamState {
  team: true; org_id: string; rev: number; role: Role;
  repos: string[];
  assignments: Assignment[];    // open ones and those done in the last 7 days
  skills: { name: string; description: string; body: string; updated_at: number }[];
  config_yaml: string | null;
  policy: Policy;
}

interface Member { user_id: string; email: string; name: string | null; role: Role; joined_at: number }
interface Invite { id: string; email: string; role: Role; invited_by: string; expires_at: number }

type Assignee =
  | { kind: 'user'; user_id: string }
  | { kind: 'agent'; runner_user_id: string };   // that member's desktop runs Theodore's AI review
interface Assignment {
  pr: PrRef; assignee: Assignee; assigned_by: string; assigned_at: number;
  state: 'open' | 'done'; done_at: number | null;
}

interface Policy {
  agents: string[] | null;           // null = any; ids: claude, codex, gemini
  models: string[] | null;           // null = any; exact model ids or aliases (opus, sonnet…)
  modes: ('ask' | 'plan' | 'edit' | 'run')[] | null;
  max_effort: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | null;
  cloud_hours_per_member: number | null;   // per billing period
  member_overrides: Record<string, { cloud_hours?: number | null }>;  // by user_id
}

interface Blocked {
  code: 'team.policy_blocked';
  rule: 'agent' | 'model' | 'mode' | 'effort' | 'cloud_hours';
  message: string;          // "Your organization allows only Claude and Codex."
  allowed?: string[];       // what is allowed, for pickers
}

interface AuditEvent {
  id: string;               // client uuid; a repeat is ignored
  at: number;
  kind: 'space_started' | 'turn' | 'shipped' | 'space_archived' | 'policy_blocked';
  space_id: string; space_title: string | null; project: string | null;
  where: 'computer' | 'cloud'; device_name: string | null;
  agent: string | null; model: string | null; mode: string | null; effort: string | null;
  pr_url: string | null;                       // shipped
  tools: Record<string, number> | null;        // turn: tool name ─▶ calls
}
// stored with user_id and email from the token, never from the body
```

Effort order: `low < medium < high < xhigh < max`.

## Shared PR inbox

The cloud has no code-host access: each member's desktop lists the PRs of
the org's `repos` with the member's own host token (as its inbox does
today) and overlays the org's assignments.

```
desktop poll /v1/team/state (60 s, and on window focus; 304 when unchanged)
  ─▶ repos ─▶ Inbox → Team: open PRs of those repos (own host token;
              a repo the member can't read is listed as "no access")
  ─▶ assignments ─▶ a chip per PR: "Ann reviews" · "Agent review (Bob's Mac)"
assign  ─▶ PUT /v1/team/assignments ─▶ rev+1 ─▶ every desktop sees it within a poll
agent   ─▶ assignee {agent, runner_user_id}: only the runner's desktop picks it up,
           runs Theodore's AI review on that PR, posts it as a draft review there,
           then POST /assignments/done
```

## Shared skills and config defaults

An org layer under the existing three (docs/config.md):

```
org (cloud) ──▶ global ──▶ repo ──▶ local ──▶ effective config
 │
 └─ lowest priority: defaults only; any file of yours overrides it key by key
```

- The app keeps the last `config_yaml` and skills it got in its data
  directory (`<data>/team/<org_id>/config.yaml`, `skills/<name>/SKILL.md`),
  so it works offline and starts with them.
- **Trust**: commands from the org layer (`spaces.setup`, `run`, `check`,
  `archive`, `env`) are gated like the repo layer's (docs/config.md §5): they
  run after Allow, per project, against the hash of the set. An admin's file
  is someone else's file.
- Skills: each org skill is offered to agents as the skills feature does
  (plan §8.4), named `org:<name>`; a local skill of the same name wins.
- Project settings → Spaces shows values from the org layer as "org".

## Policies

Enforced where the agent runs, so one check covers every way in:

```
start / turn on a computer ─┐
phone ─▶ fleet ─▶ host ─────┼─▶ host core: team_policy::check(policy, agent, model, mode, effort)
cloud space (headless host)─┘        │ blocked ─▶ refused with Blocked.message, audit policy_blocked
cloud space start ─▶ canStart ─▶ OrgTeam: cloud_hours_per_member vs TeamPlans.memberMinutes
pickers (desktop, phone) ─▶ hide what the policy disallows, say why ("Set by Acme")
```

- A cached policy applies offline; with none cached nothing is enforced.
- A running turn isn't stopped by a policy change; the next one is checked.
- Local agents run on the member's own computer and subscription, so their
  enforcement is the app's (a patched client can skip it). Cloud spaces are
  enforced server-side too.

Error code in the app: `team.policy_blocked` (`docs/telemetry.md`).

## Audit log

Every app reports its own spaces' events (`POST /v1/team/audit`, batched,
retried from a store queue), the headless host in a cloud space included.
The cloud stamps `user_id`/`email` from the token. Rows older than 30 days
are deleted by the DO's daily alarm. Admins read and export them in Settings
→ Organization → Audit (CSV or JSON); members see their own.

Never in the log: prompts, replies, file contents, tool arguments, tokens.
Only counts of tool calls by tool name. Events older than 30 days or more
than a day ahead are dropped on arrival. CSV cells starting with `= + - @`
get a leading `'` (no formula runs in a spreadsheet). A deleted account's
rows stay until they age out, with the email blanked.

## UI

Desktop, Settings → Organization (the active account's org):

```
Organization  Acme · Team · 7 of 10 seats
 ├ Members    list, role menu, remove; Invite by email; Leave
 ├ Repos      the shared inbox's repos
 ├ Skills     list, edit (markdown), delete
 ├ Config     YAML editor (the org layer), validated by the app's parser
 ├ Policies   agents, models, modes, max effort, cloud hours per member
 └ Audit      table, filter by member and dates, Export CSV / JSON
personal org or no team plan ─▶ "Create a team" / upgrade link, nothing else
```

Members see the same pages read-only (no Audit beyond their own rows).
Inbox gets a "Team" section; a PR's header gets "Assign reviewer".

Phone and web (`mobile/`), Settings → Organization: members and roles,
policy summary, assignments assigned to me — read-only. The new-space
pickers hide what the policy disallows.

## One-time setup (owner)

1. WorkOS dashboard, each environment: roles `owner`, `admin`, `member`
   (slugs exactly), `member` the default.
2. WorkOS: invitations enabled (AuthKit sends the email).
3. `wrangler.toml` already declares `ORG_TEAM` and its migration; the next
   deploy creates the class.

## Decisions for the owner

| # | Question | Default built |
| --- | --- | --- |
| D1 | An invite past the purchased seats: grow the subscription, or refuse? | grow (seats = members + pending invites) |
| D2 | Personal orgs keep the WorkOS role `admin`; team orgs use `owner` / `admin` / `member`. Rename personal to `owner`? | leave personal as is |
| D3 | Audit retention 30 days for every Team org, no longer option | 30 days |
| D4 | Local agents run on the member's own Mac and subscription: policy is enforced by the app there (a patched client can skip it); cloud spaces are enforced server-side. Enough? | yes |
| D5 | Models limited and the agent would run its unknown default model: refuse and ask the member to pick one, or allow? | refuse |
