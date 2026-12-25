#!/bin/sh
# Entrypoint of the cloud space image (Dockerfile next to this file).
#
#   tini ─▶ this ─▶ CA bundle (egress interception) ─▶ exec theodore-host
#
# theodore-host reads its config from THEODORE_* (docs/cloud-spaces.md
# "Container env") and strips its own secrets from every child's env.
set -eu

# Egress (docs/cloud.md "Cloud spaces: containers"): with
# `interceptHttps`, Cloudflare terminates the container's HTTPS at its
# proxy, signed by this CA. Trust it next to the system roots, as a user
# (no update-ca-certificates: the image runs non-root).
CF_CA=/etc/cloudflare/certs/cloudflare-containers-ca.crt
if [ -r "$CF_CA" ]; then
  bundle="${TMPDIR:-/tmp}/theodore-ca.crt"
  cat /etc/ssl/certs/ca-certificates.crt "$CF_CA" > "$bundle"
  export SSL_CERT_FILE="$bundle"        # rustls-native-certs, openssl, curl
  export GIT_SSL_CAINFO="$bundle"       # git over https
  export NODE_EXTRA_CA_CERTS="$CF_CA"   # claude, codex, gemini (node)
  export REQUESTS_CA_BUNDLE="$bundle"   # python tools in a repo's scripts
fi

: "${THEODORE_DATA_DIR:=/data}"
export THEODORE_DATA_DIR
mkdir -p "$THEODORE_DATA_DIR"
cd "$THEODORE_DATA_DIR"

exec /usr/local/bin/theodore-host "$@"
