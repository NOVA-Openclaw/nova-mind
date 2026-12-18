#!/usr/bin/env bats
# Tests for nova-mind#838 (SE #1657 Step 5): installer plan gate.
#
#   Defect 1 — SECURITY DEFINER is ownership-gated (allowed for DB_USER-
#              owned functions; fails closed when ownership is unknowable)
#   Defect 2 — CREATE OR REPLACE on missing objects + trigger parent
#              ownership across relkind (r,p,v,m,f)
#   Defect 3 — schema.sql VIEWs shadowed by peer FOREIGN TABLEs are
#              detected and excluded; normal views stay managed
#
# Live tests run as the NON-superuser `nova` role against isolated scratch
# databases (created/dropped with createdb/dropdb -U nova; nova has
# rolcreatedb=t).  Superuser-only shapes (postgres_fdw foreign tables,
# postgres-owned objects) are gated behind _pg_superuser_available and run
# at the staging gate; their deterministic counterparts run unskipped in
# tests/test_issue_838_plan_gate.py (stub/monkeypatch) and in the live
# nova-owned cases below.  NO test ever touches a production database
# (nova_memory, *_memory, agent_chat): every pgschema call passes
# --plan-db on the scratch database only.

BATS_TEST_DIRNAME="$(cd "$(dirname "$BATS_TEST_FILENAME")" && pwd)"
REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
GATE="$REPO_ROOT/database/plan_check_superuser.py"
DETECT="$REPO_ROOT/database/detect_peer_shadowed.py"
INJECT="$REPO_ROOT/database/inject_peer_shadowed_ignores.py"
STRIPPER="$REPO_ROOT/database/strip_destructive.py"
REORDERER="$REPO_ROOT/database/plan_reorder.py"
VENV_PYTHON="${PLAN_REORDER_VENV_PYTHON:-${HOME}/.local/share/${USER}/venv/bin/python}"
SCRATCH_DB=""

setup() {
    SCRATCH_DB="nova_mind_838_bats_${BATS_TEST_NUMBER}_$$_${RANDOM}"
}

teardown() {
    # Unconditional cleanup: a failed test must never leak a scratch DB.
    if [ -n "$SCRATCH_DB" ]; then
        dropdb -U nova "$SCRATCH_DB" >/dev/null 2>&1 || true
    fi
}

_pg_available() {
    command -v psql >/dev/null 2>&1 && command -v createdb >/dev/null 2>&1 && \
        psql -U nova -d postgres -tAc "SELECT 1" >/dev/null 2>&1
}

_pgschema_available() {
    command -v pgschema >/dev/null 2>&1
}

# True only when a real PostgreSQL superuser is reachable (the staging gate
# or a development host).  postgres_fdw / postgres-owned fixtures require
# it; on the production host nova is a non-superuser and these tests skip
# in favor of the unskipped pytest/stub counterparts.
_pg_superuser_available() {
    psql -U postgres -d postgres -tAc "SELECT 1" >/dev/null 2>&1
}

_write_min_plan() {
    # $1 = output path; stdin = steps JSON (an array, or a single step
    # object which is wrapped into a one-element array below).
    local steps
    steps="$(cat)"
    # WHY the wrap: pgschema plan documents require groups[].steps to be
    # an ARRAY, and plan_check_superuser exits 2 ("Failed to read plan")
    # on a steps object.  Several call sites below pass a single bare step
    # object (TC-838-006a/008b/001-live/023-live), so normalize here once
    # instead of forcing brackets at every call site.  Content starting
    # with '[' is used as-is; anything else is wrapped verbatim.
    case "$steps" in
        '['*) ;;
        *) steps="[$steps]" ;;
    esac
    cat >"$1" <<JSON
{
  "version": "1.0.0",
  "pgschema_version": "stub",
  "source_fingerprint": {"hash": "x"},
  "groups": [{"steps": $steps}]
}
JSON
}

# ─── Defect 1: offline gate CLI cases (no database needed) ──────────────────

@test "TC-838-006a: SECURITY DEFINER step halts when no catalog resolver is supplied" {
    local plan_file
    plan_file="$(mktemp)"
    _write_min_plan "$plan_file" <<'JSON'
{
  "sql": "CREATE OR REPLACE FUNCTION secdef_fn() RETURNS int LANGUAGE sql SECURITY DEFINER AS $$ SELECT 1 $$;",
  "type": "function",
  "operation": "create",
  "path": "public.secdef_fn"
}
JSON
    run python3 "$GATE" --plan "$plan_file"
    [ "$status" -eq 1 ]
    [[ "$output" == *"SECURITY DEFINER function"* ]]
    [[ "$output" == *"secdef_fn"* ]]
    rm -f "$plan_file"
}

@test "TC-838-008b: RETURNS event_trigger flags even when owned by DB_USER" {
    local plan_file catalog
    plan_file="$(mktemp)"
    catalog="$(mktemp)"
    _write_min_plan "$plan_file" <<'JSON'
{
  "sql": "CREATE OR REPLACE FUNCTION audit_soul_protect_ddl() RETURNS event_trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER AS $$ BEGIN END; $$;",
  "type": "function",
  "operation": "create",
  "path": "public.audit_soul_protect_ddl"
}
JSON
    printf '%s\n' '[{"name":"audit_soul_protect_ddl","schema":"public","kind":"function","owner":"testuser"}]' >"$catalog"
    run python3 "$GATE" --plan "$plan_file" --catalog-stub "$catalog" --db-user testuser
    [ "$status" -eq 1 ]
    [[ "$output" == *"event_trigger"* ]]
    rm -f "$plan_file" "$catalog"
}

@test "TC-838-012: superuser clauses placed after the AS \$\$ body still flag" {
    local plan_file
    plan_file="$(mktemp)"
    _write_min_plan "$plan_file" <<'JSON'
[
{
  "sql": "CREATE OR REPLACE FUNCTION evil_c() RETURNS int AS $$ SELECT 1; $$ LANGUAGE c;",
  "type": "function",
  "operation": "create",
  "path": "public.evil_c"
},
{
  "sql": "CREATE OR REPLACE FUNCTION post_secdef() RETURNS int AS $$ SELECT 1; $$ LANGUAGE sql SECURITY DEFINER;",
  "type": "function",
  "operation": "create",
  "path": "public.post_secdef"
}
]
JSON
    run python3 "$GATE" --plan "$plan_file"
    [ "$status" -eq 1 ]
    [[ "$output" == *"untrusted LANGUAGE c"* ]]
    [[ "$output" == *"post_secdef"* ]]
    [[ "$output" == *"SECURITY DEFINER"* ]]
    rm -f "$plan_file"
}

@test "TC-838-060: malformed plan JSON exits 2 without a traceback" {
    local plan_file
    plan_file="$(mktemp)"
    printf '%s\n' '{"groups": [' >"$plan_file"
    run python3 "$GATE" --plan "$plan_file"
    [ "$status" -eq 2 ]
    [[ "$output" == *"Failed to read plan"* ]]
    [[ "$output" != *"Traceback"* ]]
    run python3 "$GATE" --plan /nonexistent/plan.json
    [ "$status" -eq 2 ]
    [[ "$output" == *"Failed to read plan"* ]]
    rm -f "$plan_file"
}

# ─── Defect 1/2: live non-superuser catalog gating ──────────────────────────

@test "TC-838-001-live: DB_USER-owned SECURITY DEFINER roll_d100 passes the live gate" {
    if ! _pg_available; then skip "live PostgreSQL unavailable"; fi
    createdb -U nova "$SCRATCH_DB" >/dev/null
    # Seed the victoria-incident shape with nova in the DB_USER role: a
    # SECURITY DEFINER function owned by the agent.
    psql -U nova -d "$SCRATCH_DB" -v ON_ERROR_STOP=1 >/dev/null <<'SQL'
CREATE TABLE motivation_d100 (roll integer PRIMARY KEY, task_name varchar, enabled boolean DEFAULT true, weight numeric DEFAULT 1);
CREATE OR REPLACE FUNCTION roll_d100()
RETURNS TABLE(roll integer, task_name varchar)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp
AS $$ BEGIN RETURN QUERY SELECT 1, 'x'; END; $$;
SQL
    local plan_file
    plan_file="$(mktemp)"
    _write_min_plan "$plan_file" <<'JSON'
{
  "sql": "CREATE OR REPLACE FUNCTION roll_d100() RETURNS TABLE(roll integer, task_name varchar) LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp AS $$ BEGIN RETURN QUERY SELECT 2, 'y'; END; $$;",
  "type": "function",
  "operation": "create",
  "path": "public.roll_d100"
}
JSON
    run python3 "$GATE" --plan "$plan_file" --dbname "$SCRATCH_DB" --db-user nova
    [ "$status" -eq 0 ]
    [ -z "$output" ]
    rm -f "$plan_file"
}

@test "TC-838-026-live: pg_trigger lookup is table-scoped on a live catalog" {
    if ! _pg_available; then skip "live PostgreSQL unavailable"; fi
    createdb -U nova "$SCRATCH_DB" >/dev/null
    psql -U nova -d "$SCRATCH_DB" -v ON_ERROR_STOP=1 >/dev/null <<'SQL'
CREATE TABLE tbl_a (id int);
CREATE TABLE tbl_b (id int);
CREATE FUNCTION trig_fn() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END; $$;
CREATE TRIGGER zz_touch BEFORE INSERT ON tbl_a FOR EACH ROW EXECUTE FUNCTION trig_fn();
SQL
    # Derivation: the trigger exists ONLY on tbl_a; the table-scoped lookup
    # for tbl_b must return an EMPTY list (the pre-#838 unscoped query
    # returned ['nova'] — cross-table ownership bleed), and tbl_a must
    # return ['nova'].  Uses only objects a non-superuser can create; the
    # postgres-owned variant runs via the pytest stub cases.
    run "$VENV_PYTHON" - "$SCRATCH_DB" <<'PY'
import sys
sys.path.insert(0, "database")
from plan_check_superuser import _CatalogResolver
dbname = sys.argv[1]
res = _CatalogResolver("/var/run/postgresql", "5432", dbname, "nova")
a = res.owners("public", "zz_touch", "trigger", (), table="tbl_a")
b = res.owners("public", "zz_touch", "trigger", (), table="tbl_b")
assert a == ["nova"], f"tbl_a lookup returned {a!r}"
assert b == [], f"tbl_b lookup returned {b!r} (table-scoping regression)"
PY
    [ "$status" -eq 0 ]
}

@test "TC-838-024-live: same-plan CREATE TABLE + CREATE TRIGGER passes the live gate" {
    if ! _pg_available; then skip "live PostgreSQL unavailable"; fi
    createdb -U nova "$SCRATCH_DB" >/dev/null
    local plan_file
    plan_file="$(mktemp)"
    _write_min_plan "$plan_file" <<'JSON'
[
{
  "sql": "CREATE TABLE public.new_tbl (id int);",
  "type": "table",
  "operation": "create",
  "path": "public.new_tbl"
},
{
  "sql": "CREATE OR REPLACE TRIGGER tr BEFORE INSERT ON public.new_tbl FOR EACH ROW EXECUTE FUNCTION pg_catalog.suppress_redundant_updates_parameter();",
  "type": "table.trigger",
  "operation": "create",
  "path": "public.new_tbl.tr"
}
]
JSON
    run python3 "$GATE" --plan "$plan_file" --dbname "$SCRATCH_DB" --db-user nova
    [ "$status" -eq 0 ]
    [ -z "$output" ]
    rm -f "$plan_file"
}

@test "TC-838-023-live: trigger on a ghost parent fails closed on the live gate" {
    if ! _pg_available; then skip "live PostgreSQL unavailable"; fi
    createdb -U nova "$SCRATCH_DB" >/dev/null
    local plan_file
    plan_file="$(mktemp)"
    _write_min_plan "$plan_file" <<'JSON'
{
  "sql": "CREATE OR REPLACE TRIGGER tr BEFORE INSERT ON public.ghost_tbl FOR EACH ROW EXECUTE FUNCTION pg_catalog.suppress_redundant_updates_parameter();",
  "type": "table.trigger",
  "operation": "create",
  "path": "public.ghost_tbl.tr"
}
JSON
    run python3 "$GATE" --plan "$plan_file" --dbname "$SCRATCH_DB" --db-user nova
    [ "$status" -eq 1 ]
    [[ "$output" == *"target object does not exist"* ]]
    rm -f "$plan_file"
}

# ─── Defect 3: live peer-shadow detection ───────────────────────────────────

@test "TC-838-042a-live: normal views are never peer-shadowed (critical regression)" {
    if ! _pg_available; then skip "live PostgreSQL unavailable"; fi
    createdb -U nova "$SCRATCH_DB" >/dev/null
    psql -U nova -d "$SCRATCH_DB" -v ON_ERROR_STOP=1 >/dev/null <<'SQL'
CREATE TABLE ai_models (id int, model_id varchar, default_params jsonb, capabilities jsonb, capabilities_gateway_version varchar);
CREATE VIEW ai_model_param_issues AS SELECT model_id FROM ai_models;
CREATE VIEW v_agents AS SELECT 1 AS id;
CREATE VIEW delegation_knowledge AS SELECT 1 AS id;
SQL
    # WHY stdout-only capture: detect_peer_shadowed.py prints its human
    # summary ("No peer-shadowed relations detected...") to STDERR and the
    # JSON rows to STDOUT; bats `run` merges both streams into $output, so
    # assert on a stdout-only capture instead (same split TC-838-052 relies
    # on for its names/relkinds extraction).
    local detect_out detect_rc=0
    detect_out=$(python3 "$DETECT" --schema-file "$REPO_ROOT/database/schema.sql" \
        --dsn "host=/var/run/postgresql dbname=$SCRATCH_DB user=nova" 2>/dev/null) || detect_rc=$?
    [ "$detect_rc" -eq 0 ]
    # Zero shadowed rows on stdout: every schema.sql view is a normal view
    # here (critical negative regression — normal views stay managed).
    [ -z "$detect_out" ]
}

@test "TC-838-041-table-live: schema.sql TABLE shadowed by a VIEW is detected with declared=TABLE" {
    if ! _pg_available; then skip "live PostgreSQL unavailable"; fi
    createdb -U nova "$SCRATCH_DB" >/dev/null
    psql -U nova -d "$SCRATCH_DB" -v ON_ERROR_STOP=1 >/dev/null <<'SQL'
CREATE TABLE ai_models_local (id int, model_id varchar, default_params jsonb, capabilities jsonb, capabilities_gateway_version varchar);
CREATE VIEW ai_models AS SELECT id, model_id, default_params, capabilities, capabilities_gateway_version FROM ai_models_local;
SQL
    # WHY stdout-only capture: see TC-838-042a — the "Detected 1 ..."
    # summary goes to stderr and must not be counted as a JSON row.
    local detect_out detect_rc=0
    detect_out=$(python3 "$DETECT" --schema-file "$REPO_ROOT/database/schema.sql" \
        --dsn "host=/var/run/postgresql dbname=$SCRATCH_DB user=nova" 2>/dev/null) || detect_rc=$?
    [ "$detect_rc" -eq 0 ]
    [[ "$detect_out" == *'"name": "ai_models"'* ]]
    [[ "$detect_out" == *'"relkind": "v"'* ]]
    [[ "$detect_out" == *'"declared": "TABLE"'* ]]
    # Derivation: ai_models is the ONLY shadowed relation in this fixture —
    # exactly one JSON row on stdout (stderr summary not captured).
    [ "$(printf '%s\n' "$detect_out" | wc -l)" -eq 1 ]
}

@test "TC-838-041-ft: FOREIGN TABLE shadowing a schema.sql VIEW (superuser fixture, staging gate)" {
    if ! _pg_superuser_available; then skip "postgres_fdw requires a superuser; pytest monkeypatch + live TABLE-shadow counterparts cover this deterministically"; fi
    createdb -U nova "$SCRATCH_DB" >/dev/null
    psql -U postgres -d "$SCRATCH_DB" -v ON_ERROR_STOP=1 >/dev/null <<'SQL'
CREATE EXTENSION IF NOT EXISTS postgres_fdw;
CREATE SERVER loopback FOREIGN DATA WRAPPER postgres_fdw OPTIONS (host 'localhost', dbname 'current_database()');
SQL
    # The exact #838 shape: ai_model_param_issues as a FOREIGN TABLE.
    psql -U postgres -d "$SCRATCH_DB" -v ON_ERROR_STOP=1 >/dev/null <<'SQL'
CREATE FOREIGN TABLE ai_model_param_issues (model_id varchar)
SERVER loopback OPTIONS (schema_name 'public', table_name 'ai_models_local');
SQL
    run python3 "$DETECT" --schema-file "$REPO_ROOT/database/schema.sql" \
        --dsn "host=/var/run/postgresql dbname=$SCRATCH_DB user=nova"
    [ "$status" -eq 0 ]
    [[ "$output" == *'"name": "ai_model_param_issues"'* ]]
    [[ "$output" == *'"relkind": "f"'* ]]
    [[ "$output" == *'"declared": "VIEW"'* ]]
}

# ─── TC-838-052: full pipeline against the real schema.sql as non-superuser ─

# Seed a fresh scratch DB with the real schema.sql plus the two
# nova_memory-local leftovers schema.sql's bodies/grants reference
# (shared_bootstrap_context — federation table declared only on
# nova_memory/peers — and the agent_bootstrap_context_id_seq sequence).
# Discovered empirically: without these the pgschema temp-schema load
# fails with 'relation ... does not exist' (SE #1657 step 5 probe log).
_seed_baseline() {
    local db="$1"
    psql -U nova -d "$db" -v ON_ERROR_STOP=1 >/dev/null <<'SQL'
CREATE TABLE shared_bootstrap_context (
    id serial PRIMARY KEY, context_type text, file_key text, priority_rank int,
    content text, description text, updated_at timestamptz,
    updated_by text, agent_name text, domain_names text[]
);
CREATE SEQUENCE agent_bootstrap_context_id_seq;
SQL
    psql -U nova -d "$db" -v ON_ERROR_STOP=0 -f "$REPO_ROOT/database/schema.sql" >/dev/null 2>&1
}

# Drift the baseline into the victoria-2026-11-27 incident shape (nova in
# the agent role): drifted SECURITY DEFINER roll_d100 body, missing guard
# function + trigger, ai_models converted to a peer view (column-compatible
# so the drifted ai_model_param_issues view can still be recreated).
_drift_incident_shape() {
    local db="$1"
    psql -U nova -d "$db" -v ON_ERROR_STOP=1 >/dev/null <<'SQL'
CREATE OR REPLACE FUNCTION roll_d100()
RETURNS TABLE(roll integer, task_name varchar, task_description text, workflow_id integer, skill_name varchar, tool_name varchar, difficulty varchar, energy_required varchar, estimated_minutes integer, times_rolled integer, times_completed integer, last_rolled timestamp, last_completed timestamp, notes text, is_populate_me boolean)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp
AS $$ BEGIN RETURN; END; $$;
DROP TRIGGER IF EXISTS guard_local_domain_shared_collision ON agent_bootstrap_context_local;
DROP FUNCTION IF EXISTS guard_local_domain_shared_collision();
SQL
    psql -U nova -d "$db" -v ON_ERROR_STOP=1 >/dev/null <<'SQL'
DROP VIEW ai_model_param_issues;
DROP TABLE ai_models;
CREATE VIEW ai_models AS SELECT 1 AS id, 'gpt-x'::varchar AS model_id, 'openai'::varchar AS provider, '{}'::jsonb AS default_params, NULL::jsonb AS capabilities, 'v1'::varchar AS capabilities_gateway_version;
CREATE VIEW ai_model_param_issues AS SELECT m.model_id, 'thinking'::text AS param FROM ai_models m WHERE false;
SQL
}

@test "TC-838-052-live: full pipeline applies the incident shape as a non-superuser" {
    if ! _pg_available; then skip "live PostgreSQL unavailable"; fi
    if ! _pgschema_available; then skip "pgschema binary unavailable"; fi
    if [ ! -x "$VENV_PYTHON" ]; then skip "venv python not available at $VENV_PYTHON"; fi

    createdb -U nova "$SCRATCH_DB" >/dev/null
    _seed_baseline "$SCRATCH_DB"
    _drift_incident_shape "$SCRATCH_DB"

    local scratch
    scratch="$(mktemp -d)"
    cp "$REPO_ROOT/database/schema.sql" "$scratch/schema.sql"
    cp "$REPO_ROOT/database/.pgschemaignore-peer" "$scratch/.pgschemaignore"

    # detect -> inject (exactly the installer's dynamic pipeline).  The
    # detection summary goes to stderr, so capture pure stdout for the JSON
    # extraction (bats `run` would merge both streams).
    local detect_out detect_rc=0 names relkinds
    detect_out=$(python3 "$DETECT" --schema-file "$scratch/schema.sql" \
        --dsn "host=/var/run/postgresql dbname=$SCRATCH_DB user=nova" 2>/dev/null) || detect_rc=$?
    [ "$detect_rc" -eq 0 ]
    [[ "$detect_out" == *'"name": "ai_models"'* ]]
    names=$(printf '%s\n' "$detect_out" | "$VENV_PYTHON" -c 'import sys,json; print(",".join(json.loads(l)["name"] for l in sys.stdin if l.strip()))')
    relkinds=$(printf '%s\n' "$detect_out" | "$VENV_PYTHON" -c 'import sys,json; print(",".join(json.loads(l)["relkind"] for l in sys.stdin if l.strip()))')
    python3 "$INJECT" --ignore-file "$scratch/.pgschemaignore" --names "$names" --relkinds "$relkinds"

    # plan (plan DB is the scratch DB — NEVER a production database)
    (cd "$scratch" && pgschema plan \
        --host /var/run/postgresql --user nova --db "$SCRATCH_DB" \
        --schema public --file schema.sql \
        --plan-host /var/run/postgresql --plan-db "$SCRATCH_DB" --plan-user nova \
        --output-json plan.json --no-color >/dev/null)
    [ -f "$scratch/plan.json" ]

    "$VENV_PYTHON" "$REORDERER" --plan "$scratch/plan.json" --output "$scratch/reordered.json" >/dev/null 2>&1
    mv "$scratch/reordered.json" "$scratch/plan.json"

    # strip
    run "$VENV_PYTHON" "$STRIPPER" --plan "$scratch/plan.json" --output "$scratch/filtered.json" \
        --db-user nova --dbname "$SCRATCH_DB" --host /var/run/postgresql \
        --ignore-objects "$names" --log-exclusions
    [ "$status" -eq 0 ]
    mv "$scratch/filtered.json" "$scratch/plan.json"

    # gate: the victoria-incident steps must PASS now (Defect 1 + 2 fixes).
    # Expected exit 0: roll_d100 is nova-owned SECURITY DEFINER (allowed),
    # guard fn/trigger are creates on nova-owned parents (allowed).
    run python3 "$GATE" --plan "$scratch/plan.json" \
        --dbname "$SCRATCH_DB" --db-user nova
    [ "$status" -eq 0 ]
    [ -z "$output" ]

    # apply: role grants in schema.sql target roles that do not exist on a
    # scratch host (nova cannot CREATE ROLE), so privilege steps are
    # excluded from this apply — in the real installer they are applied by
    # the separate grant-reconciliation stage (filter_shadowed_grants.py,
    # covered by TC-1231g/h).
    "$VENV_PYTHON" - "$scratch/plan.json" <<'PY'
import json, sys
p = json.load(open(sys.argv[1]))
p["groups"] = [{"steps": [s for g in (p.get("groups") or []) for s in g["steps"] if s.get("type") != "privilege"]}]
json.dump(p, open(sys.argv[1], "w"))
PY
    # WHY bash -c with cwd="$scratch": pgschema apply re-verifies the
    # plan's source_fingerprint against the desired-state schema.sql,
    # which it resolves in its WORKING DIRECTORY — the same cwd the plan
    # step generated the plan from.  Running apply from the repo root
    # (no schema.sql there) fails with a fingerprint mismatch (verified
    # in the SE #1657 step 5 probe); the installer likewise runs plan and
    # apply from the same workspace root.  Args are passed positionally
    # so paths with spaces stay quoted inside the single-quoted script.
    run bash -c 'cd "$1" && exec pgschema apply --host /var/run/postgresql \
        --user nova --db "$2" --schema public --plan plan.json \
        --auto-approve --no-color' apply-inner "$scratch" "$SCRATCH_DB"
    [ "$status" -eq 0 ]

    # Verify the incident shape was actually restored by the apply:
    # roll_d100 got its schema.sql body back ('max_attempts' exists only in
    # the canonical body), and the guard trigger exists, nova-owned.
    run psql -U nova -d "$SCRATCH_DB" -tAc \
        "SELECT pg_get_functiondef(p.oid) FROM pg_proc p WHERE proname='roll_d100'"
    [[ "$output" == *"max_attempts"* ]]
    run psql -U nova -d "$SCRATCH_DB" -tAc \
        "SELECT count(*) FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid WHERE t.tgname='guard_local_domain_shared_collision' AND pg_get_userbyid(c.relowner)='nova'"
    [ "$output" -eq 1 ]

    rm -rf "$scratch"
}

@test "TC-838-shellcheck: bats file passes shellcheck" {
    if ! command -v shellcheck &>/dev/null; then skip "shellcheck not installed"; fi
    run shellcheck "$BATS_TEST_FILENAME"
    [ "$status" -eq 0 ]
}
