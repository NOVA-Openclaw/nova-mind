#!/usr/bin/env bash
# SE #1509 C13b — one-command latency-gate runner (TC-430-119..123).
#
# Builds the production-scale SYNTHETIC corpus (production row counts read
# read-only; synthetic content only), runs all five latency gates, and
# records the RAW numbers (stdout + a dated measurement in the rolling
# baseline store) regardless of pass/fail — regressions stay visible over
# time (TC-430-123).
#
# Usage:  ci/run-latency-gates.sh
# Env:    NMM_LATENCY_BASELINE_DIR  rolling baseline store
#                                   (default se-runs/1509/latency-baselines)
#         NMM_CI_MEM_MAX_MB         cgroup cap (default 2048)
#         NMM_CI_RESULTS_DIR        log destination (default se-runs/1509/ci-summaries)
#
# Exit status: 0 only if EVERY gate passes.  The suite prints each gate's
# raw p95s before the verdicts.  Embedding round trips go to the local
# Ollama (read-only) and are measured SEPARATELY from DB time.
#
# CURRENT STATE (2026-12-05, updated by the QA step-6 loop-back, D6):
# ALL FIVE GATES PASS (since the C14 KNN-split + migration 096 landed at
# c274cf9, independently remeasured by QA and by the C14 full re-run).
# Measured at production scale (119,845-row synthetic corpus):
#   TC-119 memory_search p50=131ms p95=178ms (<= 750ms) | embed p95=53ms
#   TC-120 memory_get p95=1ms (<= 150ms) | TC-121 lane-1 118ms (<= 15,000ms)
#   TC-122 concurrent p95s 192/231/191ms (<= 2x 178ms)
#   TC-123 regression gate: spares <25% injections, fires >25%.
# The historical pre-C14 failure (p95 1,330ms solo; ORDER BY id candidate
# selection; no index use) is preserved in tests/TEST-CASES-ISSUE-430.md's
# C13b findings + C14 resolution sections.
set -euo pipefail

PLUGIN_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
RESULTS_DIR="${NMM_CI_RESULTS_DIR:-$HOME/.openclaw/workspace/se-runs/1509/ci-summaries}"
MEM_MAX_MB="${NMM_CI_MEM_MAX_MB:-2048}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
LOG="$RESULTS_DIR/latency-$STAMP.log"
mkdir -p "$RESULTS_DIR"

cd "$PLUGIN_ROOT"
if systemd-run --user --scope -- true >/dev/null 2>&1; then
  # NOT exec: the tee process substitutions belong to this shell; running
  # vitest as a child and propagating its exit keeps the log complete.
  systemd-run --user --scope \
    -p MemoryMax=${MEM_MAX_MB}M -p MemorySwapMax=0 \
    -- npx vitest run \
      --config "$PLUGIN_ROOT/vitest.latency.config.ts" --maxWorkers=1 \
      > >(tee -a "$LOG") 2> >(tee -a "$LOG" >&2)
  exit $?
else
  echo "[c13-latency] systemd-run unavailable — NODE_OPTIONS heap ceiling + ulimit -v" | tee -a "$LOG"
  NODE_OPTIONS="--max-old-space-size=${MEM_MAX_MB}" \
  sh -c "ulimit -v $(( MEM_MAX_MB * 1024 )); npx vitest run --config '$PLUGIN_ROOT/vitest.latency.config.ts' --maxWorkers=1" \
    > >(tee -a "$LOG") 2> >(tee -a "$LOG" >&2)
  exit $?
fi
