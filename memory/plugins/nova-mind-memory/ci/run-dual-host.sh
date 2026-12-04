#!/usr/bin/env bash
# SE #1509 C13a — CI dual-run script (TC-430-091, nova-mind#430).
#
# Runs the FULL local battery against BOTH pinned host legs and writes a
# dated results summary.  A leg passes ONLY if both hosts pass
# INDEPENDENTLY — one host passing never excuses the other (TC-430-091).
#
# Usage:
#   ci/run-dual-host.sh <host-11.10-worktree> <host-12.2-worktree>
#
# Environment:
#   NMM_CI_RESULTS_DIR   where dated summaries + logs are written
#                        (default: ~/.openclaw/workspace/se-runs/1509/ci-summaries —
#                        configurable so CI can point it anywhere)
#   NMM_CI_MEM_MAX_MB    the cgroup MemoryMax for every stage (default 2048,
#                        the SE #1509 isolation cap)
#
# Stages (each teed to its own log, each independently zero-or-nonzero):
#   1. tsc            — npx tsc --noEmit (type sanity for the whole plugin)
#   2. unit           — the normal suite (vitest-tests/**, --maxWorkers=1;
#                       live suites create throwaway nova_mind_430_* DBs)
#   3. harness-1110   — ./harness/run-host-harness.sh <host-11.10> vitest-tests-c12a
#   4. harness-122    — ./harness/run-host-harness.sh <host-12.2>  vitest-tests-c12a
#
# EVERY stage runs under the 2G cap (hard cgroup MemoryMax via
# systemd-run --user --scope where available; NODE_OPTIONS heap ceiling +
# ulimit -v fallback — the same pattern harness/run-host-harness.sh uses).
#
# GitHub workflow leg: DELIBERATELY ABSENT.  Read-only runner census
# (2026-12-04): `gh api /repos/NOVA-Openclaw/nova-mind/actions/runners` →
# {"total_count":0,"runners":[]} — NO self-hosted runner exists that can
# see the host worktrees (org runner-group endpoints 404 under the
# available token; Actions themselves are enabled on the repo).  Per the
# C13 ruling, no runner is provisioned; this script IS the dual-run leg
# and can be wired to a runner later without changes.
#
# Safety: throwaway DBs only, no production gateway, the harness's
# passfile sweep runs before every harness stage, no channels, no ports.
set -euo pipefail

HOST_1110="${1:?usage: ci/run-dual-host.sh <host-11.10-worktree> <host-12.2-worktree>}"
HOST_122="${2:?usage: ci/run-dual-host.sh <host-11.10-worktree> <host-12.2-worktree>}"
PLUGIN_ROOT="$(cd "$(dirname "$0")/.." && pwd)"

RESULTS_DIR="${NMM_CI_RESULTS_DIR:-$HOME/.openclaw/workspace/se-runs/1509/ci-summaries}"
MEM_MAX_MB="${NMM_CI_MEM_MAX_MB:-2048}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
RUN_DIR="$RESULTS_DIR/$STAMP"
mkdir -p "$RUN_DIR"

# ── The 2G cap, applied to every stage ─────────────────────────────────
# systemd-run --user --scope gives a hard cgroup MemoryMax=cap +
# MemorySwapMax=0; where unavailable, the node heap ceiling + ulimit -v
# fallback bounds the same budget per process.
if systemd-run --user --scope -- true >/dev/null 2>&1; then
  CAP_PREFIX=(systemd-run --user --scope -p "MemoryMax=${MEM_MAX_MB}M" -p MemorySwapMax=0 --)
else
  CAP_PREFIX=(env NODE_OPTIONS="--max-old-space-size=${MEM_MAX_MB}")
  ulimit -v $(( MEM_MAX_MB * 1024 )) 2>/dev/null || true
fi

# stage <name> <command...> — tees to $RUN_DIR/<name>.log, records status.
declare -a STAGE_NAMES=()
declare -a STAGE_STATUSES=()
stage() {
  local name="$1"; shift
  local log="$RUN_DIR/$name.log"
  echo "[c13-ci] stage=$name start=$(date -u +%H:%M:%S)" | tee -a "$log"
  if "${CAP_PREFIX[@]}" "$@" > >(tee -a "$log") 2> >(tee -a "$log" >&2); then
    STAGE_STATUSES+=("PASS")
    echo "[c13-ci] stage=$name PASS" | tee -a "$log"
  else
    local rc=$?
    STAGE_STATUSES+=("FAIL")
    echo "[c13-ci] stage=$name FAIL (exit $rc)" | tee -a "$log"
  fi
  STAGE_NAMES+=("$name")
}

stage tsc    npx --no-install tsc --noEmit
stage unit   npx --no-install vitest run vitest-tests --maxWorkers=1
stage harness-1110 "$PLUGIN_ROOT/harness/run-host-harness.sh" "$HOST_1110" vitest-tests-c12a
stage harness-122  "$PLUGIN_ROOT/harness/run-host-harness.sh" "$HOST_122" vitest-tests-c12a

# ── The dated summary ──────────────────────────────────────────────────
SUMMARY="$RUN_DIR/summary.txt"
{
  echo "# C13a dual-run summary — $STAMP"
  echo "host-11.10: $HOST_1110"
  echo "host-12.2 : $HOST_122"
  echo "cap       : ${MEM_MAX_MB}M (MemoryMax/MemorySwapMax=0)"
  echo
  overall=PASS
  for i in "${!STAGE_NAMES[@]}"; do
    name="${STAGE_NAMES[$i]}"
    status="${STAGE_STATUSES[$i]}"
    [ "$status" = "PASS" ] || overall=FAIL
    echo "stage=$name status=$status log=$RUN_DIR/$name.log"
    # Extract the vitest test-count line when present.
    grep -hE "^ *Tests +[0-9]" "$RUN_DIR/$name.log" 2>/dev/null | tail -1 || true
  done
  echo
  if [ "$overall" = "PASS" ]; then
    echo "RESULT: PASS — both host legs passed independently, unit+tsc green."
  else
    echo "RESULT: FAIL — a leg failed; one host passing never excuses the other (TC-430-091)."
  fi
} > "$SUMMARY"
cat "$SUMMARY"
cp -f "$SUMMARY" "$RESULTS_DIR/summary-latest.txt"

for s in "${STAGE_STATUSES[@]}"; do
  [ "$s" = "PASS" ] || exit 1
done
exit 0
