#!/usr/bin/env bash
# SE #1509 C12a host harness runner (nova-mind#430).
#
# Usage:   harness/run-host-harness.sh <host-worktree>
#
# Boots the nova-mind harness (vitest-tests-c12a/**) against an INSTALLED
# OpenClaw host worktree (11.10 or the reapply/v2026.12.2 mirror), using
# the committed portable config (harness/vitest.host.config.ts) — from any
# fresh clone of this branch.
#
# Creates NOTHING outside the se-runs tree: the harness state dirs are
# mkdtemp'd by the tests themselves under ~/.openclaw/workspace/se-runs/
# 1509/harness/.  The host worktree must already be installed (an offline
# `pnpm install --frozen-lockfile` inside it is fine) — this script never
# installs, never builds the host, and never touches the production
# checkout.  Fails fast with a clear message on any wrong path.
set -euo pipefail

HOST="${1:?usage: run-host-harness.sh <host-worktree>}"
HOST="$(cd "$HOST" && pwd)"
PLUGIN_ROOT="$(cd "$(dirname "$0")/.." && pwd)"

if [ ! -f "$HOST/package.json" ] || [ ! -f "$HOST/src/plugins/loader.ts" ]; then
  echo "[se1509-harness] not an OpenClaw checkout: $HOST" >&2
  exit 2
fi
if [ ! -d "$HOST/node_modules" ]; then
  echo "[se1509-harness] host worktree not installed: $HOST" >&2
  echo "  run:  cd $HOST && pnpm install --frozen-lockfile --offline" >&2
  exit 2
fi
if [ ! -d "$PLUGIN_ROOT/vitest-tests-c12a" ]; then
  echo "[se1509-harness] harness tests not found under $PLUGIN_ROOT" >&2
  exit 2
fi

# The host source override selects the host tree for BOTH the config's
# alias generation and the test files' own host imports.
export OPENCLAW_HOST_SRC_OVERRIDE="$HOST"
# Run from INSIDE the host worktree so its own node_modules resolves bare
# workspace specifiers (e.g. @openclaw/fs-safe) natively, and npx picks up
# the host's installed vitest.
cd "$HOST"
exec npx vitest run \
  --config "$PLUGIN_ROOT/harness/vitest.host.config.ts" \
  --maxWorkers=1