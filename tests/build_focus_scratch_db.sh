#!/usr/bin/env bash
# Builds the ephemeral scratch DB for tests/test_focus_bootstrap.py (SE #1572).
#
# Read-only against the source database (nova_memory): pg_dump sections and
# \copy SELECTs only. All writes happen in the scratch DB, which this script
# (re)creates. Shared-bootstrap rows are materialized from the FDW foreign
# table into a plain table because the scratch DB has no shared_memory_server.
#
# Usage: bash tests/build_focus_scratch_db.sh [scratch-db-name]
set -euo pipefail

SRC_DB="${NOVA_FOCUS_SOURCE_DB:-nova_memory}"
SCRATCH_DB="${1:-nova_memory_test_focus_se1572}"
HERE="$(cd "$(dirname "$0")" && pwd)"
MIGRATION="$HERE/../cognition/migrations/067_focus_bootstrap.sql"
ORIG_FN="$(mktemp /tmp/se1572_orig_fn.XXXXXX.sql)"

cleanup() { rm -f "$ORIG_FN"; }
trap cleanup EXIT

# The original function must exist in the scratch too (comparison baseline).
sed -n '/^CREATE OR REPLACE FUNCTION get_agent_bootstrap($/,/^COMMENT ON FUNCTION get_agent_bootstrap(text)/p' \
  "$HERE/../database/schema.sql" > "$ORIG_FN"
grep -q "CREATE OR REPLACE FUNCTION get_agent_bootstrap(" "$ORIG_FN" \
  || { echo "could not extract get_agent_bootstrap from schema.sql" >&2; exit 1; }

dropdb --if-exists "$SCRATCH_DB"
createdb "$SCRATCH_DB"

# Regular tables (no FKs/triggers: pre-data + data sections only).
pg_dump "$SRC_DB" --no-owner --no-privileges --section=pre-data --section=data \
  -t public.agents -t public.agent_domains -t public.workflows -t public.workflow_steps \
  -t public.agent_bootstrap_context_local \
  | psql -d "$SCRATCH_DB" -q

# shared_bootstrap_context is an FDW foreign table in the source; materialize it.
psql -d "$SCRATCH_DB" -q <<'SQL'
CREATE TABLE shared_bootstrap_context (
  id integer PRIMARY KEY, context_type text, file_key text, content text,
  description text, updated_at timestamptz, updated_by text, agent_name text, domain_names text[]
);
SQL
psql -d "$SRC_DB" -q -c "\copy (SELECT id, context_type, file_key, content, description, updated_at, updated_by, agent_name, domain_names FROM shared_bootstrap_context) TO '/tmp/se1572_shared.tsv' WITH (FORMAT csv)"
psql -d "$SCRATCH_DB" -q -c "\copy shared_bootstrap_context FROM '/tmp/se1572_shared.tsv' WITH (FORMAT csv)"
rm -f /tmp/se1572_shared.tsv

# Recreate the union view exactly as it is defined live.
VIEWDEF="$(psql -d "$SRC_DB" -t -A -c "SELECT pg_get_viewdef('agent_bootstrap_context')")"
psql -d "$SCRATCH_DB" -q -c "CREATE VIEW agent_bootstrap_context AS $VIEWDEF"

# Baseline original function, then the additive focus migration.
psql -d "$SCRATCH_DB" -q -f "$ORIG_FN"
psql -d "$SCRATCH_DB" -q -f "$MIGRATION"

psql -d "$SCRATCH_DB" -t -c "SELECT 'fixture ready: ' || count(*) || ' bootstrap rows' FROM agent_bootstrap_context"
echo "Scratch DB: $SCRATCH_DB (drop with: dropdb $SCRATCH_DB)"
