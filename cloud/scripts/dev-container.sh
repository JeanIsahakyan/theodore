#!/usr/bin/env bash
# Local dev: build the cloud space image and run one container by hand
# against a local `wrangler dev` (docs/cloud.md "Cloud spaces: containers").
#
#   cd cloud && pnpm dev                     # terminal 1: wrangler dev on :8787
#   DEV_USER=user_… DEV_ORG=org_… scripts/dev-container.sh   # terminal 2
#
# Reads CLOUD_SHARD_SECRET, CLOUD_PUBLIC_URL and THEODORE_DEV_REPO from
# .dev.vars; the agents' tokens (ANTHROPIC_API_KEY, CLAUDE_CODE_OAUTH_TOKEN,
# OPENAI_API_KEY, CODEX_API_KEY, GEMINI_API_KEY) from your shell, if set.
# Optional: SPACE (default rs_dev-<time>), DEVICE_ID, DEVICE_SEED,
# MACHINE (small), SKIP_BUILD=1, IMAGE (theodore-space:dev).
#
# Local only: the token is signed with the dev secret and the container
# talks to http://host.docker.internal:8787.
set -euo pipefail

cloud_dir="$(cd "$(dirname "$0")/.." && pwd)"
root="$(cd "$cloud_dir/.." && pwd)"
vars="$cloud_dir/.dev.vars"

dev_var() {
  [ -f "$vars" ] || return 0
  sed -n "s/^$1=//p" "$vars" | tail -1 | sed -e 's/^"//' -e 's/"$//'
}

secret="$(dev_var CLOUD_SHARD_SECRET)"
cloud_url="$(dev_var CLOUD_PUBLIC_URL)"
dev_repo="${THEODORE_DEV_REPO:-$(dev_var THEODORE_DEV_REPO)}"
: "${cloud_url:=http://host.docker.internal:8787}"
if [ -z "$secret" ]; then
  echo "CLOUD_SHARD_SECRET missing from $vars" >&2
  exit 1
fi
if [ -z "${DEV_USER:-}" ] || [ -z "${DEV_ORG:-}" ]; then
  echo "set DEV_USER and DEV_ORG (your WorkOS user and org ids)" >&2
  exit 1
fi
if [ -z "$dev_repo" ]; then
  echo "THEODORE_DEV_REPO missing (a public git URL or a local path)" >&2
  exit 1
fi

image="${IMAGE:-theodore-space:dev}"
space="${SPACE:-rs_dev-$(date +%s)}"
device="${DEVICE_ID:-dev_cloud_local}"
seed="${DEVICE_SEED:-$(openssl rand -base64 32)}"
machine="${MACHINE:-small}"

if [ "${SKIP_BUILD:-0}" != "1" ]; then
  docker build --platform linux/amd64 -t "$image" \
    -f "$root/cloud/containers/space/Dockerfile" "$root"
fi

token="$(cd "$cloud_dir" && node --experimental-strip-types --no-warnings \
  scripts/mint-shard-token.ts "$secret" "$DEV_USER" "$DEV_ORG" "$space" "$device")"

args=(
  --rm -it --platform linux/amd64
  --add-host host.docker.internal:host-gateway
  -e THEODORE_CLOUD_URL="$cloud_url"
  -e THEODORE_SHARD_TOKEN="$token"
  -e THEODORE_DEVICE_ID="$device"
  -e THEODORE_DEVICE_SEED="$seed"
  -e THEODORE_SPACE="$space"
  -e THEODORE_TRUSTED_DEVICES="${TRUSTED_DEVICES:-[]}"
  -e THEODORE_PROJECT="github:dev/$(basename "${dev_repo%.git}")"
  -e THEODORE_MACHINE="$machine"
  -e THEODORE_GIT_AUTHOR_NAME="${GIT_AUTHOR_NAME:-$(git config user.name || echo dev)}"
  -e THEODORE_GIT_AUTHOR_EMAIL="${GIT_AUTHOR_EMAIL:-$(git config user.email || echo dev@localhost)}"
)
# A local path is mounted read-only where the container sees the same path.
if [ -d "$dev_repo" ]; then
  args+=(-v "$dev_repo:/repo:ro" -e THEODORE_DEV_REPO=/repo)
else
  args+=(-e THEODORE_DEV_REPO="$dev_repo")
fi
for k in ANTHROPIC_API_KEY CLAUDE_CODE_OAUTH_TOKEN OPENAI_API_KEY CODEX_API_KEY GEMINI_API_KEY; do
  if [ -n "${!k:-}" ]; then args+=(-e "$k"); fi
done

echo "space $space on $cloud_url (image $image)" >&2
exec docker run "${args[@]}" "$image"
