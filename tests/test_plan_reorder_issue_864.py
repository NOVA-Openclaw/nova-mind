"""Test suite for nova-mind#864 (+ bundled #862): plan_reorder.py SQL/PLpgSQL
function dependencies, RETURNS TABLE signatures, multi-overload ordering and
SCC soft cycle-breaking.

Implements the 25 test cases TC-864-001..007, 010..013, 020..023, 030..035,
040..042 and 050..055 from tests/TEST-CASES-ISSUE-864.md (SE Run #1661,
Step 3 test design by Gem; TC-864-050 is implemented as the TC-42 fixture
fix in tests/test_plan_reorder_chunk2.py, per that document's Section 8).

Safety gates (Section 0.2 of the design doc):

* Zero production DB access: live tests create isolated scratch databases
  named ``nova_mind_864_<test>_<pid>_<rand>``, pass ``--plan-db
  "$SCRATCH_DB"`` (with ``--plan-host``) on every ``pgschema plan`` call, and
  drop the scratch DB unconditionally in ``finally``.  The maintenance
  ``postgres`` database is touched only for createdb/dropdb plumbing.
* Scratch DB user: ``${PGUSER:-$(whoami)}`` (``getpass.getuser()``).
* No secrets-bearing files are read anywhere in this suite.

Live tests (TC-864-041/042) skip when psql/pgschema or the local PostgreSQL
server is unavailable, mirroring the established bats-suite pattern.
"""

from __future__ import annotations

import getpass
import json
import os
import secrets
import shutil
import subprocess
import sys
import tempfile
from contextlib import contextmanager
from pathlib import Path

import pytest

from database.plan_reorder import (
    CycleError,
    ParseError,
    PlanFormatError,
    PlanReorderError,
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
# bats live tests' `-U nova` convention when run as the nova unix user.
DBUSER = os.environ.get("PGUSER") or getpass.getuser()
PGHOST = os.environ.get("PGHOST", "localhost")
# Derivation: PGPORT env or the PostgreSQL default 5432 (matches the
# installer's "${PGPORT:-5432}").
PGPORT = os.environ.get("PGPORT", "5432")


def _sql_ident(name: str) -> str:
    """Render ``name`` as a double-quoted SQL identifier.

    WHY: PostgreSQL role names may contain hyphens (e.g. the peer QA unix
    user ``nova-staging``), but an unquoted hyphenated identifier is a
    syntax error (``syntax error at or near "-"``).  Double-quoted
    identifiers admit hyphens; embedded double quotes are escaped by
    doubling, per the SQL standard.  Inputs: the raw identifier.
    Returns: the quoted identifier text.  Side effects: none.
    (QA staging Step 7 portability fix, SE Run #1661 fix loop #2.)
    """
    return '"' + name.replace('"', '""') + '"'


def _make_plan(steps: list[dict]) -> dict:
    """Build a minimal valid v1.0.0 pgschema plan around the given steps."""
    return {
        "version": "1.0.0",
        "pgschema_version": "1.7.2",
        "created_at": "2026-01-01T00:00:00Z",
        "source_fingerprint": {"hash": "test-hash-864"},
        "groups": [{"steps": steps}],
    }


def _step(sql: str, **extra) -> dict:
    return {"sql": sql, "type": "table", "operation": "create", "path": "public.x", **extra}


def _flat_sqls(plan: dict) -> list[str]:
    return [s["sql"] for g in plan["groups"] for s in g["steps"]]


def _first_index(pred, sqls: list[str]) -> int:
    """Index of the first SQL matching pred; AssertionError if absent."""
    for i, s in enumerate(sqls):
        if pred(s):
            return i
    raise AssertionError("matching statement not found in plan output")


def _strip_comment_banner(sql: str) -> str:
    """Drop leading pg_dump `--` banner lines so startswith() checks work.

    RawStmt.stmt_location spans include the preceding comment banner, which
    is exactly the text a real pgschema plan carries as step SQL.
    """
    lines = [l for l in sql.splitlines() if not l.lstrip().startswith("--")]
    return "\n".join(lines).strip()


def _run_cli(plan: dict, expect: int = 0) -> tuple[int, str, str]:
    """Run the plan_reorder CLI on a plan dict; return (exit, stdout, stderr)."""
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
            ["psql", "-U", DBUSER, "-h", PGHOST, "-p", PGPORT, "-d", "postgres", "-AtAc", "SELECT 1"],
            capture_output=True, text=True, timeout=15,
        )
        return r.returncode == 0
    except Exception:
        return False


def _psycopg2_python() -> str | None:
    """An interpreter that can import psycopg2, for plan_check_superuser.py.

    The nova-mind venv (pglast/pytest) lacks psycopg2; the system python
    has it.  Returns None when no candidate interpreter works (test skips).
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
    """Create/drop an isolated scratch DB named nova_mind_864_<tag>_<pid>_<rand>.

    The database is dropped unconditionally in ``finally`` so a failed test
    never leaks a scratch DB behind.  Yields the database name.
    """
    dbname = f"nova_mind_864_{test_tag}_{os.getpid()}_{secrets.token_hex(4)}"
    subprocess.run(["createdb", "-U", DBUSER, dbname], check=True, capture_output=True)
    try:
        yield dbname
    finally:
        # Unconditional drop: cleanup must run on success AND failure paths.
        subprocess.run(["dropdb", "-U", DBUSER, dbname], capture_output=True)


def _psql(dbname: str, sql: str, *, check: bool = True) -> subprocess.CompletedProcess:
    """Run one SQL string on the scratch DB via psql; check=True asserts exit 0."""
    r = subprocess.run(
        ["psql", "-U", DBUSER, "-h", PGHOST, "-p", PGPORT, "-d", dbname,
         "-v", "ON_ERROR_STOP=1", "-q", "-tA", "-c", sql],
        capture_output=True, text=True,
    )
    if check:
        assert r.returncode == 0, f"psql failed ({r.returncode}): {r.stderr[-2000:]}"
    return r


def _pgschema_plan(dbname: str, schema_file: str, out_file: str, cwd: str) -> None:
    """Run the installer's pgschema plan invocation against a scratch DB.

    Mirrors agent-install.sh PGSCHEMA_CONN_ARGS + PGSCHEMA_PLAN_ARGS:
    --plan-db "$SCRATCH_DB" with --plan-host so pgschema's temporary-schema
    apply resolves out-of-band objects in the target database, exactly as
    production planning does.
    """
    cmd = [
        "pgschema", "plan",
        "--host", PGHOST, "--port", PGPORT, "--user", DBUSER, "--db", dbname,
        "--plan-host", PGHOST, "--plan-port", PGPORT, "--plan-db", dbname, "--plan-user", DBUSER,
        "--schema", "public", "--file", schema_file, "--output-json", out_file, "--no-color",
    ]
    r = subprocess.run(cmd, capture_output=True, text=True, cwd=cwd)
    assert r.returncode == 0, f"pgschema plan failed ({r.returncode}): {r.stdout[-1500:]} {r.stderr[-800:]}"


def _pgschema_apply(dbname: str, plan_file: str, cwd: str) -> None:
    """Run the installer's pgschema apply invocation (must exit 0)."""
    cmd = [
        "pgschema", "apply", "--host", PGHOST, "--port", PGPORT, "--user", DBUSER,
        "--db", dbname, "--schema", "public", "--plan", plan_file, "--auto-approve", "--no-color",
    ]
    r = subprocess.run(cmd, capture_output=True, text=True, cwd=cwd)
    assert r.returncode == 0, f"pgschema apply failed ({r.returncode}): {r.stdout[-1500:]} {r.stderr[-800:]}"


def _plan_step_count(plan: dict) -> int:
    return sum(len(g["steps"]) for g in (plan.get("groups") or []))


def _plan_flat_sqls(plan: dict) -> list[str]:
    return [s["sql"] for g in (plan.get("groups") or []) for s in g["steps"]]


# ---------------------------------------------------------------------------
# Section 1 — Generic pglast traversal & SelectStmt scope/CTE/set-op
# ---------------------------------------------------------------------------


def test_tc864_001_range_function_from_clause():
    """TC-864-001: RangeFunction in FROM (exact build_skills_xml shape).

    The table-function alias `s` must not fabricate table:s / column:s.*
    refs, while the called function itself is a real dependency.
    """
    analysis = analyze_statement(
        """
        CREATE OR REPLACE FUNCTION build_skills_xml(
            p_agent_name text
        )
        RETURNS text
        LANGUAGE sql
        STABLE
        AS $$
            SELECT '<available_skills>' || E'\n' ||
                string_agg(
                    '  <skill>' || E'\n' ||
                    '    <name>' || s.skill_name || '</name>' || E'\n' ||
                    '    <description>' || s.description || '</description>' || E'\n' ||
                    CASE WHEN s.location_path IS NOT NULL
                         THEN '    <location>' || s.location_path || '</location>' || E'\n'
                         ELSE ''
                    END ||
                    '  </skill>',
                    E'\n'
                ) || E'\n' ||
                '</available_skills>'
            FROM get_agent_skills(p_agent_name) s
            WHERE s.enabled = TRUE;
        $$;
        """
    )
    # Derivation: 1 IN param `p_agent_name text` -> identity (text);
    # RETURNS text contributes no TABLE-mode parameters.
    assert analysis["defines"] == {"function:build_skills_xml(text)"}
    assert "function:get_agent_skills" in analysis["refs"]
    assert "table:s" not in analysis["refs"]
    assert not any(r.startswith("column:s.") for r in analysis["refs"])
    assert analysis["func_language"] == "sql"


def test_tc864_002_lateral_range_function_and_ambiguity_guard():
    """TC-864-002: CROSS JOIN LATERAL + column-list alias (ai_model_param_issues
    shape); the None sentinel must keep unqualified columns from falsely
    resolving to the single real table."""
    view_a = analyze_statement(
        """
        CREATE OR REPLACE VIEW ai_model_param_issues AS
         SELECT m.model_id,
            k.key AS param,
            k.value #>> '{}'::text[] AS desired,
            (m.capabilities -> 'valid'::text) -> k.key AS valid_values,
            m.capabilities_gateway_version
           FROM ai_models m
             CROSS JOIN LATERAL jsonb_each(m.default_params) k(key, value)
          WHERE k.key = 'thinking'::text AND m.capabilities IS NOT NULL AND jsonb_typeof((m.capabilities -> 'valid'::text) -> 'thinking'::text) = 'array'::text AND NOT ((m.capabilities -> 'valid'::text) -> 'thinking'::text) ? (k.value #>> '{}'::text[]);
        """
    )
    for expected in (
        "table:ai_models",
        "column:ai_models.model_id",
        "column:ai_models.default_params",
        "column:ai_models.capabilities",
        "column:ai_models.capabilities_gateway_version",
    ):
        assert expected in view_a["refs"], f"missing {expected}"
    assert "table:k" not in view_a["refs"]
    assert not any(r.startswith("column:k.") for r in view_a["refs"])

    view_b = analyze_statement(
        "CREATE VIEW v_lat AS SELECT model_id, key "
        "FROM ai_models m CROSS JOIN LATERAL jsonb_each(m.default_params) k(key, value);"
    )
    # With two range sources in scope (ai_models + the None sentinel for the
    # lateral), the unqualified `key` must NOT resolve to ai_models.
    assert "column:ai_models.key" not in view_b["refs"]


def test_tc864_003_scalar_calls_in_expressions():
    """TC-864-003: function calls inside WHERE NOT / COALESCE / CASE WHEN
    (exact get_next_coder_issue shape + synthetic expression view)."""
    a = analyze_statement(
        """
        CREATE OR REPLACE FUNCTION get_next_coder_issue()
        RETURNS TABLE(id integer, repo text, issue_number integer, title text)
        LANGUAGE sql
        VOLATILE
        AS $$
          SELECT id, repo, issue_number, title
          FROM git_issue_queue
          WHERE status = 'tests_approved'
            AND NOT should_skip_issue(COALESCE(labels, '{}'))
          ORDER BY priority DESC, created_at
          LIMIT 1;
        $$;
        """
    )
    # Derivation: RETURNS TABLE with 0 IN params -> identity ().
    assert a["defines"] == {"function:get_next_coder_issue()"}
    assert "table:git_issue_queue" in a["refs"]
    assert "column:git_issue_queue.labels" in a["refs"]
    assert "function:should_skip_issue" in a["refs"]
    # coalesce is a built-in expression, never a user function dependency.
    assert "function:coalesce" not in a["refs"]

    b = analyze_statement(
        "CREATE VIEW v_expr AS SELECT CASE WHEN fn_cond(a) THEN "
        "COALESCE(fn_then(b), fn_def()) ELSE fn_else(c) END FROM tbl;"
    )
    for expected in (
        "table:tbl", "column:tbl.a", "column:tbl.b", "column:tbl.c",
        "function:fn_cond", "function:fn_then", "function:fn_def", "function:fn_else",
    ):
        assert expected in b["refs"], f"missing {expected}"


def test_tc864_004_set_operations():
    """TC-864-004: UNION/UNION ALL/INTERSECT/EXCEPT branches are all visited;
    the set-op subquery alias (`combined`) is suppressed."""
    u3 = analyze_statement(
        "CREATE VIEW v_u3 AS SELECT a FROM t1 WHERE fn1(a) > 0 "
        "UNION ALL SELECT b FROM t2 INTERSECT SELECT c FROM t3 "
        "EXCEPT SELECT d FROM t4;"
    )
    for expected in (
        "table:t1", "table:t2", "table:t3", "table:t4",
        "column:t1.a", "column:t2.b", "column:t3.c", "column:t4.d",
        "function:fn1",
    ):
        assert expected in u3["refs"], f"missing {expected}"

    srt = analyze_statement(
        """
        CREATE OR REPLACE FUNCTION search_research_text(
            search_query text,
            result_limit integer DEFAULT 20
        )
        RETURNS TABLE(source_type text, source_id integer, title text, content_snippet text, rank real)
        LANGUAGE plpgsql
        VOLATILE
        AS $$
        BEGIN
            RETURN QUERY
            SELECT * FROM (
                SELECT 'task'::TEXT, rt.id, rt.title, LEFT(rt.query, 300),
                       ts_rank(rt.search_vector, plainto_tsquery('english', search_query))
                FROM research_tasks rt
                WHERE rt.search_vector @@ plainto_tsquery('english', search_query)
                UNION ALL
                SELECT 'finding'::TEXT, rf.id, rf.finding_type::TEXT, LEFT(rf.content, 300),
                       ts_rank(rf.search_vector, plainto_tsquery('english', search_query))
                FROM research_findings rf
                WHERE rf.search_vector @@ plainto_tsquery('english', search_query)
                  AND rf.is_current = true
                UNION ALL
                SELECT 'conclusion'::TEXT, rc.id, rc.title, LEFT(rc.summary, 300),
                       ts_rank(rc.search_vector, plainto_tsquery('english', search_query))
                FROM research_conclusions rc
                WHERE rc.search_vector @@ plainto_tsquery('english', search_query)
                  AND rc.is_current = true
            ) combined
            ORDER BY rank DESC
            LIMIT result_limit;
        END;
        $$;
        """
    )
    for expected in ("table:research_tasks", "table:research_findings", "table:research_conclusions"):
        assert expected in srt["refs"], f"missing {expected}"
    assert "table:combined" not in srt["refs"]


def test_tc864_005_with_and_recursive_ctes():
    """TC-864-005: WITH/WITH RECURSIVE CTE suppression on views, SQL functions
    and plpgsql multi-CTE chains, plus DML WITH (UPDATE ... FROM <cte>)."""
    vtt = analyze_statement(
        """
        CREATE OR REPLACE VIEW v_task_tree AS
         WITH RECURSIVE task_hierarchy AS (
                 SELECT tasks.id,
                    tasks.title,
                    0 AS depth,
                    ARRAY[tasks.id] AS path
                   FROM tasks
                  WHERE tasks.parent_task_id IS NULL
                UNION ALL
                 SELECT t.id,
                    t.title,
                    th.depth + 1,
                    th.path || t.id
                   FROM tasks t
                     JOIN task_hierarchy th ON t.parent_task_id = th.id
                )
         SELECT id, title FROM task_hierarchy;
        """
    )
    assert "table:tasks" in vtt["refs"]
    assert "table:task_hierarchy" not in vtt["refs"]
    assert not any(r.startswith("column:task_hierarchy") for r in vtt["refs"])

    grtt = analyze_statement(
        """
        CREATE OR REPLACE FUNCTION get_research_tag_tree(
            root_tag_id integer
        )
        RETURNS TABLE(id integer, name varchar, slug varchar, depth integer)
        LANGUAGE sql
        VOLATILE
        AS $$
        WITH RECURSIVE tag_tree AS (
            SELECT rt.id, rt.name, rt.slug, 0 AS depth
            FROM research_tags rt WHERE rt.id = root_tag_id
            UNION ALL
            SELECT t.id, t.name, t.slug, tt.depth + 1
            FROM research_tags t
            JOIN tag_tree tt ON t.parent_id = tt.id
        )
        SELECT * FROM tag_tree;
        $$;
        """
    )
    assert "table:research_tags" in grtt["refs"]
    assert "table:tag_tree" not in grtt["refs"]
    assert not any(r.startswith("column:tag_tree") for r in grtt["refs"])

    # roll_d100: exact multi-CTE chain from schema.sql (pop -> counts ->
    # admit -> eligible -> target) plus the inline `ranked` subselect.
    import re
    schema_text = SCHEMA_SQL.read_text()
    m = re.search(
        r"CREATE OR REPLACE FUNCTION roll_d100\(\).*?\nEND;\n\$\$;",
        schema_text, re.S,
    )
    assert m is not None, "roll_d100 not found in schema.sql"
    rd = analyze_statement(m.group(0))
    assert "table:motivation_d100" in rd["refs"]
    for cte in ("pop", "counts", "admit", "eligible", "target", "ranked"):
        assert f"table:{cte}" not in rd["refs"], f"fake table:{cte} ref leaked"

    dml = analyze_statement(
        "CREATE FUNCTION dml_cte() RETURNS void LANGUAGE sql AS $$ "
        "WITH src AS (SELECT id FROM base_t) "
        "UPDATE target_t SET x = 1 FROM src WHERE target_t.id = src.id; $$;"
    )
    assert "table:base_t" in dml["refs"]
    assert "table:target_t" in dml["refs"]
    assert "table:src" not in dml["refs"]


def test_tc864_006_sublink_and_range_subselect_scope():
    """TC-864-006: EXISTS/IN/scalar subqueries and FROM (SELECT ...) keep
    their own scope; subquery aliases never leak phony table refs."""
    vs = analyze_statement(
        "CREATE VIEW v_sub AS SELECT sub.x, "
        "(SELECT fn_scalar(s.val) FROM t_scalar s LIMIT 1) AS sv "
        "FROM (SELECT a AS x FROM t_sub) sub "
        "WHERE EXISTS (SELECT 1 FROM t_inner WHERE inner_col = sub.x) "
        "AND sub.x IN (SELECT id FROM t_in);"
    )
    for expected in (
        "table:t_sub", "column:t_sub.a",
        "table:t_scalar", "column:t_scalar.val", "function:fn_scalar",
        "table:t_inner", "column:t_inner.inner_col",
        "table:t_in", "column:t_in.id",
    ):
        assert expected in vs["refs"], f"missing {expected}"
    for forbidden in ("table:sub", "table:s"):
        assert forbidden not in vs["refs"], f"phony {forbidden} leaked"
    assert not any(r.startswith("column:sub.") for r in vs["refs"])


def test_tc864_007_columndef_type_filter():
    """TC-864-007: built-in/extension column types never pollute refs
    (TC-04/TC-59 preserved) while custom enum column types do emit type:."""
    a = analyze_statement("ALTER TABLE foo ADD COLUMN bar text;")
    assert a["refs"] == set()

    b = analyze_statement("CREATE TABLE embeddings (id serial, embedding vector(1536));")
    assert "type:vector" not in b["refs"]
    assert "type:serial" not in b["refs"]

    c = analyze_statement("CREATE TABLE t_enum (id int, kind custom_mode_enum);")
    assert "type:custom_mode_enum" in c["refs"]

    # The custom-enum ref must actually order CREATE TYPE ahead of the table.
    plan = _make_plan([
        _step("CREATE TABLE t_enum (id int, kind custom_mode_enum);"),
        _step("CREATE TYPE custom_mode_enum AS ENUM ('a', 'b');"),
    ])
    out = reorder_plan(plan)
    sqls = _flat_sqls(out)
    assert sqls.index("CREATE TYPE custom_mode_enum AS ENUM ('a', 'b');") < sqls.index(
        "CREATE TABLE t_enum (id int, kind custom_mode_enum);"
    )
    validate_plan_invariants(out)


# ---------------------------------------------------------------------------
# Section 2 — RETURNS TABLE / OUT parameter signature identity
# ---------------------------------------------------------------------------


def test_tc864_010_returns_table_one_in_param_plus_metadata_followers():
    """TC-864-010: 14-col RETURNS TABLE with 1 IN param yields the 1-arg
    identity; CREATE precedes COMMENT/GRANT/ALTER OWNER followers."""
    create_sql = (
        "CREATE OR REPLACE FUNCTION get_agent_skills(p_agent_name text) "
        "RETURNS TABLE(skill_name text, description text, source_type text, "
        "domain_name text, location_path text, instructions text, emoji text, "
        "requires_bins text[], requires_any_bins text[], requires_env text[], "
        "requires_config text[], primary_env text, requires_os text[], "
        "enabled boolean) LANGUAGE sql STABLE AS $$ "
        "SELECT s.skill_name, s.description, s.source_type, s.domain_name, "
        "s.location_path, s.instructions, s.emoji, s.requires_bins, "
        "s.requires_any_bins, s.requires_env, s.requires_config, "
        "s.primary_env, s.requires_os, s.enabled FROM skills s "
        "WHERE s.enabled = TRUE; $$;"
    )
    analysis = analyze_statement(create_sql)
    # Derivation: 1 IN param (text); all 14 TABLE-mode columns excluded.
    assert analysis["defines"] == {"function:get_agent_skills(text)"}

    plan = _make_plan([
        _step("GRANT EXECUTE ON FUNCTION get_agent_skills(text) TO gem;", operation="grant"),
        _step("COMMENT ON FUNCTION get_agent_skills(text) IS 'docs';", operation="create"),
        _step("ALTER FUNCTION get_agent_skills(text) OWNER TO nova;", operation="alter"),
        _step(create_sql),
    ])
    out = reorder_plan(plan)
    sqls = _flat_sqls(out)
    i_create = sqls.index(create_sql)
    assert i_create < sqls.index("COMMENT ON FUNCTION get_agent_skills(text) IS 'docs';")
    assert i_create < sqls.index("GRANT EXECUTE ON FUNCTION get_agent_skills(text) TO gem;")
    assert i_create < sqls.index("ALTER FUNCTION get_agent_skills(text) OWNER TO nova;")
    validate_plan_invariants(out)


def test_tc864_011_returns_table_zero_in_params():
    """TC-864-011: 15-col RETURNS TABLE with 0 IN params -> identity () with
    CREATE before COMMENT and GRANT."""
    create_sql = (
        "CREATE OR REPLACE FUNCTION roll_d100() "
        "RETURNS TABLE(roll integer, task_name varchar, task_description text, "
        "workflow_id integer, skill_name varchar, tool_name varchar, "
        "difficulty varchar, energy_required varchar, estimated_minutes integer, "
        "times_rolled integer, times_completed integer, last_rolled timestamp, "
        "last_completed timestamp, notes text, is_populate_me boolean) "
        "LANGUAGE plpgsql VOLATILE AS $$ BEGIN "
        "RETURN QUERY SELECT 1, 'x', 'y', 1, 's', 't', 'easy', 'low', 5, 0, 0, "
        "now(), now(), 'n', false; END; $$;"
    )
    analysis = analyze_statement(create_sql)
    # Derivation: 0 IN params -> empty input signature.
    assert analysis["defines"] == {"function:roll_d100()"}

    plan = _make_plan([
        _step("COMMENT ON FUNCTION roll_d100() IS 'd100';", operation="create"),
        _step("GRANT EXECUTE ON FUNCTION roll_d100() TO nova;", operation="grant"),
        _step(create_sql),
    ])
    out = reorder_plan(plan)
    sqls = _flat_sqls(out)
    i_create = sqls.index(create_sql)
    assert i_create < sqls.index("COMMENT ON FUNCTION roll_d100() IS 'd100';")
    assert i_create < sqls.index("GRANT EXECUTE ON FUNCTION roll_d100() TO nova;")


def test_tc864_012_all_six_parameter_modes():
    """TC-864-012: OUT excluded; IN/INOUT/DEFAULT/VARIADIC kept, matching the
    ObjectWithArgs identity of the COMMENT statement."""
    create_sql = (
        "CREATE FUNCTION mixed_modes(IN a integer, OUT b custom_out_enum, "
        "INOUT c bigint, d varchar DEFAULT 'x', VARIADIC e text[]) "
        "RETURNS record LANGUAGE sql AS $$ SELECT 'ok'::custom_out_enum, $2 $$;"
    )
    analysis = analyze_statement(create_sql)
    # Derivation: integer -> int4, bigint -> int8 (catalog names kept for
    # signatures by _type_name_for_signature), varchar kept, text[] keeps
    # its array bound; OUT b excluded entirely.
    assert analysis["defines"] == {"function:mixed_modes(int4,int8,varchar,text[])"}
    comment = analyze_statement(
        "COMMENT ON FUNCTION mixed_modes(integer, bigint, varchar, VARIADIC text[]) IS 'm';"
    )
    assert comment["refs"] == {"function:mixed_modes(int4,int8,varchar,text[])"}


def test_tc864_013_custom_types_in_out_and_table_params():
    """TC-864-013: custom enums in OUT params and RETURNS TABLE columns still
    emit type: refs, ordering their CREATE TYPE first."""
    f_tbl = (
        "CREATE FUNCTION f_tbl(p int) RETURNS TABLE(id int, cls mutability_class_enum) "
        "LANGUAGE sql AS $$ SELECT p, NULL::mutability_class_enum; $$;"
    )
    f_out = (
        "CREATE FUNCTION f_out(p int, OUT cls assertion_intent_enum) "
        "LANGUAGE sql AS $$ SELECT NULL::assertion_intent_enum; $$;"
    )
    a = analyze_statement(f_tbl)
    b = analyze_statement(f_out)
    assert "type:mutability_class_enum" in a["refs"]
    assert "type:assertion_intent_enum" in b["refs"]

    plan = _make_plan([
        _step(f_tbl),
        _step(f_out),
        _step("CREATE TYPE mutability_class_enum AS ENUM ('slow_changing', 'fast_changing');"),
        _step("CREATE TYPE assertion_intent_enum AS ENUM ('none', 'logical');"),
    ])
    out = reorder_plan(plan)
    sqls = _flat_sqls(out)
    assert sqls.index("CREATE TYPE mutability_class_enum AS ENUM ('slow_changing', 'fast_changing');") < sqls.index(f_tbl)
    assert sqls.index("CREATE TYPE assertion_intent_enum AS ENUM ('none', 'logical');") < sqls.index(f_out)
    validate_plan_invariants(out)


# ---------------------------------------------------------------------------
# Section 3 — Multi-overload ordering, DROP reverse edges, self-recursion
# ---------------------------------------------------------------------------


def test_tc864_020_multi_overload_resolution():
    """TC-864-020: a caller of 2 overloads orders after BOTH providers."""
    plan = _make_plan([
        _step("CREATE FUNCTION a_caller() RETURNS int LANGUAGE sql AS $$ SELECT z_helper(1) + z_helper('a'); $$;"),
        _step("CREATE FUNCTION z_helper(x text) RETURNS int LANGUAGE sql AS $$ SELECT length(x); $$;"),
        _step("CREATE FUNCTION z_helper(x int) RETURNS int LANGUAGE sql AS $$ SELECT x + 1; $$;"),
    ])
    out = reorder_plan(plan)
    sqls = _flat_sqls(out)
    i_text = sqls.index("CREATE FUNCTION z_helper(x text) RETURNS int LANGUAGE sql AS $$ SELECT length(x); $$;")
    i_int = sqls.index("CREATE FUNCTION z_helper(x int) RETURNS int LANGUAGE sql AS $$ SELECT x + 1; $$;")
    i_caller = sqls.index("CREATE FUNCTION a_caller() RETURNS int LANGUAGE sql AS $$ SELECT z_helper(1) + z_helper('a'); $$;")
    # BOTH overloads precede the caller; relative input order preserved.
    assert i_text < i_caller and i_int < i_caller
    assert [i_text, i_int, i_caller] == [0, 1, 2]
    validate_plan_invariants(out)


def test_tc864_021_overload_chain_skips_self_edge():
    """TC-864-021: 5-arg wrapper overload called by the 1-arg sibling; the
    provider_idx == idx self-edge is skipped so no cycle forms."""
    wrap1 = "CREATE FUNCTION wrap_fn(a int) RETURNS int LANGUAGE sql AS $$ SELECT wrap_fn(a, 0); $$;"
    wrap2 = "CREATE FUNCTION wrap_fn(a int, b int) RETURNS int LANGUAGE sql AS $$ SELECT a + b; $$;"
    plan = _make_plan([_step(wrap1), _step(wrap2)])
    out = reorder_plan(plan)
    sqls = _flat_sqls(out)
    assert sqls.index(wrap2) < sqls.index(wrap1)
    validate_plan_invariants(out)


def test_tc864_022_direct_self_recursion_sql_and_plpgsql():
    """TC-864-022: self-recursive LANGUAGE sql and plpgsql functions never
    raise CycleError (self-edges are omitted)."""
    for sql in (
        "CREATE FUNCTION fact_sql(n int) RETURNS int LANGUAGE sql AS $$ SELECT CASE WHEN n <= 1 THEN 1 ELSE n * fact_sql(n - 1) END; $$;",
        "CREATE FUNCTION fact_pl(n int) RETURNS int LANGUAGE plpgsql AS $$ BEGIN IF n <= 1 THEN RETURN 1; END IF; RETURN n * fact_pl(n - 1); END; $$;",
    ):
        out = reorder_plan(_make_plan([_step(sql)]))
        validate_plan_invariants(out)


def test_tc864_023_drop_function_bare_name_reverse_dependency():
    """TC-864-023: DROP FUNCTION f(sig) reverse-matches dependents whose
    obj_deps hold bare `function:f` call-site refs."""
    drop_gas = "DROP FUNCTION get_agent_skills(text);"
    create_bsx = (
        "CREATE FUNCTION build_skills_xml(p text) RETURNS text LANGUAGE sql "
        "AS $$ SELECT * FROM get_agent_skills(p); $$;"
    )
    drop_bsx = "DROP FUNCTION build_skills_xml(text);"
    plan = _make_plan([
        _step(drop_gas, operation="drop"),
        _step(create_bsx),
        _step(drop_bsx, operation="drop"),
    ])
    out = reorder_plan(plan)
    sqls = [s["sql"] for g in out["groups"] for s in g["steps"]]
    assert sqls.index(drop_bsx) < sqls.index(drop_gas)
    # DROP before recreate.
    assert sqls.index(drop_bsx) < sqls.index(create_bsx)


# ---------------------------------------------------------------------------
# Section 4 — Soft cycle-breaking for plpgsql mutual recursion
# ---------------------------------------------------------------------------


def test_tc864_030_acyclic_soft_edge_respected():
    """TC-864-030: an acyclic plpgsql PERFORM edge is respected; the
    defective un-reordered order fails validate_plan_invariants."""
    set_model = (
        "CREATE FUNCTION agent_set_model(p_agent_id int) RETURNS TABLE(success boolean, message text) "
        "LANGUAGE plpgsql AS $$ BEGIN PERFORM log_agent_modification(1, 'a', 'b', 'c', 'd'); "
        "RETURN QUERY SELECT TRUE, 'ok'; END; $$;"
    )
    log_mod = (
        "CREATE FUNCTION log_agent_modification(p_agent_id int, p_modified_by text, "
        "p_field_changed text, p_old_value text, p_new_value text) RETURNS integer "
        "LANGUAGE plpgsql AS $$ BEGIN RETURN 1; END; $$;"
    )
    plan = _make_plan([_step(set_model), _step(log_mod)])
    out = reorder_plan(plan)
    sqls = _flat_sqls(out)
    assert sqls[0] == log_mod
    validate_plan_invariants(out)

    # The un-reordered defective order must be rejected: the acyclic soft
    # edge log_agent_modification -> agent_set_model is enforced by the
    # validator (only SCC-INTERNAL soft edges are exempt).
    defective = {
        "version": "1.0.0", "pgschema_version": "1.7.2",
        "created_at": "2026-01-01T00:00:00Z", "source_fingerprint": {"hash": "h"},
        "groups": [{"steps": [_step(set_model), _step(log_mod)]}],
    }
    with pytest.raises(PlanReorderError) as exc_info:
        validate_plan_invariants(defective)
    assert "Invariant violation" in exc_info.value.message


def test_tc864_031_mutual_plpgsql_recursion_deterministic():
    """TC-864-031: fn_a <-> fn_b mutual plpgsql recursion (incl. quoted
    LANGUAGE \"PLPGSQL\") with upstream type/table deps and downstream
    COMMENT/VIEW deps: no CycleError, deterministic output, correct order."""
    steps = [
        _step("COMMENT ON FUNCTION fn_a() IS 'a';", operation="create"),
        _step("CREATE VIEW v_use AS SELECT fn_a();", operation="create"),
        _step("CREATE FUNCTION fn_b() RETURNS my_enum LANGUAGE \"PLPGSQL\" AS $$ BEGIN RETURN fn_a(); END; $$;"),
        _step("CREATE FUNCTION fn_a() RETURNS my_enum LANGUAGE plpgsql AS $$ DECLARE v int; BEGIN SELECT id INTO v FROM base_t LIMIT 1; RETURN fn_b(); END; $$;"),
        _step("CREATE TABLE base_t (id int);"),
        _step("CREATE TYPE my_enum AS ENUM ('x');"),
    ]
    outputs = set()
    for _ in range(10):
        out = reorder_plan(_make_plan(list(steps)))
        outputs.add("\n".join(_flat_sqls(out)))
    assert len(outputs) == 1, "output must be deterministic across 10 runs"
    flat = outputs.pop().split("\n")
    stripped = [_strip_comment_banner(s) for s in flat]
    i_type = stripped.index("CREATE TYPE my_enum AS ENUM ('x');")
    i_table = stripped.index("CREATE TABLE base_t (id int);")
    i_a = _first_index(lambda s: s.startswith("CREATE FUNCTION fn_a()"), stripped)
    i_b = _first_index(lambda s: s.startswith("CREATE FUNCTION fn_b()"), stripped)
    i_c = stripped.index("COMMENT ON FUNCTION fn_a() IS 'a';")
    i_v = _first_index(lambda s: s.startswith("CREATE VIEW v_use"), stripped)
    assert i_type < i_a and i_type < i_b
    assert i_table < i_a and i_table < i_b
    assert i_a < i_c and i_b < i_c
    assert i_a < i_v and i_b < i_v
    # ADDITIVE strengthening (QA Step 6, Defect 1 — disclosed in the
    # completion report): prove the plan builds a GENUINE 2-cycle
    # fn_a <-> fn_b. pglast.parse_plpgsql compares the LANGUAGE option
    # case-sensitively, so fn_b's LANGUAGE "PLPGSQL" previously slipped
    # through as a contentless parse — only a 1-way fn_b -> fn_a edge
    # existed and this test passed even with soft-edge relaxation
    # disabled (kill-check 4b(iv) gate blocker).
    fn_a_sql = next(s["sql"] for s in steps if "CREATE FUNCTION fn_a()" in s["sql"])
    fn_b_sql = next(s["sql"] for s in steps if "CREATE FUNCTION fn_b()" in s["sql"])
    assert "function:fn_a" in analyze_statement(fn_b_sql)["refs"]
    assert "function:fn_b" in analyze_statement(fn_a_sql)["refs"]
    out = reorder_plan(_make_plan(list(steps)))
    validate_plan_invariants(out)


def test_tc864_031a_plpgsql_datum_shadowed_by_real_table_alias():
    """QA Step 6, Defect 2(a) regression: a DECLAREd record used as a
    real-table alias (``FROM skills s``) rebinds the qualifier for that
    SELECT scope, extracting ``column:skills.new_col``; datum-typed
    references (``s.some_col`` outside a matching FROM) stay suppressed.

    Before the fix, ``_visit_range_var`` registered ``table_aliases['s']
    = 'skills'`` without discarding the datum name 's' from
    ``non_table_aliases``, so ``_visit_column_ref`` suppressed
    ``s.new_col`` and silently dropped the column edge.
    """
    fn_sql = (
        "CREATE OR REPLACE FUNCTION f_shadow_a() RETURNS void "
        "LANGUAGE plpgsql AS $fn$ "
        "DECLARE s record; "
        "BEGIN "
        "IF s.some_col IS NULL THEN RETURN; END IF; "
        "SELECT s.new_col INTO s FROM skills s LIMIT 1; "
        "END; $fn$;"
    )
    refs = analyze_statement(fn_sql)["refs"]
    assert "column:skills.new_col" in refs
    assert "table:skills" in refs
    # The datum qualifier stays suppressed OUTSIDE the FROM-rebinding scope:
    # no fabricated table:s or column:s.* refs anywhere.
    assert "table:s" not in refs
    assert "column:s.some_col" not in refs


def test_tc864_031b_non_table_alias_shadowed_by_inner_table_alias():
    """QA Step 6, Defect 2(b) regression: an outer RangeFunction alias
    ``s`` suppresses ``column:s.*`` in the outer query, while an inner
    subquery binding the real table ``skills`` to the same alias ``s``
    still extracts ``column:skills.new_col``.

    Before the fix, the outer non-table registration of 's' leaked into the
    inner scope (never discarded by ``_visit_range_var``), suppressing the
    inner ``s.new_col`` and silently dropping the column edge.
    """
    sql = (
        "SELECT s.skill_name FROM get_agent_skills('gem') s "
        "WHERE EXISTS (SELECT 1 FROM skills s WHERE s.new_col = 'x');"
    )
    refs = analyze_statement(sql)["refs"]
    assert "function:get_agent_skills" in refs
    assert "column:skills.new_col" in refs
    assert "table:skills" in refs
    # Outer non-table alias binding survives the inner scope: no fabricated
    # table:s / column:s.* refs from the outer query.
    assert "table:s" not in refs
    assert "column:s.skill_name" not in refs


def test_tc864_032_scc_scoped_relaxation_guard():
    """TC-864-032: an acyclic plpgsql caller downstream of a 2-cycle still
    orders after BOTH cycle participants (only cycle-internal soft edges
    are relaxed)."""
    a_outer = "CREATE FUNCTION a_outer_caller() RETURNS int LANGUAGE plpgsql AS $$ BEGIN RETURN b_ping(); END; $$;"
    b_ping = "CREATE FUNCTION b_ping() RETURNS int LANGUAGE plpgsql AS $$ BEGIN RETURN c_pong(); END; $$;"
    c_pong = "CREATE FUNCTION c_pong() RETURNS int LANGUAGE plpgsql AS $$ BEGIN RETURN b_ping(); END; $$;"
    plan = _make_plan([_step(a_outer), _step(b_ping), _step(c_pong)])
    out = reorder_plan(plan)
    sqls = _flat_sqls(out)
    assert sqls.index(b_ping) < sqls.index(a_outer)
    assert sqls.index(c_pong) < sqls.index(a_outer)
    validate_plan_invariants(out)


def test_tc864_033_mixed_sql_plpgsql_cycle_both_input_orders():
    """TC-864-033: LANGUAGE sql <-> plpgsql 2-cycle: relaxing the single soft
    edge leaves the hard edge and deterministically orders plpgsql_b first,
    in BOTH input orders."""
    sql_a = "CREATE FUNCTION sql_a() RETURNS int LANGUAGE sql AS $$ SELECT plpgsql_b(); $$;"
    plpgsql_b = "CREATE FUNCTION plpgsql_b() RETURNS int LANGUAGE plpgsql AS $$ BEGIN RETURN sql_a(); END; $$;"
    for first, second in ((sql_a, plpgsql_b), (plpgsql_b, sql_a)):
        out = reorder_plan(_make_plan([_step(first), _step(second)]))
        sqls = _flat_sqls(out)
        assert sqls[0] == plpgsql_b, f"plpgsql_b must be first, got: {sqls}"
        validate_plan_invariants(out)


def test_tc864_034_pure_sql_cycles_are_hard_failures():
    """TC-864-034: pure LANGUAGE sql mutual recursion and a 3-node sql cycle
    both raise CycleError with exactly the cycle statements."""
    two = [
        _step("CREATE FUNCTION sql_a() RETURNS int LANGUAGE sql AS $$ SELECT sql_b(); $$;"),
        _step("CREATE FUNCTION sql_b() RETURNS int LANGUAGE sql AS $$ SELECT sql_a(); $$;"),
    ]
    with pytest.raises(CycleError) as exc_info:
        reorder_plan(_make_plan(two))
    assert len(exc_info.value.statements) == 2

    three = [
        _step("CREATE FUNCTION s1() RETURNS int LANGUAGE sql AS $$ SELECT s2(); $$;"),
        _step("CREATE FUNCTION s2() RETURNS int LANGUAGE sql AS $$ SELECT s3(); $$;"),
        _step("CREATE FUNCTION s3() RETURNS int LANGUAGE sql AS $$ SELECT s1(); $$;"),
    ]
    with pytest.raises(CycleError) as exc_info:
        reorder_plan(_make_plan(three))
    assert len(exc_info.value.statements) == 3


def test_tc864_035_hard_cycle_fatal_despite_plpgsql_cycle():
    """TC-864-035: a hard view (or FK) cycle is fatal even when an unrelated
    relaxable plpgsql cycle exists in the same plan; the CycleError reports
    only the hard-cycle statements."""
    plpgsql_steps = [
        _step("CREATE FUNCTION plpgsql_a() RETURNS int LANGUAGE plpgsql AS $$ BEGIN RETURN plpgsql_b(); END; $$;"),
        _step("CREATE FUNCTION plpgsql_b() RETURNS int LANGUAGE plpgsql AS $$ BEGIN RETURN plpgsql_a(); END; $$;"),
    ]
    for hard_steps in (
        [
            _step("CREATE VIEW v_a AS SELECT * FROM v_b;", operation="create"),
            _step("CREATE VIEW v_b AS SELECT * FROM v_a;", operation="create"),
        ],
        [
            _step("ALTER TABLE a ADD CONSTRAINT fk_a FOREIGN KEY (b_id) REFERENCES b(id);", operation="add"),
            _step("ALTER TABLE b ADD CONSTRAINT fk_b FOREIGN KEY (a_id) REFERENCES a(id);", operation="add"),
        ],
    ):
        with pytest.raises(CycleError) as exc_info:
            reorder_plan(_make_plan(plpgsql_steps + hard_steps))
        reported = {s["sql"] for s in exc_info.value.statements}
        assert reported == {s["sql"] for s in hard_steps}, (
            f"only the hard-cycle statements may be reported, got: {reported}"
        )


# ---------------------------------------------------------------------------
# Section 5 — Full schema.sql ordering + live scratch-DB pipelines
# ---------------------------------------------------------------------------


def _schema_statements() -> list[str]:
    """Extract all top-level statements of database/schema.sql with exact
    text (RawStmt location spans, comment banners included — the same text
    a pgschema plan carries as step SQL)."""
    import pglast

    text = SCHEMA_SQL.read_text()
    raws = pglast.parse_sql(text)
    return [text[r.stmt_location: r.stmt_location + r.stmt_len].strip() + ";" for r in raws]


def test_tc864_040_full_schema_sql_reorder_and_invariants():
    """TC-864-040: all schema.sql statements reorder with zero cycles
    in both natural and reverse input order; invariant validation passes and
    the concrete index invariants from the SE #1657 incident hold.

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

        i_skills = idx(lambda s: s.startswith("CREATE TABLE IF NOT EXISTS skills"))
        i_agents = idx(lambda s: s.startswith("CREATE TABLE IF NOT EXISTS agents"))
        i_adom = idx(lambda s: s.startswith("CREATE TABLE IF NOT EXISTS agent_domains"))
        i_gas = idx(lambda s: s.startswith("CREATE OR REPLACE FUNCTION get_agent_skills("))
        i_bsx = idx(lambda s: s.startswith("CREATE OR REPLACE FUNCTION build_skills_xml("))
        i_cbsx = idx(lambda s: s.startswith("COMMENT ON FUNCTION build_skills_xml(text)"))
        i_giq = idx(lambda s: s.startswith("CREATE TABLE IF NOT EXISTS git_issue_queue"))
        i_ssi = idx(lambda s: s.startswith("CREATE OR REPLACE FUNCTION should_skip_issue("))
        i_gnc = idx(lambda s: s.startswith("CREATE OR REPLACE FUNCTION get_next_coder_issue()"))
        i_cai = idx(lambda s: s.startswith("CREATE OR REPLACE FUNCTION current_agent_id()"))
        i_tasks = idx(lambda s: s.startswith("CREATE TABLE IF NOT EXISTS tasks"))
        i_vtt = idx(lambda s: s.startswith("CREATE OR REPLACE VIEW v_task_tree"))
        i_rtags = idx(lambda s: s.startswith("CREATE TABLE IF NOT EXISTS research_tags"))
        i_grtt = idx(lambda s: s.startswith("CREATE OR REPLACE FUNCTION get_research_tag_tree("))
        i_lam = idx(lambda s: s.startswith("CREATE OR REPLACE FUNCTION log_agent_modification("))
        i_asm = idx(lambda s: s.startswith("CREATE OR REPLACE FUNCTION agent_set_model("))

        assert max(i_skills, i_agents, i_adom) < i_gas < i_bsx < i_cbsx, (
            f"[{label}] skills/agents/agent_domains < get_agent_skills < "
            f"build_skills_xml < its COMMENT violated"
        )
        assert i_giq < i_gnc and i_ssi < i_gnc, f"[{label}] git_issue_queue & should_skip_issue < get_next_coder_issue"
        assert i_agents < i_cai < i_tasks < i_vtt, f"[{label}] agents < current_agent_id() < tasks < v_task_tree"
        assert i_rtags < i_grtt and i_rtags < i_gas, f"[{label}] research_tags < get_research_tag_tree / get_agent_skills"
        assert i_lam < i_asm, f"[{label}] log_agent_modification < agent_set_model"


def _stage3_exclusion_indices(analyses) -> set[int]:
    """Indices of schema.sql statements to withhold from the seed DB.

    Transitive closure over the six missing objects (skills,
    git_issue_queue, get_agent_skills, build_skills_xml, should_skip_issue,
    get_next_coder_issue): a statement is excluded when it defines or
    references one of them — directly or through any object defined by an
    already-excluded statement (followers cascade: a view selecting a
    missing function must also be withheld, since CREATE VIEW validates
    its query body).

    The two tables' implicit SERIAL sequences are part of the six: their
    GRANT statements reference sequences that only come into existence
    with the excluded CREATE TABLE.
    """
    six_func_bases = {
        "function:get_agent_skills", "function:build_skills_xml",
        "function:should_skip_issue", "function:get_next_coder_issue",
    }
    six_tables = {
        "table:skills", "table:git_issue_queue",
        # Derivation: SERIAL columns implicitly create <table>_id_seq, which
        # schema.sql grants privileges on; the sequence dies with the table.
        "table:skills_id_seq", "table:git_issue_queue_id_seq",
    }

    def is_six(obj: str) -> bool:
        if obj in six_tables:
            return True
        if obj.startswith("column:skills.") or obj.startswith("column:git_issue_queue."):
            return True
        return obj.split("(", 1)[0] in six_func_bases

    excluded: set[int] = set()
    excluded_objs: set[str] = set()
    for _ in range(40):  # iterate to fixpoint (bounded by statement count)
        changed = False
        for i, a in enumerate(analyses):
            if i in excluded:
                continue
            hit = False
            for o in a["defines"] | a["refs"]:
                if is_six(o) or o in excluded_objs:
                    hit = True
                    break
                # Bare function:<name> refs match any excluded overload
                # identity of that name.
                if (
                    o.startswith("function:")
                    and "(" not in o
                    and any(e.startswith(o + "(") for e in excluded_objs)
                ):
                    hit = True
                    break
            if hit:
                excluded.add(i)
                excluded_objs.update(a["defines"])
                changed = True
        if not changed:
            break
    return excluded


# Stand-in for shared_bootstrap_context: schema.sql's
# agent_bootstrap_context VIEW (and plpgsql helpers) reference this
# nova-local table that is created OUT OF BAND (Focus v3 shared-layout
# migrations 067/068/069, pre-migration 010).  Peer databases carry it as
# part of the FDW bootstrap stack; a fresh scratch DB needs the columns
# the view validates.  The sequence stand-in covers the out-of-band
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


@pytest.mark.skipif(not _LIVE_OK, reason="live PostgreSQL/pgschema not available")
def test_tc864_041_stage3_graybeard_repro_full_pipeline():
    """TC-864-041: SE #1657 Stage-3 graybeard_memory failure reproduction.

    Builds the incident's precondition on an isolated scratch DB: a database
    that already carries agents/agent_domains (and everything else) but is
    MISSING skills, git_issue_queue, get_agent_skills, build_skills_xml,
    should_skip_issue and get_next_coder_issue.  The full installer pipeline
    then proves the fix: pgschema plan (defective pgschema-internal order)
    -> plan_reorder.py -> validate_plan_invariants -> strip_destructive.py
    -> plan_check_superuser.py -> pgschema apply -> functional execution ->
    idempotent 0-step second plan.

    Execution-privilege note: schema.sql deliberately REVOKEs nova's direct
    SELECT on agents (production hardening; access flows through SECURITY
    DEFINER functions), so the two verification SELECTs run with temporary
    test-scaffold grants added AFTER the idempotency check — granting them
    earlier would show up as a privilege diff in the 0-step plan.
    """
    check_py = _psycopg2_python()
    if check_py is None:
        pytest.skip("no interpreter with psycopg2 available for plan_check_superuser.py")

    stmts = _schema_statements()
    analyses = [analyze_statement(s) for s in stmts]
    excluded = _stage3_exclusion_indices(analyses)
    # The seed must be a self-consistent applicable subset: excluded objects
    # and every statement depending on them are withheld together.
    assert 0 < len(excluded) < len(stmts)

    with tempfile.TemporaryDirectory(prefix="pgschema-scratch-") as work:
        os.chmod(work, 0o777)  # mirror installer scratch dir perms
        shutil.copy(PGSCHEMA_IGNORE, os.path.join(work, ".pgschemaignore"))
        shutil.copy(SCHEMA_SQL, os.path.join(work, "schema.sql"))
        seed_path = os.path.join(work, "seed.sql")
        with open(seed_path, "w") as f:
            for i, s in enumerate(stmts):
                if i not in excluded:
                    f.write(s + "\n")

        with _scratch_db("stage3") as dbname:
            # Out-of-band bootstrap stack stand-ins (see STANDIN_DDL comment).
            _psql(dbname, STANDIN_DDL)
            # Seed: full schema minus the six-object closure, in schema.sql
            # original order (pg_dump order is a valid topological order, so
            # a subset in relative order applies cleanly, including
            # check_function_bodies for SQL-language bodies).
            r = subprocess.run(
                ["psql", "-U", DBUSER, "-h", PGHOST, "-p", PGPORT, "-d", dbname,
                 "-v", "ON_ERROR_STOP=1", "-q", "-1", "-f", seed_path],
                capture_output=True, text=True,
            )
            assert r.returncode == 0, f"seed apply failed: {r.stderr[-2000:]}"

            # The plan must contain the six missing objects.
            plan_path = os.path.join(work, "plan.json")
            _pgschema_plan(dbname, os.path.join(work, "schema.sql"), plan_path, work)
            plan = json.loads(Path(plan_path).read_text())
            plan_sqls = _plan_flat_sqls(plan)
            assert _plan_step_count(plan) > 0
            for needle in (
                "CREATE OR REPLACE FUNCTION get_agent_skills(",
                "CREATE OR REPLACE FUNCTION build_skills_xml(",
                "CREATE OR REPLACE FUNCTION should_skip_issue(",
                "CREATE OR REPLACE FUNCTION get_next_coder_issue()",
                "CREATE TABLE IF NOT EXISTS skills",
                "CREATE TABLE IF NOT EXISTS git_issue_queue",
            ):
                assert any(_strip_comment_banner(s).startswith(needle) for s in plan_sqls), (
                    f"plan is missing {needle}"
                )

            # Reorder (the fix under test) + invariant validation.
            reordered_path = os.path.join(work, "reordered.json")
            r = subprocess.run(
                [sys.executable, str(PLAN_REORDER_PY), "--plan", plan_path, "--output", reordered_path],
                capture_output=True, text=True,
            )
            assert r.returncode == 0, f"plan_reorder CLI failed: {r.stderr}"
            out = json.loads(Path(reordered_path).read_text())
            validate_plan_invariants(out)  # must not raise
            rsteps = [_strip_comment_banner(s) for s in _plan_flat_sqls(out)]
            i_gas = _first_index(lambda s: s.startswith("CREATE OR REPLACE FUNCTION get_agent_skills("), rsteps)
            i_bsx = _first_index(lambda s: s.startswith("CREATE OR REPLACE FUNCTION build_skills_xml("), rsteps)
            i_ssi = _first_index(lambda s: s.startswith("CREATE OR REPLACE FUNCTION should_skip_issue("), rsteps)
            i_gnc = _first_index(lambda s: s.startswith("CREATE OR REPLACE FUNCTION get_next_coder_issue()"), rsteps)
            i_skills = _first_index(lambda s: s.startswith("CREATE TABLE IF NOT EXISTS skills"), rsteps)
            i_giq = _first_index(lambda s: s.startswith("CREATE TABLE IF NOT EXISTS git_issue_queue"), rsteps)
            assert i_gas < i_bsx, "get_agent_skills must precede build_skills_xml"
            assert i_ssi < i_gnc, "should_skip_issue must precede get_next_coder_issue"
            assert i_skills < i_gas and i_giq < i_gnc

            # Installer pipeline gates.
            filtered_path = os.path.join(work, "filtered.json")
            r = subprocess.run(
                [sys.executable, str(STRIP_DESTRUCTIVE_PY), "--plan", reordered_path,
                 "--output", filtered_path, "--db-user", DBUSER, "--dbname", dbname,
                 "--host", PGHOST, "--port", PGPORT],
                capture_output=True, text=True,
            )
            assert r.returncode == 0, f"strip_destructive failed: {r.stderr}"
            r = subprocess.run(
                [check_py, str(PLAN_CHECK_SUPERUSER_PY), "--plan", filtered_path,
                 "--host", PGHOST, "--port", PGPORT, "--dbname", dbname, "--db-user", DBUSER],
                capture_output=True, text=True,
            )
            assert r.returncode == 0, f"plan_check_superuser failed: {r.stdout[-800:]} {r.stderr[-800:]}"

            # Apply: the incident's exact failure mode (build_skills_xml
            # created before get_agent_skills -> 42883) must be gone.
            _pgschema_apply(dbname, filtered_path, work)

            # Idempotency: a second plan must leave the installer with
            # nothing to apply for the incident's objects.  pgschema keeps
            # reporting REVOKE/DROP noise for the two out-of-band stand-in
            # objects (they are deliberately not managed by schema.sql;
            # production's strip_destructive removes those steps on every
            # run), so idempotency is asserted on the POST-STRIP plan —
            # exactly the set of statements the installer would execute.
            # One bounded exception is disclosed here (and in the SE run
            # report): pgschema re-emits a single CREATE OR REPLACE VIEW
            # agent_bootstrap_context re-normalization step on every plan,
            # including after its own apply, because that view is backed
            # by out-of-band objects (shared_bootstrap_context).  The
            # same one-step residual exists in production installs for
            # the same reason; it is a pgschema model quirk, not a
            # dependency-ordering defect, and it is idempotent SQL.
            # This is checked BEFORE the test-scaffold grants below, so
            # the privilege model stays pristine.
            plan2_path = os.path.join(work, "plan2.json")
            _pgschema_plan(dbname, os.path.join(work, "schema.sql"), plan2_path, work)
            plan2 = json.loads(Path(plan2_path).read_text())
            plan2_sqls = _plan_flat_sqls(plan2)
            # First: none of the incident's six objects may reappear.
            # (The pgschema TEMP apply also validates these do not exist at
            # plan time, but the explicit check pins the incident objects.)
            for needle in (
                "get_agent_skills(", "build_skills_xml(", "should_skip_issue(",
                "get_next_coder_issue()", "CREATE TABLE IF NOT EXISTS skills",
                "CREATE TABLE IF NOT EXISTS git_issue_queue",
            ):
                assert not any(_strip_comment_banner(s).startswith(needle) for s in plan2_sqls), (
                    f"incident object reappeared in second plan: {needle}"
                )
            # Second: everything left must be removable stand-in noise —
            # the installer-visible plan (post strip_destructive) is empty.
            reordered2_path = os.path.join(work, "reordered2.json")
            r = subprocess.run(
                [sys.executable, str(PLAN_REORDER_PY), "--plan", plan2_path, "--output", reordered2_path],
                capture_output=True, text=True,
            )
            assert r.returncode == 0, f"plan_reorder CLI on second plan failed: {r.stderr}"
            filtered2_path = os.path.join(work, "filtered2.json")
            r = subprocess.run(
                [sys.executable, str(STRIP_DESTRUCTIVE_PY), "--plan", reordered2_path,
                 "--output", filtered2_path, "--db-user", DBUSER, "--dbname", dbname,
                 "--host", PGHOST, "--port", PGPORT],
                capture_output=True, text=True,
            )
            assert r.returncode == 0, f"strip_destructive on second plan failed: {r.stderr}"
            filtered2 = json.loads(Path(filtered2_path).read_text())
            f2_sqls = [_strip_comment_banner(s) for s in _plan_flat_sqls(filtered2)]
            assert all(
                s.startswith("CREATE OR REPLACE VIEW agent_bootstrap_context") for s in f2_sqls
            ), (
                f"installer-visible second plan is not idempotent; unexpected "
                f"steps: {[s[:100] for s in f2_sqls]}"
            )
            assert len(f2_sqls) <= 1, f"more than the single bounded view step: {f2_sqls}"

            # Functional verification of the previously-failing objects.
            # WHY scaffold grants: schema.sql revokes nova's direct SELECT on
            # agents (production hardening), so the caller path needs a
            # temporary grant on the four tables the two functions read.
            # The grants live only on this scratch DB and die with it.
            # DBUSER is double-quoted: hyphenated peer users (nova-staging)
            # are legal role names only as quoted identifiers
            # (QA staging Step 7 portability fix).
            _psql(dbname, "GRANT SELECT ON TABLE agents, skills, agent_domains, git_issue_queue TO " + _sql_ident(DBUSER) + ";")
            _psql(dbname, "SELECT build_skills_xml('gem');")
            _psql(dbname, "SELECT * FROM get_next_coder_issue();")


def test_tc864_041a_sql_ident_helper_quotes_hyphenated_users():
    """Harness guard (QA staging Step 7): the SQL-identifier helper renders
    hyphenated role names (e.g. the peer QA unix user ``nova-staging``) as
    double-quoted identifiers and escapes embedded quotes by doubling, so
    interpolated role names can never produce invalid SQL."""
    assert _sql_ident("nova-staging") == '"nova-staging"'
    assert _sql_ident("nova") == '"nova"'
    assert _sql_ident('we"ird') == '"we""ird"'
    # The scaffold GRANT in TC-864-041 interpolates the helper output:
    # as nova-staging the statement must parse (quoting fixes the
    # "syntax error at or near -" staging failure).
    grant = (
        "GRANT SELECT ON TABLE agents, skills, agent_domains, git_issue_queue TO "
        + _sql_ident("nova-staging")
        + ";"
    )
    import pglast

    pglast.parse_sql(grant)  # raises ParseError if the quoting is wrong


@pytest.mark.skipif(not _LIVE_OK, reason="live PostgreSQL/pgschema not available")
def test_tc864_042_live_plpgsql_and_mixed_cycles_apply():
    """TC-864-042: PostgreSQL 16 accepts the reordered output for a target
    schema containing a mutual plpgsql recursion (fn_a <-> fn_b) and a mixed
    sql/plpgsql 2-cycle (sql_a <-> plpgsql_b), and all four functions execute
    cleanly at runtime.

    The recursion is depth-bounded (integer `depth` argument with a base
    case) so "executes cleanly" is observable: an unbounded pair would
    stack-overflow by construction.  The desired-state file order keeps
    plpgsql_b ahead of sql_a because pgschema applies the desired state to
    a temporary schema with check_function_bodies on — SQL-language bodies
    are validated at CREATE, plpgsql bodies are not (the exact asymmetry
    the soft-edge classification encodes).
    """
    fn_a = (
        "CREATE FUNCTION fn_a(depth integer DEFAULT 0) RETURNS integer "
        "LANGUAGE plpgsql AS $$ BEGIN IF depth >= 3 THEN RETURN depth; END IF; "
        "RETURN fn_b(depth + 1); END; $$;"
    )
    fn_b = (
        "CREATE FUNCTION fn_b(depth integer) RETURNS integer "
        "LANGUAGE plpgsql AS $$ BEGIN IF depth >= 3 THEN RETURN depth; END IF; "
        "RETURN fn_a(depth + 1); END; $$;"
    )
    plpgsql_b = (
        "CREATE FUNCTION plpgsql_b(depth integer DEFAULT 0) RETURNS integer "
        "LANGUAGE plpgsql AS $$ BEGIN IF depth >= 3 THEN RETURN depth; END IF; "
        "RETURN sql_a(depth + 1); END; $$;"
    )
    sql_a = (
        "CREATE FUNCTION sql_a(depth integer) RETURNS integer "
        "LANGUAGE sql AS $$ SELECT plpgsql_b(depth + 1); $$;"
    )

    with tempfile.TemporaryDirectory(prefix="pgschema-scratch-") as work:
        os.chmod(work, 0o777)
        shutil.copy(PGSCHEMA_IGNORE, os.path.join(work, ".pgschemaignore"))
        schema_path = os.path.join(work, "schema.sql")
        Path(schema_path).write_text(
            "\n".join([fn_a, fn_b, plpgsql_b, sql_a]) + "\n"
        )
        with _scratch_db("cycles") as dbname:
            plan_path = os.path.join(work, "plan.json")
            _pgschema_plan(dbname, schema_path, plan_path, work)
            plan = json.loads(Path(plan_path).read_text())
            assert _plan_step_count(plan) == 4

            reordered_path = os.path.join(work, "reordered.json")
            r = subprocess.run(
                [sys.executable, str(PLAN_REORDER_PY), "--plan", plan_path, "--output", reordered_path],
                capture_output=True, text=True,
            )
            assert r.returncode == 0, f"plan_reorder CLI failed: {r.stderr}"
            out = json.loads(Path(reordered_path).read_text())
            validate_plan_invariants(out)
            # The hard edge plpgsql_b -> sql_a must be respected in the output.
            # NOTE: pgschema normalizes step SQL (pretty-printed, OR REPLACE
            # added), so lookups use startswith predicates on the normalized
            # text rather than exact fixture literals.
            rsteps = [_strip_comment_banner(s) for s in _plan_flat_sqls(out)]
            i_pgb = _first_index(lambda s: s.startswith("CREATE OR REPLACE FUNCTION plpgsql_b("), rsteps)
            i_sqla = _first_index(lambda s: s.startswith("CREATE OR REPLACE FUNCTION sql_a("), rsteps)
            assert i_pgb < i_sqla, "hard edge plpgsql_b -> sql_a violated"

            _pgschema_apply(dbname, reordered_path, work)

            # Both cycle pairs execute cleanly (depth-bounded base case).
            # Derivation: the base case returns `depth` when depth >= 3, so
            # fn_a()/fn_b(0)/sql_a(0) bottom out with 3 hops at depth 3;
            # plpgsql_b() starts one hop further out and returns 4.
            assert _psql(dbname, "SELECT fn_a();").stdout.strip() == "3"
            assert _psql(dbname, "SELECT fn_b(0);").stdout.strip() == "3"
            assert _psql(dbname, "SELECT sql_a(0);").stdout.strip() == "3"
            assert _psql(dbname, "SELECT plpgsql_b();").stdout.strip() == "4"


# ---------------------------------------------------------------------------
# Section 6 — Malformed inputs, adversarial identifiers & literals
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "raw_plan",
    [
        # (a) truncated JSON
        '{"version": "1.0.0"',
        # (c) top-level list / int
        "[]",
        "42",
        # (d) missing source_fingerprint
        '{"version":"1.0.0","pgschema_version":"1.7.2","groups":[]}',
        # (e) unsupported version
        '{"version":"9.9.9","pgschema_version":"1.7.2","source_fingerprint":{"hash":"x"},"groups":[]}',
        # (f) groups wrong shapes
        '{"version":"1.0.0","pgschema_version":"1.7.2","source_fingerprint":{"hash":"x"},"groups":{"steps":[]}}',
        '{"version":"1.0.0","pgschema_version":"1.7.2","source_fingerprint":{"hash":"x"},"groups":[123]}',
        '{"version":"1.0.0","pgschema_version":"1.7.2","source_fingerprint":{"hash":"x"},"groups":[{"steps":"not-list"}]}',
    ],
    ids=["truncated", "top-list", "top-int", "missing-fingerprint",
         "bad-version", "groups-dict", "groups-int-list", "steps-not-list"],
)
def test_tc864_051_malformed_plan_json_exits_2(raw_plan):
    """TC-864-051a-f: structurally malformed plans exit 2 with an ERROR:
    diagnostic on stderr, never a traceback."""
    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f:
        f.write(raw_plan)
        plan_path = f.name
    try:
        r = subprocess.run(
            [sys.executable, str(PLAN_REORDER_PY), "--plan", plan_path, "--output", "/dev/null"],
            capture_output=True, text=True,
        )
        assert r.returncode == 2
        assert r.stderr.startswith("ERROR:")
        assert "Traceback" not in r.stderr
    finally:
        os.unlink(plan_path)


@pytest.mark.parametrize(
    "step_json",
    ['{"sql": null}', '{"sql": 123}', '{"type": "table"}'],
    ids=["sql-null", "sql-int", "sql-missing"],
)
def test_tc864_051_bad_step_sql_field_exits_2(step_json):
    """TC-864-051g: steps with sql:null / sql:123 / missing sql raise
    PlanFormatError (exit 2) cleanly — never an unhandled TypeError."""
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
        # The API seam raises PlanFormatError (subclass of PlanReorderError).
        plan = json.loads(raw)
        with pytest.raises(PlanFormatError):
            reorder_plan(plan)
    finally:
        os.unlink(plan_path)


def test_tc864_051_missing_plan_file_exits_2():
    """TC-864-051b: a missing plan file is a clean PlanFormatError (exit 2)."""
    from database.plan_reorder import load_plan
    with pytest.raises(PlanFormatError):
        load_plan("/nonexistent/plan-864-does-not-exist.json")
    r = subprocess.run(
        [sys.executable, str(PLAN_REORDER_PY), "--plan", "/nonexistent/plan-864.json", "--output", "/dev/null"],
        capture_output=True, text=True,
    )
    assert r.returncode == 2
    assert r.stderr.startswith("ERROR:")


def test_tc864_052_unparseable_sql_exits_3():
    """TC-864-052: unparseable SQL raises ParseError carrying the offending
    SQL; the CLI exits 3."""
    plan = _make_plan([_step("SELECT FROM WHERE ???;")])
    with pytest.raises(ParseError) as exc_info:
        reorder_plan(plan)
    assert "SELECT FROM WHERE ???;" in exc_info.value.statements[0]["sql"]
    _run_cli(plan, expect=3)


def test_tc864_053_empty_null_omitted_groups_pass_through():
    """TC-864-053: empty/null/omitted groups -> exit 0, groups == [], and
    all top-level fields preserved verbatim."""
    base = {
        "version": "1.0.0",
        "pgschema_version": "1.7.2",
        "created_at": "2026-08-17T14:16:45Z",
        "source_fingerprint": {"hash": "x"},
    }
    for groups in ([], None, "OMIT"):
        plan = dict(base)
        if groups != "OMIT":
            plan["groups"] = groups
        out = reorder_plan(plan)
        assert out["groups"] == []
        assert out["version"] == base["version"]
        assert out["pgschema_version"] == base["pgschema_version"]
        assert out["created_at"] == base["created_at"]
        assert out["source_fingerprint"] == base["source_fingerprint"]
        _run_cli(plan, expect=0)


def test_tc864_054_schema_qualified_and_quoted_identifiers():
    """TC-864-054: public.\"Build_Xml\" resolves the quoted callee; pg_catalog
    built-ins and the quoted alias emit zero refs; quoted LANGUAGE \"SQL\"
    still classifies as a hard-edge SQL function."""
    create_gas = (
        'CREATE FUNCTION "get_agent_skills"(p text) RETURNS TABLE(skill_name text) '
        'LANGUAGE sql AS $$ SELECT p; $$;'
    )
    create_bx = (
        'CREATE FUNCTION public."Build_Xml"(p text) RETURNS text LANGUAGE "SQL" '
        "AS $tag$ SELECT pg_catalog.lower(s.skill_name) "
        'FROM public."get_agent_skills"(p) AS "s" '
        "WHERE pg_catalog.coalesce(true, false); $tag$;"
    )
    analysis = analyze_statement(create_bx)
    assert "function:get_agent_skills" in analysis["refs"]
    assert "function:lower" not in analysis["refs"]
    assert "function:coalesce" not in analysis["refs"]
    assert "table:s" not in analysis["refs"]
    assert not any(r.startswith("column:s.") for r in analysis["refs"])

    plan = _make_plan([_step(create_bx), _step(create_gas)])
    out = reorder_plan(plan)
    sqls = _flat_sqls(out)
    assert sqls.index(create_gas) < sqls.index(create_bx)
    validate_plan_invariants(out)


def test_tc864_055_adversarial_literals_and_comments():
    """TC-864-055: string literals and SQL comments containing fake
    calls/tables are never extracted; the real helper call is."""
    sql_fn = analyze_statement(
        """
        CREATE FUNCTION real_fn() RETURNS text LANGUAGE sql AS $$
          SELECT 'SELECT fake_fn() FROM fake_tbl'
          -- fake_comment_fn()
          /* fake_block_fn() */
          || real_helper();
        $$;
        """
    )
    assert "function:real_helper" in sql_fn["refs"]
    for forbidden in (
        "function:fake_fn", "table:fake_tbl",
        "function:fake_comment_fn", "function:fake_block_fn",
    ):
        assert forbidden not in sql_fn["refs"], forbidden

    pl_fn = analyze_statement(
        """
        CREATE FUNCTION real_fn2() RETURNS text LANGUAGE plpgsql AS $$
        DECLARE v text;
        BEGIN
          v := 'SELECT fake_fn2() FROM fake_tbl2';  -- fake_comment_fn2()
          /* fake_block_fn2() */
          PERFORM real_helper2();
          RETURN v;
        END;
        $$;
        """
    )
    assert "function:real_helper2" in pl_fn["refs"]
    for forbidden in (
        "function:fake_fn2", "table:fake_tbl2",
        "function:fake_comment_fn2", "function:fake_block_fn2",
    ):
        assert forbidden not in pl_fn["refs"], forbidden
