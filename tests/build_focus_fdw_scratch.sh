#!/usr/bin/env bash
# TC-850 REAL-FDW REHEARSAL (SE #1572 BLOCKING pre-deploy item).
#
# Builds two GENUINELY LINKED scratch DBs mirroring the production
# nova_memory <-> shared_memory topology:
#   shared-scratch: base agent_bootstrap_context + ai_models (+ 069)
#   peer-scratch:   postgres_fdw SERVER + USER MAPPING + FOREIGN TABLEs
#                   shared_bootstrap_context / shared_ai_models (pointing
#                   at shared-scratch), local agent_bootstrap_context_local
#                   (real DDL pulled from nova_memory via pg_dump
#                   --schema-only), the agent_bootstrap_context VIEW, the
#                   local ai_models view, then 068.
#
# Then asserts:
#   A1 the foreign table carries priority_rank after the remote change + 068
#      definition refresh
#   A2 the view exposes priority_rank (+ side)
#   A3 the unique indexes exist ONLY on the base tables (peer local +
#      shared base) — none on the foreign table
#   A4 bootstrap_assert_no_rank_conflicts() catches a constructed cross-DB
#      (local-vs-federated) rank collision
#   A5 the hook assembles correctly against peer-scratch (subagent event →
#      AGENTS.md-named files in rank order)
#
# PRE-PROVISIONED DBs (persistent scratch, owned by nova, postgres_fdw
# installed by Graybeard): when the named DBs already exist, this script
# REUSES them — it drops and recreates the OBJECTS inside (tables, views,
# foreign tables, server, functions) and never the databases, and never the
# postgres_fdw extension (dropping/recreating that needs superuser again).
#
# PREREQUISITE (BLOCKER): CREATE EXTENSION postgres_fdw requires superuser.
# If this script exits 2, run the statement it prints as a superuser role
# (route to Graybeard), then re-run:
#     psql -d <peer-scratch-db> -c "CREATE EXTENSION IF NOT EXISTS postgres_fdw;"
# NEVER work around this with ALTER ROLE ... SUPERUSER.
#
# Scratch DBs only: no data is copied (pg_dump --schema-only), no production
# or shared_memory writes. Pre-provisioned DBs are left in place (objects
# torn down); only DBs this script created itself are dropped at the end.
#
# Usage: bash tests/build_focus_fdw_scratch.sh [shared-db] [peer-db]
set -uo pipefail

SHARED_DB="${1:-se1572_fdw_shared_scratch}"
PEER_DB="${2:-se1572_fdw_peer_scratch}"
CLEANUP_MAPPINGS=0
if [[ "${1:-}" == "--cleanup-mappings" || "${2:-}" == "--cleanup-mappings" ]]; then
  CLEANUP_MAPPINGS=1
  shift 2>/dev/null || true
  shift 2>/dev/null || true
fi
REAL_HOME="$HOME"   # saved before A5 overrides HOME for the hook run
SOURCE_PEER_DB="${NOVA_FOCUS_SOURCE_DB:-nova_memory}"
SOURCE_SHARED_DB="${NOVA_FOCUS_SHARED_SOURCE_DB:-shared_memory}"
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$HERE/.."
MIGRATION_068="$REPO/cognition/migrations/068_bootstrap_priority_rank.sql"
MIGRATION_069="$REPO/cognition/migrations/069_bootstrap_priority_rank_shared.sql"

log()  { echo "[fdw-rehearsal] $*"; }
fail() { echo "[fdw-rehearsal] FAIL: $*" >&2; exit 1; }
skip() { echo "[fdw-rehearsal] SKIP: $*" >&2; exit 2; }

if [[ "$CLEANUP_MAPPINGS" == "1" ]]; then
  # --cleanup-mappings: drop the FDW user mappings created by this rehearsal
  # (for when SE #1572 closes). DROP SERVER ... CASCADE in teardown_peer
  # already removes mappings; this is the standalone path.
  for db in "$SHARED_DB" "$PEER_DB"; do
    psql -d "$db" -q -c "DROP USER MAPPING IF EXISTS FOR CURRENT_USER SERVER shared_memory_server" 2>/dev/null \
      && log "user mapping dropped on $db" \
      || log "no user mapping to drop on $db (or server absent)"
  done
  log "cleanup complete"
  exit 0
fi

db_exists() { psql -d postgres -t -A -c "SELECT 1 FROM pg_database WHERE datname='$1'" 2>/dev/null | grep -q 1; }

# Teardown: drop the rehearsal OBJECTS, never the database or extension.
# (Each object is a rehearsal-only name; production/shared_memory objects
# live elsewhere.)
teardown_shared() {
  psql -d "$SHARED_DB" -q <<'SQL' 2>/dev/null
DROP TABLE IF EXISTS public.agent_bootstrap_context CASCADE;
DROP TABLE IF EXISTS public.ai_models CASCADE;
SQL
}
teardown_peer() {
  psql -d "$PEER_DB" -q <<'SQL' 2>/dev/null
DROP VIEW IF EXISTS public.agent_bootstrap_context CASCADE;
DROP VIEW IF EXISTS public.ai_models CASCADE;
DROP TABLE IF EXISTS public.agent_bootstrap_context_local CASCADE;
DROP TABLE IF EXISTS public.agents CASCADE;
DROP TABLE IF EXISTS public.agent_domains CASCADE;
DROP TABLE IF EXISTS public.workflows CASCADE;
DROP TABLE IF EXISTS public.workflow_steps CASCADE;
DROP FOREIGN TABLE IF EXISTS public.shared_bootstrap_context CASCADE;
DROP FOREIGN TABLE IF EXISTS public.shared_ai_models CASCADE;
DROP SERVER IF EXISTS shared_memory_server CASCADE;
DROP FUNCTION IF EXISTS public.get_agent_bootstrap(text) CASCADE;
DROP FUNCTION IF EXISTS public.get_agent_focus_bootstrap(text, text[]) CASCADE;
DROP FUNCTION IF EXISTS public.bootstrap_set_rank(integer, integer) CASCADE;
DROP FUNCTION IF EXISTS public.bootstrap_assert_no_rank_conflicts() CASCADE;
SQL
}

assert_eq() { # assert_eq <label> <actual> <expected>
  if [[ "$2" != "$3" ]]; then fail "$1: expected '$3', got '$2'"; else log "PASS $1"; fi
}

REUSED_SHARED=0
REUSED_PEER=0
if db_exists "$SHARED_DB"; then
  log "reusing pre-provisioned $SHARED_DB (tearing down rehearsal objects)"
  teardown_shared
  REUSED_SHARED=1
else
  createdb "$SHARED_DB"
  log "created $SHARED_DB"
fi
if db_exists "$PEER_DB"; then
  log "reusing pre-provisioned $PEER_DB (tearing down rehearsal objects)"
  teardown_peer
  REUSED_PEER=1
else
  createdb "$PEER_DB"
  log "created $PEER_DB"
fi

# ---------------------------------------------------------------------------
# 0. Extension preflight (BLOCKER lives here).
# ---------------------------------------------------------------------------
if ! psql -d "$PEER_DB" -t -c "SELECT 1 FROM pg_extension WHERE extname='postgres_fdw'" | grep -q 1; then
  if ! psql -d "$PEER_DB" -q -c "CREATE EXTENSION IF NOT EXISTS postgres_fdw;" 2>/dev/null; then
    cat >&2 <<BLOCKER

[BLOCKER] CREATE EXTENSION postgres_fdw needs superuser on the scratch DB.
Run this as a superuser role (e.g. route to Graybeard), then re-run:
    psql -d $PEER_DB -c "CREATE EXTENSION IF NOT EXISTS postgres_fdw;"
NEVER work around this with ALTER ROLE ... SUPERUSER (banned).
Nothing else in the rehearsal can proceed without it — the peer-side
SERVER/USER MAPPING/FOREIGN TABLE DDL all require the extension.

BLOCKER
    # Never leave self-created DBs behind on the blocker path: the
    # pre-provisioned databases may arrive while this is pending, and a
    # half-built DB with the reserved name would collide with provisioning.
    if [[ "$REUSED_SHARED" != "1" ]]; then dropdb --if-exists "$SHARED_DB"; fi
    if [[ "$REUSED_PEER" != "1" ]]; then dropdb --if-exists "$PEER_DB"; fi
    skip "postgres_fdw extension unavailable to this role"
  fi
fi
log "postgres_fdw available on $PEER_DB"

# ---------------------------------------------------------------------------
# 1. Shared-scratch: base tables from the REAL shared_memory DDL (no data).
# ---------------------------------------------------------------------------
pg_dump "$SOURCE_SHARED_DB" --schema-only --no-owner --no-privileges \
  -t public.agent_bootstrap_context \
  | psql -d "$SHARED_DB" -q || fail "shared base DDL load (agent_bootstrap_context)"
# ai_models: SELECT on shared_memory.ai_models is revoked from agents on
# purpose (I)ruid: agents never read shared_memory directly) and the dump
# fails — build the base table from database/schema.sql DDL instead.
# Never read shared_memory for this.
sed -n "/^CREATE TABLE IF NOT EXISTS ai_models (/,/^);/p" "$REPO/database/schema.sql" \
  | psql -d "$SHARED_DB" -q || fail "shared base DDL load (ai_models from schema.sql)"
psql -d "$SHARED_DB" -q -f "$MIGRATION_069" || fail "069 on shared-scratch"
log "shared-scratch built (base + 069)"

# ---------------------------------------------------------------------------
# 2. Peer-scratch: FDW server/mapping/foreign tables mirroring production,
#    local base + view with REAL nova_memory DDL (no data), then 068.
# ---------------------------------------------------------------------------
# The password comes from ~/.pgpass and MUST NEVER be echoed, logged, or
# printed: no set -x anywhere in this script, no printing of FDW_PASSWORD,
# psql errors surface only the server's message (never the statement), and
# the SQL below is fed via stdin so the value never appears in argv.
FDW_HOST="localhost"
FDW_USER="$(whoami)"
FDW_PASSWORD="$(awk -F: -v h="$FDW_HOST" -v u="$FDW_USER" '$1==h && $4==u {print $5; exit}' "$REAL_HOME/.pgpass")"
if [[ -z "$FDW_PASSWORD" ]]; then
  fail "no ~/.pgpass entry for $FDW_HOST/$FDW_USER — cannot create the FDW user mapping"
fi
psql -d "$PEER_DB" -q <<SQL || fail "fdw objects"
CREATE SERVER shared_memory_server
  FOREIGN DATA WRAPPER postgres_fdw
  OPTIONS (host 'localhost', port '5432', dbname '$SHARED_DB');
CREATE USER MAPPING FOR CURRENT_USER
  SERVER shared_memory_server
  OPTIONS (user '$FDW_USER', password '$FDW_PASSWORD');
IMPORT FOREIGN SCHEMA public
  FROM SERVER shared_memory_server
  INTO public;
SQL
unset FDW_PASSWORD
# Rename to the production names if the import brought the base table name in.
psql -d "$PEER_DB" -q -c "ALTER FOREIGN TABLE IF EXISTS public.agent_bootstrap_context RENAME TO shared_bootstrap_context" 2>/dev/null || true
psql -d "$PEER_DB" -q -c "ALTER FOREIGN TABLE IF EXISTS public.ai_models RENAME TO shared_ai_models" 2>/dev/null || true

# Real local base + views from nova_memory (schema only, no data).
pg_dump "$SOURCE_PEER_DB" --schema-only --no-owner --no-privileges \
  -t public.agent_bootstrap_context_local -t public.ai_models \
  | psql -d "$PEER_DB" -q || fail "peer local DDL load"
psql -d "$PEER_DB" -q -f "$MIGRATION_068" || fail "068 on peer-scratch"
log "peer-scratch built (FDW + local + view + 068)"

# ---------------------------------------------------------------------------
# 2b. Minimal rehearsal fixture (SCRATCH ONLY — no production data copied):
#     a few shared rows written through the REAL foreign table, one local
#     AGENT row on the peer base, then the seed proposal so every row —
#     including the 069 placeholder anchors — holds a rank.
# ---------------------------------------------------------------------------
psql -d "$PEER_DB" -q <<'SQL' || fail "rehearsal fixture (shared via FT)"
-- Plain INSERT: teardown has already cleared the base, and ON CONFLICT
-- cannot be inferred through a foreign table (postgres_fdw needs the
-- constraint declared on the FT itself).
INSERT INTO shared_bootstrap_context (id, context_type, file_key, content, description, updated_by)
VALUES
  (900100, 'UNIVERSAL', 'REHEARSAL_UNIVERSAL', 'rehearsal universal content', 'fdw rehearsal', CURRENT_USER),
  (900101, 'GLOBAL', 'REHEARSAL_GLOBAL', 'rehearsal global content', 'fdw rehearsal', CURRENT_USER);
SQL
psql -d "$PEER_DB" -q -c "INSERT INTO agent_bootstrap_context_local (context_type, file_key, content, updated_by, agent_name) VALUES ('AGENT', 'IDENTITY', 'rehearsal agent identity', 'rehearsal', 'probe')" \
  || fail "rehearsal fixture (local AGENT row)"
# get_agent_bootstrap/get_agent_focus_bootstrap resolve the agent id by name;
# a minimal agents table stands in for nova_memory.agents (no data copied).
psql -d "$PEER_DB" -q <<'SQL' || fail "rehearsal fixture (agents + lookup tables)"
CREATE TABLE IF NOT EXISTS agents (
    id integer PRIMARY KEY,
    name character varying NOT NULL
);
INSERT INTO agents (id, name) VALUES (900001, 'probe') ON CONFLICT (id) DO NOTHING;
-- Empty stand-ins for the tables get_agent_bootstrap/get_agent_focus_bootstrap
-- join against (domain/workflow selection and the unknown-domain warning);
-- no production data is copied.
CREATE TABLE IF NOT EXISTS agent_domains (
    id integer PRIMARY KEY, agent_id integer, domain_topic character varying
);
CREATE TABLE IF NOT EXISTS workflows (
    id integer PRIMARY KEY, name text, description text,
    orchestrator_domain text
);
CREATE TABLE IF NOT EXISTS workflow_steps (
    id integer PRIMARY KEY, workflow_id integer, step_order integer,
    domain text, domains text[]
);
SQL
# Rank everything with the seed proposal (proposal-only for production; the
# rehearsal DBs are scratch, so applying it here is exactly its purpose).
psql -d "$PEER_DB" -q -f "$REPO/cognition/focus/bootstrap-context/sql/seed-priority-ranks.sql" -o /dev/null \
  || fail "seed proposal on rehearsal peer"
log "rehearsal fixture seeded"

# ---------------------------------------------------------------------------
# 3. Assertions.
# ---------------------------------------------------------------------------
# A1: the foreign table carries priority_rank (remote column via 069 + 068
# definition refresh).
COL=$(psql -d "$PEER_DB" -t -A -c "SELECT count(*) FROM information_schema.columns WHERE table_name='shared_bootstrap_context' AND column_name='priority_rank'")
assert_eq "A1 foreign table carries priority_rank" "$COL" "1"

# A2: the view exposes priority_rank (+ side).
VCOLS=$(psql -d "$PEER_DB" -t -A -c "SELECT count(*) FROM information_schema.columns WHERE table_name='agent_bootstrap_context' AND column_name IN ('priority_rank','side')")
assert_eq "A2 view exposes priority_rank + side" "$VCOLS" "2"

# A3: unique indexes exist ONLY on base tables.
LOCAL_IDX=$(psql -d "$PEER_DB" -t -A -c "SELECT count(*) FROM pg_indexes WHERE tablename='agent_bootstrap_context_local' AND indexname LIKE '%priority_rank_uidx'")
SHARED_IDX=$(psql -d "$SHARED_DB" -t -A -c "SELECT count(*) FROM pg_indexes WHERE tablename='agent_bootstrap_context' AND indexname LIKE '%priority_rank_uidx'")
FT_IDX=$(psql -d "$PEER_DB" -t -A -c "SELECT count(*) FROM pg_indexes WHERE tablename='shared_bootstrap_context'")
assert_eq "A3a local base unique index" "$LOCAL_IDX" "1"
assert_eq "A3b shared base unique index" "$SHARED_IDX" "1"
assert_eq "A3c NO index on the foreign table" "$FT_IDX" "0"

# A4: bootstrap_assert_no_rank_conflicts() catches a constructed cross-DB
# collision (local row forced onto a federated row's rank).
SHARED_RANK=$(psql -d "$PEER_DB" -t -A -c "SELECT priority_rank FROM shared_bootstrap_context WHERE priority_rank IS NOT NULL ORDER BY priority_rank LIMIT 1")
psql -d "$PEER_DB" -q -c "INSERT INTO agent_bootstrap_context_local (context_type, file_key, content, updated_by, agent_name, priority_rank) VALUES ('AGENT','FDW_COLLISION_PROBE','x','probe','probe',$SHARED_RANK)" \
  || fail "collision probe insert"
if psql -d "$PEER_DB" -q -c "SELECT bootstrap_assert_no_rank_conflicts()" >/dev/null 2>&1; then
  fail "A4 collision NOT caught"
else
  log "PASS A4 collision caught by bootstrap_assert_no_rank_conflicts()"
fi
psql -d "$PEER_DB" -q -c "DELETE FROM agent_bootstrap_context_local WHERE file_key='FDW_COLLISION_PROBE'"
psql -d "$PEER_DB" -q -c "SELECT bootstrap_assert_no_rank_conflicts()" >/dev/null 2>&1 \
  || fail "A4 guard must pass again after cleanup"
log "PASS A4 guard clean after cleanup"

# A5: the hook assembles correctly against peer-scratch (subagent event).
A5_HOME=$(mktemp -d)
mkdir -p "$A5_HOME/.openclaw/lib" "$A5_HOME/hook"
cp "$HOME/.openclaw/lib/pg-env.ts" "$A5_HOME/.openclaw/lib/pg-env.ts" 2>/dev/null || true
cat > "$A5_HOME/.openclaw/postgres.json" <<JSON
{ "host": "localhost", "port": 5432, "database": "$PEER_DB", "user": "$(whoami)" }
JSON
cp "$REPO/cognition/focus/bootstrap-context/hook/handler.ts" "$A5_HOME/hook/handler.ts"
cp "$REPO/cognition/focus/bootstrap-context/hook/bootstrap-pg-config.ts" "$A5_HOME/hook/bootstrap-pg-config.ts"
A5_OUT=$(PGPASSFILE="$REAL_HOME/.pgpass" HOME="$A5_HOME" node --experimental-strip-types -e "
const { default: handler } = await import(process.env.HOME + '/hook/handler.ts');
const event = {
  type: 'agent', action: 'bootstrap',
  sessionKey: 'agent:probe:subagent:11111111-2222-3333-4444-555555555555',
  context: {
    agentId: 'probe', workspaceDir: '/tmp',
    sessionKey: 'agent:probe:subagent:11111111-2222-3333-4444-555555555555',
    bootstrapFiles: [],
    sessionLabel: 'Focus[Quality Assurance]',
  },
};
await handler(event);
const files = event.context.bootstrapFiles;
console.log(JSON.stringify({
  count: files.length,
  allAgentsMd: files.every((f) => f.name === 'AGENTS.md'),
  distinctPaths: new Set(files.map((f) => f.path)).size === files.length,
  ranksAscending: files.every((f, i) => i === 0 || (f.priorityRank ?? Infinity) >= (files[i-1].priorityRank ?? -Infinity)),
  noHeartbeat: !files.some((f) => f.path === 'db:AGENT/HEARTBEAT.md'),
}));
" 2>"$A5_HOME/err.log") || { tail -8 "$A5_HOME/err.log" >&2; fail "A5 hook run"; }
log "A5 hook summary: $A5_OUT"
[[ "$A5_OUT" == *'"allAgentsMd":true'* && "$A5_OUT" == *'"distinctPaths":true'* \
   && "$A5_OUT" == *'"ranksAscending":true'* && "$A5_OUT" == *'"noHeartbeat":true'* ]] \
  && log "PASS A5 hook assembles against peer-scratch (AGENTS.md names, distinct paths, ascending ranks, no HEARTBEAT)" \
  || fail "A5 unexpected hook output: $A5_OUT"
rm -rf "$A5_HOME"

echo ""
log "REHEARSAL COMPLETE: $SHARED_DB <-> $PEER_DB"
if [[ "$REUSED_SHARED" != "1" ]]; then
  log "created $SHARED_DB this run — drop with: dropdb $SHARED_DB"
fi
if [[ "$REUSED_PEER" != "1" ]]; then
  log "created $PEER_DB this run — drop with: dropdb $PEER_DB"
fi
log "pre-provisioned DBs keep running: objects are torn down on re-run"