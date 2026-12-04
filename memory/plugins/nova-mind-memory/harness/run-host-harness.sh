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
# `npm ci`/`pnpm install` inside it is fine) — this script never
# installs, never builds the host, and never touches the production
# checkout.  Fails fast with a clear message on any wrong path.
set -euo pipefail

HOST="${1:?usage: run-host-harness.sh <host-worktree> [vitest file filters...]}"
shift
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
if [ ! -d "$PLUGIN_ROOT/node_modules" ]; then
  echo "[se1509-harness] plugin clone not installed: $PLUGIN_ROOT" >&2
  echo "  run:  cd $PLUGIN_ROOT && npm ci --no-audit --no-fund" >&2
  exit 2
fi
if [ ! -f "$PLUGIN_ROOT/dist/index.js" ]; then
  echo "[se1509-harness] plugin not built (the loader prefers dist/index.js): $PLUGIN_ROOT" >&2
  echo "  run:  cd $PLUGIN_ROOT && pnpm run build" >&2
  exit 2
fi

# The host source override selects the host tree for BOTH the config's
# alias generation and the test files' own host imports.
export OPENCLAW_HOST_SRC_OVERRIDE="$HOST"
# Vite resolves a config file's transform context from ITS OWN directory
# (nearest package.json root) — with the config living in the plugin
# clone, that context is the clone, and the host test setup's bare
# workspace specifiers resolve against the wrong tree.  The committed
# config is therefore COPIED into the host worktree (the known-good
# placement: it imports the host's own resolver and setup relative to
# itself) and run from there.  The copy lives inside the se-runs
# worktree — nothing outside se-runs is touched, and the host checkout's
# git status is untouched (the file is untracked there).
# Pin the plugin root explicitly: the copied config's positional default
# (its own parent dir) would now be the HOST worktree, not the clone.
export NMM_PLUGIN_ROOT="$PLUGIN_ROOT"
# ── DB credential bridge (secret-safe): the C12b legs connect to real
#    throwaway Postgres DBs on the local server, whose socket auth needs
#    the credentials the live system loads from ~/.openclaw/postgres.json.
#    The hermetic test env redirects HOME, so the plugin's own loader can't
#    find the file inside the worker — bridge the VALUES via env (never
#    printed, never committed) exactly as an operator-supplied test DSN
#    would be (the TC-430-086 pattern). ──
if [ -f "$HOME/.openclaw/postgres.json" ]; then
  NMM_HARNESS_PGHOST="$(jq -r '.host // empty' "$HOME/.openclaw/postgres.json")"
  NMM_HARNESS_PGPORT="$(jq -r '.port // empty' "$HOME/.openclaw/postgres.json")"
  NMM_HARNESS_PGUSER="$(jq -r '.user // empty' "$HOME/.openclaw/postgres.json")"
  export NMM_HARNESS_PGHOST NMM_HARNESS_PGPORT NMM_HARNESS_PGUSER
  # The password travels via a MODE-0600 PASSFILE under se-runs (swept
  # before every run + deleted on exit), NOT env: the host's hermetic test
  # setup strips credential-bearing env vars inside the worker, AND socket
  # peer auth does NOT apply for this user — the local server prompts for a
  # password on host=/var/run/postgresql user=nova inside the worker
  # (verified: 'Password for user nova:' — the real HOME's .pgpass is what
  # supplies it outside).  Never echoed, never committed; the
  # operator-supplied-DSN-file pattern.
  # ── Passfile lifecycle (flint MEDIUM finding, fixed 2026-12-04) ──
  # The name embeds the OWNING PID: .pgpass.<pid>.<run-token>.  The pre-run
  # sweep deletes ONLY passfiles whose owning PID is no longer alive
  # (kill -0), or whose mtime exceeds the maximum-harness-wall bound below
  # (the PID-reuse backstop).  A LIVE concurrent run's passfile is NEVER
  # deleted — the earlier sweep-all race deleted another run's live
  # passfile mid-run (verified: journalctl shows the interleaved scopes;
  # the victim died with SASL 'client password must be a string' + query
  # read timeouts in its later tests).
  #
  # MAX HARNESS WALL TIME: the full c12 glob measures ~4-5 minutes per leg
  # (host-1110 ~2.2min, host-122 ~3.5min, fresh-clone cold up to ~5min);
  # the bound is set to 15 minutes = 3x the slowest observed leg, and is
  # only a backstop for PID reuse — liveness is the primary check.
  NMM_HARNESS_PASSFILE_MAX_MINUTES="${NMM_HARNESS_PASSFILE_MAX_MINUTES:-15}"
  HARNESS_PASSDIR="$HOME/.openclaw/workspace/se-runs/1509/harness"
  sweep_passfiles() {
    for f in "$HARNESS_PASSDIR"/.pgpass.*; do
      [ -e "$f" ] || continue
      case "$f" in
        *.tmp) continue ;;
      esac
      owner_pid="${f##*/.pgpass.}"; owner_pid="${owner_pid%%.*}"
      if [ -n "$owner_pid" ] && kill -0 "$owner_pid" 2>/dev/null; then
        # Owner alive: delete ONLY if older than the wall bound (PID reuse).
        find "$f" -mmin +"$NMM_HARNESS_PASSFILE_MAX_MINUTES" -delete 2>/dev/null || true
      else
        # Owner dead (SIGKILLed run — its traps never fired): reap now.
        rm -f "$f"
      fi
    done
  }
  sweep_passfiles
  # Create the passfile WITH the owning PID in the name, mode 0600 from
  # creation (umask, no post-hoc chmod window).
  RUN_TOKEN="$(date +%s%N | tail -c 8)$$"
  NMM_HARNESS_PG_PASSFILE="$HARNESS_PASSDIR/.pgpass.$$.${RUN_TOKEN}"
  ( umask 077; : > "$NMM_HARNESS_PG_PASSFILE" )
  jq -r '.password // empty' "$HOME/.openclaw/postgres.json" > "$NMM_HARNESS_PG_PASSFILE"
  export NMM_HARNESS_PG_PASSFILE
  cleanup_passfile() { rm -f "$NMM_HARNESS_PG_PASSFILE"; }
  # Full signal coverage: EXIT covers every exit path (including the
  # set -e abort below); INT/TERM/HUP cover operator interrupts, which
  # would otherwise skip a bare EXIT trap's window.  SIGKILL remains
  # uncatchable by definition — that case is what the PID-liveness sweep
  # above exists for.  rm -f is idempotent, so double cleanup is safe.
  trap cleanup_passfile EXIT INT TERM HUP
fi

CONFIG_COPY="$HOST/vitest.se1509.generated.config.ts"
cp "$PLUGIN_ROOT/harness/vitest.host.config.ts" "$CONFIG_COPY"
cd "$HOST"

# ── MANDATORY memory cap (SE #1509 C12a-beta-2 rule): this is a shared
#    production host; an OOM'd vitest must die ALONE, never take the
#    gateway or Postgres with it.  Hard cgroup cap first (systemd-run
#    --user --scope), fallback to the node heap ceiling + ulimit -v. ──
NMM_HARNESS_MEM_MAX_MB="${NMM_HARNESS_MEM_MAX_MB:-2048}"
if systemd-run --user --scope -- true >/dev/null 2>&1; then
  # NOT exec: exec would replace this shell and the traps would never
  # fire.  The run is wrapped in if/then so set -e cannot abort the script
  # BEFORE the explicit cleanup + exit-status propagation (the old
  # 'cmd; status=$?; cleanup; exit' shape was dead code on failure: set -e
  # killed the script at cmd, leaving cleanup to the EXIT trap alone —
  # functional but misleading, and untested on the signal paths).  The
  # EXIT/INT/TERM/HUP traps remain the backstop; this path is the proof.
  if systemd-run --user --scope \
    -p MemoryMax=${NMM_HARNESS_MEM_MAX_MB}M \
    -p MemorySwapMax=0 \
    -- npx vitest run --config "$CONFIG_COPY" --maxWorkers=1 "$@"
  then
    status=0
  else
    status=$?
  fi
  cleanup_passfile
  exit $status
else
  echo "[se1509-harness] systemd-run --user unavailable — falling back to NODE_OPTIONS heap ceiling + ulimit -v" >&2
  export NODE_OPTIONS="--max-old-space-size=${NMM_HARNESS_MEM_MAX_MB}"
  ulimit -v $(( NMM_HARNESS_MEM_MAX_MB * 1024 )) 2>/dev/null || true
  # NOT exec: exec would replace this shell and the traps would never
  # fire (verified: each exec'd run leaked exactly one .pgpass.* until the
  # next run's pre-run sweep).  Same if/then shape as the systemd branch:
  # set -e-safe, explicit cleanup + status propagation on every path.
  if npx vitest run --config "$CONFIG_COPY" --maxWorkers=1 "$@"; then
    status=0
  else
    status=$?
  fi
  cleanup_passfile
  exit $status
fi