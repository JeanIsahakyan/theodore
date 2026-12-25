# Cloud host — `theodore-host`

The headless host inside a cloud space's container (docs/cloud-spaces.md):
the same core as the desktop (`crates/app` through `crates/runtime`
`start_headless`), no Tauri, no keychain, hosting exactly one fleet space
as a **shard** of the user's cloud device. Code: `apps/host`.

```
container start ─▶ theodore-host (stage 1)
  env checked ─✗─▶ exit 2
  exec self without THEODORE_SHARD_TOKEN / _DEVICE_SEED / _GIT_TOKEN,
  those three on a pipe (stdin) ─▶ stage 2 (same pid)
boot
  GET /v1/cloud/state/<rs_…> ─200─▶ unpack store + agent sessions   404 ─▶ fresh
                              └─other─▶ exit 4 (a later save would erase the real state)
  clone <data>/repos/github/<owner>/<repo>.git
     GET /v1/cloud/cache/<owner>/<repo> ─bundle─▶ init, promisor origin, fetch the bundle
                                        └─404──▶ clone --bare --filter=blob:none
                                                 ─▶ PUT a bundle back (best effort)
  core: kind cloud, device key from the seed (memory only), project github:<o>/<r>,
        agents with a token only, fleet preset (Run, trusted = THEODORE_TRUSTED_DEVICES)
  refs/theodore/cloud/<rs_…> from origin ─▶ the space's checkpoint ref
  shard link: Bearer tcs1.…, hello{kind cloud, shard: <rs_…>} ─▶ "the cloud host is up"
run
  start_space for <rs_…> ─▶ the usual gate (fleet_host.rs); any other id ─▶ fleet.invalid
  every checkpoint (turn end, archive, ship, undo, revert) ─▶ push --force
     refs/theodore/spaces/<local>:refs/theodore/cloud/<rs_…>
  every 5 min while a turn runs ─▶ PUT state
  shard token 10 min before exp ─▶ POST /v1/cloud/shard/refresh ─▶ reauth on the socket
  git token before expires_ms ─▶ POST /v1/cloud/shard/git-token ─▶ 0600 file
stop (SIGTERM / SIGINT), ≤ 50 s
  pause the running turn (interrupt, 15 s, kill; it checkpoints and resumes next boot)
  ─▶ the host's own checkpoint ─▶ push the ref ─▶ PUT state ─▶ exit 0
```

## Env

The container env of docs/cloud-spaces.md "Container env", checked once
at start; an error names the variable, never its value (exit 2).

| Var | Check |
| --- | --- |
| `THEODORE_CLOUD_URL` | https, or http on loopback (wrangler dev) |
| `THEODORE_SHARD_TOKEN` | `tcs1.<claims>.<sig>`; its `space` = `THEODORE_SPACE`, its `device` = `THEODORE_DEVICE_ID` (decoded, not verified: the cloud verifies) |
| `THEODORE_DEVICE_ID` | `dev_` + UUID |
| `THEODORE_DEVICE_SEED` | base64 (standard or url-safe) of 32 bytes |
| `THEODORE_SPACE` | `rs_` + `[A-Za-z0-9_-]{1,64}` |
| `THEODORE_TRUSTED_DEVICES` | JSON `[{device_id, public_key, kind, name}]`; kinds other than `desktop` / `daemon` / `mobile` / `web` are skipped with a warning |
| `THEODORE_PROJECT` | `github:<owner>/<repo>` |
| `THEODORE_GIT_TOKEN` | present |
| `THEODORE_GIT_AUTHOR_NAME`, `_EMAIL` | present; the clone's `user.name` / `user.email`, so shipped commits are the user's |
| `THEODORE_MACHINE` | `small` (default), `standard`, `large` |
| `THEODORE_DATA_DIR` | absolute; default `/data` |
| `ANTHROPIC_API_KEY` / `CLAUDE_CODE_OAUTH_TOKEN`, `CODEX_API_KEY` / `OPENAI_API_KEY`, `GEMINI_API_KEY` | an agent is offered (and enabled) only with its token |
| `THEODORE_LOG` | a level or `tracing` directives; default `info` |
| `THEODORE_DEV_REPO`, `THEODORE_DEV_GITHUB_API` | local runs and tests only: clone from this path / URL, call this GitHub REST base |

### Secrets

| Secret | Lives | Never |
| --- | --- | --- |
| shard token | memory (the core's fleet link, the host's HTTP client) | the env after stage 1, a child, a log |
| device seed | memory (`MemorySecrets`, PKCS#8) | as above |
| git token | memory (the core's GitHub API token) and `<data>/host/git-token` (0600), read by `<data>/host/git-credential` (a script holding no secret), set as `credential.https://github.com.helper` in the clone | the env, argv, a remote URL |
| agent tokens | the env (the vault put them there) | another agent's process: each agent CLI gets only its own provider's vars (`AgentCli::with_own_provider_env`); the state bundle |

Every log line is scrubbed of every secret value the host holds (refreshed
ones included), after the telemetry crate's own redaction.

## Logs

One JSON object per line on stdout: `ts_ms`, `level`, `target`, `kind`,
`message`, then the record's fields (`error.code` on failures, as
docs/telemetry.md). No file, no OTLP, no PostHog.

## Exit codes

| Code | Why | The container |
| --- | --- | --- |
| 0 | stopped by SIGTERM / SIGINT, state saved (as far as 50 s allowed) | done |
| 2 | the env is missing or wrong | a launcher bug: don't retry |
| 3 | the cloud refused the shard for good (`fleet.unauthorized`, `fleet.version`, `fleet.key_mismatch`…) | relaunch with a fresh token |
| 4 | the state bundle couldn't be read (other than 404), the clone or the project failed | retry later |
| 5 | the core didn't start | retry later |
| 70 | the re-exec failed, a runtime couldn't be built | retry later |

## The state bundle

`tar.gz` (flate2 is already in the tree; zstd would add a C build for a
few percent), ≤ 512 MiB, `PUT` / `GET /v1/cloud/state/<rs_…>` with the
shard token:

```
store/theodore.db            VACUUM INTO of the open store: one consistent snapshot, no WAL
home/.claude/projects/…      agent sessions
home/.codex/sessions/…
home/.gemini/…               minus .env, oauth_creds.json, google_accounts.json, mcp-oauth-tokens.json
```

Unpacked before the store opens, only into those places (anything else in
the archive is skipped). No bundle but a ref on origin (a lost bundle, an
unarchive): when the space is started again, its new worktree gets the
ref's files before its first turn.

## Clone cache

The bundle the host uploads is `git bundle create --filter=blob:none
--branches` (git ≥ 2.40; older git skips it). A filtered bundle can't be
cloned, so a cached start is `init --bare` + origin as promisor
(`blob:none`) + `fetch <bundle>`; blobs come from GitHub on demand.

## Local run

`scripts/cloud-host-dev.sh [env-file]` builds `theodore-host` and runs it
natively against `wrangler dev` (`cd cloud && pnpm dev`, port 8787). The
env file (default `.cloud-host.env`, git-ignored) holds `KEY=VALUE`
lines: the container env above. It fills `THEODORE_CLOUD_URL`
(`http://127.0.0.1:8787`, and refuses anything not local),
`THEODORE_DATA_DIR` and `HOME` under `.cloud-host/` (so your own
`~/.claude` is never bundled), the git token from `gh auth token`, and
mints a 1 h shard token when the file has `CLOUD_SHARD_SECRET` (your
`.dev.vars` value), `SHARD_USER` and `SHARD_ORG`. The device id and seed
are the dev cloud device's.

## Tests

`cargo test -p theodore-host`: config and its errors; logs with every
secret scrubbed; state round trip against an in-test HTTP server (store
contents and sessions back, credentials never bundled, archive entries
can't escape); the clone, the checkpoint ref pushed to and fetched from a
local bare origin, the cache bundle path; token refresh; and the binary
itself: boot, SIGTERM with the state saved, a second boot from it, its
env without the host's secrets, its log without any secret. The shard
side of the core (`crates/app` `fleet_shard_tests.rs`): the token as the
bearer, kind cloud, reauth, only its own space started, the host told of
checkpoints. The link (`crates/fleet/tests/shard.rs`): `hello.shard` on
every dial.
