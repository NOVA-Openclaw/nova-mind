"""Test suite for nova-mind#866: plan_reorder.py same-table CREATE TABLE ->
ALTER TABLE ordering edges (Gap A) and implicit SERIAL / GENERATED ... AS
IDENTITY sequence dependencies (Gap B).

Implements the 20 test cases TC-866-001..005, TC-866-010..014,
TC-866-020..022, TC-866-030..031 and TC-866-040..044 from
tests/TEST-CASES-ISSUE-866.md (SE Run #1664, Step 3 test design by Gem).

Design deviations (SE #1664 Step 5 implementation, each verified empirically
against the pinned baseline and disclosed in the completion report):

* TC-866-030/031 multi-group premise: ``database/schema.sql`` contains ZERO
  ``CREATE INDEX CONCURRENTLY`` statements (verified by full AST parse), so
  the design's ">= 30 groups / ~37+ groups due to CONCURRENTLY barriers" is
  factually impossible against this schema.  The real empty-DB plan is a
  single group (observed: 1 group / ~2,479 steps).  The tests assert the
  honest plan shape (>= 1 group, >= 2,000 steps) and apply every group; the
  CONCURRENTLY barrier behavior itself is covered offline by TC-866-001
  and TC-866-003.
* TC-866-030 seeding: the design seeds only STANDIN_DDL, but pgschema
  apply's schema-fingerprint validation requires every out-of-band object
  touched by schema.sql to be converged BEFORE planning.  Empirically,
  ``pgschema plan --plan-db`` resolves out-of-band objects in the target
  database and executes their GRANT/REVOKE/COMMENT steps against the real
  objects (the stand-in sequence's ACL changes *during* plan), so the
  database state differs at apply-time fingerprint validation.  The seed
  therefore also creates ``agent_bootstrap_context_local`` (the ignored
  nova-local table whose 4 schema.sql triggers would otherwise fail at
  apply on a missing parent; it exists out-of-band on every production
  database) and converges the schema.sql privilege/comment statements
  targeting out-of-band objects (grantee-role-filtered).
* TC-866-030 superuser gate: on a zero-table database
  plan_check_superuser exits 1 with exactly the known fresh-install
  fail-closed class — steps whose target object does not exist yet
  because the SAME plan creates it later (the checker's same-plan relief
  covers triggers only).  The test asserts zero superuser-pattern flags,
  zero ownership flags, and that every flagged step's target relation is
  created by the same plan.
* TC-866-030 catalog counts: 110 BASE TABLEs and 92 sequences (the
  design's 109/91 assumed only the shared_bootstrap_context stand-in; the
  required agent_bootstrap_context_local stand-in adds one table and its
  SERIAL id adds one sequence).
* TC-866-040: the design's grant literal
  ``GRANT USAGE ON SEQUENCE "MixedCase_Tasks"_"TaskId"_seq TO r;`` is not
  valid PostgreSQL syntax (adjacent identifiers are not concatenated in
  PG16 — pglast rejects it), so the test uses the equivalent single
  quoted identifier ``"MixedCase_Tasks_TaskId_seq"`` (same object, same
  identity resolution).

Safety gates (Section 0.2 of the design doc):

* Zero production DB access: live tests create isolated scratch databases
  named ``nova_mind_866_<tag>_<pid>_<rand>``, pass ``--plan-db`` (with
  ``--plan-host``/``--plan-user``) on every ``pgschema plan`` call, quote
  role identifiers via ``_sql_ident(DBUSER)`` (hyphenated ``nova-staging``
  safety), use ``-w`` on every createdb/dropdb/psql invocation, and drop
  the scratch DB unconditionally in ``finally``.
* No secrets-bearing files are read anywhere in this suite.
* Live tests (TC-866-014, TC-866-030, TC-866-031) skip via
  ``@pytest.mark.skipif(not _LIVE_OK, ...)`` when psql/pgschema or the
  local PostgreSQL server is unavailable; all other tests are offline.
"""

from __future__ import annotations

import getpass
import json
import os
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
from contextlib import contextmanager
from pathlib import Path

import pglast
import pytest

from database.plan_reorder import (
    CycleError,
    ParseError,
    PlanFormatError,
    PlanReorderError,
    _column_auto_sequence_name,
    _pg_make_object_name,
    analyze_statement,
    reorder_plan,
    validate_plan_invariants,
)


REPO_ROOT = Path(__file__).resolve().parent.parent
PLAN_REORDER_PY = REPO_ROOT / "database" / "plan_reorder.py"
STRIP_DESTRUCTIVE_PY = REPO_ROOT / "database" / "strip_destructive.py"
PLAN_CHECK_SUPERUSER_PY = REPO_ROOT / "database" / "plan_check_superuser.py"
SCHEMA_SQL = REPO_ROOT / "database" / "schema.sql"
PGSCHEMA_IGNORE = REPO_ROOT / "database" / ".pgschemaignore"

# Derivation: ${PGUSER:-$(whoami)} — the scratch-DB owner, matching the
# bats live tests' TEST_PGUSER convention (peer QA users such as
# 'nova-staging' run with their own PG role and .pgpass entry).
DBUSER = os.environ.get("PGUSER") or getpass.getuser()
PGHOST = os.environ.get("PGHOST", "localhost")
# Derivation: PGPORT env or the PostgreSQL default 5432 (matches the
# installer's "${PGPORT:-5432}").  PGPORT=1 forces _LIVE_OK False for the
# offline verification run without touching any real server.
PGPORT = os.environ.get("PGPORT", "5432")


def _sql_ident(name: str) -> str:
    """Render ``name`` as a double-quoted SQL identifier.

    WHY: PostgreSQL role names may contain hyphens (e.g. the peer QA unix
    user ``nova-staging``), but an unquoted hyphenated identifier is a
    syntax error.  Double-quoted identifiers admit hyphens; embedded
    double quotes are escaped by doubling, per the SQL standard.
    Inputs: the raw identifier.  Returns: the quoted identifier text.
    Side effects: none.  (QA staging Step 7 portability fix, SE #1661.)
    """
    return '"' + name.replace('"', '""') + '"'


def _make_plan(steps: list[dict]) -> dict:
    """Build a minimal valid v1.0.0 pgschema plan around the given steps."""
    return {
        "version": "1.0.0",
        "pgschema_version": "1.7.2",
        "created_at": "2026-01-01T00:00:00Z",
        "source_fingerprint": {"hash": "test-hash-866"},
        "groups": [{"steps": steps}],
    }


def _step(sql: str, **extra) -> dict:
    return {"sql": sql, "type": "table", "operation": "create", "path": "public.x", **extra}


def _flat_sqls(plan: dict) -> list[str]:
    """Flatten a plan's groups into an ordered list of step SQL strings."""
    return [s["sql"] for g in plan["groups"] for s in g["steps"]]


def _first_index(pred, sqls: list[str]) -> int:
    """Index of the first SQL matching pred; AssertionError if absent."""
    for i, s in enumerate(sqls):
        if pred(s):
            return i
    raise AssertionError("matching statement not found in plan output")


def _strip_comment_banner(sql: str) -> str:
    """Drop leading pg_dump ``--`` banner lines so startswith() checks work.

    RawStmt.stmt_location spans include the preceding comment banner, which
    is exactly the text a real pgschema plan carries as step SQL.
    """
    lines = [l for l in sql.splitlines() if not l.lstrip().startswith("--")]
    return "\n".join(lines).strip()


def _run_cli(plan: dict, expect: int = 0) -> tuple[int, str, str]:
    """Run the plan_reorder CLI on a plan dict; return (exit, stdout, stderr).

    Asserts the CLI exit code equals ``expect`` so malformed-input tests
    document exactly which exit class they exercise (2/3/4).
    """
    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f:
        json.dump(plan, f)
        plan_path = f.name
    out_path = plan_path + ".out"
    try:
        r = subprocess.run(
            [sys.executable, str(PLAN_REORDER_PY), "--plan", plan_path, "--output", out_path],
            capture_output=True, text=True,
        )
        assert r.returncode == expect, (r.returncode, expect, r.stderr)
        return r.returncode, r.stdout, r.stderr
    finally:
        os.unlink(plan_path)
        if os.path.exists(out_path):
            os.unlink(out_path)


# ---------------------------------------------------------------------------
# Live-PostgreSQL helpers (scratch DBs only — never production databases)
# ---------------------------------------------------------------------------


def _live_psql_available() -> bool:
    """True when psql, pgschema and the local PostgreSQL server are usable.

    Verifies connectivity via the maintenance ``postgres`` database only
    (createdb/dropdb plumbing); never touches any agent memory database.
    """
    if shutil.which("psql") is None or shutil.which("pgschema") is None:
        return False
    try:
        r = subprocess.run(
            ["psql", "-w", "-U", DBUSER, "-h", PGHOST, "-p", PGPORT, "-d", "postgres", "-AtAc", "SELECT 1"],
            capture_output=True, text=True, timeout=15,
        )
        return r.returncode == 0
    except Exception:
        return False


def _psycopg2_python() -> str | None:
    """An interpreter that can import psycopg2, for plan_check_superuser.py.

    The nova-mind venv (pglast/pytest) lacks psycopg2; the system python
    usually has it.  Returns None when no candidate works (caller skips).
    """
    for py in (sys.executable, "/usr/bin/python3"):
        if not Path(py).exists():
            continue
        try:
            r = subprocess.run([py, "-c", "import psycopg2"], capture_output=True, timeout=15)
            if r.returncode == 0:
                return py
        except Exception:
            continue
    return None


_LIVE_OK = _live_psql_available()


@contextmanager
def _scratch_db(test_tag: str):
    """Create/drop an isolated scratch DB named nova_mind_866_<tag>_<pid>_<rand>.

    The database is dropped unconditionally in ``finally`` so a failed test
    never leaks a scratch DB behind.  ``-w`` (never prompt) keeps a missing
    .pgpass entry from hanging the suite.  Yields the database name.
    """
    dbname = f"nova_mind_866_{test_tag}_{os.getpid()}_{secrets.token_hex(4)}"
    subprocess.run(["createdb", "-w", "-U", DBUSER, dbname], check=True, capture_output=True)
    try:
        yield dbname
    finally:
        # Unconditional drop: cleanup must run on success AND failure paths.
        subprocess.run(["dropdb", "-w", "-U", DBUSER, dbname], capture_output=True)


def _psql(dbname: str, sql: str, *, check: bool = True) -> subprocess.CompletedProcess:
    """Run one SQL string on the scratch DB via psql; check=True asserts exit 0."""
    r = subprocess.run(
        ["psql", "-w", "-U", DBUSER, "-h", PGHOST, "-p", PGPORT, "-d", dbname,
         "-v", "ON_ERROR_STOP=1", "-q", "-tA", "-c", sql],
        capture_output=True, text=True,
    )
    if check:
        assert r.returncode == 0, f"psql failed ({r.returncode}): {r.stderr[-2000:]}"
    return r


def _pgschema_plan(dbname: str, schema_file: str, out_file: str, cwd: str) -> None:
    """Run the installer's pgschema plan invocation against a scratch DB.

    Mirrors agent-install.sh PGSCHEMA_CONN_ARGS + PGSCHEMA_PLAN_ARGS:
    --plan-db "$SCRATCH_DB" with --plan-host/--plan-user so pgschema's
    temporary-schema apply resolves out-of-band objects in the target
    database, exactly as production planning does.
    """
    cmd = [
        "pgschema", "plan",
        "--host", PGHOST, "--port", PGPORT, "--user", DBUSER, "--db", dbname,
        "--plan-host", PGHOST, "--plan-port", PGPORT, "--plan-db", dbname, "--plan-user", DBUSER,
        "--schema", "public", "--file", schema_file, "--output-json", out_file, "--no-color",
    ]
    r = subprocess.run(cmd, capture_output=True, text=True, cwd=cwd)
    assert r.returncode == 0, f"pgschema plan failed ({r.returncode}): {r.stdout[-1500:]} {r.stderr[-800:]}"


def _pgschema_apply(dbname: str, plan_file: str, cwd: str) -> subprocess.CompletedProcess:
    """Run the installer's pgschema apply invocation; returns the CompletedProcess."""
    cmd = [
        "pgschema", "apply", "--host", PGHOST, "--port", PGPORT, "--user", DBUSER,
        "--db", dbname, "--schema", "public", "--plan", plan_file, "--auto-approve", "--no-color",
    ]
    r = subprocess.run(cmd, capture_output=True, text=True, cwd=cwd)
    assert r.returncode == 0, f"pgschema apply failed ({r.returncode}): {r.stdout[-2000:]} {r.stderr[-800:]}"
    return r


# ---------------------------------------------------------------------------
# Section 1 — Gap A: CreateStmt -> AlterTableStmt ordering & provider priority
# ---------------------------------------------------------------------------


def test_tc866_001_cross_barrier_alter_before_create_repro():
    """TC-866-001: SE #1657 Stage 3 cross-CONCURRENTLY-barrier reproduction.

    Derivation: the incident's Group 0 held `ALTER TABLE tasks ADD
    CONSTRAINT ... REFERENCES parent_t` ahead of a CONCURRENTLY barrier;
    `CREATE TABLE tasks` landed after the barrier (Group 2) because its
    DEFAULT depends on a function created there.  The fix must pull the
    ALTER across the barrier (hard CreateStmt -> AlterTableStmt edge) so
    flattened order satisfies parent_t < current_agent_id() < tasks <
    ALTER, while the CONCURRENTLY index stays isolated in its own
    1-step group.
    """
    plan = {
        "version": "1.0.0", "pgschema_version": "1.7.2",
        "created_at": "2026-01-01T00:00:00Z", "source_fingerprint": {"hash": "h866"},
        "groups": [
            {"steps": [
                _step("CREATE TABLE parent_t (id int PRIMARY KEY);"),
                _step("ALTER TABLE tasks ADD CONSTRAINT tasks_parent_fkey FOREIGN KEY (parent_id) REFERENCES parent_t(id);"),
            ]},
            {"steps": [_step("CREATE INDEX CONCURRENTLY idx_parent_t ON parent_t (id);")]},
            {"steps": [
                _step("CREATE OR REPLACE FUNCTION current_agent_id() RETURNS int LANGUAGE sql AS $$ SELECT 1; $$;"),
                _step("CREATE TABLE tasks (id int PRIMARY KEY, parent_id int, agent_id int DEFAULT current_agent_id());"),
            ]},
        ],
    }
    out = reorder_plan(plan)
    sqls = _flat_sqls(out)
    i_parent = sqls.index("CREATE TABLE parent_t (id int PRIMARY KEY);")
    i_fn = _first_index(lambda s: s.startswith("CREATE OR REPLACE FUNCTION current_agent_id"), sqls)
    i_tasks = sqls.index("CREATE TABLE tasks (id int PRIMARY KEY, parent_id int, agent_id int DEFAULT current_agent_id());")
    i_alter = sqls.index("ALTER TABLE tasks ADD CONSTRAINT tasks_parent_fkey FOREIGN KEY (parent_id) REFERENCES parent_t(id);")
    assert i_parent < i_fn < i_tasks < i_alter, (i_parent, i_fn, i_tasks, i_alter)
    # The CONCURRENTLY index remains isolated in its own 1-step group.
    conc_groups = [g for g in out["groups"] if any("CONCURRENTLY" in s["sql"] for s in g["steps"])]
    assert len(conc_groups) == 1 and len(conc_groups[0]["steps"]) == 1
    validate_plan_invariants(out)


def test_tc866_002_multiple_independent_alters_preserve_order():
    """TC-866-002: three independent ALTER TABLE steps placed BEFORE the
    CREATE TABLE reorder strictly after it, with relative input order
    preserved by Kahn's smallest-original-index tie-breaker."""
    alter_1 = "ALTER TABLE items ADD CONSTRAINT chk_qty CHECK (qty >= 0);"
    alter_2 = "ALTER TABLE items ENABLE ROW LEVEL SECURITY;"
    alter_3 = "ALTER TABLE items REPLICA IDENTITY FULL;"
    create_fn = "CREATE FUNCTION fn_default_qty() RETURNS int LANGUAGE sql AS $$ SELECT 0; $$;"
    create_t = "CREATE TABLE items (id int, code text, qty int DEFAULT fn_default_qty());"
    plan = _make_plan([_step(alter_1), _step(alter_2), _step(alter_3), _step(create_t), _step(create_fn)])
    out = reorder_plan(plan)
    sqls = _flat_sqls(out)
    i_create = sqls.index(create_t)
    i1, i2, i3 = sqls.index(alter_1), sqls.index(alter_2), sqls.index(alter_3)
    assert i_create < i1 < i2 < i3, (i_create, i1, i2, i3)
    validate_plan_invariants(out)


def test_tc866_003_createstmt_provider_priority_for_comment_grant_index():
    """TC-866-003: object_to_statement['table:t'] prefers CreateStmt over an
    earlier AlterTableStmt, so COMMENT / GRANT / CREATE INDEX [CONCURRENTLY]
    and the FK's referenced CREATE TABLE b all order strictly after
    CREATE TABLE t.

    WHY a cross-table FK instead of ``ADD CONSTRAINT t_chk CHECK (x > 0)``
    (SE #1664 QA Step 6 kill-check fix, defect 2): the CHECK form emitted an
    incidental ``column:t.x`` ref into alter["refs"], so the test PASSED
    even on pre-fix b4a21f6 — it killed nothing.  With a cross-table FK the
    CreateStmt provider priority is load-bearing exactly as in real
    pg_dump output: if ``object_to_statement['table:t']`` resolved to the
    ALTER instead of the CREATE (the provider override deleted), then
    alter (refs table:b) and create_b (refs table:t) would form a hard
    2-cycle and reorder_plan would raise CycleError instead of the
    clean create_type < create_t < {comment, grant, idx, idx_conc,
    create_b} < alter order asserted below.
    """
    alter = "ALTER TABLE t ADD CONSTRAINT t_b_fkey FOREIGN KEY (b_id) REFERENCES b(id);"
    comment = "COMMENT ON TABLE t IS 't docs';"
    grant = "GRANT SELECT ON TABLE t TO some_role;"
    idx = "CREATE INDEX idx_t_x ON t (x);"
    idx_conc = "CREATE INDEX CONCURRENTLY idx_t_conc ON t (x);"
    create_type = "CREATE TYPE x_enum AS ENUM ('a');"
    create_b = "CREATE TABLE b (id int PRIMARY KEY, t_id int REFERENCES t(id));"
    create_t = "CREATE TABLE t (id int PRIMARY KEY, x int, b_id int, k x_enum);"
    plan = _make_plan([
        _step(alter), _step(comment), _step(grant),
        _step(idx), _step(idx_conc), _step(create_type),
        _step(create_b), _step(create_t),
    ])
    out = reorder_plan(plan)
    sqls = _flat_sqls(out)
    i_type = sqls.index(create_type)
    i_create = sqls.index(create_t)
    i_alter = sqls.index(alter)
    i_create_b = sqls.index(create_b)
    assert i_type < i_create
    for dep in (comment, grant, idx, idx_conc, create_b):
        i_dep = sqls.index(dep)
        # ALL FIVE dependents land strictly after the CREATE TABLE;
        # none may sneak between the ALTER and the CREATE.
        assert i_create < i_dep, (dep, i_create, i_dep)
    # The FK ALTER follows the CREATE of its referenced table b too.
    assert i_create_b < i_alter, (i_create_b, i_alter)
    validate_plan_invariants(out)


def test_tc866_004_standalone_alter_backward_compat():
    """TC-866-004: standalone ALTER TABLE backward compatibility — TC-04 /
    TC-18b define/ref shapes are preserved verbatim and only the new
    metadata keys change; a plan with no CreateStmt still reorders."""
    # (a) TC-04 shape: defines/refs unchanged, new metadata added.
    a = analyze_statement("ALTER TABLE foo ADD COLUMN bar text;")
    assert a["defines"] == {"table:foo", "column:foo.bar"}
    assert a["refs"] == set()
    assert a["alters_table"] == "foo"
    assert a["creates_table"] is None

    # (b) TC-18b shape: ADD CONSTRAINT defines only the table.
    b = analyze_statement("ALTER TABLE a ADD CONSTRAINT chk_status CHECK (status IN ('x', 'y'));")
    assert b["defines"] == {"table:a"}
    assert "column:a.status" in b["refs"]
    assert b["alters_table"] == "a"

    # (c) Plan with NO CreateStmt: pass-through + ALTER before COMMENT.
    plan = _make_plan([
        _step("COMMENT ON TABLE existing_t IS 'd';"),
        _step("ALTER TABLE existing_t ADD COLUMN bar text;"),
    ])
    out = reorder_plan(plan)
    sqls = _flat_sqls(out)
    assert sqls.index("ALTER TABLE existing_t ADD COLUMN bar text;") < sqls.index("COMMENT ON TABLE existing_t IS 'd';")
    validate_plan_invariants(out)


def test_tc866_005_drop_create_alter_comment_lifecycle():
    """TC-866-005: DROP TABLE does not poison object_to_statement; the
    DROP CONSTRAINT guard still precedes a recreate ADD CONSTRAINT."""
    # (a) DROP + COMMENT + ALTER + CREATE: the DROP never takes the table
    # provider slot; CREATE orders after DROP and before the followers.
    plan = _make_plan([
        _step("DROP TABLE foo;", operation="drop"),
        _step("COMMENT ON TABLE foo IS 'docs';"),
        _step("ALTER TABLE foo ADD CONSTRAINT chk CHECK (id > 0);"),
        _step("CREATE TABLE foo (id int);"),
    ])
    out = reorder_plan(plan)
    sqls = _flat_sqls(out)
    i_drop = sqls.index("DROP TABLE foo;")
    i_create = sqls.index("CREATE TABLE foo (id int);")
    assert i_drop < i_create
    assert i_create < sqls.index("COMMENT ON TABLE foo IS 'docs';")
    assert i_create < sqls.index("ALTER TABLE foo ADD CONSTRAINT chk CHECK (id > 0);")
    validate_plan_invariants(out)

    # (b) DROP CONSTRAINT (is_drop=True, alters_table None) precedes the
    # recreate ADD CONSTRAINT (plan_605.json TC-03a semantics preserved).
    add_c = "ALTER TABLE ex ADD CONSTRAINT c CHECK (x > 0);"
    drop_c = "ALTER TABLE ex DROP CONSTRAINT c;"
    out = reorder_plan(_make_plan([_step(add_c), _step(drop_c, operation="drop")]))
    sqls = _flat_sqls(out)
    assert sqls.index(drop_c) < sqls.index(add_c)
    d = analyze_statement(drop_c)
    assert d["is_drop"] is True and d["alters_table"] is None
    validate_plan_invariants(out)


# ---------------------------------------------------------------------------
# Section 2 — Gap B: implicit SERIAL / IDENTITY sequences & PG16 truncation
# ---------------------------------------------------------------------------


def test_tc866_010_all_serial_spellings_and_identity():
    """TC-866-010: every SERIAL spelling and GENERATED ... AS IDENTITY
    variant emits its implicit sequence define; a plain-integer table with
    coldef.identity == '\\x00' columns emits ZERO sequence defines."""
    a = analyze_statement(
        "CREATE TABLE s_all (c1 SERIAL, c2 SMALLSERIAL, c3 BIGSERIAL, c4 serial2, "
        "c5 serial4, c6 serial8, c7 pg_catalog.serial4, c8 PG_CATALOG.BIGSERIAL, "
        "c9 int GENERATED ALWAYS AS IDENTITY, c10 bigint GENERATED BY DEFAULT AS IDENTITY);"
    )
    for i in range(1, 11):
        assert f"table:s_all_c{i}_seq" in a["defines"], f"missing table:s_all_c{i}_seq"
    assert "table:s_all" in a["defines"]
    # Derivation: serial spellings are filtered from refs (built-in
    # pseudotypes); identity columns carry no type ref either.
    assert not any(r.startswith("type:serial") for r in a["refs"])

    # Negative guard: pglast v6.16 sets ColumnDef.identity = '\x00' on every
    # ordinary column (bool('\x00') is True!) — none may emit a sequence.
    b = analyze_statement("CREATE TABLE s_plain (id integer PRIMARY KEY, b bigint NOT NULL DEFAULT 0, t text);")
    assert b["defines"] == {
        "table:s_plain", "column:s_plain.id", "column:s_plain.b", "column:s_plain.t",
    }
    assert b["creates_table"] == "s_plain"
    assert b["alters_table"] is None


def test_tc866_011_alter_addcolumn_implicit_sequence():
    """TC-866-011: AT_AddColumn SERIAL/IDENTITY emits the sequence define
    and the ALTER orders strictly before its sequence GRANT/COMMENT."""
    grant = "GRANT USAGE, SELECT ON SEQUENCE existing_t_seq_col_seq TO r;"
    comment = "COMMENT ON SEQUENCE existing_t_id_col_seq IS 'id seq';"
    alter_serial = "ALTER TABLE existing_t ADD COLUMN seq_col SERIAL;"
    alter_identity = "ALTER TABLE existing_t ADD COLUMN id_col integer GENERATED BY DEFAULT AS IDENTITY;"
    a1 = analyze_statement(alter_serial)
    a2 = analyze_statement(alter_identity)
    assert "table:existing_t_seq_col_seq" in a1["defines"]
    assert "table:existing_t_id_col_seq" in a2["defines"]
    plan = _make_plan([_step(grant), _step(comment), _step(alter_serial), _step(alter_identity)])
    out = reorder_plan(plan)
    sqls = _flat_sqls(out)
    assert sqls.index(alter_serial) < sqls.index(grant)
    assert sqls.index(alter_identity) < sqls.index(comment)
    validate_plan_invariants(out)


def test_tc866_012_sequence_followers_intra_and_cross_group():
    """TC-866-012: intra-group sequence GRANT precedes the CONCURRENTLY
    index; cross-barrier sequence GRANT/REVOKE/COMMENT/ALTER SEQUENCE
    OWNER TO follow the CREATE TABLE that implicitly defines the sequence."""
    plan = {
        "version": "1.0.0", "pgschema_version": "1.7.2",
        "created_at": "2026-01-01T00:00:00Z", "source_fingerprint": {"hash": "h866"},
        "groups": [
            {"steps": [
                _step("GRANT USAGE, SELECT ON SEQUENCE agent_model_denylists_id_seq TO gem;"),
                _step("CREATE TABLE agent_model_denylists (id SERIAL PRIMARY KEY);"),
                _step("GRANT USAGE, SELECT ON SEQUENCE tasks_id_seq TO coder;"),
                _step("REVOKE ALL ON SEQUENCE public.tasks_id_seq FROM PUBLIC;"),
                _step("COMMENT ON SEQUENCE channel_transcripts_id_seq IS 'seq';"),
                _step("ALTER SEQUENCE tasks_id_seq OWNER TO nova;"),
            ]},
            {"steps": [_step("CREATE INDEX CONCURRENTLY idx_amd ON agent_model_denylists (id);")]},
            {"steps": [
                _step("CREATE OR REPLACE FUNCTION current_agent_id() RETURNS int LANGUAGE sql AS $$ SELECT 1; $$;"),
                _step("CREATE TABLE tasks (id SERIAL PRIMARY KEY, aid int DEFAULT current_agent_id());"),
                _step("CREATE TABLE channel_transcripts (id BIGSERIAL PRIMARY KEY, aid int DEFAULT current_agent_id());"),
            ]},
        ],
    }
    out = reorder_plan(plan)
    sqls = _flat_sqls(out)
    # Intra-group: CREATE agent_model_denylists < its GRANT < CONCURRENTLY.
    i_amd = sqls.index("CREATE TABLE agent_model_denylists (id SERIAL PRIMARY KEY);")
    i_amd_grant = sqls.index("GRANT USAGE, SELECT ON SEQUENCE agent_model_denylists_id_seq TO gem;")
    i_conc = sqls.index("CREATE INDEX CONCURRENTLY idx_amd ON agent_model_denylists (id);")
    assert i_amd < i_amd_grant < i_conc
    # Cross-barrier: tasks' followers all follow the tasks CREATE.
    i_tasks = sqls.index("CREATE TABLE tasks (id SERIAL PRIMARY KEY, aid int DEFAULT current_agent_id());")
    assert i_tasks < sqls.index("GRANT USAGE, SELECT ON SEQUENCE tasks_id_seq TO coder;")
    assert i_tasks < sqls.index("REVOKE ALL ON SEQUENCE public.tasks_id_seq FROM PUBLIC;")
    assert i_tasks < sqls.index("ALTER SEQUENCE tasks_id_seq OWNER TO nova;")
    # channel_transcripts' COMMENT follows its CREATE.
    i_ct = sqls.index("CREATE TABLE channel_transcripts (id BIGSERIAL PRIMARY KEY, aid int DEFAULT current_agent_id());")
    assert i_ct < sqls.index("COMMENT ON SEQUENCE channel_transcripts_id_seq IS 'seq';")
    validate_plan_invariants(out)


# PostgreSQL 16 makeObjectName(table, col, 'seq') BVA matrix:
# (table, column, column DDL suffix, expected sequence name, derivation note).
# avail = 63 - (len('seq') + 2) = 58 BYTES; the loop trims bytes from the
# longer name and the post-loop clip drops partial multi-byte characters.
_SEQ_BVA_CASES = [
    # WHY unique table names per case: TC-866-014 creates every case table
    # in ONE live scratch database, so table names must not collide; the
    # byte-length semantics of each case are unchanged.
    ("t" + "a" * 28, "b" * 28, "SERIAL", "t" + "a" * 28 + "_" + "b" * 28 + "_seq",
     "29+28=57 bytes <= avail 58 -> 62-byte seq untouched"),
    ("a" * 29, "b" * 29, "SERIAL", "a" * 29 + "_" + "b" * 29 + "_seq",
     "exact boundary 29+29=58 == avail -> 63-byte seq untouched"),
    ("a" * 30, "b" * 29, "SERIAL", "a" * 29 + "_" + "b" * 29 + "_seq",
     "30+29=59 > 58 -> trims 1 byte from table (tie trims n2 first: "
     "30>29 so n1 -> 29; 29+29=58 stop)"),
    ("b" * 29, "b" * 30, "SERIAL", "b" * 29 + "_" + "b" * 29 + "_seq",
     "29+30=59 > 58 -> trims 1 byte from column (29<30 so n2 -> 29)"),
    ("a" * 57, "id", "SERIAL", "a" * 56 + "_id_seq",
     "57+2=59 > 58 -> asymmetric long table trimmed to 56 (63 bytes)"),
    ("t", "b" * 58, "SERIAL", "t_" + "b" * 57 + "_seq",
     "1+58=59 > 58 -> asymmetric long column trimmed to 57 (63 bytes)"),
    ("a" * 45, "b" * 45, "SERIAL", "a" * 29 + "_" + "b" * 29 + "_seq",
     "symmetric 45+45=90 -> byte loop converges to 29+29 (63 bytes)"),
    ("é" * 30, "c", "SERIAL", "é" * 28 + "_c_seq",
     "2-byte char: 60+1=61 -> n1 57, b1[:57] clips mid-'é' to 56 bytes (62)"),
    ("x" * 56 + "🧪", "c", "SERIAL", "x" * 56 + "_c_seq",
     "4-byte char: 60+1=61 -> n1 57, b1[:57] clips mid-emoji to 56 bytes (62)"),
    ("a" * 28 + "€", "b" * 30, "SERIAL", "a" * 28 + "_" + "b" * 29 + "_seq",
     "C byte-loop discriminator (design Section 1.3): (31,30)->(30,30)->"
     "(30,29)->(29,29), b1[:29] clips mid-'€' to 28 bytes (62)"),
    ("u", "é" * 29, "SERIAL", "u_" + "é" * 28 + "_seq",
     "2-byte column at boundary: 1+58=59 -> n2 57, clip mid-'é' (62)"),
    ("c" * 29, "d" * 29, "int GENERATED ALWAYS AS IDENTITY", "c" * 29 + "_" + "d" * 29 + "_seq",
     "identity variant of the exact-boundary case (63 bytes)"),
]


@pytest.mark.parametrize(
    "table,col,coldef,expected_seq,note",
    _SEQ_BVA_CASES,
    ids=[f"case{i+1}" for i in range(len(_SEQ_BVA_CASES))],
)
def test_tc866_013_make_object_name_bva(table, col, coldef, expected_seq, note):
    """TC-866-013: unit BVA on PostgreSQL 16 makeObjectName(table, col, 'seq').

    Derivation per case (see the note parameter): every CREATE TABLE emits
    the exact truncated ``table:<expected_seq>`` define (valid UTF-8, at
    most 63 bytes), and a GRANT ahead of the CREATE reorders after it.
    """
    # Unit-level parity with the C byte-decrement loop.
    assert _pg_make_object_name(table, col) == expected_seq
    assert len(expected_seq.encode("utf-8")) <= 63
    assert expected_seq.encode("utf-8").decode("utf-8") == expected_seq  # valid UTF-8

    # Statement-level: analyze_statement emits the same define.
    create_sql = f'CREATE TABLE "{table}" ("{col}" {coldef});'
    a = analyze_statement(create_sql)
    assert f"table:{expected_seq}" in a["defines"], (create_sql, sorted(a["defines"]))

    # Ordering: a GRANT placed ahead of the CREATE moves strictly after it.
    grant_sql = f'GRANT USAGE ON SEQUENCE "{expected_seq}" TO r;'
    out = reorder_plan(_make_plan([_step(grant_sql), _step(create_sql)]))
    sqls = _flat_sqls(out)
    assert sqls.index(create_sql) < sqls.index(grant_sql)
    validate_plan_invariants(out)


@pytest.mark.skipif(not _LIVE_OK, reason="live PostgreSQL/pgschema not available")
def test_tc866_014_live_pg_get_serial_sequence_oracle():
    """TC-866-014: live PostgreSQL 16 pg_get_serial_sequence oracle — 100%
    exact string match between the catalog's implicit sequence name and the
    define emitted by analyze_statement across every BVA/multi-byte case."""
    with _scratch_db("seqtrunc") as dbname:
        # WHY create->verify->DROP per case: two BVA cases (29+29 and
        # 30+29) truncate to the SAME 63-byte sequence name, so creating
        # all case tables at once would make PostgreSQL de-collide the
        # second one with a numeric suffix ('..._seq1') — a live artifact
        # of the collision, not a makeObjectName mismatch.  One case in
        # the database at a time keeps every oracle answer exact.
        for table, col, coldef, expected_seq, _note in _SEQ_BVA_CASES:
            _psql(dbname, f'CREATE TABLE "{table}" ("{col}" {coldef});')
            try:
                create_sql = f'CREATE TABLE "{table}" ("{col}" {coldef});'
                a = analyze_statement(create_sql)
                assert f"table:{expected_seq}" in a["defines"]
                r = _psql(
                    dbname,
                    f"SELECT (parse_ident(pg_get_serial_sequence(format('%I', '{table}'), '{col}')))[2];",
                )
                live_seq = r.stdout.strip()
                assert live_seq == expected_seq, (
                    f"live catalog says {live_seq!r}, analyzer says {expected_seq!r} "
                    f"(table={table!r}, col={col!r})"
                )
            finally:
                # Drop removes the table and its owned sequence together.
                _psql(dbname, f'DROP TABLE "{table}";', check=False)


# ---------------------------------------------------------------------------
# Section 3 — validate_plan_invariants independent self-check parity
# ---------------------------------------------------------------------------


def _defective_plan(sqls: list[str], groups: int = 1) -> dict:
    """Build a pre-ordered (defective) plan bypassing reorder_plan.

    ``groups`` == 2 splits the steps across two groups to verify the
    flat-index invariant also catches cross-group violations.
    """
    steps = [_step(s) for s in sqls]
    if groups == 1 or len(steps) < 2:
        step_groups = [{"steps": steps}]
    else:
        mid = (len(steps) + 1) // 2
        step_groups = [{"steps": steps[:mid]}, {"steps": steps[mid:]}]
    return {
        "version": "1.0.0", "pgschema_version": "1.7.2",
        "created_at": "2026-01-01T00:00:00Z", "source_fingerprint": {"hash": "h866"},
        "groups": step_groups,
    }


@pytest.mark.parametrize(
    "alter_sql",
    [
        "ALTER TABLE t ADD CONSTRAINT c CHECK (id > 0);",
        "ALTER TABLE t ENABLE ROW LEVEL SECURITY;",
        "ALTER TABLE t OWNER TO nova;",
    ],
    ids=["add-constraint", "enable-rls", "owner-to"],
)
@pytest.mark.parametrize("groups", [1, 2], ids=["one-group", "two-groups"])
def test_tc866_020_validator_rejects_alter_before_create(alter_sql, groups):
    """TC-866-020: validate_plan_invariants rejects every non-DROP
    AlterTableStmt on <t> (ADD CONSTRAINT / ENABLE RLS / OWNER TO) placed
    before the CreateStmt for <t>, across 1 and 2 groups."""
    defective = _defective_plan([alter_sql, "CREATE TABLE t (id int);"], groups=groups)
    with pytest.raises(PlanReorderError) as exc_info:
        validate_plan_invariants(defective)
    assert "Invariant violation" in exc_info.value.message
    # Both offending statements are recorded.
    assert len(exc_info.value.statements) == 2
    reported = {s["sql"] for s in exc_info.value.statements}
    assert reported == {alter_sql, "CREATE TABLE t (id int);"}


def test_tc866_020a_standalone_alter_without_create_still_passes():
    """TC-866-020 (companion): a standalone ALTER on a table with no
    CreateStmt in the plan (pre-existing external table) passes the
    strengthened validator — the follower rule only fires when the plan
    itself creates the table."""
    validate_plan_invariants(_defective_plan(["ALTER TABLE ext_only ADD COLUMN bar text;"]))
    validate_plan_invariants(_defective_plan(
        ["ALTER TABLE ext_only OWNER TO nova;", "COMMENT ON TABLE ext_only IS 'd';"]
    ))


@pytest.mark.parametrize(
    "meta_sql,define_sql",
    [
        ("GRANT USAGE ON SEQUENCE t_id_seq TO r;", "CREATE TABLE t (id SERIAL);"),
        ("REVOKE ALL ON SEQUENCE t_id_seq FROM r;", "CREATE TABLE t (id SERIAL);"),
        ("COMMENT ON SEQUENCE t_id_seq IS 'x';", "CREATE TABLE t (id SERIAL);"),
        ("ALTER SEQUENCE t_id_seq OWNER TO r;", "CREATE TABLE t (id SERIAL);"),
        ("ALTER SEQUENCE t_id_seq OWNED BY t.id;", "CREATE TABLE t (id SERIAL);"),
        ("GRANT USAGE ON SEQUENCE ex_c_seq TO r;",
         "ALTER TABLE ex ADD COLUMN c int GENERATED ALWAYS AS IDENTITY;"),
    ],
    ids=["grant", "revoke", "comment", "alter-owner", "alter-seq-owned-by",
         "grant-vs-addcolumn"],
)
def test_tc866_021_validator_rejects_sequence_meta_before_define(meta_sql, define_sql):
    """TC-866-021: the validator rejects GRANT / REVOKE / COMMENT /
    ALTER SEQUENCE ... OWNER TO / ALTER SEQUENCE ... OWNED BY placed before
    the statement that implicitly creates the target sequence (CREATE TABLE
    SERIAL or AT_AddColumn IDENTITY).

    WHY both ALTER SEQUENCE cases (SE #1664 QA Step 6 defect 1):
    ``OWNER TO`` parses as AlterTableStmt(objtype OBJECT_SEQUENCE) and
    ``OWNED BY`` as AlterSeqStmt (pglast v6.16), so the independent AST
    self-check must route both into sequence_meta_events — it must
    catch every case on its own even with analyze_statement's Gap B
    sequence define disabled, not only via the graph invariant.
    """
    defective = _defective_plan([meta_sql, define_sql])
    with pytest.raises(PlanReorderError) as exc_info:
        validate_plan_invariants(defective)
    assert "Invariant violation" in exc_info.value.message
    assert len(exc_info.value.statements) == 2
    reported = {s["sql"] for s in exc_info.value.statements}
    assert reported == {meta_sql, define_sql}


def _schema_statements() -> list[str]:
    """Extract all top-level statements of database/schema.sql with exact
    text (RawStmt location spans, comment banners included — the same text
    a pgschema plan carries as step SQL)."""
    text = SCHEMA_SQL.read_text()
    raws = pglast.parse_sql(text)
    return [text[r.stmt_location: r.stmt_location + r.stmt_len].strip() + ";" for r in raws]


def test_tc866_022_full_schema_sql_natural_and_reversed():
    """TC-866-022: all schema.sql statements reorder with zero cycles
    in both natural and reversed input order; the strengthened validator
    passes and the SE #1657 / #866 culprit invariants hold on flat indices.

    Count floor (#885 Round 3 derivation): schema.sql carried 3,225 statements
    at c7cea37; removing the 2,082 retired-role GRANT/REVOKE statements
    (cluster-wide role drop, SQLSTATE 42704 staging blocker) leaves 1,143.
    The floor guards against a truncated parse, not an exact census."""
    stmts = _schema_statements()
    assert len(stmts) > 1000, f"unexpected schema.sql statement count: {len(stmts)}"

    for label, ordered in (("natural", list(stmts)), ("reverse", list(reversed(stmts)))):
        plan = _make_plan([_step(s) for s in ordered])
        out = reorder_plan(plan)  # must not raise CycleError
        validate_plan_invariants(out)
        flat = [_strip_comment_banner(s) for s in _flat_sqls(out)]
        assert len(flat) == len(stmts)

        def idx(pred):
            return _first_index(pred, flat)

        # SE #1657 / #866 culprits: every ALTER TABLE <t> and every
        # sequence privilege step on <t>_id_seq follows CREATE TABLE <t>.
        # WHY word boundaries: `tasks_id_seq` is also the SUFFIX of
        # `research_tasks_id_seq`, so a bare substring check would
        # misattribute that grant to the tasks table.
        for table in ("tasks", "channel_transcripts", "agent_model_denylists", "entity_credibility"):
            i_create = idx(lambda s, t=table: s.startswith(f"CREATE TABLE IF NOT EXISTS {t} ") or s.startswith(f"CREATE TABLE IF NOT EXISTS {t}("))
            seq = f"{table}_id_seq"
            for i, s in enumerate(flat):
                if s.startswith(f"ALTER TABLE {table} "):
                    assert i_create < i, (label, table, s[:70])
                if re.search(rf"ON SEQUENCE (?:public\.)?{re.escape(seq)}\b", s):
                    assert i_create < i, (label, table, s[:70])


# ---------------------------------------------------------------------------
# Section 4 — End-to-end live zero-preexisting-application-table apply gate
# ---------------------------------------------------------------------------

# Stand-in for shared_bootstrap_context: schema.sql's agent_bootstrap_context
# VIEW (and plpgsql helpers) reference this nova-local table that is created
# OUT OF BAND (Focus v3 shared-layout migrations 067/068/069, pre-migration
# 010).  The sequence stand-in covers the out-of-band
# agent_bootstrap_context_id_seq privileges schema.sql grants.
STANDIN_DDL = """
CREATE TABLE IF NOT EXISTS shared_bootstrap_context (
    id integer PRIMARY KEY,
    context_type text NOT NULL,
    domain_names text[],
    file_key text NOT NULL,
    content text NOT NULL,
    description text,
    updated_at timestamptz DEFAULT now(),
    updated_by text DEFAULT CURRENT_USER,
    agent_name text,
    priority_rank integer
);
CREATE SEQUENCE IF NOT EXISTS agent_bootstrap_context_id_seq;
"""

# Second out-of-band stand-in (deviation, see module docstring): the ignored
# nova-local table agent_bootstrap_context_local.  schema.sql carries 4
# triggers on it that are NOT covered by the [tables] *_local ignore
# pattern; without the table every production-style database carries
# out-of-band, those trigger steps fail at apply on a missing parent.
LOCAL_STANDIN_DDL = """
CREATE TABLE IF NOT EXISTS agent_bootstrap_context_local (
    id SERIAL,
    context_type text NOT NULL,
    file_key text NOT NULL,
    content text NOT NULL,
    description text,
    updated_at timestamptz DEFAULT now(),
    updated_by text DEFAULT CURRENT_USER,
    agent_name text,
    domain_names text[],
    priority_rank integer,
    CONSTRAINT agent_bootstrap_context_pkey PRIMARY KEY (id),
    CONSTRAINT agent_bootstrap_context_context_type_check CHECK (context_type IN ('UNIVERSAL'::text, 'GLOBAL'::text, 'DOMAIN'::text, 'AGENT'::text, 'SYSTEM'::text)),
    CONSTRAINT chk_domain_no_agent_name CHECK (context_type <> 'DOMAIN'::text OR agent_name IS NULL),
    CONSTRAINT chk_system_file_key CHECK (context_type <> 'SYSTEM'::text OR file_key = 'SYSTEM_PROMPT'::text),
    CONSTRAINT chk_universal_global_no_names CHECK ((context_type <> ALL (ARRAY['UNIVERSAL'::text, 'GLOBAL'::text])) OR agent_name IS NULL AND domain_names IS NULL)
);
"""

# Out-of-band objects that schema.sql touches with privilege/comment
# statements: their ACLs/comments must be converged BEFORE planning, or
# pgschema plan's temporary-schema apply (which resolves them in the
# target DB via --plan-db) mutates the database state between the
# plan-time fingerprint and apply-time fingerprint validation.
_OOB_OBJECTS = {"agent_bootstrap_context_id_seq", "agent_bootstrap_context_local"}


def _grantee_role_names(stmt: Any) -> list[str]:
    """Named grantee roles of a GRANT/REVOKE statement (PUBLIC and the
    session pseudo-roles resolve implicitly and never count)."""
    names: list[str] = []
    for g in getattr(stmt, "grantees", None) or []:
        rolename = getattr(g, "rolename", None)
        if isinstance(rolename, str):
            names.append(rolename)
    return names


def _prepare_scratch_schema_sql(work: Path, existing_roles: set[str]) -> tuple[str, int]:
    """Write a grantee-role-filtered copy of schema.sql into ``work``.

    Drops GRANT/REVOKE statements whose named grantee roles are absent
    from the cluster's pg_roles (queried on the scratch DB), preserving
    every other statement — including ON SEQUENCE grants for existing
    roles such as DBUSER / nova / PUBLIC, so sequence privilege steps
    stay live in the multi-group plan.

    Returns (path to the filtered schema.sql, number of dropped
    statements).  Side effects: writes ``work/schema.sql``.
    """
    text = SCHEMA_SQL.read_text()
    raws = pglast.parse_sql(text)
    kept: list[str] = []
    dropped = 0
    for r in raws:
        stmt = r.stmt
        if stmt.__class__.__name__ == "GrantStmt":
            if any(name not in existing_roles for name in _grantee_role_names(stmt)):
                dropped += 1
                continue
        kept.append(text[r.stmt_location: r.stmt_location + r.stmt_len].strip() + ";")
    out_path = work / "schema.sql"
    out_path.write_text("\n".join(kept) + "\n", encoding="utf-8")
    return str(out_path), dropped


def _oob_convergence_sql(work: Path, existing_roles: set[str]) -> str:
    """Statements from the scratch schema.sql that target out-of-band objects.

    Applying these in the seed converges the out-of-band objects' ACLs and
    comments to the schema's desired state BEFORE planning, so pgschema
    plan's temporary-schema apply cannot mutate the database state
    between the plan-time fingerprint and apply-time validation (see the
    module docstring deviation note).  Role-filtered the same way as the
    plan schema.
    """
    text = (work / "schema.sql").read_text()
    raws = pglast.parse_sql(text)
    parts: list[str] = []
    for r in raws:
        stmt = r.stmt
        cls = stmt.__class__.__name__
        hits: set[str] = set()
        if cls == "GrantStmt":
            for o in getattr(stmt, "objects", None) or []:
                nm = getattr(o, "relname", None)
                if nm:
                    hits.add(nm)
            if any(name not in existing_roles for name in _grantee_role_names(stmt)):
                continue
        elif cls == "CommentStmt":
            obj = getattr(stmt, "object", None)
            if isinstance(obj, tuple):
                names = [n for n in (getattr(x, "sval", None) for x in obj) if n]
                if names:
                    hits.add(names[-1])
        if hits & _OOB_OBJECTS:
            parts.append(text[r.stmt_location: r.stmt_location + r.stmt_len].strip() + ";")
    return "\n".join(parts)


@pytest.fixture(scope="module")
def _applied_empty_schema():
    """Module fixture: an applied zero-preexisting-application-table scratch DB.

    Runs the full TC-866-030 pipeline once (seed out-of-band stand-ins ->
    role-filtered scratch schema.sql -> pgschema plan -> plan_reorder ->
    validate_plan_invariants -> strip_destructive -> plan_check_superuser
    -> pgschema apply) and yields a context namespace with the scratch DB
    name and the work directory so TC-866-030 asserts the catalog and
    TC-866-031 performs the second-plan idempotency check on the same
    applied database before teardown (per the design: TC-866-031 executes
    inside the same scratch-DB context, prior to any scaffold grants).
    Drops the scratch DB unconditionally in teardown.
    """
    check_py = _psycopg2_python()
    if check_py is None:
        pytest.skip("no interpreter with psycopg2 available for plan_check_superuser.py")

    with tempfile.TemporaryDirectory(prefix="pgschema-866-") as work_str:
        work = Path(work_str)
        os.chmod(work, 0o777)  # mirror installer scratch dir perms
        shutil.copy(PGSCHEMA_IGNORE, work / ".pgschemaignore")
        with _scratch_db("empty") as dbname:
            # --- Seed: out-of-band bootstrap stack, converged (see the
            # module docstring deviation note for why agent_bootstrap_
            # context_local and the privilege convergence are required).
            _psql(dbname, STANDIN_DDL)
            _psql(dbname, LOCAL_STANDIN_DDL)
            existing_roles = set(_psql(dbname, "SELECT rolname FROM pg_roles;").stdout.split())
            schema_path, dropped_grants = _prepare_scratch_schema_sql(work, existing_roles)
            converge = _oob_convergence_sql(work, existing_roles)
            if converge.strip():
                _psql(dbname, converge)
            r = _psql(
                dbname,
                "SELECT count(*) FROM information_schema.tables "
                "WHERE table_schema='public' AND table_type='BASE TABLE' "
                "AND table_name NOT IN ('shared_bootstrap_context', 'agent_bootstrap_context_local');",
            )
            # Derivation: 0 preexisting APPLICATION tables — only the two
            # out-of-band stand-ins may exist before planning.
            assert r.stdout.strip() == "0", r.stdout

            # --- Plan (multi-step; measured 1 group / ~959 steps on this
            # schema post-#885 (2,082 retired-role grant statements removed
            # from schema.sql; the pre-#885 measure was ~2,479 steps) —
            # schema.sql contains no CREATE INDEX CONCURRENTLY, see the
            # module docstring deviation note).
            plan_path = str(work / "plan.json")
            _pgschema_plan(dbname, schema_path, plan_path, str(work))
            plan = json.loads(Path(plan_path).read_text())
            plan_steps = sum(len(g["steps"]) for g in plan["groups"])
            assert len(plan["groups"]) >= 1 and plan_steps >= 900, (len(plan["groups"]), plan_steps)

            # --- Reorder + invariant validation (the fix under test).
            reordered_path = str(work / "reordered.json")
            r = subprocess.run(
                [sys.executable, str(PLAN_REORDER_PY), "--plan", plan_path, "--output", reordered_path],
                capture_output=True, text=True,
            )
            assert r.returncode == 0, f"plan_reorder CLI failed: {r.stderr}"
            reordered = json.loads(Path(reordered_path).read_text())
            validate_plan_invariants(reordered)

            # --- strip_destructive (installer pipeline gate).
            filtered_path = str(work / "filtered.json")
            r = subprocess.run(
                [sys.executable, str(STRIP_DESTRUCTIVE_PY), "--plan", reordered_path,
                 "--output", filtered_path, "--db-user", DBUSER, "--dbname", dbname,
                 "--host", PGHOST, "--port", PGPORT],
                capture_output=True, text=True,
            )
            assert r.returncode == 0, f"strip_destructive failed: {r.stderr}"

            # --- Superuser/ownership gate.  On a zero-table database the
            # checker fails closed for steps whose target object does not
            # exist YET because the same plan creates it later (its
            # same-plan relief covers triggers only).  The design intent —
            # "0 superuser/ownership violations" — is asserted as: no
            # superuser-pattern flag, no foreign-owner flag, and every
            # flagged step targets a relation created by this same plan.
            r = subprocess.run(
                [check_py, str(PLAN_CHECK_SUPERUSER_PY), "--plan", filtered_path,
                 "--host", PGHOST, "--port", PGPORT, "--dbname", dbname, "--db-user", DBUSER],
                capture_output=True, text=True,
            )
            flagged_lines = [
                ln for ln in r.stderr.splitlines()
                if ln.strip().startswith("[")
            ]
            for ln in flagged_lines:
                assert "CREATE EXTENSION" not in ln, ln
                assert "EVENT TRIGGER" not in ln, ln
                assert "untrusted LANGUAGE" not in ln, ln
                assert "owned by" not in ln, ln
                assert "SECURITY DEFINER" not in ln, ln
                # Every remaining flag is the fail-closed missing-target
                # class; the target must be created by this same plan.
                m = ln.split("]:")[-1].strip()
                target_table = m.split(":")[0].split(".")[-1]
                creates_target = any(
                    f"CREATE TABLE IF NOT EXISTS {target_table} " in s["sql"]
                    or f"CREATE TABLE IF NOT EXISTS {target_table}(" in s["sql"]
                    for g in reordered["groups"] for s in g["steps"]
                )
                assert creates_target, f"flagged step target {target_table!r} is not created by the plan: {ln}"

            # --- Apply across every group.
            _pgschema_apply(dbname, filtered_path, str(work))

            class _Ctx:
                pass

            ctx = _Ctx()
            ctx.dbname = dbname
            ctx.work = work
            ctx.plan_groups = len(plan["groups"])
            ctx.plan_steps = plan_steps
            ctx.dropped_grants = dropped_grants
            yield ctx


@pytest.mark.skipif(not _LIVE_OK, reason="live PostgreSQL/pgschema not available")
def test_tc866_030_zero_table_full_schema_apply(_applied_empty_schema):
    """TC-866-030: zero-preexisting-application-table full-schema.sql
    pgschema plan -> reorder -> strip -> superuser-gate -> apply pipeline.

    Pass criteria (adapted where the design's premises were factually
    wrong for this schema.sql — see the module docstring deviations):
    multi-step plan, reorder+validate clean, bounded superuser-gate flags,
    apply exit 0, and the post-apply catalog carries every managed table,
    sequence, view and function.
    """
    ctx = _applied_empty_schema
    assert ctx.plan_steps >= 900  # ~959 post-#885 (was ~2,479 pre-#885)

    def psql_at(sql: str) -> str:
        return _psql(ctx.dbname, sql).stdout.strip()

    # 108 non-ignored schema.sql tables + 2 out-of-band stand-ins
    # (shared_bootstrap_context + agent_bootstrap_context_local).
    # Derivation: 109 CreateStmt tables in schema.sql, 1 (*_local) ignored.
    assert psql_at(
        "SELECT count(*) FROM information_schema.tables "
        "WHERE table_schema='public' AND table_type='BASE TABLE';"
    ) == "110"
    # 90 non-ignored implicit schema.sql sequences + agent_bootstrap_context_id_seq
    # stand-in + agent_bootstrap_context_local_id_seq (the seeded *_local SERIAL).
    # Derivation: 91 implicit sequences in schema.sql, 1 (the *_local table's) ignored.
    assert psql_at("SELECT count(*) FROM pg_sequences WHERE schemaname='public';") == "92"
    assert int(psql_at(
        "SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON p.pronamespace=n.oid "
        "WHERE n.nspname='public';"
    )) >= 93
    # Derivation (nova-mind#858/#810, SE #1673; floor lowered in #885):
    # schema.sql's managed function count is 93 = 95 prior baseline
    # - 2 removed #810 guard functions (protect_library_writes,
    # protect_research_writes) + 1 added #858 wrapper
    # (recommended_model_for_domain) - 1 removed #885 stale function
    # (nova_reset_hermes_password, retired role reset helper with a
    # hardcoded credential literal). The floor tracks the MANAGED count so
    # it stays truthful on pgvector-less clusters (template1 without
    # vector contributes 0 unmanaged functions); on THIS cluster
    # template1 carries pgvector and the measured count is ~161 (68
    # unmanaged + 93 managed), comfortably above either floor.
    # All exact counts (BASE TABLE == 110, pg_sequences == 92, views ==
    # 20, pgschema_tmp% == 0) are untouched by the #858/#810 delta.
    # All 20 views, including the two the design names explicitly.
    assert psql_at(
        "SELECT count(*) FROM information_schema.views WHERE table_schema='public';"
    ) == "20"
    for view in ("v_task_tree", "agent_bootstrap_context"):
        assert psql_at(
            f"SELECT count(*) FROM information_schema.views "
            f"WHERE table_schema='public' AND table_name='{view}';"
        ) == "1"
    # No leftover pgschema temporary schemas from the plan/apply cycle.
    assert psql_at(
        "SELECT count(*) FROM information_schema.schemata WHERE schema_name LIKE 'pgschema_tmp%';"
    ) == "0"


@pytest.mark.skipif(not _LIVE_OK, reason="live PostgreSQL/pgschema not available")
def test_tc866_031_second_plan_idempotency_and_smoke(_applied_empty_schema):
    """TC-866-031: post-apply second-plan idempotency + functional smoke.

    Re-planning the applied zero-table scratch DB must produce, after
    reorder + strip, at most the single known CREATE OR REPLACE VIEW
    agent_bootstrap_context out-of-band view re-normalization step
    (documented in TC-864-041).  Then, after temporary DBUSER SELECT
    grants, nextval('tasks_id_seq') and SELECT * FROM v_task_tree run
    with exit 0.
    """
    ctx = _applied_empty_schema
    work = ctx.work
    schema_path = str(work / "schema.sql")

    plan2_path = str(work / "plan2.json")
    _pgschema_plan(ctx.dbname, schema_path, plan2_path, str(work))
    plan2 = json.loads(Path(plan2_path).read_text())
    assert isinstance(plan2["groups"], list)

    reordered2_path = str(work / "reordered2.json")
    r = subprocess.run(
        [sys.executable, str(PLAN_REORDER_PY), "--plan", plan2_path, "--output", reordered2_path],
        capture_output=True, text=True,
    )
    assert r.returncode == 0, f"plan_reorder CLI on second plan failed: {r.stderr}"
    validate_plan_invariants(json.loads(Path(reordered2_path).read_text()))

    filtered2_path = str(work / "filtered2.json")
    r = subprocess.run(
        [sys.executable, str(STRIP_DESTRUCTIVE_PY), "--plan", reordered2_path,
         "--output", filtered2_path, "--db-user", DBUSER, "--dbname", ctx.dbname,
         "--host", PGHOST, "--port", PGPORT],
        capture_output=True, text=True,
    )
    assert r.returncode == 0, f"strip_destructive on second plan failed: {r.stderr}"
    filtered2 = json.loads(Path(filtered2_path).read_text())
    f2_sqls = [_strip_comment_banner(s["sql"]) for g in filtered2["groups"] for s in g["steps"]]
    # Derivation: zero table/sequence/function/index/constraint steps; at
    # most the single known agent_bootstrap_context view re-normalization.
    assert all(
        s.startswith("CREATE OR REPLACE VIEW agent_bootstrap_context") for s in f2_sqls
    ), f"unexpected post-strip steps: {[s[:100] for s in f2_sqls]}"
    assert len(f2_sqls) <= 1, f"more than the single bounded view step: {f2_sqls}"

    # Functional smoke (after temporary scaffold grants — schema.sql
    # revokes the agent's direct SELECT on tasks in production
    # hardening; the grants live only on this scratch DB).
    _psql(ctx.dbname, "GRANT SELECT ON TABLE tasks TO " + _sql_ident(DBUSER) + ";")
    _psql(ctx.dbname, "GRANT USAGE, SELECT ON SEQUENCE tasks_id_seq TO " + _sql_ident(DBUSER) + ";")
    _psql(ctx.dbname, "SELECT nextval('tasks_id_seq');")
    _psql(ctx.dbname, "SELECT * FROM v_task_tree;")


# ---------------------------------------------------------------------------
# Section 5 — Adversarial & malformed inputs
# ---------------------------------------------------------------------------


def test_tc866_040_mixed_case_identifiers():
    """TC-866-040: double-quoted mixed-case table/column identifiers emit
    case-preserved sequence defines and the CREATE orders before both its
    ALTER and the sequence GRANT.

    Deviation (disclosed): the design's grant literal
    ``"MixedCase_Tasks"_"TaskId"_seq`` is not valid PostgreSQL syntax —
    PG16 does not concatenate adjacent identifiers — so the equivalent
    single quoted identifier is used.
    """
    grant = 'GRANT USAGE ON SEQUENCE "MixedCase_Tasks_TaskId_seq" TO r;'
    alter = 'ALTER TABLE public."MixedCase_Tasks" ADD CONSTRAINT "Mixed_Chk" CHECK ("TaskId" > 0);'
    create = ('CREATE TABLE public."MixedCase_Tasks" ("TaskId" SERIAL PRIMARY KEY, '
              '"OtherId" int GENERATED ALWAYS AS IDENTITY);')
    a = analyze_statement(create)
    assert "table:MixedCase_Tasks_TaskId_seq" in a["defines"]
    assert "table:MixedCase_Tasks_OtherId_seq" in a["defines"]
    assert "table:MixedCase_Tasks" in a["defines"]
    out = reorder_plan(_make_plan([_step(grant), _step(alter), _step(create)]))
    sqls = _flat_sqls(out)
    i_create = sqls.index(create)
    assert i_create < sqls.index(alter)
    assert i_create < sqls.index(grant)
    validate_plan_invariants(out)


def test_tc866_041_multi_sequence_table_and_addcolumn_batch():
    """TC-866-041: a table with multiple SERIAL + IDENTITY columns and a
    multi-column AT_AddColumn batch emits exactly the right sequence
    defines, and each GRANT follows the exact statement that creates its
    sequence."""
    grants_create = [f"GRANT USAGE ON SEQUENCE multi_seq_{c}_seq TO r;" for c in "abcd"]
    grants_alter = [f"GRANT USAGE ON SEQUENCE multi_seq_{c}_seq TO r;" for c in "fg"]
    create = ("CREATE TABLE multi_seq (a SMALLSERIAL, b SERIAL, c BIGSERIAL, "
              "d int GENERATED ALWAYS AS IDENTITY, e int);")
    alter = ("ALTER TABLE multi_seq ADD COLUMN f serial, ADD COLUMN g bigint "
             "GENERATED BY DEFAULT AS IDENTITY, ADD COLUMN h text;")
    a = analyze_statement(create)
    for c in "abcd":
        assert f"table:multi_seq_{c}_seq" in a["defines"]
    assert "table:multi_seq_e_seq" not in a["defines"]
    b = analyze_statement(alter)
    for c in "fg":
        assert f"table:multi_seq_{c}_seq" in b["defines"]
    assert "table:multi_seq_h_seq" not in b["defines"]

    plan = _make_plan(
        [_step(g) for g in grants_create]
        + [_step(g) for g in grants_alter]
        + [_step(create), _step(alter)]
    )
    out = reorder_plan(plan)
    sqls = _flat_sqls(out)
    i_create = sqls.index(create)
    i_alter = sqls.index(alter)
    assert i_create < i_alter
    for g in grants_create:
        assert i_create < sqls.index(g), g
    for g in grants_alter:
        assert i_alter < sqls.index(g), g
    validate_plan_invariants(out)


def test_tc866_042_owner_to_followers():
    """TC-866-042: ALTER TABLE ... OWNER TO and ALTER SEQUENCE ... OWNER TO
    both order after the CREATE TABLE that defines the table and its
    implicit sequence."""
    alter_table_owner = "ALTER TABLE owned_t OWNER TO nova;"
    alter_seq_owner = "ALTER SEQUENCE owned_t_id_seq OWNER TO nova;"
    alter_con = "ALTER TABLE owned_t ADD CONSTRAINT c CHECK (id > 0);"
    create = "CREATE TABLE owned_t (id SERIAL PRIMARY KEY);"
    # Derivation: ALTER TABLE ... OWNER TO parses as AlterTableStmt with
    # AT_ChangeOwner (refs={"table:owned_t"}, defines=set()); ALTER
    # SEQUENCE ... OWNER TO parses as AlterTableStmt with objtype
    # OBJECT_SEQUENCE + AT_ChangeOwner (refs={"table:owned_t_id_seq"}).
    a = analyze_statement(alter_table_owner)
    assert a["refs"] == {"table:owned_t"} and a["defines"] == set() and a["alters_table"] is None
    b = analyze_statement(alter_seq_owner)
    assert b["refs"] == {"table:owned_t_id_seq"}
    out = reorder_plan(_make_plan([
        _step(alter_table_owner), _step(alter_seq_owner), _step(alter_con), _step(create),
    ]))
    sqls = _flat_sqls(out)
    i_create = sqls.index(create)
    for follower in (alter_table_owner, alter_seq_owner, alter_con):
        assert i_create < sqls.index(follower), follower
    validate_plan_invariants(out)


def test_tc866_043_adversarial_literals_and_comments():
    """TC-866-043: string literals and comments mentioning fake SERIAL /
    ALTER TABLE / _seq names never produce defines or refs."""
    a = analyze_statement(
        "CREATE TABLE lit_t (id int DEFAULT 1, note text DEFAULT "
        "'id SERIAL ALTER TABLE fake_t GRANT ON SEQUENCE fake_t_id_seq'); "
        "-- SERIAL fake_comment_seq"
    )
    assert a["defines"] == {"table:lit_t", "column:lit_t.id", "column:lit_t.note"}
    assert not any("_seq" in d for d in a["defines"])
    assert not any("fake_t" in d for d in a["defines"] | a["refs"])
    assert "table:fake_t" not in a["refs"] and "table:fake_t_id_seq" not in a["refs"]


class _FakeColumnDef:
    """Minimal synthetic ColumnDef stand-in for defensive-attribute tests."""

    def __init__(self, **attrs):
        self.__dict__.update(attrs)


def test_tc866_044_malformed_inputs_defensive_guards():
    """TC-866-044: synthetic/malformed ColumnDef nodes and empty or
    comment-only SQL never crash the helpers; malformed plan JSON / SQL
    exit cleanly via the documented CLI exit classes."""
    # (a) Synthetic ColumnDef guards: None typeName / empty names / None
    # constraints -> None, zero AttributeError/IndexError.
    assert _column_auto_sequence_name("t", None) is None
    assert _column_auto_sequence_name(None, None) is None
    assert _column_auto_sequence_name(
        "t", _FakeColumnDef(colname="c", typeName=None, constraints=None)
    ) is None
    assert _column_auto_sequence_name(
        "t", _FakeColumnDef(colname=None, typeName=_FakeColumnDef(names=[]), constraints=None)
    ) is None
    assert _column_auto_sequence_name(
        "t",
        _FakeColumnDef(
            colname="c",
            typeName=_FakeColumnDef(names=[]),
            constraints=None,
        ),
    ) is None
    # A SERIAL spelling on a node without constraints still works.
    assert _column_auto_sequence_name(
        "t",
        _FakeColumnDef(
            colname="c",
            typeName=_FakeColumnDef(names=[_FakeColumnDef(sval="SERIAL")]),
            constraints=None,
        ),
    ) == "t_c_seq"

    # Empty and comment-only SQL: empty defines/refs, no exception.
    for sql in ("", "-- empty"):
        a = analyze_statement(sql)
        assert a["defines"] == set() and a["refs"] == set()

    # (b) Malformed plan JSON: sql:null / sql:42 / missing sql -> exit 2.
    for step_json in ('{"sql": null}', '{"sql": 42}', '{"type": "table"}'):
        raw = (
            '{"version":"1.0.0","pgschema_version":"1.7.2",'
            '"source_fingerprint":{"hash":"x"},'
            f'"groups":[{{"steps":[{step_json}]}}]}}'
        )
        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f:
            f.write(raw)
            plan_path = f.name
        try:
            r = subprocess.run(
                [sys.executable, str(PLAN_REORDER_PY), "--plan", plan_path, "--output", "/dev/null"],
                capture_output=True, text=True,
            )
            assert r.returncode == 2
            assert r.stderr.startswith("ERROR:")
            assert "Traceback" not in r.stderr
            with pytest.raises(PlanFormatError):
                reorder_plan(json.loads(raw))
        finally:
            os.unlink(plan_path)

    # Unparseable SQL -> ParseError (CLI exit 3).
    with pytest.raises(ParseError):
        reorder_plan(_make_plan([_step("SELECT FROM WHERE ???;")]))
    _run_cli(_make_plan([_step("SELECT FROM WHERE ???;")]), expect=3)

    # Hard FK cycle -> CycleError (CLI exit 4), never a traceback.
    cycle_plan = _make_plan([
        _step("ALTER TABLE a ADD CONSTRAINT fk_a FOREIGN KEY (b_id) REFERENCES b(id);"),
        _step("ALTER TABLE b ADD CONSTRAINT fk_b FOREIGN KEY (a_id) REFERENCES a(id);"),
    ])
    with pytest.raises(CycleError):
        reorder_plan(cycle_plan)
    _run_cli(cycle_plan, expect=4)
