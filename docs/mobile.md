# Theodore on phone and web

One Expo app (`mobile/`, React Native + TypeScript) for iOS, Android and the
web. It is a fleet **client**, never a host: it starts, follows, steers and
answers spaces that run on your computers (docs/fleet.md). No repo, no agent,
no git on the phone.

```
iPhone / Android / browser                     Theodore cloud            your computers
┌──────────────────────────────┐   WSS    ┌──────────────────┐   WSS   ┌────────────┐
│ sign in: WorkOS AuthKit PKCE │─────────▶│ OrgHub (per org) │◀────────│ mac-A host │
│ device key: ed25519          │          │                  │◀────────│ linux host │
│   iOS Keychain / Android     │  HTTPS   │ push tokens      │         └────────────┘
│   Keystore / WebCrypto+IDB   │─────────▶│ POST /v1/fleet/  │
│ fleet client (TS):           │          │       request    │──push──▶ Expo Push ─▶ APNs / FCM
│   hello, seal, verify, pins  │◀──push───│                  │
└──────────────────────────────┘          └──────────────────┘
```

## What it does (v1)

| Screen | Does |
| --- | --- |
| Sign in | AuthKit hosted page (PKCE, no secret), org picker when you're in several (through the cloud, like the desktop); several accounts can be signed in at once ("Several accounts" below) |
| Drawer | One list: the spaces you started from here or follow and the ones your trusted computers run, each once, newest activity first by day (Today, Yesterday, Previous 7 days, Older); each row with its computer under the title ("Zhan-mac · 2 sub-spaces, 1 running"; offline: dimmed), a status dot, search over all of them; Devices; the bottom row "(JI) Jean · Personal ⇅ ⚙": the active account and organization, a tap opens the Accounts sheet, ⚙ Settings. No "New space" row: that is the header's ✎ |
| Home (new space) | The goal in the composer; under the hint a project chip and a computer chip ("theodore on mac-A", a sheet each; the computer's sheet holds the mode up to its cap), in the composer the model chip (top 4, All models, Effort); last picks remembered (below, "New space"). Before this run's first devices list: skeleton chips and "Connecting to your devices…", typing allowed, Send off; the server unreachable ─▶ "Can't reach the server", Retry (below, "First connection") |
| Devices | This device's fingerprint (large, copy) to show on the computer; a card per device, computers first (kind, online, OS · mode cap · agents, fingerprint), trust / untrust with the fingerprint confirm; on a computer, its auto mode per Claude via cloud device (Off / Auto Edit / Full auto, for 1 hour, until end of day or until turned off) |
| Settings | Account card (the active account); Accounts (the same sheet as the drawer's: switch account or organization, add one, sign out), Organization (switch), Devices, This device (fingerprint, copy), Appearance (Light / Dark / System), Notifications, About (version, server); sign out (of the active account) |
| Settings | Account card; Organization (switch), Devices, This device (fingerprint, copy), Appearance (Light / Dark / System), Notifications, Privacy (Share usage data, Send error reports, What's collected: docs/telemetry.md "Mobile"), About (version, server, Copy / Share diagnostics); sign out |
| Plan | Settings → Plan: plan name, "12 h of 40 cloud hours used" with a bar, reset date, devices limit, seats (Team); `/upgrade` (web only) starts Checkout ("Plan and billing" below) |
| Space | Its chat (or history lines), send a message any time: your bubble shows at once, "Sending…" over it, and the field clears ("Optimistic sends" below); while a turn runs the host queues it (the bubble reads "Queued", "· 1 queued" on the strip), Stop beside Send; not sent ─▶ "Not sent · why", Retry / Edit; the composer's one chip is the model's, its sheet also holds the next message's mode (shown in the header: "on mac-A · Running · Edit"); 📎 attaches photos and files, previewed above the field, uploaded on pick ("Files" below); the running turn's steps; above the composer the activity strip ("Activity strip" below): what runs now and a timer, the turn's subagents and the space's sub-spaces, a tap opens the activity sheet; Approve / Revise a plan (Approve shows as your message at once), answer its question (the card collapses to "Answered: …" at once); a `secret_request` shows a masked card (Save to project / Use once) whose value is sealed for the host's key and sent, never kept on the phone, and a pasted key in the composer is held behind "Store as secret instead" (docs/fleet.md "Secrets"); a space started from Home opens here before the host answers ("Starting on mac-A…"); a file path in a reply (`src/app.tsx`) or a file on your bubble opens the file viewer |
| Sub-space | A sub-space of a followed space, read from its host by its local id every 3 s while in front: its last messages, running text, question (answered there), a composer that messages it in its own mode, with 📎 ("Sub-spaces" below) |
| File | A file of a space on a computer, pushed with Back: its name, "mac-A · theodore · 340 KB", Save or share; an image pinch-zooms, a PDF pages, text and code are monospace and highlighted ("Files" below) |

Questions and "space finished" arrive as push notifications; a question's
options are notification buttons (one tap answers it, signed on the phone,
sent over HTTPS). The web build has no push in v1: it shows them while open.
A push is titled "<computer> · <space's title>"; the cloud never puts an
id in one (no title known yet: the project's name, else "Theodore";
docs/fleet.md "Hub reset"), and its tap opens the space by the id in its
data. iOS shows a push as the cloud sent it (no notification service
extension), so the phone's own title is used only for a notification it
shows itself (an answer from a button that failed to send).
A request from Claude via cloud waiting on one of your computers (when it
sends its spaces' questions here) shows on Home as a card and arrives as a
push with Deny / Allow buttons (docs/fleet.md "Requests from Claude via the
cloud").

A question lives in its chat; nothing lists questions across spaces (no
bell, no "waiting" list on Home or in the drawer):

```text
push notification ─────────────▶ its space (answer there, or on the push)
drawer space row ● waiting ────▶ its space (the question card)
Claude via cloud Allow / Deny ─▶ Home's ConfirmsBanner (no chat to hold it);
                                 its push opens Home
```

## Trust, the same model

The phone is one more device with its own key; nothing about the fleet's
trust changes (docs/fleet.md "Trust").

```
phone: makes its ed25519 key on first sign-in, shows its fingerprint
mac-A (Settings → Devices): sees "iPhone", compares the fingerprint, Trust
  ─▶ mac-A runs requests the phone signs (start, send, stop, answer), within max_mode
phone: trusts mac-A the same way ─▶ only then targets it and believes its signed events/replies
```

- The phone signs every request with `Domain::Request`, verifies every event,
  ask and reply against keys it pinned, exactly like the desktop core.
- Phone and web are never targets: `DeviceInfo.kind` is `mobile` or `web`,
  `accepts_remote` is always `false`, and the cloud refuses requests to them.
- The key is the device's identity and is made once per install
  (`src/keys/seed-store.ts`, `store.web.ts`): one key store per JS runtime
  (every fleet client, the push sweep's short-lived ones included, shares
  it), a read that throws (the keychain locked in the background, a failing
  store) fails that dial and makes no key, an empty read is repeated once,
  and a key just made is read back so two writers agree on one. Making one
  is logged at warn with `fleet.key_generated` and why; a welcome with
  another id than the device had is logged with `fleet.device_id_changed`
  (docs/telemetry.md "Mobile"). The device then adopts its earlier ids'
  spaces (docs/fleet.md "A device id changes").

## Following a computer's spaces (delegation)

A space's events and questions go only to its origin and host (docs/fleet.md).
For questions from spaces you started on the Mac to reach your phone, the Mac
**delegates**:

```
mac-A (Devices → iPhone → "Send my spaces' questions here")
  ─▶ sign Delegation{origin: mac-A, delegate: iPhone, issued_at, expires_at}  (Domain::Delegate)
  ─▶ cloud stores it; iPhone now may subscribe to mac-A's spaces and gets their asks (+ push)
iPhone answers ─▶ signed by the iPhone ─▶ the host runs it only if it trusts the iPhone
revoke on mac-A ─▶ signed revocation ─▶ cloud drops it
```

The cloud can't forge a delegation (signed by the origin, checked against the
origin's registered key), and a delegate gains no power on hosts: answers and
requests still need the host's own trust in the phone's key.

## Kept across restarts

iOS kills a backgrounded app at will; the Spaces list must not come back
empty. The saved set is a fast cache: the list itself comes from the cloud
("The list comes from the cloud" below). Like the desktop's `fleet.follow:<rs_>` (docs/fleet.md "One space UI:
mirrored rows"), the app keeps the spaces it started or follows, per account
and organization (`src/fleet/saved.ts`): every account signed in here has
its own sets, one per organization, and so do Home's last picks
(`theodore.fleet.picks.<user>.<org>`) and the pending state.

```
a change (event, mirror row, start ok, follow) ─▶ saved within 1 s
app to the background ─▶ saved now
launch ─▶ the active account's session ─▶ saved set of <user>.<org> ─▶ listed at once, last known status
       ─▶ socket ─▶ welcome
            the set's device id (or the kept one) isn't this one ─▶ adopt{previous} first
                 (docs/fleet.md "A device id changes"): the spaces stay, under the new id
            started here ─▶ subscribe{since: last seq}
            followed     ─▶ delegations: its origin still delegates here ─▶ subscribe{since}
                                         else ─▶ dropped (30 s later after an id change)
account or org switch ─▶ the shown set goes, its storage is kept (sets are per <user>.<org>)
the session goes (sign-out, a refresh refused) ─▶ nothing shown, the set kept
an account leaves this device ─▶ its sets (every org) and picks are removed; the others' stay
```

| Kept per space | Not kept |
| --- | --- |
| the list's view (host, name, project, branch, mode, status, last reply, question), last seq | live turn steps |
| newest 100 lines, the mirrored space row, its sub-spaces (≤ 50), newest 100 chat messages (≤ 512 KB) | older messages: not replayed, the resubscribe starts after the last seq |

- At most 50 spaces, the most recently active; the others' records are removed.
- Where: files in the app's documents directory (`expo-file-system`) on
  native, IndexedDB on web, memory in tests. Not secure-store: Android caps
  a value near 2 KB.
- A set names the fleet device id it was written for. One restored from a
  backup onto another phone, or kept by a device that joined again under a
  new id (removed from the fleet while away), is listed as before and
  adopted at the welcome: the cloud moves the same user's spaces to the new
  id before anything is subscribed, never another user's. The earlier ids
  are kept per org (`theodore.fleet.former_ids.<org>`, ≤ 10) and named
  again at every welcome that gives yet another id.
- What is read back is shape-checked again (it is still another device's text).

## The list comes from the cloud

The cloud knows every space this phone started (and every space of a
computer that delegates to it); the saved set only shows them faster.
Protocol 12, docs/fleet.md "The list comes from the cloud":

```
launch ─▶ saved set listed at once (cache)
welcome ─▶ my_spaces{list} (newest first, ≤ 200)
   tracked here ─▶ kept as it is (a followed one read back is subscribed)
   not tracked  ─▶ tracked: the cloud's name, mode and status as placeholders
                   ("Untitled space" without a name), subscribe{since: 0}
                   ─▶ the host's signed started event and mirrored row replace them
   missing from the list ─▶ never dropped for that
adopt sent ─▶ list_my_spaces (the welcome's list predates the move)
first devices list of the link, back in the foreground, every minute while
the list shows, pull-to-refresh
   ─▶ list_spaces (Ask) to each trusted computer online, every page
      ("Every space of a computer")
   ─▶ its top-level spaces (no parent), without archived / done ones and
      mirrors of spaces running elsewhere; a space tracked here left out:
      the computer names its fleet id (`fleet_space`), an older one is
      matched by its name for it (src/fleet/computers.ts)
   ─▶ one list with the phone's own (`drawerSections`, src/ui/drawer.ts):
      each space once (a computer's row naming a tracked rs_ id is dropped),
      by last activity, in the same day sections; the computer's name under
      every row's title
   ─▶ a row opens /computer/<computer id>/<local id>: a root screen like
      /space/<id> (☰, new space, no Back), the remote space screen
      (src/components/remote-space.tsx): read_space now, then every 3 s
      while in front; send_to, answer_space
pull-to-refresh ─▶ list_my_spaces + the computers again (`refreshSpaces`)
```

### Every space of a computer

docs/fleet.md "Listing a computer, paged". A host lists top-level spaces
only, a page at a time; the phone follows `next_cursor`
(`allPages`, src/fleet/computers.ts):

```text
list_spaces {project: null}            (the body an older host read)
  ─▶ page: rows + next_cursor? ─▶ list_spaces {project: null, cursor} …
  stop: no next_cursor, a cursor that doesn't move, 500 top-level spaces
        (COMPUTER_SPACES_MAX), or 20 pages
  every page in ─▶ the computer's rows replaced at once (no half list)
  a page after the first fails ─▶ the pages in, plus the rows it had
        before that weren't seen; the computer is named as not answering
  the first fails ─▶ its last rows stay
row's line "2 sub-spaces, 1 running" ─▶ the host's counts (`sub_spaces`)
opened ─▶ read_space ─▶ `sub_spaces` (its tree) under it (`withSubTree`):
        its screen's tree, and kept under it across later listings
        (`carriedListing`) while it is still listed
an older host ─▶ one list, sub-spaces as rows with a parent: as before
```

Grouping, the same for the phone's own spaces and a computer's:

| Space | In the list | Its sub-spaces |
| --- | --- | --- |
| top-level (no parent) | a row; "N sub-spaces, 1 running, 1 waiting" counts the live ones only (not archived, not merged or shipped) | the tree in the right drawer of its screen, any depth; a row opens `/sub-space/<space or computer>/<child>`, which shows the part of the tree under it |
| a sub-space (a parent, listed or not) | no row | — |
| tracked here and listed by its computer (`fleet_space`) | the phone's own row only | a computer that lists it with a parent: no row (`SpaceView.nested`) |

A space whose parent is done or archived has no row: open it from its
computer.

Opening a computer's space never shows an empty screen:

```
open ─▶ no devices list yet, nothing listed  ─▶ "Connecting to the Theodore cloud…"
     ─▶ link down ─▶ dialed now, the read waits for the welcome (≤ 15 s)
     ─▶ read_space ─▶ ok      ─▶ goal, messages, running text, question, tree
                    └ refused ─▶ "Couldn't open this space" + the reason + Retry
     ─▶ every 3 s while in front, and at once when the link is back;
        a later failure keeps the chat, the reason in one line over the composer
```

A computer's own space isn't followed (no event stream): nothing is
hosted for this phone, so the cloud has no subscription to give, and its
screen polls `read_space` while it is in front.

"Not connected to the Theodore cloud" under the search field:

```
pull ─▶ link welcomed ─▶ refresh
     └▶ link down ─▶ dial now (no backoff wait) ─▶ welcomed within 10 s ─▶ refresh
                                                └▶ not ─▶ "Not connected …"
next welcome ─▶ the note is cleared; shown only while the link isn't connected
```

- A computer that refuses (`fleet.untrusted_device`: it doesn't trust this
  phone yet) or doesn't answer keeps the rows it gave last; one no longer
  trusted here loses them.
- An offline computer keeps its last rows, dimmed ("mac-A, offline"). They
  are saved per `<user>.<org>` (`theodore.fleet.computers.<user>.<org>`,
  ≤ 50 per computer, shape-checked on load), listed at launch before the
  socket, and removed with the account's other sets.

## Protocol additions (crates/fleet-protocol, v4)

| Addition | Shape |
| --- | --- |
| `DeviceKind::Mobile`, `DeviceKind::Web` | in `DeviceInfo.kind`; never targets |
| `ClientMessage::RegisterPush{token, provider}` | `provider`: `expo`; replaces this device's token; empty token removes it |
| `ClientMessage::Delegate{envelope}` | body `Delegation{origin_device, delegate_device, issued_at_ms, expires_at_ms, revoke}`, `Domain::Delegate`, signed by the origin |
| `ServerMessage::Delegations{list}` | the delegations naming this device (as origin or delegate) |
| `POST /v1/fleet/request` | Bearer JWT + `{device_id, envelope}`: a one-shot signed request (a notification action, no socket). Answers `{accepted}` or `refused{code}`; the reply comes later as push or over the socket |

The app speaks protocol 15. Since v4 it also reads (and sends):

| Addition | What the app does |
| --- | --- |
| `DeviceKind::Mcp` (v5) | listed as "Claude via cloud"; never a target |
| `DeviceInfo.mcp_auto` (v6) | a computer's auto mode per `mcp` device it pins, on its Devices card; changed with a signed `RemoteOp::SetMcpAuto` to that computer (trusted here) |
| `ServerMessage::Confirm{envelope}` (v6) | `RemoteConfirm`, `Domain::Confirm`, opened with the host's pin, signer = `host_device`; kept until `confirm_dismissed`, its expiry, an answer, or the next welcome (the cloud sends the waiting ones again) |
| `RemoteOp::Confirm{confirm_id, allow}` (v6) | the card's or the push's Allow / Deny, to the host; a late one (`fleet.invalid`) just drops the card |
| `RemoteOp::ArchiveSpace{space}` / `UnarchiveSpace{space}` (v9) | Archive from a drawer row's long-press menu ("Archive" below), routed like a stop; a host below 9 ─▶ `fleet.upgrade_required` from the cloud |
| `ServerMessage::MySpaces{list}`, `ClientMessage::ListMySpaces` (v12) | after every welcome, and on pull-to-refresh or after an adopt: the spaces the cloud says this device may follow, merged into the list ("The list comes from the cloud" above) |
| `ClientMessage::DraftPut{envelope}`, `DraftsSync{since_ms}`, `ServerMessage::Drafts{list}` (v14) | the composers' drafts across your devices, end-to-end encrypted ("Drafts" below, docs/fleet.md "Drafts") |
| `DeviceKind::Cloud`, `DeviceInfo.cloud`, `StartSpace.machine` (v15) | "Theodore Cloud" in the computer pickers with its sizes and hours (docs/cloud-spaces.md "Desktop and phone"); `SpaceSource` on an automation start is never sent by the app |
| `ClientMessage::Adopt{previous}` (v11) | sent right after a welcome that gives this device another id than it had (or than its saved set names): the cloud moves the same user's spaces to the new id ("Kept across restarts" above, docs/fleet.md "A device id changes") |

## Cloud (cloud/)

- Push registry per `mobile` device; the hub sends through the Expo Push API
  (no APNs/FCM keys in the Worker) to a space's followers (its origin and the
  origin's delegates): a question for a follower that's offline or not at
  the app, and a space turning idle / failed / stopped. Title
  "<host> · <space>"; body the question with its options numbered
  (≤ 180 chars); category `ask_opt2` / `ask_opt3` (numbered buttons + Reply) or
  `ask_text` (Reply, Open); multi-question asks have no buttons. Contract:
  `mobile/src/push/README.md`, mirrored in `cloud/src/fleet/push.ts`.
- `POST /v1/fleet/request` routes like a socket `request`; rate-limited per user.
- Delegations stored per origin; subscribe/ask routing = origin, host, and the
  origin's live delegates.
- CORS for the web app's origins only (`https://app[-staging].theodore.cloud`
  and the workers.dev `https://theodore-web[-staging].prd-instance.workers.dev`, per env).
- Requests targeting a `mobile` / `web` device: `refused{fleet.invalid}`.

## App (mobile/)

```
mobile/
  app/                 expo-router routes: (auth)/sign-in, choose-organization, callback;
                       (app)/ drawer around a stack: index (Home, new space),
                       space/[id], s/[id] (a space link, "Space links" below),
                       devices, settings pushed over it; start ─▶ /;
                       model-, computer-, project-picker, activity-sheet: the
                       composer's and the strip's sheets (iOS);
                       space/[id] and computer/[device]/[space] (a computer's
                       own space; both root screens with ☰);
                       sub-space/[space]/[child], file/[space] (a file
                       of a space on its computer), devices, settings
                       (+ settings/organization, device, about) pushed over it;
                       start ─▶ /
  src/components/      the shell and composer, adapted from the chat template (below)
  src/auth/            AuthKit PKCE, session + refresh, org select/switch via cloud, RS256 check;
                       several accounts: accounts.ts (index), multi.ts (one client per account)
  src/shell/           wiring: AppProviders (auth + fleet clients, auth state, fleet lifecycle)
                       (not src/app: expo-router would take src/app as the routes root)
  src/fleet/           pure TS client: socket, hello, seal/verify (domain tags), pins, journal of lines,
                       spaces kept across restarts (saved.ts; data.* storage per platform),
                       files: blob.ts (seal/open), blob-store.ts (the cloud's chunks), file-cache.ts
  src/keys/            DeviceKey: secure-store (iOS/Android) | WebCrypto + IndexedDB (web)
  src/push/            expo-notifications: register, categories, background answer; route.ts
                       (which account a push is for), sweep.ts (the token in other accounts' orgs)
  src/state/           stores (zustand) the screens read
  src/telemetry/       the logger, product events, redaction, the choice, the sinks
                       (docs/telemetry.md "Mobile"); SharingCard on Home asks once
  src/ui/native/       the native kit: SwiftUI (iOS) / Compose (Android) / RN (web) controls
  src/gen/fleet.ts     copied from cloud/src/gen (generated from Rust; never edited)
```

- Crypto: `@noble/ed25519` (pure JS, audited) with the same domain tags as
  Rust; a shared test vector (key, message, signature) produced by Rust keeps
  both sides honest. Files: `@noble/curves` (X25519 from the ed25519 keys),
  `@noble/ciphers` (XChaCha20-Poly1305), `@noble/hashes` (HKDF, SHA-256),
  checked against the Rust blob vectors ("Files" below).
- Keys never leave secure storage except to sign; on web the private key is a
  non-extractable WebCrypto key in IndexedDB.
- Redirect URIs to register in WorkOS: `theodore-mobile://callback` (native, per
  channel scheme) and the web origin's `/callback`.

### Space links

A space's PR footer carries `https://theodore.cloud/s/<id>` (docs/spaces.md
§6 "PR body"; the page: docs/website.md "Space links"). On a phone with
Theodore Code installed the OS hands the link to the app; the app also
takes `theodore-mobile://space/<id>` and the web app's own
`/space/<id>`. The id in a link is the space's id **on the computer that
runs it**, while the phone lists spaces by fleet id (`rs_…`), so the app
resolves it (`src/shell/spaceLink.ts`, tested).

```text
https://theodore.cloud/s/<id>      iOS: Universal Link (ios.associatedDomains: applinks:theodore.cloud,
                                        applinks:staging.theodore.cloud; the site serves
                                        /.well-known/apple-app-site-association for J33CB2C73P.app.theodore.mobile)
                                   Android: App Link (android.intentFilters, autoVerify, https theodore.cloud
                                        and staging.theodore.cloud, pathPrefix /s/; the site serves
                                        /.well-known/assetlinks.json — its fingerprint is a placeholder until
                                        the owner fills it in, docs/website.md)
  ─▶ expo-router: /s/<id> (app/(app)/s/[id].tsx, over Home, the anchor; signed out: the sign-in first)
     a listed space with that fleet id, or whose mirrored row has that id ─▶ replaced with /space/<fleet id>
     neither, the first connection not done yet ─▶ "Looking for this space…" (up to 8 s)
     neither ─▶ "This space isn't on your devices" — it runs on a computer you don't follow
                from here, or was archived; a Home button. Never a crash, never an empty chat.
/space/<id> with a host's id (the web app, from the site's "Open in the web app") ─▶ the same resolution
```

`screenOfPath` reports the screen `s`, never the id. The association
files are checked against `app.json` in `test/routes.test.ts`.

### Sign-in

The desktop's flow (plan §6.12), in TypeScript (`src/auth`):

```
Sign in (or "Add another account", "Sign in again" with login_hint = its email)
 ─▶ PKCE S256 + 256-bit state ─▶ hosted AuthKit page
   native: ASWebAuthenticationSession / Custom Tab ─▶ theodore-mobile://callback
   web:    popup ─▶ <origin>/callback ─▶ root layout posts the URL to the opener
 ─▶ state matches ─▶ POST /user_management/authenticate (code + verifier, no secret)
 ─▶ RS256 vs JWKS, iss, exp (60 s), client_id, sub ─▶ secure store (its own entry; the
     accounts index names it active, "Several accounts" above) ─▶ (app)
     └─ organization_selection_required ─▶ choose-organization ─▶ cloud select-organization
     └─ no org ─▶ background: cloud POST /v1/orgs/personal ─▶ refresh into it
refresher: 60 s before exp; offline ─▶ retry 30 s doubling to 10 min; rejected ─▶ signed out
```

| | Native | Web |
| --- | --- | --- |
| Sessions (one per account) and the accounts index | `expo-secure-store`, Keychain after first unlock (notification actions answer in the background) | `localStorage`: readable by any script on the origin (no third-party scripts ship) |
| Several instances | one | tabs share one refresh token: refresh under a Web Lock, re-read before and after, adopt another tab's rotation |
| JWKS fetch | direct | needs WorkOS CORS for the origin; unreachable: a token from WorkOS keeps its claim checks, one from the cloud fails |

- RS256 is verified in plain TS (BigInt + `@noble/hashes`): Hermes has no
  WebCrypto `subtle`, so `jose` can't run there.
- The web origin must also be an allowed web origin (CORS) in the WorkOS
  dashboard, or the browser can't read `/user_management/authenticate`.

### Several accounts

Several WorkOS accounts can be signed in at once; the app runs as one of
them (the active account) in one of its organizations, and switches in
place (`src/auth/accounts.ts` the index, `src/auth/multi.ts` the client
over one `AuthKitClient` per account).

```text
drawer bottom
 ▢ Devices
 (JI) Jean · Personal      ⇅  ⚙        tap the row: the Accounts sheet over the drawer,
                                        which stays open behind it; ⚙: Settings

Accounts (the sheet: iOS formSheet route /accounts-sheet, Android Compose
          ModalBottomSheet in place, web a modal; Settings › Accounts opens the same;
          dismissed ─▶ the drawer as it was; a switch (org, new account, sign out)
          ─▶ the drawer closes as it happens)
  (JI) Jean
       Personal                         ✓   the account and its orgs; tap an org: switch to it
       Acme Studio
  (JA) jean@acme.com
       Acme Inc
       Sign in again                        a session that can't refresh: the sign-in, its email as login_hint
  + Add another account                     the normal WorkOS sign-in (an org pick stays in the sheet);
  ───                                       the new session joins the list and becomes active
  Sign out of Jean                          the active account only ─▶ the next one (or the sign-in screen)
```

| Stored (secure store: Keychain / Keystore / `localStorage`) | What |
| --- | --- |
| `theodore.accounts` | the index: active account; per account its user id, name, email (shown only on this device, never sent anywhere), the org it is in, its orgs as the cloud last listed them, stale, when its orgs last got the push token, last used |
| `theodore.account.<user id>` | that account's session (as before, one `Session` per entry) |
| `theodore.account` | the single session of older builds, adopted into the index at the first start |

```text
switch (another org, or another account)
  ─▶ the active session changes ─▶ the fleet client closes its link, settles requests
     in flight as timed out, forgets what was shown ─▶ dials as <user>.<org> (its own
     fleet device id per org, as today) ─▶ that scope's saved spaces listed, its picks read
  ─▶ "Switching to Acme Inc…" on Home and in the connection banner until the welcome
     (src/state/accounts.ts; the first-connection skeletons meanwhile)
refresh rejected (any account) ─▶ its row reads "Sign in again"; the active one ─▶ the
  next usable account takes over, or the sign-in screen
inactive accounts ─▶ no background refresher; refreshed when a push or a sweep needs them
```

Pushes reach every account signed in here:

```text
account added              ─▶ before it is active: its other orgs get this device's token
                              (a short-lived fleet client per org: connect, register_push, close;
                              src/push/sweep.ts); its active org gets it from the main link
app start                  ─▶ inactive accounts, at most once a day: the same, in every org
                              they are known to be in
sign-out of the active one ─▶ the main link sends register_push "" for its org, its other
                              orgs get "" the same way
a push arrives (tap)       ─▶ the space is looked up in the saved sets of every <user>.<org>
                              (src/push/route.ts): another account's ─▶ switch to it, then open
a push's button / Reply    ─▶ answered as that account: its token in that org, this device's
                              id there (POST /v1/fleet/request), no switch
```

- The push payload names the space and its host, not the org or user: the
  title can't say the org yet (a cloud follow-up: `data.organization_id`
  and an org name in the title for a device registered from several
  accounts). A confirm push (no space) is answered as the active account.
- The active account's other organizations get the token when it switches
  to them (the main link registers it at every welcome).

### Native UI

Screens are built from `src/ui/native` (on `@expo/ui`): one import, the
same props everywhere, a real native control per platform. Metro picks
`X.ios.tsx`, `X.android.tsx` or `X.tsx` (web).

```tsx
import { Button, Form, Row, Section, Switch, confirm } from '../../src/ui/native';
```

| Kit | iOS (SwiftUI) | Android (Compose, Material 3) | Web (React Native) |
| --- | --- | --- | --- |
| `Button` primary / secondary / plain / destructive, `loading`, `disabled`, `fullWidth` | `Button` `.borderedProminent` / `.bordered` / `.borderless` / role destructive | `Button` / `FilledTonalButton` / `TextButton` / `OutlinedButton` in danger | `Pressable` (destructive: outlined, red text) |
| `Button` `fullWidth` in a `Section` `plain` (Sign out) | row button, label centered | the button across the screen, no card | the button across the screen, no card |
| `Button` glassProminent / glass (floating over content) | 26+: `.glassProminent` / `.glass`; before: `.borderedProminent` / `.bordered` | `Button` / `FilledTonalButton` | as primary / secondary |
| `Segmented` (Ask/Plan/Edit, short sets) | `Picker` `.segmented` | `SingleChoiceSegmentedButtonRow` | joined segments |
| `Select` (device, project: longer lists) | `Picker` `.menu` | `ExposedDropdownMenuBox` | row that unfolds the choices |
| `Select` in a `Form` (Theme) | `Picker` `.menu`: "Theme   System ⌃⌄" | `ListItem` (value as supporting text) + `DropdownMenu` | row that unfolds the choices |
| `glass` on `Segmented`, `Select`, `TextField` (standalone) | 26+: `glassEffect` capsule / rounded behind it; before: as without | ignored | ignored |
| `Glass` (RN content on a surface: banner, panel; `shape`, `radius`, `tint`, `fallback`) | 26+: `GlassView` (`expo-glass-effect`); before: the `fallback` | `View`, `fallback` in Material You colors | `View`, `fallback` |
| `TopBar` (pushed screen: `title`, `onBack`, `action`) | before 26: "‹ Back", title, action (26+: the native glass bar instead) | Material 3 `TopAppBar` (back arrow, `titleLarge`) | "‹ Back", title, action |
| `Switch` (label, `detail`, `icon`) | `Toggle` | `ListItem` + `Switch`, row `toggleable` | row + RN `Switch` |
| `TextField` (single / `multiline`, `placeholder`, `onSubmit`, `submitLabel`) | `TextField` (vertical axis, `lineLimit`) | `OutlinedTextField` (ime action) | `TextInput` |
| `Progress` circular / linear, `value` 0…1 or none | `ProgressView` | `CircularProgressIndicator` (a value) / Expressive `LoadingIndicator` (none) / `LinearProgressIndicator` | `ActivityIndicator` / bar |
| `Form` › `Section` (`title`, `footer`, `plain`) › `Row` (`label`, `value`, `detail`, `icon`, `chevron`, `selected`, `destructive`, `loading`, `onPress`) | `Form` (inset grouped, scrolls) › `Section` › row `Button` | scrolling `Column` › titled `Card` › `ListItem` (no chevron) | `ScrollView` › card › rows |
| `icon` on `Row`, `Switch`, `Select` (`src/ui/native/icons.ts`) | SF Symbol in a `Label` (accent) | Material Symbol, the `ListItem`'s leading content (`assets/icons/*.xml`) | Lucide |
| `FormSlot` (any RN view inside a `Form`) | `RNHostView` | `RNHostView` | `View` |
| `Menu` (`label`, `groups` of choices with a check on the current one) | `Menu` with a `Picker` submenu per group, a lone group inline (glass button on iOS 26) | `AssistChip` + `DropdownMenu`, a heading per group | pill + sheet |
| `confirm()` / `notify()` (promise) | `UIAlertController` (RN `Alert`) | `AlertDialog` (RN `Alert`) | `window.confirm` / `alert` |

```
standalone control ─▶ its own Host (sized to it, or to the given width: fields, fullWidth)
inside a Form      ─▶ the bare native element: a Settings row / list item
inside a TopBar    ─▶ the bare control (InHost: already in the bar's Compose Host)
```

#### Liquid Glass (iOS 26+) and Material 3 (Android)

```text
liquidGlass = isLiquidGlassAvailable()   (expo-glass-effect; read once)
  true   iOS 26+ built with Xcode 26, the app not opted out
  false  iOS < 26 (the iOS 17 simulator), Android, web ─▶ the pre-26 look

Android: isDynamicColorAvailable (Android 12+)
  true   Host has no seed ─▶ Material You (wallpaper); usePalette() maps to its roles
  false  Host seeded with the accent #2F74C8 (primary exact); usePalette() = the app's
```

| Where | iOS 26+ | iOS < 26 | Android |
| --- | --- | --- | --- |
| Home's header | native glass bar, ☰ / ✎ bar items | opaque native header, same items | Material 3 top app bar (menu, edit) |
| Pushed screens' header | native glass bar, "‹" back (minimal) | `TopBar` ("‹ Back") | `TopBar`: Material 3 top app bar |
| Space's header (name, "on host · status · mode") | Home's header (☰ / ✎), two-line title view | same, opaque native header | Home's top app bar, title + subtitle |
| Drawer | behind the content, which slides off it (rounded corners) | same | Material 3 modal navigation drawer over a scrim, pill items |
| Composer | Liquid Glass, interactive | system chrome blur | `surfaceContainerHigh`, 28 dp corners, filled send |
| Composer: model (a space: its Mode step too) | small bordered capsule (effort secondary) ─▶ formSheet route, glass sheet, grabber | same, no glass | assist chip (`labelMedium`) ─▶ Compose `ModalBottomSheet` |
| Home: project and computer chips (the computer's sheet holds Mode) | small bordered capsules with an SF Symbol ─▶ formSheet route | same | assist chips with a Material Symbol ─▶ Compose `ModalBottomSheet` |
| Space composer | `PromptInput` floating over the chat, notes on a `Glass` panel above it | same, chrome blur, notes on a card | same, `surfaceContainerHigh`, notes on a card |
| Scroll to the newest message | glass circle | blur circle | raised `card` circle, ripple |
| Plan's Approve / Revise, Send answer | capsule `.borderedProminent` / `.bordered` (kit `Button` `pill`) | same | `Button` / `FilledTonalButton` |
| Option chips | `.glassProminent` / `.glass` capsules | `.borderedProminent` / `.bordered` | `FilterChip` |
| Allow / Deny banner (on Home, Claude via cloud only) | `Glass` cards tinted with the warning color | cards | cards in Material You surface |
| Connection banner | `Glass` capsule | muted pill | muted pill |

Rules:

- Glass is for what floats over content (bars, the composer, banners);
  content itself (rows, cards in a list, a form) stays plain, as in Apple's
  apps. Use `Button` `glass` / `glassProminent` and the `glass` prop, never
  `buttonStyle('glass')` or `GlassView` directly: below iOS 26 SwiftUI's
  own fallback is `.automatic` (a bare label) and `glassEffect` draws
  nothing, so the kit picks the bordered look instead.
- Never paint a background behind a glass bar: no `headerStyle`
  background on iOS 26 (expo-router then uses the system glass bar). A screen under a glass header starts at
  the window's top: scroll views use `contentInsetAdjustmentBehavior=
  "automatic"`, a SwiftUI `Form` follows the safe area itself, any other
  view at the top takes `useGlassHeaderInset()` (`src/shell/glassHeader.ts`),
  and `KeyboardScreen` subtracts no header.
- A standalone control's `Host` ignores the container safe area (iOS):
  scrolled under a glass bar it would otherwise shift by the bar's height.
- Android colors come from `usePalette()` (Material You roles on 12+), never
  hard-coded hex, so React Native text matches the Compose controls. Let
  Material components keep their own role colors (FAB, chips) unless a
  role is wrong.
- Material 3 Expressive in `@expo/ui` 58 is limited to `LoadingIndicator`
  (used by `Progress`), `ToggleButton`, `SplitButtonLayout` and the
  floating toolbar; shapes and motion follow the Compose defaults.

Rules for screens:

- Actions use the kit: no raw `Pressable`/`TouchableOpacity` buttons, no
  `src/ui/kit` `Button`/`Chip`/`Field`/`Confirm` in converted screens. Choices
  are `Segmented` (≤ 4) or `Select`; lists of settings-like rows are a `Form`,
  except Settings and Devices, which are the shell's settings rows
  ("Settings and Devices" below).
- A `Form` is the screen's scroll view (it scrolls itself): don't put it in a
  `ScrollView`. Inside it only kit controls and `FormSlot`; strings must be
  props (SwiftUI and Compose can't render a bare RN `<Text>`).
- Labels stay what tests and Maestro tap: the visible `label` is the text and
  the accessibility name; pass `accessibilityLabel` when the visible text is
  not enough ("Switch to Acme" on a row reading "Acme"), `testID` for ids.
- Colors come from `usePalette()` (accent `#2F74C8` light / `#6AA7EC` dark;
  Material You's roles on Android 12+); each `Host` follows the app's
  scheme (`useScheme()`, the Theme setting) and is tinted with the accent
  (Android 12+: the wallpaper's). Never read React Native's
  `useColorScheme()` directly: on web it ignores the setting.
- Android icons are Material Symbols (outlined, 24 dp vector drawables from
  google/material-design-icons, in `assets/icons`), drawn by Compose's
  `Icon`; a new one is a new XML there and a line in
  `src/ui/native/materialIcons.ts`.
- Every component needs its web `X.tsx`; `pnpm -C mobile build:web` and
  `npx expo export --platform ios --platform android` both must bundle.
- `app/(auth)/choose-organization.tsx` is the reference `Form` screen.
- Found on devices, keep them:
  - **Compose keeps what it was mounted with:** a `Button` or chip that turns
    on or off is remounted (`key` on the enabled state), or an enabled "Send
    answer" stays grey and dead.
  - **No `undefined` object props to Compose** (`colors={undefined}` fails to
    read as `ButtonColors`): spread them only when set.
  - **Don't change a SwiftUI `Form`'s modifiers on keyboard show** (e.g. a
    tap-to-dismiss gesture): SwiftUI rebuilds it and the focused field loses
    focus, so nothing can be typed. Dragging dismisses the keyboard.
  - Maestro on Android taps Compose fields poorly (it hits the first
    dropdown); a real tap (`adb shell input tap`) works.
- `@expo/ui`, `expo-symbols` and `expo-glass-effect` (also a dependency of
  `expo-router`, so already in builds that have the router) are native
  modules: a dev build made before them must be rebuilt (`npx expo prebuild --clean`, then `pnpm ios` /
  `pnpm android`); Expo Go can't show the kit.

### Shell: drawer, header, composer

The look follows Evan Bacon's chat template (MIT,
`mobile/THIRD_PARTY_NOTICES.md` lists the files adapted from it). Theodore's
"chats" are its spaces.

```text
iOS / Android  DrawerLayout (src/components/drawer-layout.tsx) ── Stack
                 a rightward swipe anywhere on the content opens it on Home
                 and a space, its own or a computer's (src/ui/drawer.ts
                 swipeOpensOn); not on pushed
                 screens, whose left edge is the system's back swipe. A
                 vertical or leftward move is the content's, and a horizontal
                 scroll view under the finger (chips, code block, table) wins:
                 it starts at its touch slop, under the swipe's 12 pt.
                 Open: a pan or a tap on the content closes it; Android Back too
web            sidebar beside the stack (md+), over it with a scrim (narrow)

drawer pick on Home ─▶ push [Home, pick]     elsewhere ─▶ replace [Home, pick]
new space (✎, the header) ─▶ dismissTo Home
route change ─▶ to a page: the drawer closes   to or from a sheet route: it stays
   (drawerClosesOn, src/ui/drawer.ts; useDrawerFollowsRoute in the shell)
```

| Piece | File |
| --- | --- |
| Drawer content (one list of spaces by day, the phone's and its computers', search, Devices, the account row, Settings) | `src/components/drawer-content.tsx`, groups in `src/ui/drawer.ts` |
| Accounts sheet (rows: `src/ui/accountsSheet.ts`) | `src/components/accounts/` (`accounts-list.tsx` iOS / web, `accounts-sheet.android.tsx` Compose, `use-accounts.ts`), route `app/(app)/accounts-sheet.tsx` |
| Home's header | `src/components/main-header{.ios,.android,}.tsx` |
| Composer: `PromptInput` (field, Send / Stop, `leading` / `trailing` chips, `above` the field: the attached files) and `ComposerDock` (rides on the keyboard) | `src/components/chat/` |
| Files: 📎, the previews strip, paths in replies, the viewer ("Files" below) | `src/components/chat/attach-*.tsx`, `use-attach.ts`, `file-link.tsx`, `src/components/file/`, `app/(app)/file/[space].tsx` |
| Chat: `Conversation` (Legend List, keyboard-aware, `ConversationScrollButton`), `Message` (your bubble / the agent's full width), `StreamingMessage` + `Shimmer` (the live turn) | `src/components/chat/` |
| Markdown: mdast (micromark, GFM tables and strikethrough) ─▶ React Native views; code blocks highlighted (highlight.js, a fixed set of languages, never guessed) | `src/components/markdown/` |
| A space's header (name, "on host · status") | `src/components/space-header.tsx` (the main header with a subtitle), `space-title.tsx` |
| A space's steps: compact grey rows that open in place (folding: `src/ui/turnRows.ts`); an image a step reads drawn under its row ("Files") | `src/ui/Timeline.tsx`, `src/ui/SpaceChat.tsx` |
| Long press a message: Copy, Select text (in place, partial selection; "Select text" below) | `src/components/chat/long-press{.web,}.tsx`, `inline-select.tsx`, rules `src/ui/messageMenu.ts`, state `src/state/selectText.ts` |
| What you did before the host answered: sends, Approve, answers, a start (rules: `src/ui/pending.ts`) | `src/state/pending.ts`, `PendingRow` in `src/ui/SpaceChat.tsx` |
| The activity strip above a space's composer and its sheet (rules: `src/ui/activity.ts`) | `src/ui/ActivityStrip.tsx`, `src/ui/ActivitySheet{.android,}.tsx`, route `app/(app)/activity-sheet.tsx` |
| A sub-space's screen and a computer's own space's (words: `src/ui/subSpaceScreen.ts`) | `src/components/remote-space.tsx`; routes `app/(app)/sub-space/[space]/[child].tsx` (pushed, Back), `app/(app)/computer/[device]/[space].tsx` (root, ☰) |
| Composer chip, Home's run card and picker sheets (computer + Mode, project, agent · model · effort + a space's Mode; the same `useSheet` opens Activity and Accounts) | `src/components/pickers/` (`sheet-chip.*` a chip per platform, `sheet-host.*` opens a sheet per platform, `run-card.tsx`; copy `src/ui/runCard.ts`), routes `app/(app)/model-picker.tsx`, `computer-picker.tsx`, `project-picker.tsx`; logic `src/ui/modelPicker.ts`, `src/ui/homeDraft.ts`, `modeRows` in `src/ui/logic.ts`; picks `src/state/compose.ts` |
| Icons: SF Symbols (iOS), Material Symbols (Android), Lucide (web) | `src/components/symbol-image.tsx` |
| Settings and Devices: rows, sections, account / fingerprint / device cards | `src/components/settings/` (below) |

- The space's last activity (`SpaceView.activeAt`): its mirrored row's
  `updated_at`, else when something of it last arrived here.
- Keyboard: `react-native-keyboard-controller` (`KeyboardProvider` at the
  root); the dock's bottom is max(safe area, keyboard), on Android edge to
  edge the IME padding. A space's list is Legend List's
  `KeyboardAwareLegendList`: its end inset is the floating dock's height +
  max(safe area, keyboard) + 8, and it lifts with the keyboard only when
  you are at the end.
- Fleet text is untrusted in the markdown too: a link is its words and its
  address in muted text (nothing opens), an image is `[image: alt]`
  (nothing loads), raw HTML is text, nesting deeper than 16 is plain text.

#### Archive

A space is archived on its host as the desktop's Archive does it
(docs/spaces.md): uncommitted edits checkpointed, the worktree removed, the
branch and the PR left alone, the row archived. `archive_space` (protocol 9).

Archive lives in the drawer row's context menu only: no swipe action, no
header button (the title keeps its room). The destructive look is the menu
item's alone.

```text
drawer, iOS       long press a row ─▶ SwiftUI ContextMenu (UIKit's: the row lifts, its
                  haptic)                        ╭ Archive              ⌸ ╮  destructive role
drawer, Android   long press a row (light haptic) ─▶ Compose DropdownMenu under
                  the row                        ╭ ⌸ Archive ╮  danger color
drawer, web       right-click a row, or ⋯ at its right (hover, focus, the active
                  row) ─▶ a small menu under the row's right edge; Esc / outside closes
a space's screen  no Archive of its own (☰ ─▶ the drawer ─▶ its row), except
                  the "Merged #n" chip of a space whose PR merged ("Merged" below)
        │                                     glyph: `archive` in symbol-image.tsx (SF
        │                                     archivebox, Material archive, Lucide Archive)
        ▼ confirm (system alert / window.confirm)
   Archive “<title>”?                                    title: spaceTitle, else "Untitled space"
   [The agent is still working: it is stopped first. ]   running ─▶ label "Stop and archive"
   Its worktree is removed; the branch and PR stay.
   [ It has changes that were not pushed or merged.]     mirrored row: no pr, no shipped,
        │                                                head_sha ≠ base_sha (no row: left out)
        ├─ running ─▶ stop ─▶ archive_space
        └─ else            ─▶ archive_space
   ok     ─▶ the space leaves the list (still tracked)
             toast  ╭ Archived                 Undo ╮  6 s; Undo ─▶ unarchive_space
   refused ─▶ toast with the hint, no action
```

| The menu shows when (`canArchive`, `src/ui/archive.ts`; items: `spaceMenuItems`, `src/ui/spaceMenu.ts`; no item ─▶ no menu, a plain row) | |
| --- | --- |
| the host is listed and trusted here | nothing can be signed to it otherwise |
| started here, or followed and the host `acceptsRemote` | the host decides for real; its refusal is the hint |
| status ≠ `starting`, a `hostDevice` set | nothing to archive yet |

| Refusal | Toast |
| --- | --- |
| `fleet.busy` (its turn runs) | Stop the space first, then archive it. |
| `fleet.upgrade_required` (host below protocol 9) | Update Theodore on <host> to archive from here |
| `fleet.untrusted_device`, others | `errorText`'s hint |

- Client (`src/fleet/client.ts`): `archiveSpace` / `unarchiveSpace`. The host's
  ok marks the tracked space `archived`: it keeps its lines, mirror,
  subscription and saved record but leaves `spaces`; Undo clears the mark at
  once, the host's next row sets the status. A mirrored row saying
  `archived` (archived on the computer) hides it the same way; another
  status lists it again.
- Flow: `src/ui/archiveFlow.ts` (pure, its dependencies passed in: the
  tests run it), bound by `src/ui/useArchive.ts`; telemetry `space_archived`
  with `surface: row_menu` (`merged_chip` from the chip below). Toast: `src/state/toast.ts`, `src/ui/Toast.tsx`
  (mounted once in `app/(app)/_layout.tsx`, over the open drawer too).
- The menu: `src/components/space-menu{.ios,.android,}.tsx` around the row
  (`SpaceMenu`: title, items, onSelect; hands the row its long press on
  Android and the ⋯ button on web). iOS hosts the React Native row in the
  SwiftUI tree (`RNHostView`) as the `ContextMenu`'s trigger; Android anchors
  the `DropdownMenu` to a hairline under the row. The main header has no
  screen-specific buttons.

### Merged

A space whose PR merged on its host stays a normal space (docs/spaces.md §7
"Merged is not archived"). Its screen says so with a small chip under the
details line, the desktop's header chip in small:

```text
theodore · th/login · Edit
   ╭ ● Merged #12 ╮  ─ tap ─▶ ╭ Merged #12 ──────────────╮
                              │ Continue on a new branch │  the field focused, a note on the
                              │ Open PR #12              │  strip: the host continues a merged
                              │ Archive                  │  space on its next message
                              ╰──────────────────────────╯
```

- When: the mirrored row has `pr` and `done_at` (`src/ui/merged.ts`
  `mergedPr`; `cleanSpace` keeps both, and `base`). An open PR or a space
  merged locally shows nothing.
- **Continue on a new branch**: the fleet has no continue op; the host
  continues a merged space itself when its next message arrives
  (docs/spaces.md §7), so the composer is focused and the strip reads "Your
  next message continues on a new branch from the updated main." until a
  send, or until the row stops saying merged.
- **Open PR #n**: the PR's page in the system browser, built only for a
  `github:` / `gitlab:` / `bitbucket:` id whose slug is a slug (every
  segment `[A-Za-z0-9_.-]+`): fleet text is untrusted. Other ids have no
  item.
- **Archive**: the row menu's flow (`useArchive('merged_chip')`), only when
  `canArchive` says this phone may.
- The chip and its sheet: `src/ui/MergedChip.tsx` (one React Native
  `Modal` on every platform); tests `test/merged.test.ts`.

### Activity strip

What a running space is doing, above its composer, on the notes panel
(Glass on iOS 26+, a card elsewhere), the desktop's `SpaceProgress` and
`SpaceAgents` in two lines. Rules: `src/ui/activity.ts`; views
`src/ui/ActivityStrip.tsx`, `src/ui/ActivitySheet{.android,}.tsx`.

```text
 ... chat ...
 ⟳ 2 of 5 · Edit auth · 1 queued             1m 12s   line 1, while a turn runs
 ◌ 2 agents · 2 sub-spaces (1 waiting)            ⌃   line 2 ─▶ the activity sheet
╭──────────────────────────────────────────────╮
│ Add to the queue…                            │
│ (Opus 4.1 High ⌄)                   (■) (↑)  │
╰──────────────────────────────────────────────╯

line 1   running ─▶ the plan ("<done> of <n> · <active step>", update_progress)
                    else the newest live step ("Edit auth.ts"), else (a host
                    that doesn't mirror) the newest log line, else "Working";
                    a timer since your message; "· N queued" after it
         a question waits ─▶ "Waiting for your answer ↓": a tap scrolls to the card
         else ─▶ no line
line 2   the turn's subagents (live, or the last turn's) and the space's
         sub-spaces: "2 agents · 3 sub-spaces (1 running, 1 waiting)"; a
         spinner while any runs or waits; none of either ─▶ no line
neither ─▶ no strip (the Run warning and the chat error keep their notes)
```

Subagents are the turn's top-level `Task` / `Agent` steps with a call id
(`toolRow` kind `agent`, `src/ui/turnRows.ts`): one with no result runs
while the turn does, a `background` one until its summary lands; their
times are this app's (first seen, settled), kept per space while it lives.
The protocol has no per-subagent Stop, so the sheet offers none.

```text
Activity (the sheet: iOS formSheet route /activity-sheet?space=<id>,
          Android Compose ModalBottomSheet in place, web a modal)
  Plan · 2 of 5
    ✓ Read the flow
    ⟳ Edit auth
    ○ Tests
  This turn                         ("Last turn" once it ended)
    ◌ Explore the auth flow         running · 32s
    ✓ Review the tests              done · 1m 4s
  Sub-spaces
    ? Fix the flaky test            waiting for an answer · Edit  ›  ─▶ its screen
    ⟳ Update the docs               running · Edit                ›
    ✓ Split the crate               merged · Edit                 ›
```

### Sub-spaces

A followed space's children (docs/fleet.md "What a hosted space's agent
may do") arrive as `mirror{sub_space, <child id>}` events of that space.
The phone keeps them with its mirror and shows them as a tree.

```text
mirror{sub_space, id, MirroredSubSpace} ─▶ mirror.subSpaces[id], latest wins
  null data ─▶ removed     not its shape ─▶ dropped     ≤ 50 per space
  ─▶ saved with the space (src/fleet/saved.ts), shape-checked on load

Space screen: right drawer ("Sub-space drawer")   Left drawer row
 ● Fix the login redirect          Running         Fix the login redirect      ●
   ● Split the crate               Running · Edit  1 sub-space, 1 running
     ● Move the types              Merged · Edit   (live ones only: the merged
                                                    one is in the tree, not counted)
```

The tree is no longer in the chat (not at its top, not at its bottom): it is
in the right drawer.

| Host says | Chip |
| --- | --- |
| `done` | Merged |
| `running`, `setting_up` | Running |
| `question`, `waiting` | Waiting for you |
| `failed` | Failed |
| `idle`, `archived`, anything else | Done |

- Children are listed under their parent, siblings in the order first seen;
  one whose parent is unknown sits at the top level after the tree.
- A tap (on a row of the activity sheet, or in the right drawer) opens the
  sub-space's screen. Logic: `src/ui/subSpaceTree.ts`.
- A sub-space's own screen and a computer's space show the same whole tree
  in the drawer, with the open one marked (a computer's tree comes from its
  `read_space`; an older host's from `list_spaces`).

#### Sub-space drawer

The right side holds the open space's tree; the left stays the list of
top-level spaces. Inside a space's chat, a sub-space's screen and a
computer's space, with at least one live sub-space:

```text
swipe from the right edge (24 pt), or the header's tree button ─▶ the drawer slides in
  over the content, a 32 % scrim; a tap on the scrim, a rightward swipe or Android
  Back closes it. While it is open the left drawer's swipe is off.

 [☰]  Split the crate        [◔] [≡] [✎]      ring · sub-spaces · new space (✎ stays)
┌ content ───────────┬ Sub-spaces ─────────┐
│                    │ ‹ Retry on 429      │  up one level (a sub-space only)
│                    │ ● Retry on 429      │  the top-level space
│                    │   ● Split the crate │  ◀ open now: tinted, accent bar
│                    │     ● Move types    │  any depth, indent capped at 4
│                    │   ● Cache grammars  │  state dot · "Waiting for you · Opus 5.5 · Plan"
└────────────────────┴─────────────────────┘
tap the open row ─▶ close      the root, from below ─▶ back to it (dismissTo)
a sub-space, from the root ─▶ push (Back returns)   from a sub-space ─▶ replace
```

- The screen registers its tree in `src/state/spaceTree.ts`
  (`useRegisterSpaceTree`): a followed space from its mirror, a computer's
  from its listed row. No live sub-space ─▶ nothing registered: no button,
  no edge swipe. Logic (rows, up, moves): `src/ui/spaceTree.ts`; view:
  `src/components/subspace-drawer.tsx`, mounted by the shell around the
  content (`app-shell*.tsx`).
- Header: iOS a bar button (SF Symbol `list.bullet.indent`), Android an
  icon button in the top app bar, web and pushed screens an RN button
  (`src/components/space-tools.tsx`).

#### Context ring

A small ring in the header (left of the tree button) shows how much of the
agent's context window is used: `used / window`, from
`src/ui/contextMeter.ts` (quiet below 70 %, amber from 70, red from 90). A
tap says the numbers in the toast ("Context: 158k / 200k tokens (79%)").

```text
followed space  ─▶ the mirrored row's `context` {used, window?, at}
computer's space, sub-space ─▶ `read_space`'s `context` (docs/fleet.md; an older host
                  sends none) ─▶ shape-checked (`cleanContext`)
no context (Codex, Gemini, before the first turn) ─▶ no ring
window unknown ─▶ an empty ring, the tap says the tokens
```

The old meter above the composer is gone; the "message is long" warning
there stays.

#### The sub-space screen

A child isn't followed here (no `rs_` id, nothing mirrored), so its screen
reads it from the host through the ops on any space (docs/fleet.md "Any
space on a computer"), by its local id.

```text
[‹]      Fix the flaky test                          /sub-space/<space>/<child>
         sub-space of Retry on 429 · on mac-A · Waiting for you
[☰]      Port the parser                   [✎]       /computer/<dev>/<id>: the same
         on mac-A · Running                          screen as a root, the main header
 ... its last messages (read_space, up to 50) ...    yours and its parent agent's
 ⟳ Running: Edit tests/flaky.rs              32s     as bubbles, the agent's full width
 ╭ ? Which fixture should it use? ─────────╮         its question ─▶ answer_space
 │ (fixtures/a)  (fixtures/b)  [Other…]    │
 ╰─────────────────────────────────────────╯
╭──────────────────────────────────────────────╮
│ Message this sub-space…                 (↑) │     ─▶ send_to: its own mode, no chips
╰──────────────────────────────────────────────╯

in front ─▶ readSpace{space: <child>, messages: 50} now, then every 3 s
   (no subscription exists for it; one read at a time)
   ─▶ the host's signed reply, every field shape-checked (spaceReadOf)
   ─▶ refused / offline / silent ─▶ one line ("Can't reach mac-A", or the
      refusal as errorText says it); the last read stays on screen
left ─▶ the polling stops
send ─▶ your bubble at once ("Sending…"), sendTo: "Queued" while it runs; a
   read message of yours with that text replaces it ("Optimistic sends")
```

| Client (`src/fleet/client.ts`) | Op | Signed to | Answer |
| --- | --- | --- | --- |
| `readSpace(host, space, messages ≤ 50)` | `read_space` | the host's pin | `SubSpaceRead`: title, status, mode, goal, progress, messages `{from, at, text, truncated}`, live, question `{ask, questions}`, error; refused unless it names that space |
| `sendTo(host, space, text)` | `send_to` | same | `{message, queued, position}` as a send's |
| `queuedMessage(host, space, message, send \| cancel)` | `queued_message` (protocol 10) | same | — ; `fleet.unknown_space` once it isn't queued, `fleet.upgrade_required` from an older computer |
| `answerSpace(host, space, ask, answers)` | `answer_space` | same | — |

- `from` is `user`, `space:<id>` (its parent's agent: "From its parent
  space" over the bubble) or the agent's name.
- The parent space gone from the fleet ─▶ "This sub-space's space isn't in
  your fleet any more".

### Optimistic sends

What you do shows before the host answers, as on the desktop
(docs/spaces.md "What you do shows before the core answers"). The pending
state lives in a small store keyed by space (`src/state/pending.ts`,
zustand), so a bubble survives leaving and reopening the space; the rules
are plain TS (`src/ui/pending.ts`), the bubble `PendingRow`
(`src/ui/SpaceChat.tsx`).

```text
send ─▶ the field cleared, your bubble at once        Sending…  ╭ and the tests ╮
  │
  ├─ host: ok {message}            ─▶ "Sent": kept until its chat_message row
  │     (space screen)                 arrives (by that id; a host that names
  │                                    none: your text within 5 min), then
  │                                    dropped in favour of the row
  │     (a host that mirrors no rows)  until a "Turn n: <text>" line past the
  │                                    send shows it was received
  │     (sub-space screen)             until a read message of yours with that
  │                                    text, close in time (read_space has no ids)
  ├─ host: ok {queued, position}   ─▶ "Queued" ("Queued · 3 in line"), counted
  │                                    on the strip; the mirrored queued row
  │                                    replaces it ("Queued", or "Held · hold to
  │                                    send or remove" when the host holds it);
  │                                    a long press on it: Send now · Remove
  │                                    (queued_message; a refusal shows over
  │                                    the composer)
  ├─ no answer in 15 s             ─▶ "Waiting for your computer…" (Edit takes it
  │     (a host from 0.1.59)           back), sent again under the same id after
  │                                    15, 30, 60, 60… s and at once on a new
  │                                    link, up to 10 min; the host takes an id
  │                                    once. The space's next message waits for
  │                                    it. An older host gets it one time, then
  │                                    "Not sent"
  ├─ refused (fleet.busy: the queue holds 5 from other devices, …)
  │                                 ─▶ Not sent · <why>  ╭ and the tests ╮
  │                                                          (Retry) (Edit)
  │                                    Retry sends it again as new (same mode
  │                                    and picks); Edit puts the text back in
  │                                    the field; nothing is lost silently
  └─ no answer in 15 s             ─▶ the same, but the host may have taken it:
                                       its row, if it shows up, drops the bubble
                                       (so Retry never makes a second copy)
Approve ─▶ "Plan approved, implement it." as your bubble at once, in the
           build mode: the same rules; Approve is busy meanwhile
answer  ─▶ the card collapses to "◌ Answered: SQLite" at once; the host's row
           drops the question; refused ─▶ the card is back, the error under it
start   ─▶ /space/pending_<n> at once: the goal as your bubble, "Starting on
           mac-A…", the composer off; the host's ok (or the 30 s wait's end)
           names the space ─▶ the route is replaced with /space/<rs_id>;
           refused ─▶ back on Home, the goal in the field, the error shown
```

- The send's reply carries the row's id (`{message, queued?, position?}`,
  `fleet_queue.rs`); `sendResult` keeps it (`SendResult.message`).
- A row takes at most one bubble (the oldest with its text); an agent's row
  never matches, nor a refused bubble; one that timed out still does.
- Push notification actions answer without a card: nothing optimistic there.
- Sign-out, an org switch or an account switch clears the store.

### Drafts

What you type in a composer stays per space: switching spaces, leaving
the app or a restart keeps it, and it shows on your other devices (the
spec: docs/fleet.md "Drafts").

```text
type ─▶ src/state/drafts.ts records[key] {text, updatedMs, deviceId, synced: false}
          saved 300 ms later (and when the app goes to the background), per <user>.<org>
     ─▶ the fleet client: draft_put 1 s after the last keystroke, sealed for this
        device + every pinned one (src/fleet/draft.ts, as draft.rs)
send / archive from here ─▶ emptied ─▶ the clearing put at once
welcome (or the drafts read back after it) ─▶ drafts_sync{since_ms} ─▶ unsynced put
drafts{list} ─▶ writer pinned (own key for own) ─▶ opened ─▶ newer (updated_ms, device_id)?
     composer not focused ─▶ the text replaced
     focused, another text ─▶ "Newer draft from <pin name> · Use" over the field;
                              Use replaces it, the blur takes it if still newer
```

| Key | |
| --- | --- |
| a followed space | its `rs_` id |
| a computer's space (sub-space screen) | its `rs_` id when the computer names one (`fleet_space`), else `<computer id>/<local id>` |
| Home's goal | `#home`: kept here only, never synced |

- Where: `theodore.fleet.drafts.<user>.<org>` in the data storage (as
  `saved.ts`); at most 500 records, none older than 30 days; removed when
  the account leaves the device.
- A local edit stamps `max(now, newest stamp seen + 1)`: an edit after a
  draft came wins over it whatever the clocks say.
- Over 16 KB a draft stays on this device. Attachments stay here too:
  per composer in memory (`src/state/attachments.ts`), kept across
  switching spaces.
- Web with a WebCrypto key has no X25519 key (as for files): it sends its
  drafts and takes clearings, but can't read another device's text.
- Pieces: crypto `src/fleet/draft.ts`, rules and storage
  `src/fleet/drafts.ts`, store `src/state/drafts.ts`, field
  `src/components/chat/use-draft.ts`, hint `draft-hint.tsx`, sync in
  `src/fleet/client.ts`.

### New space: the run card, the model row and the sheets

```text
Home            Runs on your computer. Follow it from here.
                ╭──────────────────────────────────────────╮  RunCard: three rows, the
                │ Runs on   ● mac-A                Edit  ›│  current choice read at a
                ├──────────────────────────────────────────┤  glance, one tap opens
                │ Project   theodore                     ›│  its sheet
                ├──────────────────────────────────────────┤
                │ Model     Opus 4.1        Claude · High ›│
                ╰──────────────────────────────────────────╯
                ╭──────────────────────────────────────────╮  top-aligned: the keyboard
                │ What should the agent work on?        (↑)│  never pushes it off
                ╰──────────────────────────────────────────╯
space composer  (Opus 4.1 High ⌄)                             the space's pick, kept per space;
                                                              its sheet holds the next message's Mode

row ─▶ iOS      router.push(/model-picker[?space=id] | /computer-picker | /project-picker)
                 formSheet, detents 0.5 / 1, grabber; iOS 26+: no background, the glass sheet
        Android  Compose ModalBottomSheet in place (drag handle, scrim, Back), Compose rows
        web      a modal card over the window
the computer's only project ─▶ the project row has no ›, opens nothing
the computer row always opens: its sheet holds the mode (shown muted on the row)
a host that lists nothing to choose ─▶ no model row
```

| Sheet | Content | A tap |
| --- | --- | --- |
| Model | top 4: each agent's default model (the host's order), then their next ones round-robin, the agent named when 2+; a picked one outside them 5th with ✓; "All models  12 ›" when more are listed; "Effort  Default (High) ›" when the model takes one; in a space "Mode  Edit ›" | a model: applied (haptic), the sheet closes only when it takes no effort |
| Model ─▶ All models | a heading per agent (2+), "Default" on its default, ✓ on what runs; search from 9 models; Reset to defaults | a model: as above, back to the top |
| Model ─▶ Effort | "Default (High)", then the model's levels in full (Low … Ultracode) | applied, back to the top |
| Model ─▶ Mode (a space) | Ask / Plan / Edit / Run up to the host's cap (all when it lists none), ✓ on the next message's | `setSpaceMode`, back to the top; the header shows it ("on mac-A · Idle · Plan"), Run warns above the composer when the space isn't in Run |
| Computer | computers you trust, online dot, those that can take a space first ("2 projects · up to Edit", else "Offline" / "Doesn't take spaces…" / "No projects", dimmed); under a rule "Mode  Edit ›" | picked, closed; its project: the last started in there, else its first; another computer drops the agent pick and caps the mode |
| Computer ─▶ Mode | Ask / Plan / Edit / Run up to the computer's cap, ✓ on Home's | `setHomeMode`, back to the computers (the sheet stays) |
| Project | "Project · mac-A": Recent (started in here, newest first), All (the rest); search from 7 projects | picked, closed |

```text
picks (src/state/compose.ts, zustand: the iOS sheets are routes)
  home        {deviceId, projectId, mode, pick}  only what was picked
  spacePicks  {space id: pick}
  spaceModes  {space id: {mode, of}}  the next message's mode, picked while the
              space's own was `of`: sticky per space, a turn in another mode
              resets it; Revise sets Plan; not kept across restarts
  recent      projects spaces were started in (≤ 5): the project sheet's Recent,
              a computer's project when it is picked

kept: <data storage> theodore.fleet.picks.<user>.<org>, written 300 ms after a change
account / org ─▶ cleared ─▶ read back, shape-checked   sign-out ─▶ removed
shown: resolveHome(startable devices now): a device gone ─▶ the first, its pick
       dropped; a project gone ─▶ the first; agent / model / effort no longer
       listed ─▶ dropped; the mode capped
sent:  only what was picked (startPicks / sendPicks), the host's defaults otherwise
```

- "New space" (✎ in the header, on Home and every space; the drawer has no
  row for it): Home's goal cleared, the field focused. Not
  at a cold start: the keyboard would cover Home at launch; web focuses it
  on load.
- Run picked (the computer sheet's Mode, a space's Mode step): the warning
  shows above the composer.
- A host too old to list agents: a space's chip shows the mode instead
  ("Edit ⌄"), so its Mode step stays reachable.
- Start ─▶ the space opens with a fade, not a slide, at once under a
  pending id ("Optimistic sends" above): it is a top-level screen like
  Home, its header the main one (☰ / ✎, no Back, no iOS edge swipe
  back); Android Back goes to Home. Devices and Settings stay pushed with
  Back.
- Design record: `mobile/sketch/new-space/SKETCH.md`.
### Settings and Devices

The template's settings look: flat icon rows, a chevron on a row that
opens a page, thin dividers between groups, cards for what you read
(the account, a fingerprint, a device).

```text
Settings (/settings)
  (JI) name · email · ▦ org · role                      AccountCard (the active account)
  ⚇ Accounts       2          › ─▶ the Accounts sheet       switch account / org, add, sign out
  ▦ Organization   Acme       › ─▶ /settings/organization   rows, a check on the current
  ▭ Devices        2 online   › ─▶ /devices                 org; tap another ─▶ switch
  ▯ This device    iPhone     › ─▶ /settings/device         FingerprintCard
  ──────
  ◐ Appearance     System ⌃⌄    native menu (iOS SwiftUI Menu, Android M3 dropdown)
  🔔 Notifications       (  ●)   haptic tick on change
  ──────
  Privacy                        docs/telemetry.md "Mobile"; each switch its own sink
  ▥ Share usage data     (  ●)   off until chosen; "Not configured in this build" without a key
  ✖ Send error reports   (  ●)
  ▤ What's collected          › ─▶ /settings/collected      the event catalog, what is never sent
  ──────
  ⓘ About          1.0.0      › ─▶ /settings/about          version, server, Copy / Share diagnostics
                                                            (the local log, redacted, for a report)
  ──────
  ⇥ Sign out (red)              system confirm ─▶ signed out

Devices (/devices)
  [connection banner]
  FingerprintCard   name ● Connected / fingerprint 2 × 4 groups / ( Copy ) / hint
  Computers                         2 of 3 online
    DeviceCard      [kind] name ● Online / "macOS · up to Edit · Claude, Codex"
                    fingerprint (small, monospace) / ✓ Trusted (Untrust) | [Trust]
  Phones and browsers …            none ─▶ "No other devices yet"
```

| Piece | iOS | Android | Web |
| --- | --- | --- | --- |
| `SettingsRow` | 20 pt symbol, 17 pt label, detail on the right, `›` | Material 3 list item: 24 dp icon, 16 sp label, detail as supporting text, ripple, no chevron | as iOS, Lucide |
| `SettingsToggleRow` | `UISwitch` | the kit's `Switch` (Compose list item, the whole row toggles) | RN `Switch` |
| `SettingsMenuRow` | SwiftUI `Menu`, its label drawn as a row, inline `Picker` | `ListItem` + `DropdownMenu` | the row unfolds the choices |
| Trust / Untrust | kit `Button` `.borderedProminent` / `.bordered` red | `Button` / `OutlinedButton` red | filled / outlined red |
| Copy fingerprint | `expo-clipboard`, success haptic, "Copied" for 2 s | same | same, no haptic |

- Wording is plain TS and tested: `src/ui/settingsView.ts`,
  `src/ui/deviceView.ts`.
- Accessibility names stay what tests tap: "Switch to <org>", "Trust
  <name>", "Untrust <name>", "Copy fingerprint"; the trust confirm is
  `trustPrompt()` (fingerprint in full, what trust allows).
- The pages sit under the glass header on iOS 26+ (`SettingsScroll`:
  automatic insets) and pad the bottom safe area themselves.

### Theodore Cloud on the phone

The cloud device (docs/cloud-spaces.md) in Devices: its own "Cloud"
group, a cloud symbol, "Runs spaces in Theodore's cloud", always online;
the trust confirm says "Its key is held by the Theodore cloud. Trust it to
run spaces there; it can't reach this computer's spaces." Never a
delegate.

```text
Computer sheet   …computers…
                 ☁ Theodore Cloud   1 repository        (trusted)
                 Set up Theodore Cloud  ›                (listed, not trusted) ─▶ /devices
                 ───
                 Machine   Small  ›  ─▶ Small │ Standard · Pro │ Large · Team (disabled)
                 Uses cloud hours · 2.1 of 40 h used this month · 1 of 5 running
                 Connect an agent  ›  ─▶ /settings/cloud   (the cloud lists none)
Start ─▶ start_space{…, machine}   (`null` for a computer, in Rust's field order)
Settings ─▶ Cloud ─▶ /settings/cloud
  Claude / Codex / Gemini   Connected · updated Dec 1, 2026 | Not connected
    tap ─▶ kind (Claude: API key | Subscription token) + secure field ─▶ Connect / Replace, Remove
  GitHub    "Link GitHub from the desktop app."
  Usage this month   2.1 of 40 h used this month · Pro · 1 of 5 running
```

- Vault calls: `src/cloud/secrets.ts` (`GET /v1/cloud/secrets`, `PUT` /
  `DELETE /v1/cloud/secrets/{agent}`) with the active account's token;
  errors by code only, a value never in an error or a log.
- Wording and rules are plain TS and tested: `src/ui/cloud.ts`.
- The Android Compose computer sheet (`where-picker-sheet.android.tsx`)
  lists the cloud row but has no Machine step yet: a start from it uses
  the plan's default size.

### Team

The Team plan (docs/team.md) on phone and web: read-only views and
policy-aware pickers. Managing (members, repos, skills, config, policy,
audit export) is the desktop's.

```text
session (user, org) ─▶ src/state/team.ts (useTeam)
   cached copy  <data storage> theodore.team.<user>.<org>  {v, orgName, state}
   ─▶ GET /v1/team/state  If-None-Match: "<rev>"   (src/team/client.ts)
        200 ─▶ shown + written   304 ─▶ kept   error ─▶ the copy stays ("Offline")
   refetch: org switch, foreground, every 60 s while active
   an account leaving this device ─▶ its copies removed (accountHooks)
```

| Settings → Organization (under the switcher) | Shows |
| --- | --- |
| Team org | "Acme · 7 of 10 seats"; Members (name / email, role), "2 pending invites"; Policy ("Agents: Claude, Codex · Max effort: high · Cloud hours: 20 / member"); Assigned to me (open, mine or an agent review my computer runs; a tap opens the PR on github.com); My activity (own audit rows, 30 days). "Manage on desktop." |
| Personal org, `{team:false}` | "Teams: create one in Theodore on your computer." |
| Not personal, 402 `plan.limit_reached` (from `GET /v1/team/members`) | "Acme has no Team plan." + Upgrade to Team (the `upgrade_url`), never on iOS: sold on the web |

Members and activity are fetched while the page is open (`GET
/v1/team/members`, `GET /v1/team/audit?from=<30 d>&user=<me>`), again on
every state refresh.

```text
policy (src/ui/teamPolicy.ts, pure, tested)
  pickers   policyAgents(): agents, models (ids or family aliases: opus,
            sonnet, haiku, fable), efforts ≤ max_effort (Ultracode counts
            above max) ─▶ a disallowed default gives way to the next allowed
            policyModes(): Home's computer Mode, a space's Mode step
            hidden ─▶ "Set by Acme" under the sheet's rows
  start / send  policyPicks(): names what the host's own default would get
                wrong; checkPolicy() ─▶ Blocked.message over the composer,
                nothing sent ("Acme allows only Claude and Codex.")
```

- UX, not the boundary: the host computer checks the same policy
  (`team_policy::check`). No policy cached ─▶ nothing hidden.
- Effort order low < medium < high < xhigh < max; `null` anywhere: any.

### Styling: Uniwind (Tailwind v4)

New shell code is styled with `className` (Uniwind, `metro.config.js`);
the kit and the older screens keep `usePalette()`.

```text
src/global.css   tokens: the template's neutrals + primary #2F74C8 / #6AA7EC,
                 success / warning / danger; light and dark variants
Android 12+      applyThemeVars() overwrites them with Material You's roles at start
                 (src/components/theme-vars.android.ts), as usePalette() does
uniwind-types.d.ts  written by Metro (uniwind); committed so typecheck needs no Metro run
```

#### Theme (Settings → Appearance)

```text
start           readTheme() (sync) ─▶ Uniwind.setTheme(t)          src/ui/themeSetting.ts
Settings pick   Uniwind.setTheme(t) ─▶ writeTheme(t)
                  kept: secure-store on iOS / Android, localStorage on web
                  (src/ui/themeStore.*); a device setting, kept across sign-out

Uniwind.setTheme(light | dark | system)
  ├─▶ className tokens: the light / dark variants of src/global.css (web: .dark on <html>)
  ├─▶ native: Appearance.setColorScheme ─▶ UIKit / AppCompat (glass bars, alerts, keyboard)
  └─▶ useScheme() = Uniwind's current theme ─▶ usePalette(), every Host's colorScheme,
                    the status bar
```

Default System. Android 12+ keeps Material You in both schemes
(`getMaterialColors` per scheme).

- Pressed states are `active:` classes, never a `style` function on
  `Pressable` (Uniwind doesn't apply those); no `var(--…)` in inline styles.
- Native modules added with the shell (dev builds must be rebuilt):
  `react-native-reanimated` + `react-native-worklets`,
  `react-native-gesture-handler`, `react-native-keyboard-controller`,
  `react-native-svg`, `expo-blur`, `expo-haptics`, `expo-image`,
  `expo-system-ui`; with Settings and Devices, `expo-clipboard`; with
  files, `expo-image-picker`, `expo-document-picker`,
  `expo-image-manipulator`, `expo-sharing`, `react-native-webview`.

### Connection banner

```
connected ─▶ connecting ─(< 1.5 s)─▶ connected       nothing shown (foreground, network switch)
connected ─▶ connecting ─(≥ 1.5 s)─▶ "Connecting to your devices…" capsule ─▶ gone when connected
error ─▶ "Not connected: <why>" at once
close 4000 (a newer connection of this device took over):
   another client in this JS context ─▶ this one goes quiet, never redials
   another tab / window              ─▶ "connected from another tab", redials when shown again
```

The auth and fleet clients live on `globalThis`, one set per JS runtime:
Fast Refresh can't start a second fleet client on the same device key.
Editing `src/fleet` or `src/auth` in dev needs a full reload.

### First connection

Until this run's first `devices` list (sent right after the welcome;
`welcomed` in the fleet store), an empty list means "not loaded yet": Home
and the drawer draw skeletons (`src/ui/Skeleton.tsx`, a slow opacity
breath, still under Reduce Motion), never the empty states
(`src/ui/load.ts`).

```text
before the first welcome of this app run, with nothing saved

[☰]        New space             [✎]
                  ⌘
              New space
        ( ▒▒▒▒▒▒▒▒ ⌄ )  on  ( ▒▒▒▒▒▒ ⌄ )      skeleton chips (the project / computer chips' size)
          Connecting to your devices…           small spinner + text
╭──────────────────────────────────────────────╮
│ What should the agent work on?               │  typing allowed, Send off until ready
│ (▒▒▒▒▒▒ ⌄)                           (↑)    │  skeleton model chip
╰──────────────────────────────────────────────╯
drawer:   5 skeleton rows instead of the empty list text
```

| State | Home | Drawer |
| --- | --- | --- |
| first connect of this run, nothing saved, no welcome yet | skeletons + "Connecting to your devices…" | skeleton rows |
| spaces saved from the last run | the saved spaces at once; Home's chips show the last picks muted (named from the saved spaces on that computer) until the devices answer | the saved list (as before) |
| connected (welcome arrived), no computer can take a space | "No computer can take a space right now…" + Devices (as before) | "Spaces you start or follow show here." (as before) |
| error, or still connecting after 10 s | skeletons, "Can't reach the server" + the reason, Retry (`fleet.start()`, the reconnect path) | saved list or "Nothing loaded yet." + Retry |

Once welcomed, a redial keeps the last list; the connection banner speaks
for the link. Sign-out, an org switch and an account switch reset
`welcomed`; a switch says "Switching to <target>…" instead of "Connecting
to your devices…" ("Several accounts" above).

## Automation source

A space started by automation (GitHub, Linear, Slack, a schedule) shows where
it came from. The host's mirrored `space` row carries
`source: { kind, url, title } | null` and `pr_url: string | null`; older hosts
send neither (read as `null`). `cleanSpace` keeps them tolerantly: a `source`
needs a `kind` string; an unusable URL is blanked, never opened (https only).

```text
source.kind  github | linear | slack | schedule ─▶ ⌥ GitHub · ◆ Linear · # Slack · ◷ Scheduled
             anything else                      ─▶ ✦ Automation
drawer row   badge before the status dot        label "Started from GitHub: owner/repo#12: …"
space header badge under the details; a tap opens `url` in the in-app browser
pr_url set   "↗ Pull request" chip beside it
```

Rules and tests: `src/ui/source.ts`, `test/source.test.ts`; views:
`src/ui/SourceBadge.tsx`.

## Desktop changes

- Devices page: phone and web devices listed with their kind; trust works as
  for computers; "Send my spaces' questions here" toggles a delegation.
- The core signs/revokes delegations and ignores `mobile`/`web` devices as
  targets.

## Files

Photos and files go to the agent on your computer, and the computer's
files come to the phone, through the cloud's blob store as ciphertext only
(docs/fleet.md "Files (blobs)": `theodore-blob-v1`, X25519 from the
ed25519 device keys already pinned, XChaCha20-Poly1305 per chunk of ≤ 4
MiB). The TS side is `src/fleet/blob.ts`, checked byte for byte against
the Rust vectors (`src/gen/fleet-vectors.json` `blobs`); the cloud routes
are `src/fleet/blob-store.ts`.

```text
phone ─▶ computer (Home, a space, a sub-space)
  📎 ─▶ Photo library · Camera · File (expo-image-picker, expo-document-picker)
    photo ─▶ compressed (expo-image-manipulator): long side ≤ 2048 px, JPEG 0.8;
             a PNG screenshot ≤ 2 MB stays PNG                      src/ui/attachments.ts planPhoto
    ─▶ the preview above the field at once (thumbnail, or name · size)
    ─▶ fleet.uploadAttachment: sealBlob(the computer's pinned key) ─▶ PUT chunks
       (3 tries each on a network error / 5xx) ─▶ progress bar ─▶ ✓   ─▶ ↻ when it failed
    ✕ ─▶ gone; its blob DELETEd when it had one
  Send ─▶ only with words and every file ✓ ─▶ attachments: BlobRef[] on start_space / send / send_to
       ─▶ your bubble shows the files (local copies) ─▶ the host's mirrored row shows them as chips
  limits: 10 files per message, 20 MiB each after compression; another computer picked on Home
          drops the files (they were sealed for the first one) and says so

computer ─▶ phone (a path in a reply, a file chip on your bubble)
  `src/app.tsx` in a reply ─▶ a tap (src/ui/filePaths.ts filePathOf: relative, no spaces or
  shell marks, a known extension or a directory) ─▶ /file/<space>?path=…&host=…
    ─▶ fleet.readFile {space, path, max_bytes: 8 MiB} ─▶ the host seals it for this device ─▶ {blob}
    ─▶ GET chunks (progress) ─▶ openBlob with this device's key ─▶ DELETE the blob ─▶ shown,
       cached for the session (src/fleet/file-cache.ts: memory + the app's cache dir)
    fleet.too_large under 8 MiB ─▶ "Large file · Download anyway" ─▶ again with 50 MiB (the protocol's cap)
    not found / denied / offline / silent ─▶ one line (src/ui/fileViewer.ts errorLine), Retry when it may help
  a file on your bubble (`[screen.png]`) ─▶ .context/screen.png on the host

an image the agent reads (a Read / NotebookRead / read_file step whose target has an
image extension: png, jpg, jpeg, gif, webp, heic, heif, bmp, avif; SVG is left out)
  ─▶ a thumbnail under that step's row, in the live turn as soon as the step shows and in the
     finished reply (src/ui/stepImages.ts imageReadOf, src/components/chat/step-thumbnail.tsx)
    you sent it (.context/<name>, this phone still has the copy) ─▶ drawn from the local copy, nothing asked
                                                                   (src/fleet/local-copies.ts, filled on send)
    else ─▶ fleet.readFile {max_bytes: 2 MiB} ─▶ cached as the viewer's file (the same key: the viewer
            opens it at once) ─▶ Expo Image (decoded off the JS thread); two fetches at a time, one per file
    fleet.too_large ─▶ "Large image · Tap to load" ─▶ again with 8 MiB; over that ─▶ nothing more (the viewer's flow on tap)
    not found / denied / a host older than protocol 8 ─▶ the path as today, no noise (the host is
                                                         remembered for the session: nothing more asked of it)
    offline / silent / other ─▶ "Couldn't load image · Retry"
    tap ─▶ the viewer (pinch-zoom, Save or share)        telemetry: file_viewed{surface: step_thumbnail}
  the host's `target` is a path's last two segments (80 chars at most): a deeper path can't be
  fetched and comes back not found; `.context/<name>` always resolves
```

| Piece | File |
| --- | --- |
| Composer: 📎 (iOS action sheet, Android alert, web popover), the previews strip above the field (`PromptInput` `above`) | `src/components/chat/attach-button{.web,}.tsx`, `attachment-strip.tsx` |
| Picking and compressing | `src/components/chat/pick-files.ts` |
| One composer's files: pick ─▶ upload ─▶ ✓ / ↻, ✕, take on send | `src/components/chat/use-attach.ts`, store `src/state/attachments.ts`, rules `src/ui/attachments.ts` |
| Paths in replies, chips on your bubble ─▶ the viewer | `src/components/chat/file-link.tsx` (`FileLinkProvider` on a space's and a sub-space's screen; the markdown's `inlineCode` rule) |
| Images the agent reads, under the step's row | `src/components/chat/step-thumbnail.tsx` (in `src/ui/Timeline.tsx`'s `ToolRow`), rules `src/ui/stepImages.ts`, local copies of sent files `src/fleet/local-copies.ts` |
| The viewer: states `src/ui/fileViewer.ts`, kinds `src/ui/filePaths.ts`, body per kind | `app/(app)/file/[space].tsx`, `src/components/file/file-body{.web,}.tsx`, `text-view.tsx`, `share{.web,}.ts` |
| Client: `uploadAttachment`, `deleteBlob`, `readFile`, `fetchBlob`, `canOpenBlobs`; `attachments` on `startSpace` / `send` / `sendTo` | `src/fleet/client.ts` |

- Opening a blob needs the X25519 secret derived from the ed25519 seed:
  `DeviceKey.blobOpener` (`src/keys/ed25519.ts`) exposes the X25519 public
  key and a shared-secret function, never the seed. A web device whose key
  is a non-extractable WebCrypto key has none: it sends files but the
  viewer says to use the phone.
- Send waits for every file: a message never names a blob that isn't in
  the cloud. Retry of a failed send sends the same references again; Edit
  takes the text back and the files go (the cloud drops a blob after a
  day anyway).
- A photo's EXIF (location) is dropped with the re-encode; a small PNG
  kept as it is has none to begin with on iOS screenshots.
- iOS usage strings for the photo library and the camera are the
  `expo-image-picker` plugin's in `app.json`; `expo-sharing` is the share
  sheet (Save Image / Save to Files); `react-native-webview` draws PDFs
  on iOS (Android: Share, its WebView can't; web: an iframe). Native
  modules: dev builds made before them must be rebuilt.
- Not run on a device yet: the pickers, compression, the share sheet and
  the PDF view are wired as their Expo modules document them; the crypto,
  the uploads, the payloads and the viewer's states are tested.

### Select text

React Native's `Text selectable` copies only a whole message on iOS, so a
message's text isn't selectable on the phone; a long press offers the menu
instead. On the web the text is plain DOM text (`user-select: text` on every
selectable Text) and selects as it is; the long-press menu shows on a touch
screen too, the right-click menu stays the browser's.

```text
long press  a reply · your bubble · a step's text or output (open) · a history line
  ─▶ iOS ActionSheetIOS · Android Alert · web a small card    (src/components/chat/long-press{.web,}.tsx)
     Copy          the whole text on the clipboard (expo-clipboard), a success haptic
     Select text   ─▶ in place, no sheet: the message swaps for its plain text
                      ╭╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╮  accent dashed border
                      ┆ the message as plain text: the         ┆  iOS TextInput editable={false}
                      ┆ system's handles, magnifier,           ┆   (UITextView; grows, no inner scroll)
                      ┆ Copy / Share on a part                 ┆  Android, web Text selectable
                      ┆ ┃code blocks keep monospace┃           ┆  (fences off: textSegments),
                      ┆ Hold a word to select   Copy all  Done ┆  cut at 100 K chars
                      ╰╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╯   (src/components/chat/inline-select.tsx)
                      Done ─▶ the message again; one message at a time
                      (src/state/selectText.ts), scrolling it away ends it
     <a row's own actions>                                     (`extras`; none today)
```

- Items and the selectable text: `src/ui/messageMenu.ts`
  (`messageMenuItems` per kind: reply, mine, step; `selectableText`,
  `textSegments`). The wrapper is a `Pressable` with
  `onLongPress` only: the children keep their taps (a step row opens, a file
  path opens the viewer). The drawer's pan needs 12 pt of rightward motion
  and the list scrolls on a vertical move, so a still hold reaches the menu;
  the drawer's own long press (Archive) is on its rows only.
- Not run on a device yet: the in-place field's selection on iOS and
  Android.

## Not in v1

Web push, hosting spaces on the phone, tablets' layouts beyond "it works".

## Build and release

Web rides the branch flow like the Worker. iOS ships with the desktop
release: a new version on `main` builds it on EAS and uploads it to
TestFlight. Android is an EAS build the owner starts by hand.

```
push staging, mobile/** ─▶ mobile-web.yml: checks ─▶ build:web ─▶ Worker theodore-web-staging  (app-staging.theodore.cloud)
push main,    mobile/** ─▶ mobile-web.yml: checks ─▶ build:web ─▶ Worker theodore-web          (app.theodore.cloud)
every PR / push          ─▶ ci.yml `mobile`: typecheck, lint, format, test, build:web

new version on main ─▶ release.yml `ios`: eas build --profile production ─▶ eas submit ─▶ TestFlight
                                                               App Review: by hand in App Store Connect
eas build --profile preview    ─▶ internal build (staging cloud) ─▶ Play internal / ad hoc
```

### Local development

- `pnpm -C mobile start` (a, i, w for Android, iOS, web). Defaults point at the
  staging cloud (`src/config.ts`).
- Expo Go shows the screens, but sign-in can't come back to it (it opens
  `exp://`, not `theodore-mobile://`) and it gets no remote push. Use a
  local dev build instead, on a simulator or emulator:

  | Platform | Needs | Run |
  | --- | --- | --- |
  | iOS | Xcode, CocoaPods | `pnpm -C mobile ios` (`expo run:ios`) |
  | Android | Android SDK and an emulator, `ANDROID_HOME` set | `pnpm -C mobile android` (`expo run:android`) |

  `ios/` and `android/` are generated (`expo prebuild`) and not committed.
  After changing `app.json` (icons, splash, plugins) or adding a native
  module, regenerate them: `npx expo prebuild --clean`. Without a Mac:
  `npx eas-cli@latest build --profile development`.
- Icons are Theodore's logo, from `mobile/assets/src/*.svg` (the glasses of
  `apps/desktop/icons/src/icon.svg`). Change a source, then run
  `mobile/scripts/icons.sh` and commit the PNGs: the iOS icon, the Android
  adaptive icon (background, foreground, monochrome), the notification icon,
  the splash, the sign-in logo and the favicon.
- Before pushing: `pnpm -C mobile typecheck`, `lint`, `test` (lefthook runs
  them; `format:check` and `build:web` are CI's).
- Telemetry in dev: every record also goes to the console; set
  `EXPO_PUBLIC_THEODORE_POSTHOG_KEY` / `_HOST` to try the usage sink against
  a scratch PostHog project. Nothing is sent before the sharing card is
  answered (docs/telemetry.md "Mobile").

### Web

`mobile-web.yml` deploys `mobile/dist` as a static-assets Worker
(`mobile/wrangler.toml`, `not_found_handling = "single-page-application"`
so `/callback` and deep links serve the app). Same checks as CI run first.
Env per channel, baked into the bundle (`EXPO_PUBLIC_*`) from the repo
variables the desktop builds already use:

| | Worker, host | `EXPO_PUBLIC_WORKOS_CLIENT_ID` | `EXPO_PUBLIC_CLOUD_URL` |
| --- | --- | --- | --- |
| staging | `theodore-web-staging`, `https://app-staging.theodore.cloud` | `THEODORE_WORKOS_CLIENT_ID_STAGING` | `THEODORE_CLOUD_URL_STAGING`, unset `https://api-staging.theodore.cloud` |
| production | `theodore-web`, `https://app.theodore.cloud` | `THEODORE_WORKOS_CLIENT_ID` | `THEODORE_CLOUD_URL`, unset `https://api.theodore.cloud` |

Each host is a Workers custom domain in `mobile/wrangler.toml` (`routes`,
`custom_domain = true`): the deploy creates its DNS record and certificate
(`docs/cloud.md` "Hosts on theodore.cloud"). The
`https://theodore-web[-staging].prd-instance.workers.dev` URLs answer
too (`workers_dev = true`). The app served from either host calls
the cloud baked in at build time: the channel's `api[-staging]` host, so
web app and cloud sit on one site (no cookies are involved: the bearer
token is the credential, CORS allows both origins). Staging falls back to
the app's staging client id when its variable is unset; production fails
the run instead of building with it. Manual run (Actions → Mobile web →
Run workflow) picks the environment; production only from `main`. The web
origins must be in the cloud's CORS list (above) and registered in WorkOS
(redirect `<origin>/callback`, allowed CORS origin).

### iOS and Android builds (EAS)

`mobile/eas.json` profiles:

| Profile | For | Distribution | Env |
| --- | --- | --- | --- |
| `development` | dev client | internal (iOS simulator build) | staging, literal |
| `preview` | testers | internal (ad hoc iOS, APK Android) | staging, literal |
| `production` | stores | store (AAB, App Store) | production, literal |
| `apk` | installing by link, no store | internal (APK Android) | production, literal |

Every profile's `env` also names `EXPO_PUBLIC_THEODORE_BUILD_ENV`. The PostHog
key and host (`EXPO_PUBLIC_THEODORE_POSTHOG_KEY` / `_HOST`) are not literal:
`release.yml` writes them into the production profile from the repository
variables; a build by hand gets them from `eas env:create` (or the shell for
a local `expo run`). Without them the build has no usage sink
(docs/telemetry.md "Mobile").

- The EAS project is `@jean_i/theodore` (id in `app.json`). Production's
  client id and cloud URL are literal in `eas.json`: both are public (the
  client id is in every sign-in link). Same values as the `THEODORE_*` repo
  variables.
- Versioning: `appVersionSource: remote`. The user-visible version is
  `expo.version` in `app.json`; the build number (iOS) and version code
  (Android) are counted by EAS and bumped by `autoIncrement` on `production`.
  Remote, because nothing in git then has to be bumped and merged per upload
  (Apple rejects a repeated build number, and a failed upload still burns
  one). `expo.version` is the desktop's version: `scripts/bump-version.sh` sets it
  with the rest.
- `runtimeVersion` policy `appVersion`: a build's runtime is its
  `expo.version`. Inert until `expo-updates` is added; then an OTA update only
  reaches builds with the same version, so JS that needs a new native module
  ships with a version bump.
- One identity (`app.theodore.mobile`, scheme `theodore-mobile`, associated
  domains `theodore.cloud` and `staging.theodore.cloud`) for every profile: a
  preview build and the store build replace each other on a device. Split per
  channel (`app.config.ts` reading an `APP_VARIANT` env) only if testers need
  both side by side.

### Testing and store release

```
preview     ─▶ Android: APK to install; iOS: ad hoc, devices registered with `eas device:create`
production  ─▶ eas submit --platform ios     ─▶ App Store Connect ─▶ TestFlight ─▶ review
            ─▶ eas submit --platform android ─▶ Play Console, internal track ─▶ promote
```

- TestFlight: every release does it (`release.yml` job `ios`, below); by
  hand, `eas build --profile production --platform ios` then
  `eas submit -p ios --id <build>`. Add internal testers in App Store Connect. No device
  registration. Prefer this to ad hoc for anyone beyond the owner's own devices.
- Play internal testing: first upload of an app must be manual in the Play
  Console (Google rejects the API for a never-uploaded app); after that
  `eas submit --platform android` lands in the internal track, set in
  `eas.json` `submit.production.android.track` if it should differ.
- Store submission: the listing, screenshots, privacy answers and review
  notes are filled in App Store Connect / Play Console by hand. Review notes
  must say how to sign in (a test WorkOS account) and that the app needs a
  computer running Theodore to do anything.

### Store listing

- App Store Connect: "Theodore Code", Developer Tools, free, all territories,
  iPhone only (`supportsTablet: false`). Text, keywords, age rating, review
  contact and notes are set through the App Store Connect API.
- Privacy policy: `https://theodore.cloud/privacy` on the website
  (`site/src/pages/Privacy.tsx`, docs/website.md), linked in Settings →
  About (`privacyPolicyUrl` in `src/config.ts`). `mobile/public/privacy.html`
  is the same text, still served by the web Worker at `/privacy` for older
  builds (`https://app.theodore.cloud/privacy`, and the workers.dev
  `theodore-web.prd-instance.workers.dev`). Keep both true when data handling changes (cloud, push payloads,
  telemetry).
- Account deletion (App Store 5.1.1(v)), `src/ui/deleteAccount.ts`:

  ```
  Settings → Delete account (red)
    ─▶ system destructive confirm: what goes (account, organizations only
       you are in, devices, fleet history, push tokens), what stays (code and
       spaces on your computers, shared organizations, GitHub/agent accounts)
    ─▶ DELETE /v1/account (docs/cloud.md "Account deletion")
       ok   ─▶ that account's session and stores gone here; the next account
               takes over, or sign-in shows "Your account was deleted."
       fail ─▶ the reason under the row, nothing changed; tap again to retry
  ```

  Failure log: `account deletion failed`, `error.code`
  `account.delete_failed`, no message.
- App Privacy answers (App Store Connect, by hand; the API has none): Contact
  Info (name, email), User Content (other), Identifiers (user id, device id),
  all for App Functionality, linked to the user, no tracking.

### iOS release in CI

`release.yml` job `ios` runs after the GitHub release is published (a new
version only). The signing material is not stored on EAS; the job writes
it from secrets into a gitignored `credentials.json` and points
`credentialsSource` at it, and adds the App Store Connect API key to the
submit profile (`eas submit --non-interactive` takes a local key only from
there).

| Secret | What |
| --- | --- |
| `EXPO_TOKEN` | Expo access token for `@jean_i` |
| `IOS_DIST_P12`, `IOS_DIST_P12_PASSWORD` | Apple Distribution cert + key, `.p12` base64 (expires 2027-11-21) |
| `IOS_APPSTORE_PROFILE` | App Store profile "Theodore App Store" for `app.theodore.mobile`, base64 (expires with the cert) |
| `APPLE_API_KEY`, `APPLE_API_ISSUER`, `APPLE_API_KEY_P8` | App Store Connect API key, shared with macOS notarization (docs/releasing.md) |

App Store Connect app: "Theodore code", Apple ID 6837583003 (`ascAppId` in
`eas.json`), team J33CB2C73P. Renewing: the API key (Admin) can create a
`DISTRIBUTION` certificate and an `IOS_APP_STORE` profile through the App
Store Connect API; re-encode them into the secrets.

### App Store submission (per App Store release)

CI only uploads each release's build to TestFlight. Shipping one to the App
Store is a separate step, done when the owner asks for it:

```
release vX.Y.Z on main ─▶ release.yml `ios` ─▶ build X.Y.Z in App Store Connect (VALID after ~10 min)
   ─▶ new appStoreVersion "X.Y.Z" (iOS) ─▶ "What's New" text ─▶ attach the build
   ─▶ reviewSubmissions: create (platform IOS) ─▶ add item (the version) ─▶ submitted: true
   ─▶ WAITING_FOR_REVIEW ─▶ approved ─▶ released automatically (versions are set to auto-release)
```

- All of that is App Store Connect API (`/v1/appStoreVersions`,
  `/v1/appStoreVersions/<id>/relationships/build`, `/v1/reviewSubmissions`,
  `/v1/reviewSubmissionItems`) with the Team Key; helpers and keys are in the
  owner's `~/.config/theodore/` (`bin/asc.py`, `apple/`, `README.md`).
- The version string must equal the build's (`expo.version`, which
  `scripts/bump-version.sh` sets). Only one version can be in review at a time.
- UI-only in App Store Connect (no API): App Privacy answers, the header /
  search-results art (`~/.config/theodore/store/cover.html`, 5244×2950), the
  Digital Services Act trader details, App Compliance. Drive them with a
  browser the owner signs in to.
- Not distributed in China mainland (needs an ICP filing, a security
  assessment and an AIGC declaration). EU distribution depends on the DSA
  trader verification.
- First submission: 0.1.25 (build 4), 2026-11-21.

### One-time, by the owner

| # | Step | How |
| --- | --- | --- |
| 1 | Expo account, EAS project | `npx eas-cli@latest login`, then `eas init` in `mobile/`: creates the project and writes `extra.eas.projectId` into `app.json`; commit it |
| 2 | EAS env for production | the two `eas env:create` calls above |
| 3 | Apple Developer Program, App Store Connect app | done (2026-11-20): team J33CB2C73P, app 6837583003; cert and profile made through the API, in the secrets above |
| 4 | iOS push key | done (2026-11-20): APNs key TG8NSFRC8T (Sandbox & Production) on EAS for `app.theodore.mobile`; Expo's push service uses it. Replace with `eas credentials` → iOS → Push Notifications. Never commit it |
| 5 | Google Play Console | pay, create the app `app.theodore.mobile`; make a service account key for `eas submit` (`eas credentials` → Android) |
| 6 | FCM for Android push | create a Firebase project, add the Android app, download `google-services.json`, point `expo.android.googleServicesFile` at it (upload it as an EAS file env var, not in git), then `eas credentials` → Android → FCM V1 service account key |
| 7 | WorkOS redirects | add `theodore-mobile://callback`, `https://app-staging.theodore.cloud/callback` and the workers.dev `https://theodore-web-staging.prd-instance.workers.dev/callback` to the staging environment; `theodore-mobile://callback`, `https://app.theodore.cloud/callback` and the workers.dev `https://theodore-web.prd-instance.workers.dev/callback` to production (docs/releasing.md "WorkOS redirects to register"); each web origin also as an allowed CORS origin there |
| 8 | Web Workers' hosts | nothing by hand: `mobile/wrangler.toml` declares `app[-staging].theodore.cloud` as custom domains and the deploy creates them (the zone must be active on the account) |
| 9 | Cloud CORS | the web origins, new and old, in `WEB_ORIGINS` ("Cloud" above) |

`mobile-web.yml` reuses `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID`;
the token needs Workers Scripts: Edit and, for the custom domains, Zone:
Read, DNS: Edit and Workers Routes: Edit on theodore.cloud. No other secret
is added to GitHub: EAS holds the Apple, Google and push credentials.

## Plan and billing

The org's plan and usage come from `GET /v1/plan` (bearer access token,
`Entitlements` of `cloud/src/plans/contract.ts`; shape-checked in
`src/plans/plan.ts`, no catalog number is repeated here). 404 or an
unreadable body hides the section. The app sells nothing on iOS.

```text
Settings → Plan            iOS               Android, web
  plan, usage bar, reset   read-only         same rows
  Upgrade (Free)           none              opens app.theodore.cloud/upgrade?plan=pro
  Manage billing (admin)   none              POST /v1/billing/portal ─▶ {url} ─▶ open
a plan.limit_reached       text only         text + pricing link + Upgrade on Home
  refusal ("<limit>: <text> <url>")
```

- iOS (App Store 3.1.1): no price, no button, no link or text pointing to buy
  elsewhere. `planView(entitlements, os)` returns no actions there; a test
  asserts it for every plan, and `errorText` drops the link from a limit
  refusal on iOS.
- `/upgrade?plan=pro|team[&seats=n]` (web only, in the signed-in group):
  signed out, the URL is remembered in sessionStorage (`src/plans/intent.ts`)
  and resumed after sign-in. Pro goes straight to `POST /v1/billing/checkout`;
  Team asks for seats (≥ 1) first. `{url}` (https only) ─▶
  `window.location.assign`. `billing.forbidden`, `billing.unavailable` and
  `billing.already_subscribed` (with a Manage billing button) read as
  sentences. iOS and Android native redirect the route to Settings.
