#!/bin/sh
# Builds theodore-host and runs it natively against a local `wrangler dev`
# (docs/cloud-host.md "Local run"). Never points at staging or production.
#
# Usage: scripts/cloud-host-dev.sh [env-file]   (default: .cloud-host.env)
#
# The env file holds KEY=VALUE lines (no quotes, no `export`): the
# container env of docs/cloud-spaces.md. Defaults filled here:
#   THEODORE_CLOUD_URL     http://127.0.0.1:8787
#   THEODORE_DATA_DIR      ./.cloud-host/data   (HOME is ./.cloud-host/home
#                          too, so your own ~/.claude is never bundled)
#   THEODORE_SHARD_TOKEN   minted here when CLOUD_SHARD_SECRET (the
#                          `.dev.vars` value) and SHARD_USER / SHARD_ORG
#                          are in the file: 1 h, for THEODORE_SPACE and
#                          THEODORE_DEVICE_ID
#   THEODORE_GIT_TOKEN     `gh auth token` when unset
set -eu

root=$(cd "$(dirname "$0")/.." && pwd)
envfile=${1:-$root/.cloud-host.env}
[ -f "$envfile" ] || { echo "✗ no env file at $envfile (see docs/cloud-host.md)" >&2; exit 1; }

# Only KEY=VALUE lines; comments and blanks skipped.
while IFS= read -r line || [ -n "$line" ]; do
  case "$line" in ''|'#'*) continue ;; esac
  key=${line%%=*}
  case "$key" in *[!A-Za-z0-9_]*|'') echo "✗ bad line in $envfile: $key" >&2; exit 1 ;; esac
  export "$key=${line#*=}"
done < "$envfile"

: "${THEODORE_CLOUD_URL:=http://127.0.0.1:8787}"
case "$THEODORE_CLOUD_URL" in
  http://127.0.0.1*|http://localhost*) ;;
  *) echo "✗ THEODORE_CLOUD_URL must be a local wrangler dev, not $THEODORE_CLOUD_URL" >&2; exit 1 ;;
esac
dev="$root/.cloud-host"
: "${THEODORE_DATA_DIR:=$dev/data}"
mkdir -p "$THEODORE_DATA_DIR" "$dev/home"
export THEODORE_CLOUD_URL THEODORE_DATA_DIR HOME="$dev/home"

b64url() { openssl base64 -A | tr '+/' '-_' | tr -d '='; }

if [ -z "${THEODORE_SHARD_TOKEN:-}" ] && [ -n "${CLOUD_SHARD_SECRET:-}" ]; then
  : "${SHARD_USER:?SHARD_USER is needed to mint a shard token}"
  : "${SHARD_ORG:?SHARD_ORG is needed to mint a shard token}"
  exp=$(( ($(date +%s) + 3600) * 1000 ))
  body=$(printf '{"v":1,"user":"%s","org":"%s","space":"%s","device":"%s","exp_ms":%s}' \
    "$SHARD_USER" "$SHARD_ORG" "$THEODORE_SPACE" "$THEODORE_DEVICE_ID" "$exp" | b64url)
  sig=$(printf '%s' "$body" | openssl dgst -sha256 -hmac "$CLOUD_SHARD_SECRET" -binary | b64url)
  export THEODORE_SHARD_TOKEN="tcs1.$body.$sig"
fi
unset CLOUD_SHARD_SECRET SHARD_USER SHARD_ORG

if [ -z "${THEODORE_GIT_TOKEN:-}" ] && command -v gh >/dev/null 2>&1; then
  THEODORE_GIT_TOKEN=$(gh auth token 2>/dev/null || true)
  export THEODORE_GIT_TOKEN
fi

cargo build -p theodore-host --manifest-path "$root/Cargo.toml"
exec "$root/target/debug/theodore-host"
