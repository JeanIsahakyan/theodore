# syntax=docker/dockerfile:1.7
#
# The cloud space image (docs/cloud-spaces.md, docs/cloud.md "Cloud spaces:
# containers"): theodore-host plus the agents' CLIs, run by a
# SpaceContainer Durable Object, one container per cloud space.
#
# Build context = the repo root (the host is built from the Rust workspace):
#
#   docker build --platform linux/amd64 -f cloud/containers/space/Dockerfile .
#
# wrangler does the same on deploy / `wrangler dev`: `image` points here and
# `image_build_context = "../.."` (relative to cloud/wrangler.toml) makes the
# repo root the context. What goes into the context is the allowlist in
# Dockerfile.dockerignore next to this file (BuildKit reads it by name).
#
# Stages:
#   host   rust, `cargo build --release -p theodore-host`
#   base   Debian slim + git + zstd + Node LTS + the three CLIs, user `theodore`
#   final  base + the host binary + entrypoint   (the default target)
#
# `--target base` builds without the Rust workspace (to measure or test the
# CLI layer alone).

ARG RUST_VERSION=1
ARG NODE_VERSION=24
ARG DEBIAN_SUITE=trixie

# ── host: the headless Theodore host ────────────────────────────────────────
FROM --platform=linux/amd64 rust:${RUST_VERSION}-slim-${DEBIAN_SUITE} AS host
RUN apt-get update \
 && apt-get install -y --no-install-recommends pkg-config build-essential \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY rust-toolchain.toml Cargo.toml Cargo.lock ./
COPY crates crates
COPY apps apps
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/src/target \
    cargo build --release --locked -p theodore-host \
 && install -m 0755 target/release/theodore-host /usr/local/bin/theodore-host

# ── base: Debian slim, git, Node LTS and the agents' CLIs ──────────────────
FROM --platform=linux/amd64 node:${NODE_VERSION}-${DEBIAN_SUITE}-slim AS base

# Pinned; bump on purpose (the image is rebuilt on deploy).
ARG CLAUDE_CODE_VERSION=2.1.334
ARG CODEX_VERSION=0.173.0
ARG GEMINI_CLI_VERSION=0.71.1

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates git zstd tar openssh-client tini \
 && rm -rf /var/lib/apt/lists/* /var/cache/apt/*

RUN npm install -g --omit=dev --no-fund --no-audit \
      "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
      "@openai/codex@${CODEX_VERSION}" \
      "@google/gemini-cli@${GEMINI_CLI_VERSION}" \
 && npm cache clean --force \
 && rm -rf /root/.npm /tmp/*

# The node image ships user `node` (uid 1000); the host runs as its own.
RUN useradd --create-home --uid 10001 --shell /bin/bash theodore \
 && mkdir -p /data \
 && chown theodore:theodore /data

ENV HOME=/home/theodore \
    THEODORE_DATA_DIR=/data \
    NODE_ENV=production \
    DISABLE_AUTOUPDATER=1 \
    CI=1

WORKDIR /data
USER theodore

# ── final: the host and its entrypoint ──────────────────────────────────────
FROM base AS final
COPY --from=host /usr/local/bin/theodore-host /usr/local/bin/theodore-host
COPY --chmod=0755 cloud/containers/space/entrypoint.sh /usr/local/bin/theodore-entrypoint
# tini reaps the agents' children and forwards SIGTERM to the host, which
# checkpoints, pushes its ref and uploads its state before exiting.
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/theodore-entrypoint"]
