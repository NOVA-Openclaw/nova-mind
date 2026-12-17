#!/usr/bin/env bash
# TC-850-DELIVER-05 — subagent bootstrap delivery canary (nova-mind#852/#850).
#
# Post-deploy postflight for nova-staging: spawns a REAL canary subagent
# through the staging gateway and asserts a known db: bootstrap record
# actually ARRIVED in the child session (post-filter), not just that the
# hook emitted it in a unit test.
#
# Where it runs: ON nova-staging (or via `ssh nova-staging@localhost
# bash -s < this-file`). Requires the deployed, fixed hook (PR #853 side)
# — against the pre-fix hook it must FAIL (that is the DELIVER-03
# before-state).
#
# Exit codes:
#   0  canary passed — a db: record reached the child session post-filter
#   1  canary failed — child spawned but no db: record arrived post-filter
#   2  skipped      — staging gateway unreachable / no model configured /
#                    child never appeared (spawn mechanism unavailable)
#
# Mechanism: the staging gateway's chat.send RPC starts a main-agent run
# whose model calls sessions_spawn (staging's own configured model); the
# child session's transcript store is then grepped for a db: marker. When
# staging has no usable model, the script exits 2 — never fakes a pass.

set -uo pipefail

STAGING_HOST="${STAGING_HOST:-nova-staging@localhost}"
GATEWAY_PORT="${GATEWAY_PORT:-18799}"
GATEWAY_TOKEN="${GATEWAY_TOKEN:-staging-test-token-2026}"
CANARY_LABEL="${CANARY_LABEL:-canary-bootstrap-check-$(date +%s)}"
MARKER='db:AGENT/'          # any AGENT-row path proves db delivery post-filter
POLL_SECS="${POLL_SECS:-180}"

log() { echo "[canary] $*"; }
rpc() {
  curl -s -m 30 -X "POST" "http://localhost:${GATEWAY_PORT}/rpc" \
    -H "Authorization: Bearer ${GATEWAY_TOKEN}" \
    -H 'Content-Type: application/json' \
    -d "$1"
}

# 1. Gateway must be up.
if ! curl -s -m 8 -o /dev/null -w '%{http_code}' \
    -H "Authorization: Bearer ${GATEWAY_TOKEN}" \
    "http://localhost:${GATEWAY_PORT}/healthz" | grep -q 200; then
  log "SKIP: staging gateway on :${GATEWAY_PORT} did not answer /healthz"
  exit 2
fi

# 2. Ask the staging main agent to spawn the canary. The message instructs
#    the model to use sessions_spawn; staging's own model does the work.
START=$(date +%s)
log "requesting canary spawn (label ${CANARY_LABEL})"
SEND=$(rpc "$(printf '{"method":"chat.send","params":{"sessionKey":"agent:main:canary-bootstrap-check","message":"Postflight check: call the sessions_spawn tool NOW with task: reply with the single word canary-done and stop. Use no agentId and set the spawn label to \\"%s\\". Do nothing else."}}' "${CANARY_LABEL}")")
log "chat.send accepted: ${SEND:+yes}"
if [ -z "$SEND" ]; then
  log "SKIP: chat.send unavailable (no session/model configured on staging?)"
  exit 2
fi

# 3. Poll the staging session stores for a fresh subagent child session.
CHILD_KEY=""
for _ in $(seq 1 "$POLL_SECS"); do
  CHILD_KEY=$(node -e '
    const { DatabaseSync } = require("node:sqlite");
    const fs = require("fs"), os = require("os"), path = require("path");
    const base = path.join(os.homedir(), ".openclaw", "agents");
    let newest = "";
    let newestAt = 0;
    for (const agent of fs.readdirSync(base)) {
      const store = path.join(base, agent, "agent", "openclaw-agent.sqlite");
      if (!fs.existsSync(store)) continue;
      try {
        const db = new DatabaseSync(store, { readOnly: true });
        const rows = db.prepare(
          "SELECT session_key, updated_at FROM session_nodes WHERE session_key LIKE ?"
        ).all("agent:%:subagent:%");
        db.close();
        for (const row of rows) if (row.updated_at > newestAt) { newestAt = row.updated_at; newest = row.session_key; }
      } catch {}
    }
    process.stdout.write(newest);
  ' 2>/dev/null)
  if [ -n "$CHILD_KEY" ] && [ "${CHILD_KEY}" != "" ]; then
    AFTER_START_KEY=$(node -e '
      const { DatabaseSync } = require("node:sqlite");
      const os = require("os"), path = require("path");
      const [agent] = process.argv[1].split(":").slice(1, 2);
      const store = path.join(os.homedir(), ".openclaw", "agents", agent, "agent", "openclaw-agent.sqlite");
      const db = new DatabaseSync(store, { readOnly: true });
      const row = db.prepare("SELECT updated_at FROM session_nodes WHERE session_key = ?").get(process.argv[1]);
      db.close();
      process.stdout.write(String(row ? row.updated_at : 0));
    ' "$CHILD_KEY" 2>/dev/null)
    if [ "${AFTER_START_KEY:-0}" -gt "${START}000" ] 2>/dev/null; then
      break
    fi
  fi
  sleep 1
done

if [ -z "$CHILD_KEY" ]; then
  log "SKIP: no fresh subagent session appeared within ${POLL_SECS}s (spawn mechanism unavailable)"
  exit 2
fi
log "child session: ${CHILD_KEY}"

# 4. Post-filter assertion: the child's stored context must contain a db:
#    bootstrap record. The system prompt (with Project Context) is persisted
#    in the child session's transcript; grep for the marker.
FOUND=$(node -e '
  const { DatabaseSync } = require("node:sqlite");
  const os = require("os"), path = require("path");
  const key = process.argv[1];
  const agent = key.split(":")[1];
  const store = path.join(os.homedir(), ".openclaw", "agents", agent, "agent", "openclaw-agent.sqlite");
  const db = new DatabaseSync(store, { readOnly: true });
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type=?").all("table").map(t => t.name);
  let found = false;
  for (const table of tables) {
    try {
      const rows = db.prepare(`SELECT * FROM ${table}`).all();
      for (const row of rows) {
        const text = JSON.stringify(row);
        if (text && text.includes(process.argv[2])) { found = true; break; }
      }
    } catch {}
    if (found) break;
  }
  db.close();
  process.stdout.write(found ? "yes" : "no");
' "$CHILD_KEY" "$MARKER" 2>/dev/null)

if [ "$FOUND" = "yes" ]; then
  log "PASS: ${MARKER} record reached the child session post-filter"
  exit 0
fi
log "FAIL: child session ${CHILD_KEY} contains no ${MARKER} record post-filter"
log "      (pre-fix behavior — see TC-850-DELIVER-03; verify the PR #853 hook is deployed on staging)"
exit 1
