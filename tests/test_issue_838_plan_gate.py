#!/usr/bin/env python3
"""Automated tests for nova-mind#838: installer plan gate (SE #1657, Step 5).

Covers the approved test design in tests/TEST-CASES-ISSUE-838.md:
  * Defect 1  — SECURITY DEFINER ownership gating + true superuser-only
    function declarations (TC-838-001 .. TC-838-014)
  * Defect 2  — CREATE OR REPLACE on missing objects + trigger
    parent-relation ownership (TC-838-020 .. TC-838-028)
  * Defect 3  — schema.sql VIEWs shadowed by peer FOREIGN TABLEs
    (TC-838-040 .. TC-838-045)
  * Scope 4   — .pgschemaignore [functions], notify_schema_change removal,
    live peer simulations (TC-838-050 .. TC-838-053)
  * Adversarial / malformed-input gates (TC-838-060 .. TC-838-065)

Host capability notes (verified 2026-12-18 on home.renaissancemachine.ai):
  * `nova` is rolsuper=f / rolcreatedb=t / rolcreaterole=f: live scratch DBs
    are created and dropped with createdb/dropdb -U nova, and `nova` is a
    genuine NON-superuser for live pgschema plan/apply runs.
  * CREATE EXTENSION postgres_fdw and postgres-owned objects are
    superuser-only on this host, so every relkind='f' catalog query and
    postgres-ownership case is covered deterministically via monkeypatched
    psycopg2 or the in-memory _StubResolver; the live tests cover the
    nova-owned analogues.  No critical case is left without an unskipped
    counterpart.
  * Live scratch DBs are always named nova_mind_838_py_* and dropped in a
    finally block.  Production databases (nova_memory, *_memory, agent_chat)
    are NEVER touched; every live pgschema call passes --plan-db on the
    scratch database only.

Run with:  python3 -m pytest tests/test_issue_838_plan_gate.py -v
"""

import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import tomllib
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT / "database"))

import plan_check_superuser as pcs  # noqa: E402
from plan_check_superuser import (  # noqa: E402
    _CatalogResolver,
    _StubResolver,
    _check_step,
    check_plan,
    main as gate_main,
)
from detect_peer_shadowed import (  # noqa: E402
    _extract_schema_tables,
    _extract_schema_views,
    main as detect_main,
)
import inject_peer_shadowed_ignores  # noqa: E402
import strip_destructive as strip_destructive_cli  # noqa: E402
from strip_destructive import strip_destructive  # noqa: E402

SCHEMA_SQL = REPO_ROOT / "database" / "schema.sql"

# Real fragments of schema.sql used verbatim by several cases; deriving the
# expected outcomes from the #838 Steps 1-2 agreed design comment on
# NOVA-Openclaw/nova-mind#838.
ROLL_D100_SQL = (
    "CREATE OR REPLACE FUNCTION roll_d100() RETURNS TABLE(roll integer, task_name varchar) "
    "LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp "
    "AS $$ BEGIN RETURN QUERY SELECT 1, 'x'; END; $$;"
)
AUDIT_SOUL_PROTECT_DDL_SQL = (
    "CREATE OR REPLACE FUNCTION audit_soul_protect_ddl() RETURNS event_trigger "
    "LANGUAGE plpgsql VOLATILE SECURITY DEFINER AS $$ BEGIN END; $$;"
)


# ---------------------------------------------------------------------------
# Shared helpers
# ---------------------------------------------------------------------------

def _step(sql, stype="function", op="create", path="public.f"):
    """Build a minimal pgschema plan step dict (fixture shape verified against
    tests/fixtures/plan_reorder/plan_597_regression.json: keys sql/type/
    operation/path)."""
    return {"sql": sql, "type": stype, "operation": op, "path": path}


def _plan(*steps):
    """Build a valid v1.0.0 plan document around the given steps."""
    return {
        "version": "1.0.0",
        "pgschema_version": "1.7.2",
        "source_fingerprint": {"hash": "test"},
        "groups": [{"steps": list(steps)}],
    }


def _reason(step, db_user, resolver, created_before=frozenset()):
    """Run _check_step and return only the reason string (None when allowed).

    Inputs: a step dict, the DB_USER name, a resolver (or None), and the set
    of (schema, relation) pairs created earlier in the same plan.
    Returns: reason string or None.  Side effects: none.
    """
    result = _check_step(step, db_user, resolver, created_before)
    if result is None:
        return None
    # (reason, owner) tuples flatten to the reason when callers only assert
    # on classification; owner is asserted separately where relevant.
    return result[0]


def _write_plan(tmp_path, plan, name="plan.json"):
    """Serialize a plan (or raw string) to a file and return its path."""
    p = tmp_path / name
    p.write_text(plan if isinstance(plan, str) else json.dumps(plan), encoding="utf-8")
    return str(p)


def _run_gate(argv, monkeypatch=None):
    """Run plan_check_superuser.main() in-process; return (rc, stderr).

    Captures stderr so exit codes and reason lines can be asserted without
    spawning a subprocess.  Returns: (exit_code, stderr_text).
    """
    err = io.StringIO()
    with redirect_stderr(err):
        rc = gate_main(argv)
    return rc, err.getvalue()


def _psycopg_unavailable():
    """True when a live local PostgreSQL is not reachable for tests."""
    try:
        r = subprocess.run(
            ["psql", "-U", "nova", "-d", "postgres", "-tAc", "SELECT 1"],
            capture_output=True, timeout=10,
        )
        return r.returncode != 0
    except Exception:
        return True


# ---------------------------------------------------------------------------
# Defect 1 — SECURITY DEFINER ownership gating (TC-838-001 .. TC-838-014)
# ---------------------------------------------------------------------------

class TestDefect1SecurityDefiner:
    """SECURITY DEFINER must be allowed for DB_USER-owned functions and fail
    closed everywhere ownership cannot be proven (#838 Defect 1)."""

    def test_tc_838_001_plpgsql_secdef_owned_by_db_user_passes(self):
        # Derivation: a non-superuser may CREATE OR REPLACE a SECURITY
        # DEFINER function it owns (issue #838 'Tests' bullet 1), so with the
        # catalog stub listing roll_d100 owned by victoria the gate must
        # return None (allow) — expected value None, not a reason string.
        stub = _StubResolver([
            {"name": "roll_d100", "schema": "public", "kind": "function", "owner": "victoria"},
        ])
        assert _reason(_step(ROLL_D100_SQL, path="public.roll_d100"), "victoria", stub) is None

    def test_tc_838_002_sql_secdef_owned_by_db_user_passes(self):
        # Derivation: sql is a trusted language, so the same ownership rule
        # as TC-838-001 applies for LANGUAGE sql SECURITY DEFINER.
        sql = ("CREATE OR REPLACE FUNCTION public.helper_secdef() RETURNS int "
               "LANGUAGE sql SECURITY DEFINER AS $$ SELECT 1; $$;")
        stub = _StubResolver([
            {"name": "helper_secdef", "schema": "public", "kind": "function", "owner": "newhart"},
        ])
        assert _reason(_step(sql, path="public.helper_secdef"), "newhart", stub) is None

    def test_tc_838_003_missing_secdef_creates_pass(self):
        # Derivation: owners == [] means the function does not exist yet;
        # PostgreSQL executes the CREATE with owner = CURRENT_USER ==
        # db_user, so both plain CREATE and CREATE OR REPLACE must pass.
        stub = _StubResolver([])
        sql_a = ("CREATE FUNCTION public.new_secdef() RETURNS int LANGUAGE plpgsql "
                 "SECURITY DEFINER AS $$ BEGIN RETURN 1; END; $$;")
        assert _reason(_step(sql_a, path="public.new_secdef"), "newhart", stub) is None
        sql_b = ("CREATE OR REPLACE FUNCTION public.roll_d100() RETURNS int "
                 "LANGUAGE sql SECURITY DEFINER AS $$ SELECT 1; $$;")
        assert _reason(_step(sql_b, path="public.roll_d100"), "newhart", stub) is None

    def test_tc_838_004_secdef_owned_by_others_flagged(self):
        # Derivation: replacing a function owned by another role requires
        # ownership of that function, hence superuser involvement — flag.
        stub = _StubResolver([
            {"name": "pg_secdef", "schema": "public", "kind": "function", "owner": "postgres"},
            {"name": "peer_secdef", "schema": "public", "kind": "function", "owner": "nova"},
        ])
        sql = "CREATE OR REPLACE FUNCTION f() RETURNS int LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN END; $$;"
        r1 = _check_step(_step(sql, path="public.pg_secdef"), "victoria", stub)
        assert r1 == ("owned by postgres", "postgres")
        r2 = _check_step(_step(sql, path="public.peer_secdef"), "victoria", stub)
        assert r2 == ("owned by nova", "nova")

    @pytest.mark.parametrize("ordering", ["owned_first", "pg_first"])
    def test_tc_838_005_overloaded_secdef_mixed_ownership_flags(self, ordering):
        # Derivation: CREATE OR REPLACE replaces EVERY overload; if ANY
        # overload is owned by someone else the step cannot run as DB_USER,
        # so the gate must flag regardless of pg_proc row order — the
        # expected reason in both orderings is the non-DB_USER owner
        # 'postgres' (fail closed per Step 1-2 design).
        owners = ["testuser", "postgres"] if ordering == "owned_first" else ["postgres", "testuser"]
        stub = _StubResolver([
            {"name": "overloaded_fn", "schema": "public", "kind": "function", "owner": o}
            for o in owners
        ])
        sql = ("CREATE OR REPLACE FUNCTION overloaded_fn(x int) RETURNS int "
               "LANGUAGE sql SECURITY DEFINER AS $$ SELECT x; $$;")
        r = _check_step(_step(sql, path="public.overloaded_fn"), "testuser", stub)
        assert r == ("owned by postgres", "postgres")

    def test_tc_838_006_no_resolver_or_no_db_user_fails_closed(self, tmp_path):
        # Derivation: without a catalog the checker cannot prove ownership,
        # and an unprovable SECURITY DEFINER must halt the installer (this is
        # the same fail-closed contract TC-743-041 has always asserted).
        plan = _write_plan(tmp_path, _plan(_step(
            "CREATE OR REPLACE FUNCTION secdef_fn() RETURNS int LANGUAGE sql "
            "SECURITY DEFINER AS $$ SELECT 1 $$;", path="public.secdef_fn")))
        # (a) CLI invoked with --plan only (no --dbname/--db-user/--catalog-stub)
        rc, err = _run_gate(["--plan", plan])
        assert rc == 1
        assert "SECURITY DEFINER" in err
        # (b) --catalog-stub provided but --db-user empty
        stub = tmp_path / "stub.json"
        stub.write_text("[]", encoding="utf-8")
        rc, err = _run_gate(["--plan", plan, "--catalog-stub", str(stub), "--db-user", ""])
        assert rc == 1
        assert "SECURITY DEFINER" in err

    def test_tc_838_007_db_connection_failure_fails_closed(self, monkeypatch):
        # Derivation: _resolve_owners returns None when psycopg2 raises, and
        # owners=None must flag 'SECURITY DEFINER function' (fail closed) —
        # keeps the offline TC-743-041 BATS case green by construction.
        class _Boom:
            def owners(self, *a, **k):
                raise pcs.psycopg2.OperationalError("simulated connection failure")
        sql = ("CREATE OR REPLACE FUNCTION secdef_fn() RETURNS int LANGUAGE sql "
               "SECURITY DEFINER AS $$ SELECT 1 $$;")
        r = _check_step(_step(sql, path="public.secdef_fn"), "testuser", _Boom())
        assert r == ("SECURITY DEFINER function", None)

    @pytest.mark.parametrize("owner_state", ["resolver_none", "empty", "owned", "pg_owned"])
    def test_tc_838_008_returns_event_trigger_always_flagged(self, owner_state):
        # Derivation: event triggers can only be created by a superuser
        # (PostgreSQL privilege rule), so RETURNS event_trigger flags in ALL
        # catalog states — including owners == [db_user] — per the agreed
        # Steps 1-2 design.  Expected: the event_trigger reason every time.
        resolver = {
            "resolver_none": None,
            "empty": _StubResolver([]),
            "owned": _StubResolver([{"name": "audit_soul_protect_ddl", "schema": "public",
                                     "kind": "function", "owner": "victoria"}]),
            "pg_owned": _StubResolver([{"name": "audit_soul_protect_ddl", "schema": "public",
                                        "kind": "function", "owner": "postgres"}]),
        }[owner_state]
        r = _reason(_step(AUDIT_SOUL_PROTECT_DDL_SQL, path="public.audit_soul_protect_ddl"),
                    "victoria", resolver)
        assert r == "RETURNS event_trigger (superuser-only)"

    @pytest.mark.parametrize("ret", ["event_trigger", "pg_catalog.event_trigger", '"event_trigger"'])
    @pytest.mark.parametrize("owner_state", ["empty", "owned"])
    def test_tc_838_009_notify_schema_change_variants_flagged(self, ret, owner_state):
        # Derivation: same superuser rule as TC-838-008; qualification and
        # double-quoting must not evade the matcher.  notify_schema_change
        # is the real schema.sql example being matched here.
        stub = _StubResolver([]) if owner_state == "empty" else _StubResolver([
            {"name": "notify_schema_change", "schema": "public", "kind": "function", "owner": "newhart"}])
        sql = (f"CREATE OR REPLACE FUNCTION notify_schema_change() RETURNS {ret} "
               "LANGUAGE plpgsql AS $$ BEGIN END; $$;")
        r = _reason(_step(sql, path="public.notify_schema_change"), "newhart", stub)
        assert r == "RETURNS event_trigger (superuser-only)"

    @pytest.mark.parametrize("lang", ["c", "C", '"c"', "'c'", "internal", '"internal"', "'INTERNAL'"])
    @pytest.mark.parametrize("owner_state", ["empty", "owned"])
    def test_tc_838_010_untrusted_languages_flagged(self, lang, owner_state):
        # Derivation: C and internal language functions can only be created
        # by a superuser (untrusted/inline languages); case and quoting must
        # not evade the matcher, and ownership is irrelevant — expected
        # reason is the untrusted-language classification every time.
        stub = _StubResolver([]) if owner_state == "empty" else _StubResolver([
            {"name": "f", "schema": "public", "kind": "function", "owner": "newhart"}])
        sql = f"CREATE FUNCTION f() RETURNS int LANGUAGE {lang} AS $$ SELECT 1 $$;"
        r = _reason(_step(sql, path="public.f"), "newhart", stub)
        assert r == f"untrusted LANGUAGE {lang.lower().strip(chr(39) + chr(34))}"

    def test_tc_838_010h_secdef_with_untrusted_language_flagged(self):
        # Derivation: SECURITY DEFINER combined with a LANGUAGE outside
        # {sql, plpgsql} is a superuser-only declaration even when the
        # function is owned by DB_USER (plpython3u is untrusted).
        stub = _StubResolver([{"name": "f", "schema": "public", "kind": "function", "owner": "newhart"}])
        sql = "CREATE FUNCTION f() RETURNS int LANGUAGE plpython3u SECURITY DEFINER AS $$ SELECT 1 $$;"
        r = _reason(_step(sql, path="public.f"), "newhart", stub)
        assert r == "SECURITY DEFINER with LANGUAGE plpython3u (superuser-only)"

    def test_tc_838_011_body_literals_and_comments_no_false_positives(self):
        # Derivation: gate patterns must only see real clause tokens, so
        # superuser keywords inside the dollar-quoted body, a tagged
        # dollar-quote body, a single-quoted string, a -- comment, and a
        # /* */ comment must produce ZERO flags (exit-0 shape -> None).
        sql = (
            "CREATE FUNCTION benign() RETURNS int LANGUAGE plpgsql AS $body$\n"
            "  -- RETURNS event_trigger LANGUAGE c SECURITY DEFINER CREATE EXTENSION\n"
            "  /* LANGUAGE internal CREATE SERVER */\n"
            "  SELECT 'LANGUAGE c SECURITY DEFINER RETURNS event_trigger';\n"
            "$body$;\n"
            "CREATE FUNCTION benign2() RETURNS int LANGUAGE plpgsql AS $$ SELECT 'CREATE EXTENSION'; $$;"
        )
        stub = _StubResolver([])
        assert _reason(_step(sql, path="public.benign"), "newhart", stub) is None

    def test_tc_838_012_post_body_clauses_cannot_bypass(self):
        # Derivation: PostgreSQL allows LANGUAGE/SECURITY DEFINER AFTER the
        # AS $$ ... $$ body; truncating at the body would let (a) LANGUAGE c
        # and (b) a postgres-owned SECURITY DEFINER slip through, so both
        # must still flag.  Expected reasons: untrusted-language and
        # owned-by-postgres / fail-closed respectively.
        stub_pg = _StubResolver([
            {"name": "post_secdef", "schema": "public", "kind": "function", "owner": "postgres"}])
        sql_a = "CREATE OR REPLACE FUNCTION evil_c() RETURNS int AS $$ SELECT 1; $$ LANGUAGE c;"
        assert _reason(_step(sql_a, path="public.evil_c"), "newhart", _StubResolver([])) \
            == "untrusted LANGUAGE c"
        sql_b = ("CREATE OR REPLACE FUNCTION post_secdef() RETURNS int "
                 "AS $$ SELECT 1; $$ LANGUAGE sql SECURITY DEFINER;")
        assert _reason(_step(sql_b, path="public.post_secdef"), "newhart", stub_pg) \
            == "owned by postgres"
        assert _reason(_step(sql_b, path="public.post_secdef"), "newhart", None) \
            == "SECURITY DEFINER function"

    @pytest.mark.parametrize("state,expected", [
        # Derivation table for ALTER FUNCTION ... SECURITY DEFINER (no body,
        # no LANGUAGE clause): ownership alone decides.  resolver=None and
        # owners=None fail closed with the SECDEF reason; missing target is
        # the general missing-object flag; postgres-owned flags; DB_USER
        # owned passes (design comment: 'fail closed if no catalog resolver
        # is provided ... allow when every overload is owned by db_user').
        ("resolver_none", "SECURITY DEFINER function"),
        ("empty", "target object does not exist"),
        ("pg_owned", "owned by postgres"),
        ("owned", None),
    ])
    def test_tc_838_013_alter_function_secdef_matrix(self, state, expected):
        resolver = {
            "resolver_none": None,
            "empty": _StubResolver([]),
            "pg_owned": _StubResolver([{"name": "fn", "schema": "public", "kind": "function", "owner": "postgres"}]),
            "owned": _StubResolver([{"name": "fn", "schema": "public", "kind": "function", "owner": "newhart"}]),
        }[state]
        sql = "ALTER FUNCTION public.fn() SECURITY DEFINER;"
        assert _reason(_step(sql, op="alter", path="public.fn"), "newhart", resolver) == expected

    def test_tc_838_014_non_function_superuser_patterns_flagged(self, tmp_path):
        # Derivation: the four unconditional DDL patterns require superuser
        # regardless of catalog state; expected exit is 1 with each reason.
        plan = _write_plan(tmp_path, _plan(
            _step("CREATE EXTENSION vector;", stype="extension", path="public.vector"),
            _step("CREATE SERVER s FOREIGN DATA WRAPPER postgres_fdw;", stype="server", path="public.s"),
            _step("CREATE USER MAPPING FOR nova SERVER s;", stype="user_mapping", path="public.um"),
            _step("CREATE EVENT TRIGGER ev ON sql_drop EXECUTE FUNCTION f();", stype="event_trigger", path="public.ev"),
        ))
        rc, err = _run_gate(["--plan", plan])
        assert rc == 1
        assert "CREATE EXTENSION" in err
        assert "CREATE SERVER (FDW)" in err
        assert "CREATE USER MAPPING (FDW)" in err
        assert "CREATE EVENT TRIGGER" in err


# ---------------------------------------------------------------------------
# Defect 2 — CREATE OR REPLACE on missing objects + trigger ownership
# (TC-838-020 .. TC-838-028)
# ---------------------------------------------------------------------------

_CT = "CREATE TRIGGER tr BEFORE INSERT ON public.{tbl} FOR EACH ROW EXECUTE FUNCTION fn();"
_CRT = "CREATE OR REPLACE TRIGGER tr BEFORE INSERT ON public.{tbl} FOR EACH ROW EXECUTE FUNCTION fn();"

_PARENTS = [
    # (parent relname, _StubResolver kind, live relkind) — the 5 parent
    # relkinds a trigger may attach to, per the #838 Steps 1-2 design.
    ("tbl_r", "table", "r"),
    ("tbl_p", "partitioned_table", "p"),
    ("view_v", "view", "v"),
    ("mview_m", "materialized_view", "m"),
    ("ft_f", "foreign_table", "f"),
]


class TestDefect2CreateReplaceAndTriggers:
    """CREATE OR REPLACE on missing objects acts as a plain CREATE; trigger
    steps are gated through parent-relation ownership (#838 Defect 2)."""

    @pytest.mark.parametrize("label,stype,sql", [
        ("FUNCTION", "function",
         "CREATE OR REPLACE FUNCTION f() RETURNS int LANGUAGE sql AS $$ SELECT 1; $$;"),
        ("PROCEDURE", "procedure",
         "CREATE OR REPLACE PROCEDURE p() LANGUAGE sql AS $$ SELECT 1; $$;"),
        ("PROCEDURE-as-function", "function",
         "CREATE OR REPLACE PROCEDURE p() LANGUAGE sql AS $$ SELECT 1; $$;"),
        ("VIEW", "view", "CREATE OR REPLACE VIEW v AS SELECT 1;"),
    ])
    @pytest.mark.parametrize("owner_state,expected", [
        # Derivation: missing target -> plain CREATE owned by executor ->
        # PASS; owned -> PASS; postgres-owned -> flag 'owned by postgres'
        # (12-cell decision table from TC-838-020).
        ("missing", None),
        ("owned", None),
        ("pg_owned", "owned by postgres"),
    ])
    def test_tc_838_020_replace_matrix(self, label, stype, sql, owner_state, expected):
        name = {"FUNCTION": "f", "PROCEDURE": "p", "PROCEDURE-as-function": "p", "VIEW": "v"}[label]
        kind = "view" if stype == "view" else "function"
        stub = {
            "missing": _StubResolver([]),
            "owned": _StubResolver([{"name": name, "schema": "public", "kind": kind, "owner": "victoria"}]),
            "pg_owned": _StubResolver([{"name": name, "schema": "public", "kind": kind, "owner": "postgres"}]),
        }[owner_state]
        assert _reason(_step(sql, stype=stype, path=f"public.{name}"), "victoria", stub) == expected

    @pytest.mark.parametrize("tbl,kind,_live", _PARENTS)
    @pytest.mark.parametrize("stype", ["table.trigger", "trigger"])
    @pytest.mark.parametrize("sql_form", ["create", "or_replace"])
    def test_tc_838_021_missing_trigger_on_owned_parent_passes(self, tbl, kind, _live, stype, sql_form):
        # Derivation: the trigger does not exist yet; the parent relation is
        # owned by db_user across all 5 relkinds, so creating the trigger is
        # a DB_USER-ownable operation -> allow in all 20 combinations.
        sql = (_CRT if sql_form == "or_replace" else _CT).format(tbl=tbl)
        stub = _StubResolver([{"name": tbl, "schema": "public", "kind": kind, "owner": "victoria"}])
        assert _reason(_step(sql, stype=stype, path=f"public.{tbl}.tr"), "victoria", stub) is None

    @pytest.mark.parametrize("tbl,kind,_live", _PARENTS)
    @pytest.mark.parametrize("sql_form", ["create", "or_replace"])
    def test_tc_838_022_missing_trigger_on_pg_parent_flagged(self, tbl, kind, _live, sql_form):
        # Derivation: the plain-CREATE shortcut previously let a trigger on
        # a postgres-owned parent bypass the gate entirely; now every
        # trigger step (CREATE or CREATE OR REPLACE) resolves the parent's
        # owner and flags when it is not db_user.
        sql = (_CRT if sql_form == "or_replace" else _CT).format(tbl=tbl)
        stub = _StubResolver([{"name": tbl, "schema": "public", "kind": kind, "owner": "postgres"}])
        assert _reason(_step(sql, stype="table.trigger", path=f"public.{tbl}.tr"), "victoria", stub) \
            == "owned by postgres"

    @pytest.mark.parametrize("sql_form", ["create", "or_replace"])
    @pytest.mark.parametrize("stype", ["table.trigger", "trigger"])
    def test_tc_838_023_missing_trigger_missing_parent_flags(self, sql_form, stype):
        # Derivation: neither the trigger nor its parent table exists in the
        # catalog or the plan; creating a trigger on a nonexistent relation
        # would fail at apply time, so fail closed with the missing-target
        # reason (TC-838-023).
        sql = (_CRT if sql_form == "or_replace" else _CT).format(tbl="public.ghost_tbl")
        assert _reason(_step(sql, stype=stype, path="public.ghost_tbl.tr"),
                       "victoria", _StubResolver([])) == "target object does not exist"

    def test_tc_838_024_same_plan_parent(self):
        # (a) Derivation: fresh-install shape — the plan creates new_tbl
        # (step 1) and then the trigger on it (step 2); the parent is
        # missing from the catalog but created earlier in the same plan by
        # db_user, so allow.
        created = set()
        sql_t = "CREATE TABLE public.new_tbl (id int);"
        sql_tr = _CRT.format(tbl="public.new_tbl")
        r_last = None
        for s in (_step(sql_t, stype="table", path="public.new_tbl"),
                  _step(sql_tr, stype="table.trigger", path="public.new_tbl.tr")):
            r_last = _reason(s, "victoria", _StubResolver([]), frozenset(created))
            created |= pcs._relations_created_in_step(s)
        assert r_last is None
        # (b) Derivation: live catalog ownership takes precedence over a
        # CREATE TABLE IF NOT EXISTS in the plan — existing_pg_tbl is
        # postgres-owned, so the trigger step flags 'owned by postgres'.
        stub_b = _StubResolver([{"name": "existing_pg_tbl", "schema": "public", "kind": "table", "owner": "postgres"}])
        created = set()
        for s in (_step("CREATE TABLE IF NOT EXISTS public.existing_pg_tbl (id int);",
                        stype="table", path="public.existing_pg_tbl"),
                  _step(_CRT.format(tbl="public.existing_pg_tbl"), stype="table.trigger",
                        path="public.existing_pg_tbl.tr")):
            r_last = _reason(s, "victoria", stub_b, frozenset(created))
            created |= pcs._relations_created_in_step(s)
        assert r_last == "owned by postgres"

    def test_tc_838_025_existing_trigger_owner_matrix(self):
        # Derivation: an existing trigger is judged by its table's owner
        # (the resolver returns the trigger-row owner); DB_USER-owned
        # passes, postgres-owned flags.
        stub = _StubResolver([
            {"name": "tr_owned", "schema": "public", "kind": "trigger", "table": "t_owned", "owner": "victoria"},
            {"name": "tr_pg", "schema": "public", "kind": "trigger", "table": "t_pg", "owner": "postgres"},
        ])
        assert _reason(_step(_CRT.format(tbl="public.t_owned"), stype="table.trigger",
                             path="public.t_owned.tr_owned"), "victoria", stub) is None
        assert _reason(_step(_CRT.format(tbl="public.t_pg"), stype="trigger",
                             path="public.t_pg.tr_pg"), "victoria", stub) == "owned by postgres"

    def test_tc_838_026_cross_table_trigger_name_collision(self):
        # Derivation: trigger names are TABLE-SCOPED in PostgreSQL, so a
        # same-named trigger on a different table must neither poison nor
        # bypass the ownership decision.  Subcase A: zz exists only on
        # postgres_tbl (postgres-owned); creating zz on agent_tbl
        # (victoria-owned) must PASS.  Subcase B: zz exists only on agent_tbl
        # (victoria-owned); creating zz on postgres_tbl (postgres-owned)
        # must FLAG — with an unscoped lookup this case would wrongly allow.
        stub_a = _StubResolver([
            {"name": "zz_touch", "schema": "public", "kind": "trigger", "table": "postgres_tbl", "owner": "postgres"},
            {"name": "agent_tbl", "schema": "public", "kind": "table", "owner": "victoria"},
        ])
        assert _reason(_step(_CRT.format(tbl="public.agent_tbl"), stype="table.trigger",
                             path="public.agent_tbl.zz_touch"), "victoria", stub_a) is None
        stub_b = _StubResolver([
            {"name": "zz_touch", "schema": "public", "kind": "trigger", "table": "agent_tbl", "owner": "victoria"},
            {"name": "postgres_tbl", "schema": "public", "kind": "table", "owner": "postgres"},
        ])
        assert _reason(_step(_CRT.format(tbl="public.postgres_tbl"), stype="table.trigger",
                             path="public.postgres_tbl.zz_touch"), "victoria", stub_b) \
            == "owned by postgres"

    @pytest.mark.parametrize("stype,sql,op,path", [
        ("table", "ALTER TABLE public.missing_t ADD COLUMN c int;", "alter", "public.missing_t"),
        ("table.column", "ALTER TABLE public.missing_t ADD COLUMN c int;", "alter", "public.missing_t.c"),
        ("table", "DROP TABLE public.missing_t;", "drop", "public.missing_t"),
        ("function", "DROP FUNCTION public.missing_f();", "drop", "public.missing_f"),
        ("trigger", "DROP TRIGGER missing_tr ON public.owned_t;", "drop", "public.owned_t.missing_tr"),
        ("view.comment", "COMMENT ON VIEW public.missing_v IS 'x';", "alter", "public.missing_v"),
        ("table", "GRANT SELECT ON TABLE public.missing_t TO r;", "grant", "public.missing_t"),
    ])
    def test_tc_838_027_non_create_on_missing_fails_closed(self, stype, sql, op, path):
        # Derivation: only CREATE-only steps may target nonexistent objects
        # (they create them); ALTER/DROP/COMMENT/GRANT on a missing object
        # fails at apply time, so the gate must flag with the missing-target
        # reason for every operation shape in the table.
        assert _reason(_step(sql, stype=stype, op=op, path=path), "victoria", _StubResolver([])) \
            == "target object does not exist"

    def test_tc_838_028_comment_on_view_and_function(self):
        # Derivation: COMMENT ON VIEW/FUNCTION steps (view.comment /
        # function.comment types) must resolve ownership like any other
        # step instead of failing as unparseable; expected: owned passes,
        # postgres-owned flags.
        stub = _StubResolver([
            {"name": "v_owned", "schema": "public", "kind": "view", "owner": "victoria"},
            {"name": "v_pg", "schema": "public", "kind": "view", "owner": "postgres"},
            {"name": "fn_owned", "schema": "public", "kind": "function", "owner": "victoria"},
        ])
        assert _reason(_step("COMMENT ON VIEW public.v_owned IS 'updated';", stype="view.comment",
                             op="alter", path="public.v_owned"), "victoria", stub) is None
        assert _reason(_step("COMMENT ON VIEW public.v_pg IS 'updated';", stype="view.comment",
                             op="alter", path="public.v_pg"), "victoria", stub) == "owned by postgres"
        assert _reason(_step("COMMENT ON FUNCTION public.fn_owned() IS 'x';", stype="function.comment",
                             op="alter", path="public.fn_owned"), "victoria", stub) is None


# ---------------------------------------------------------------------------
# Defect 3 — peer-shadowed views (TC-838-040 .. TC-838-045)
# ---------------------------------------------------------------------------

_SYNTHETIC_SCHEMA = """
CREATE TABLE t1 (
    id int
);
CREATE TABLE IF NOT EXISTS public.t2 (
    id int
);
CREATE VIEW v1 AS SELECT 1;
CREATE OR REPLACE VIEW ai_model_param_issues AS SELECT 1;
CREATE OR REPLACE VIEW public.v2 AS SELECT 1;
-- CREATE VIEW fake_comment_view AS SELECT 1;
CREATE OR REPLACE FUNCTION body_fn() RETURNS int AS $$
BEGIN
    -- CREATE VIEW fake_body_view AS SELECT 1;
    RETURN 1;
END;
$$ LANGUAGE plpgsql;
"""


class TestDefect3Detect:
    """detect_peer_shadowed.py must extract tables AND views, and match
    schema.sql VIEWs only against target FOREIGN TABLEs (#838 Defect 3)."""

    def test_tc_838_040_extraction_unit(self, tmp_path):
        # Derivation: the synthetic file declares exactly two TABLEs (t1,
        # public.t2) and three VIEWs (v1, ai_model_param_issues, public.v2);
        # commented-out and function-body DDL must be excluded — so the
        # expected sets are exactly those names.
        assert _extract_schema_tables(_SYNTHETIC_SCHEMA) == ["t1", "t2"]
        assert _extract_schema_views(_SYNTHETIC_SCHEMA) == ["ai_model_param_issues", "v1", "v2"]

    def test_tc_838_040_real_schema_sql(self):
        # Derivation: database/schema.sql (verified 2026-12-18) declares 109
        # unqualified CREATE TABLEs and exactly 20 CREATE OR REPLACE VIEWs,
        # including the three views named in TC-838-040.
        real = SCHEMA_SQL.read_text(encoding="utf-8")
        tables = _extract_schema_tables(real)
        views = _extract_schema_views(real)
        assert len(tables) == 109  # grep -c '^CREATE TABLE ' == 109
        assert len(views) == 20     # grep -c '^CREATE OR REPLACE VIEW' == 20
        for expected in ("ai_model_param_issues", "v_agents", "delegation_knowledge"):
            assert expected in views

    def test_tc_838_064c_weird_whitespace_view_extracted(self):
        # Derivation: a block comment between CREATE and OR REPLACE VIEW
        # plus newlines between tokens is still a view declaration; masking
        # replaces the comment with a space, so the regex must still match.
        sql = "CREATE /* hdr */ OR REPLACE VIEW\n  public.ai_model_param_issues\nAS SELECT 1;"
        assert _extract_schema_views(sql) == ["ai_model_param_issues"]

    def test_tc_838_041_ft_shadowing_view_detected(self, tmp_path, monkeypatch, capsys):
        # Derivation: on a peer, ai_model_param_issues is a FOREIGN TABLE
        # (relkind='f') while schema.sql declares a VIEW; detect must emit a
        # JSON row naming it with relkind 'f' and a reason noting the VIEW
        # declaration.  postgres_fdw cannot be created by a non-superuser on
        # this host, so the catalog query is monkeypatched: the assertion
        # targets (a) the emitted JSON mapping and (b) the SQL parameter
        # wiring (views list goes to the relkind='f'-only array).
        schema_file = tmp_path / "schema.sql"
        schema_file.write_text(
            "CREATE OR REPLACE VIEW ai_model_param_issues AS SELECT 1;\n"
            "CREATE TABLE ai_models (id int);\n", encoding="utf-8")
        captured = {}

        class _Cur:
            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

            def execute(self, query, params):
                captured["query"] = query
                captured["params"] = params

            def fetchall(self):
                # Row shape mirrors the SELECT list: (relname, relkind, kind)
                return [("ai_model_param_issues", "f", "foreign table")]

        class _Conn:
            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

            def cursor(self):
                return _Cur()

        import psycopg2
        monkeypatch.setattr(psycopg2, "connect", lambda dsn: _Conn())
        with redirect_stdout(io.StringIO()) as out:
            rc = detect_main(["--schema-file", str(schema_file), "--dbname", "fake"])
        assert rc == 0
        row = json.loads(out.getvalue().strip().splitlines()[0])
        assert row["name"] == "ai_model_param_issues"
        assert row["relkind"] == "f"
        assert row["kind"] == "foreign table"
        assert row["declared"] == "VIEW"
        assert "declares it as a VIEW" in row["reason"]
        # The views array must be the second ANY(%s) parameter and the query
        # must restrict it to relkind = 'f' (the TC-838-042 guard lives in
        # this WHERE clause).
        assert captured["params"][0] == ["ai_models"]
        assert captured["params"][1] == ["ai_model_param_issues"]
        assert "c.relkind = 'f' AND c.relname = ANY(%s)" in captured["query"]

    def test_tc_838_042a_live_normal_views_not_shadowed(self, tmp_path):
        # Derivation (CRITICAL NEGATIVE REGRESSION): a schema.sql VIEW that
        # exists as a normal VIEW (relkind='v') on the target is NOT
        # peer-shadowed and must stay managed by pgschema.  Live on a
        # scratch DB (nova is rolcreatedb=t): seed the three TC-838-042
        # views as real views and expect detect to emit ZERO rows.
        if _psycopg_unavailable():
            pytest.skip("live PostgreSQL unavailable")
        dbname = f"nova_mind_838_py_normview_{os.getpid()}"
        subprocess.run(["createdb", "-U", "nova", dbname], capture_output=True, check=False)
        try:
            seed = subprocess.run(
                ["psql", "-U", "nova", "-d", dbname, "-v", "ON_ERROR_STOP=1", "-c",
                 "CREATE TABLE ai_models (id int, model_id varchar, default_params jsonb, "
                 "capabilities jsonb, capabilities_gateway_version varchar); "
                 "CREATE VIEW ai_model_param_issues AS SELECT model_id FROM ai_models; "
                 "CREATE VIEW v_agents AS SELECT 1 AS id; "
                 "CREATE VIEW delegation_knowledge AS SELECT 1 AS id;"],
                capture_output=True, text=True)
            if seed.returncode != 0:
                pytest.skip(f"scratch seed failed: {seed.stderr[:200]}")
            schema_file = tmp_path / "schema.sql"
            shutil.copy(SCHEMA_SQL, schema_file)
            with redirect_stdout(io.StringIO()) as out:
                rc = detect_main(["--schema-file", str(schema_file),
                                  "--dsn", f"host=/var/run/postgresql dbname={dbname} user=nova"])
            assert rc == 0
            assert out.getvalue().strip() == ""  # zero shadowed rows
        finally:
            subprocess.run(["dropdb", "-U", "nova", dbname], capture_output=True)

    def test_tc_838_042b_live_drifted_view_stays_managed(self, tmp_path):
        # Derivation: the drifted delegation_knowledge view (normal relkind
        # 'v') must remain MANAGED: pgschema plans a CREATE OR REPLACE VIEW
        # step for it, the gate allows it (nova-owned), and pgschema apply
        # succeeds as the non-superuser nova — proving the #838 ignore logic
        # does not over-exclude normal views.
        if _psycopg_unavailable() or not shutil.which("pgschema"):
            pytest.skip("live PostgreSQL/pgschema unavailable")
        dbname = f"nova_mind_838_py_driftview_{os.getpid()}"
        subprocess.run(["createdb", "-U", "nova", dbname], capture_output=True, check=False)
        scratch = tmp_path / "scratch"
        scratch.mkdir()
        try:
            # Minimal self-contained schema so the drifted view is the only
            # planned change (the full-schema variant is covered by the
            # BATS live suite; see test_issue_838_plan_gate.bats).
            (scratch / "schema.sql").write_text(
                "CREATE TABLE entity_facts (id int, entity_id int, key varchar, value text);\n"
                "CREATE OR REPLACE VIEW delegation_knowledge AS SELECT id, key FROM entity_facts "
                "WHERE entity_id = 1 AND key IN ('delegates_to','task_delegation');\n",
                encoding="utf-8")
            subprocess.run(["psql", "-U", "nova", "-d", dbname, "-v", "ON_ERROR_STOP=1", "-c",
                            "CREATE TABLE entity_facts (id int, entity_id int, key varchar, value text); "
                            "CREATE VIEW delegation_knowledge AS SELECT id, key FROM entity_facts;"],
                           capture_output=True, check=True)
            shutil.copy(REPO_ROOT / "database" / ".pgschemaignore", scratch / ".pgschemaignore")
            r = subprocess.run(["pgschema", "plan", "--host", "/var/run/postgresql",
                                "--user", "nova", "--db", dbname, "--schema", "public",
                                "--file", "schema.sql", "--plan-host", "/var/run/postgresql",
                                "--plan-db", dbname, "--plan-user", "nova",
                                "--output-json", "plan.json", "--no-color"],
                               cwd=scratch, capture_output=True, text=True)
            assert r.returncode == 0, r.stderr[-500:]
            plan = json.loads((scratch / "plan.json").read_text())
            steps = [s for g in (plan.get("groups") or []) for s in g.get("steps", [])
                     if s.get("type") != "privilege"]
            assert any("delegation_knowledge" in s.get("path", "")
                       and "CREATE OR REPLACE VIEW" in s.get("sql", "").upper()
                       for s in steps), steps
            gate = subprocess.run([sys.executable, str(REPO_ROOT / "database" / "plan_check_superuser.py"),
                                   "--plan", "plan.json", "--dbname", dbname, "--db-user", "nova"],
                                  cwd=scratch, capture_output=True, text=True)
            assert gate.returncode == 0, gate.stderr
            apply = subprocess.run(["pgschema", "apply", "--host", "/var/run/postgresql",
                                    "--user", "nova", "--db", dbname, "--schema", "public",
                                    "--plan", "plan.json", "--auto-approve", "--no-color"],
                                   cwd=scratch, capture_output=True, text=True)
            assert apply.returncode == 0, apply.stderr[-500:]
        finally:
            subprocess.run(["dropdb", "-U", "nova", dbname], capture_output=True)

    def test_tc_838_043_inject_ft_into_both_sections(self, tmp_path):
        # Derivation: pgschema ignore sections match strictly by declared
        # kind (verified empirically: [tables] suppresses table steps,
        # [views] view steps), so a relkind='f' name must land in BOTH
        # sections while a relkind='v' name lands only in [views]; a second
        # run must be idempotent (no duplicates).
        for base in (".pgschemaignore", ".pgschemaignore-peer"):
            dst = tmp_path / base
            shutil.copy(REPO_ROOT / "database" / base, dst)
            for _ in range(2):
                rc = inject_peer_shadowed_ignores.main([
                    "--ignore-file", str(dst),
                    "--names", "ai_model_param_issues,agent_bootstrap_context",
                    "--relkinds", "f,v"])
                assert rc == 0
            data = tomllib.loads(dst.read_text(encoding="utf-8"))
            assert data["tables"]["patterns"].count("ai_model_param_issues") == 1
            assert data["views"]["patterns"].count("ai_model_param_issues") == 1
            assert "agent_bootstrap_context" in data["views"]["patterns"]
            assert "agent_bootstrap_context" not in data["tables"]["patterns"]
            # Pre-existing content must survive injection.
            assert "notify_schema_change" in data["functions"]["patterns"]
            assert "audit_soul_protect_*" in data["functions"]["patterns"]

    def test_tc_838_044_zero_steps_zero_grants_for_shadowed_ft(self, tmp_path, monkeypatch, capsys):
        # Derivation: with ai_model_param_issues detected as peer-shadowed,
        # strip_destructive --ignore-objects must remove every plan step
        # referencing it (its <name>_id_seq sequence too), leaving a plan
        # the gate passes (exit 0), and filter_shadowed_grants must skip all
        # four schema.sql GRANT SELECT statements targeting it.  The plan
        # fixture mirrors the real pgschema step shapes (verified against
        # the live drift experiment, SE #1657 step 5 log).
        plan = _plan(
            _step("CREATE OR REPLACE VIEW ai_model_param_issues AS SELECT 1;", stype="view", path="public.ai_model_param_issues"),
            _step("COMMENT ON VIEW public.ai_model_param_issues IS 'Advisory...';", stype="view.comment", op="alter", path="public.ai_model_param_issues"),
            _step("DROP VIEW public.ai_model_param_issues;", stype="view", op="drop", path="public.ai_model_param_issues"),
            _step("GRANT SELECT ON TABLE ai_model_param_issues TO r;", stype="privilege", path="privileges.VIEW.ai_model_param_issues.r"),
            _step("CREATE TABLE public.unrelated (id int);", stype="table", path="public.unrelated"),
        )
        plan_path = _write_plan(tmp_path, plan)
        out_path = str(tmp_path / "filtered.json")
        rc = strip_destructive_cli.main([
            "--plan", plan_path, "--output", out_path,
            "--ignore-objects", "ai_model_param_issues"])
        assert rc == 0
        filtered = json.loads(Path(out_path).read_text())
        steps = [s for g in (filtered["groups"] or []) for s in g.get("steps", [])]
        assert not any("ai_model_param_issues" in s.get("path", "") for s in steps)
        assert any(s.get("path") == "public.unrelated" for s in steps)
        # Gate on the filtered plan: exit 0 (no steps referencing the
        # shadowed object remain; the unrelated create is create-only).
        rc, err = _run_gate(["--plan", out_path])
        assert rc == 0
        assert err == ""
        # Grants: the 4 GRANT SELECT statements from schema.sql (lines
        # ~21501-21523 grant to bootstrap_reader, graybeard, nova, victoria)
        # must all be skipped for the shadowed name.
        import filter_shadowed_grants as fsg
        grants = "\n".join([
            "GRANT SELECT ON TABLE ai_model_param_issues TO bootstrap_reader;",
            "GRANT SELECT ON TABLE ai_model_param_issues TO graybeard;",
            "GRANT SELECT ON TABLE ai_model_param_issues TO nova;",
            "GRANT SELECT ON TABLE ai_model_param_issues TO victoria;",
            "GRANT SELECT ON TABLE other_table TO public;",
        ])
        monkeypatch.setattr("sys.stdin", io.StringIO(grants))
        with redirect_stdout(io.StringIO()) as out, redirect_stderr(io.StringIO()):
            rc = fsg.main(["--shadowed-names", "ai_model_param_issues"])
        assert rc == 0
        assert "ai_model_param_issues" not in out.getvalue()
        assert "GRANT SELECT ON TABLE other_table TO public;" in out.getvalue()

    def test_tc_838_045_regression_marker(self):
        # TC-838-045 runs the existing TC-608*/TC-1231* BATS suites; those
        # live suites need superuser-only postgres_fdw on this host and run
        # at the staging gate.  This pytest marker asserts the shared
        # extraction contract they depend on so nothing regresses silently:
        # agent_bootstrap_context is a schema.sql VIEW here and must be in
        # the extracted view list (it is NOT a schema.sql table).
        real = SCHEMA_SQL.read_text(encoding="utf-8")
        assert "agent_bootstrap_context" in _extract_schema_views(real)
        assert "agent_bootstrap_context" not in _extract_schema_tables(real)


# ---------------------------------------------------------------------------
# Scope item 4 — ignore-file [functions], notify_schema_change, live sims
# (TC-838-050 .. TC-838-053)
# ---------------------------------------------------------------------------

class TestScope4IgnoreFunctionsAndNotify:
    """[functions] excludes superuser-only event triggers; the nova-local
    notify_schema_change() leaves schema.sql for peers (#838 Scope item 4)."""

    @pytest.mark.parametrize("fname", [".pgschemaignore", ".pgschemaignore-peer"])
    def test_tc_838_050_functions_patterns(self, fname):
        # Derivation: audit_soul_protect_* and notify_schema_change are
        # superuser-only / nova-local functions that a non-superuser apply
        # must never plan, so both ignore files must list them under
        # [functions] in valid TOML.
        data = tomllib.loads((REPO_ROOT / "database" / fname).read_text(encoding="utf-8"))
        assert "audit_soul_protect_*" in data["functions"]["patterns"]
        assert "notify_schema_change" in data["functions"]["patterns"]

    def test_tc_838_050_peer_retains_peer_only_patterns(self):
        # Derivation: .pgschemaignore-peer additionally carries the
        # bootstrap-context protection stack that only peers need.
        data = tomllib.loads((REPO_ROOT / "database" / ".pgschemaignore-peer").read_text(encoding="utf-8"))
        assert "bootstrap_context_view_*" in data["functions"]["patterns"]
        assert "protect_bootstrap_context_writes_v2" in data["functions"]["patterns"]

    def test_tc_838_051_notify_schema_change_removed_and_manifest_green(self):
        # Derivation: notify_schema_change() is nova-local schema-dumper
        # tooling that must not ship to peers — zero occurrences in
        # schema.sql; motivation_d100 and roll_d100() (manifest-protected
        # hand-authored objects with SECURITY DEFINER + pinned search_path)
        # must remain; the static manifest backstop must still pass 7/7.
        sql = SCHEMA_SQL.read_text(encoding="utf-8")
        assert "notify_schema_change" not in sql
        assert "CREATE TABLE IF NOT EXISTS motivation_d100" in sql
        assert "CREATE OR REPLACE FUNCTION roll_d100()" in sql
        assert "SECURITY DEFINER" in sql.split("CREATE OR REPLACE FUNCTION roll_d100()")[1][:2000]
        r = subprocess.run([sys.executable, str(REPO_ROOT / "database" / "check_schema_manifest.py")],
                           capture_output=True, text=True)
        assert r.returncode == 0, r.stdout + r.stderr
        assert "all 7 schema manifest check(s) passed" in r.stdout

    def test_tc_838_052_pipeline_stub_peer_simulation(self):
        # Derivation (peer simulation via stub catalog — the
        # postgres_fdw/postgres-owned subcases need superuser and run at the
        # staging gate; this is their deterministic counterpart): a plan
        # containing the victoria-incident shape — drift SECURITY DEFINER
        # roll_d100 (owned), missing guard function, missing guard trigger
        # on an owned table, drifted postgres-owned notify helper — must
        # pass the gate once the postgres-owned step is stripped, and the
        # gate must flag the postgres-owned SECURITY DEFINER step when run
        # unstripped.
        stub = _StubResolver([
            # roll_d100 exists, owned by the agent, SECURITY DEFINER.
            {"name": "roll_d100", "schema": "public", "kind": "function", "owner": "agent"},
            # agent_bootstrap_context_local owned by the agent (parent of
            # the to-be-created guard trigger).
            {"name": "agent_bootstrap_context_local", "schema": "public", "kind": "table", "owner": "agent"},
            # postgres-owned stray helper (subcase 52b stand-in).
            {"name": "audit_soul_protect_ddl", "schema": "public", "kind": "function", "owner": "postgres"},
        ])
        plan = _plan(
            _step(ROLL_D100_SQL, path="public.roll_d100"),
            _step("CREATE OR REPLACE FUNCTION guard_local_domain_shared_collision() RETURNS trigger "
                  "LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END; $$;", path="public.guard_local_domain_shared_collision"),
            _step(_CRT.format(tbl="public.agent_bootstrap_context_local"), stype="table.trigger",
                  path="public.agent_bootstrap_context_local.guard_local_domain_shared_collision"),
            _step(AUDIT_SOUL_PROTECT_DDL_SQL, path="public.audit_soul_protect_ddl"),
        )
        # Unstripped: the event_trigger step flags (superuser-only type).
        flagged = check_plan_steps(plan, "agent", stub)
        assert any(r == "RETURNS event_trigger (superuser-only)" for (_, r, _, _) in flagged)
        # The victoria-incident steps themselves (roll_d100 drift, guard
        # function create, guard trigger create) pass:
        incident_paths = {"public.roll_d100",
                          "public.guard_local_domain_shared_collision",
                          "public.agent_bootstrap_context_local.guard_local_domain_shared_collision"}
        assert not (incident_paths & {p for (p, _, _, _) in flagged})

    def test_tc_838_053_strip_removes_pg_owned_guard_function(self):
        # Derivation (53b, stub counterpart): the drifted postgres-owned
        # guard_local_domain_shared_collision() must be stripped by
        # strip_destructive --db-user so the gate exits 0 on the filtered
        # plan, while the gate on the unstripped plan flags it 'owned by
        # postgres'.  (53c): the same function owned by the agent is kept.
        stub = _StubResolver([
            {"name": "guard_local_domain_shared_collision", "schema": "public",
             "kind": "function", "owner": "postgres"},
        ])
        plan = _plan(
            _step("CREATE OR REPLACE FUNCTION guard_local_domain_shared_collision() RETURNS trigger "
                  "LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'x'; END; $$;",
                  path="public.guard_local_domain_shared_collision"),
        )
        # Unstripped gate -> flagged.
        flagged = check_plan_steps(plan, "agent", stub)
        assert flagged and flagged[0][1] == "owned by postgres"
        # Stripped -> zero steps remain, gate passes.
        filtered, stripped, excluded = strip_destructive(
            json.loads(json.dumps(plan)), db_user="agent", resolver=stub)
        assert stripped == 1
        assert not [s for g in filtered["groups"] for s in g["steps"]]
        # 53c: agent-owned drifted function is kept.
        stub_agent = _StubResolver([
            {"name": "guard_local_domain_shared_collision", "schema": "public",
             "kind": "function", "owner": "agent"},
        ])
        filtered, stripped, excluded = strip_destructive(
            json.loads(json.dumps(plan)), db_user="agent", resolver=stub_agent)
        assert stripped == 0
        assert len(filtered["groups"][0]["steps"]) == 1


def check_plan_steps(plan, db_user, resolver):
    """Run check_plan's per-step logic over an in-memory plan.

    Reuses check_plan by writing the plan to a temp file (check_plan takes a
    path); returns its (path, reason, sql, owner) tuples.  Inputs: plan dict,
    db_user, resolver.  Side effects: temp file (cleaned up).
    """
    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as fh:
        json.dump(plan, fh)
        name = fh.name
    try:
        return check_plan(name, db_user, resolver)
    finally:
        os.unlink(name)


# ---------------------------------------------------------------------------
# Adversarial, malformed & boundary gates (TC-838-060 .. TC-838-065)
# ---------------------------------------------------------------------------

class TestAdversarialAndMalformed:
    """Malformed plans and hostile SQL must fail closed, never crash, and
    never exit 0 (Workflow 4 Step 3 mandatory gate)."""

    def test_tc_838_060a_truncated_json_exits_2(self, tmp_path):
        # Derivation: unreadable JSON is a usage-level failure -> exit 2
        # with 'Failed to read plan:' (never an uncaught traceback).
        p = tmp_path / "bad.json"
        p.write_text('{"groups": [', encoding="utf-8")
        rc, err = _run_gate(["--plan", str(p)])
        assert rc == 2
        assert "Failed to read plan" in err

    def test_tc_838_060b_missing_plan_file_exits_2(self, tmp_path):
        rc, err = _run_gate(["--plan", "/nonexistent/plan.json"])
        assert rc == 2
        assert "Failed to read plan" in err

    @pytest.mark.parametrize("plan,expected_rc", [
        # Derivation: structurally wrong top levels/groups are malformed
        # plan input -> exit 2; step-level faults are flagged steps ->
        # exit 1.  Both fail closed; neither may exit 0 nor crash.
        ([1, 2], 2),
        ("just a string", 2),
        ({"version": "1.0.0", "groups": "not-a-list"}, 2),
        ({"groups": [None]}, 2),
        ({"groups": [{"steps": [{"sql": None, "type": "function", "operation": "create", "path": "public.f"}]}]}, 1),
        ({"groups": [{"steps": [{"sql": 123, "type": "function", "operation": "create", "path": "public.f"}]}]}, 1),
        ({"groups": [{"steps": [{"sql": "SELECT 1", "type": "function", "operation": "create", "path": None}]}]}, 1),
        ({"groups": [{"steps": [{"sql": "SELECT 1", "type": "function", "operation": "create", "path": ["public", "t"]}]}]}, 1),
        ({"groups": [{"steps": [{"sql": "SELECT 1", "type": None, "operation": "create", "path": "public.f"}]}]}, 1),
        ({"groups": [{"steps": [None]}]}, 1),
    ])
    def test_tc_838_061_wrong_json_types_fail_closed(self, tmp_path, plan, expected_rc):
        p = _write_plan(tmp_path, plan)
        rc, err = _run_gate(["--plan", p])
        assert rc == expected_rc
        if expected_rc == 1:
            assert "malformed step" in err
        assert rc != 0

    @pytest.mark.parametrize("stype,path", [
        # Derivation: trigger paths must be exactly schema.table.trigger
        # (3 parts).  0-, 1-, 2-, and 4-part paths for relation/function/
        # trigger shapes fall through every resolution branch and must
        # flag 'unparseable or unresolvable object reference'.
        ("function", ""),
        ("function", "roll_d100"),
        ("table.trigger", "public.only_two_parts"),
        ("trigger", "public.only_two_parts"),
        ("function", "public.a.b.c"),
        ("trigger", "public.t.tr.extra"),
    ])
    def test_tc_838_062_path_arity_bva_flags(self, stype, path):
        sql = "CREATE OR REPLACE FUNCTION f() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$;"
        assert _reason(_step(sql, stype=stype, path=path), "victoria", _StubResolver([])) \
            == "unparseable or unresolvable object reference"

    def test_tc_838_063_prefix_suffix_collision_boundaries(self):
        # Derivation: --ignore-objects matches the bare name as a FULL path
        # component, so ai_model_param_issues strips itself and its
        # <name>_id_seq but NOT siblings sharing a prefix or suffix (the
        # component-anchored regex is the whole point of #608's matcher).
        plan = _plan(
            _step("CREATE OR REPLACE VIEW ai_model_param_issues AS SELECT 1;", stype="view", path="public.ai_model_param_issues"),
            _step("CREATE OR REPLACE VIEW ai_model_param_issues_v2 AS SELECT 1;", stype="view", path="public.ai_model_param_issues_v2"),
            _step("CREATE OR REPLACE VIEW my_ai_model_param_issues AS SELECT 1;", stype="view", path="public.my_ai_model_param_issues"),
            _step("CREATE OR REPLACE VIEW ai_model_param_issues_local AS SELECT 1;", stype="view", path="public.ai_model_param_issues_local"),
            _step("GRANT USAGE ON SEQUENCE ai_model_param_issues_id_seq TO r;", stype="privilege", path="privileges.SEQUENCE.ai_model_param_issues_id_seq.r"),
        )
        filtered, stripped, _ = strip_destructive(
            json.loads(json.dumps(plan)), ignored_objects=["ai_model_param_issues"])
        paths = {s["path"] for g in filtered["groups"] for s in g["steps"]}
        assert "public.ai_model_param_issues" not in paths
        assert "privileges.SEQUENCE.ai_model_param_issues_id_seq.r" not in paths
        assert {"public.ai_model_param_issues_v2",
                "public.my_ai_model_param_issues",
                "public.ai_model_param_issues_local"} <= paths
        # Derivation: 2 stripped = the exact name + its id_seq grant.
        assert stripped == 2

    def test_tc_838_064_multiline_weird_whitespace_sql(self):
        # Derivation: \s in the matchers covers \n, \t and \r, so a
        # header with newlines/tabs/comments interleaved must still be
        # classified: (a) RETURNS pg_catalog.event_trigger flags; (b)
        # LANGUAGE "C" after the body flags as untrusted.
        sql_a = ('CREATE\n\tOR\r\n\tREPLACE /* c */ FUNCTION\n  roll_d100()\nRETURNS\n'
                 '\tpg_catalog.event_trigger\nLANGUAGE\t"plpgsql" AS $$ BEGIN END; $$;')
        assert _reason(_step(sql_a, path="public.roll_d100"), "victoria", _StubResolver([])) \
            == "RETURNS event_trigger (superuser-only)"
        sql_b = 'CREATE\n  OR\n  REPLACE\n   FUNCTION f() RETURNS int LANGUAGE\n  "C" AS $$ SELECT 1; $$;'
        assert _reason(_step(sql_b, path="public.f"), "victoria", _StubResolver([])) \
            == "untrusted LANGUAGE c"

    def test_tc_838_065a_detect_cli_fail_closed(self, tmp_path, capsys):
        # Derivation: every detect failure mode must exit 2 with an ERROR
        # line so _resolve_peer_shadowed_relations fails closed and the
        # installer skips the apply stage (TC-838-065).
        empty = tmp_path / "empty.sql"
        empty.write_text("-- no DDL at all\nSELECT 1;\n", encoding="utf-8")
        with redirect_stderr(io.StringIO()) as err:
            rc = detect_main(["--schema-file", str(empty), "--dbname", "fake"])
        assert rc == 2
        assert "ERROR" in err.getvalue()
        # Unreachable DSN
        schema_file = tmp_path / "schema.sql"
        schema_file.write_text("CREATE TABLE t (id int);\n", encoding="utf-8")
        with redirect_stderr(io.StringIO()) as err:
            rc = detect_main(["--schema-file", str(schema_file),
                              "--dsn", "host=/nonexistent-socket dbname=fake user=nobody"])
        assert rc == 2
        assert "ERROR" in err.getvalue()

    def test_tc_838_065b_inject_cli_fail_closed(self, tmp_path):
        # Derivation: mismatched --names/--relkinds lengths, an unknown
        # relkind, and a missing ignore file are usage failures that return
        # exit code 2; an unclosed TOML section aborts via sys.exit(2)
        # from the section injector (still exit code 2 — fail closed).
        good = tmp_path / "ignore"
        good.write_text("[tables]\npatterns = [\n]\n", encoding="utf-8")
        rc = inject_peer_shadowed_ignores.main(["--ignore-file", str(good), "--names", "a,b", "--relkinds", "f"])
        assert rc == 2  # mismatched lengths
        rc = inject_peer_shadowed_ignores.main(["--ignore-file", str(good), "--names", "a", "--relkinds", "x"])
        assert rc == 2  # unknown relkind
        rc = inject_peer_shadowed_ignores.main(["--ignore-file", "/nonexistent/ignore", "--names", "a", "--relkinds", "f"])
        assert rc == 2  # missing file
        # Unclosed TOML section: the section header exists but the array
        # never closes -> malformed, must exit 2 instead of writing garbage.
        broken = tmp_path / "broken"
        broken.write_text("[views]\npatterns = [\n", encoding="utf-8")
        with pytest.raises(SystemExit) as excinfo:
            inject_peer_shadowed_ignores.main(["--ignore-file", str(broken), "--names", "a", "--relkinds", "v"])
        assert excinfo.value.code == 2


# ---------------------------------------------------------------------------
# Live non-superuser scratch-DB counterparts (host: nova is NOT a superuser)
# ---------------------------------------------------------------------------

@pytest.mark.skipif(_psycopg_unavailable(), reason="live PostgreSQL unavailable")
class TestLiveScratchCatalog:
    """Live catalog assertions that distinguish new vs old code using only
    nova-owned objects (the postgres-owned variants run via _StubResolver
    above and on the staging gate)."""

    def _createdb(self, name):
        r = subprocess.run(["createdb", "-U", "nova", name], capture_output=True)
        assert r.returncode == 0, r.stderr
        return name

    def _dropdb(self, name):
        subprocess.run(["dropdb", "-U", "nova", name], capture_output=True)

    def test_tc_838_026_live_trigger_lookup_is_table_scoped(self):
        # Derivation: with trigger zz_touch living ONLY on tbl_a, a
        # table-scoped lookup for tbl_b must return [] (old code returned
        # ['nova'] — the cross-table bleed), while tbl_a returns ['nova'].
        # This is the live proof of the c.relname filter using objects a
        # non-superuser can create.
        dbname = self._createdb(f"nova_mind_838_py_trigscope_{os.getpid()}")
        try:
            seed = subprocess.run(
                ["psql", "-U", "nova", "-d", dbname, "-v", "ON_ERROR_STOP=1", "-c",
                 "CREATE TABLE tbl_a (id int); CREATE TABLE tbl_b (id int); "
                 "CREATE FUNCTION trig_fn() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END; $$; "
                 "CREATE TRIGGER zz_touch BEFORE INSERT ON tbl_a FOR EACH ROW EXECUTE FUNCTION trig_fn();"],
                capture_output=True, text=True)
            assert seed.returncode == 0, seed.stderr
            res = _CatalogResolver("/var/run/postgresql", "5432", dbname, "nova")
            # table-scoped lookups (new behavior)
            assert res.owners("public", "zz_touch", "trigger", (), table="tbl_a") == ["nova"]
            assert res.owners("public", "zz_touch", "trigger", (), table="tbl_b") == []
            # unscoped lookup (backward-compat signature) still finds it
            assert res.owners("public", "zz_touch", "trigger", ()) == ["nova"]
        finally:
            self._dropdb(dbname)

    @pytest.mark.parametrize("ddl,relkind", [
        # Derivation: the live catalog must return the parent owner across
        # the creatable relkinds (r, p, v, m); foreign tables need
        # postgres_fdw (superuser-only here) and are covered by the
        # _StubResolver cases + the staging gate.
        ("CREATE TABLE tbl_r (id int)", "r"),
        ("CREATE TABLE tbl_p (id int) PARTITION BY RANGE (id)", "p"),
        ("CREATE VIEW view_v AS SELECT 1 AS id", "v"),
        ("CREATE MATERIALIZED VIEW mview_m AS SELECT 1 AS id", "m"),
    ])
    def test_tc_838_021_live_owned_parents_resolve(self, ddl, relkind):
        # Derivation: _CatalogResolver.owners with the trigger-parent
        # relkind set (r,p,v,m,f) must return ['nova'] for a nova-owned
        # parent of each creatable relkind — the live counterpart of the
        # 20-combination stub matrix in TestDefect2.
        dbname = self._createdb(f"nova_mind_838_py_parent_{relkind}_{os.getpid()}")
        try:
            seed = subprocess.run(
                ["psql", "-U", "nova", "-d", dbname, "-v", "ON_ERROR_STOP=1", "-c", ddl],
                capture_output=True, text=True)
            assert seed.returncode == 0, seed.stderr
            res = _CatalogResolver("/var/run/postgresql", "5432", dbname, "nova")
            name = {"r": "tbl_r", "p": "tbl_p", "v": "view_v", "m": "mview_m"}[relkind]
            assert res.owners("public", name, "relation", ("r", "p", "v", "m", "f")) == ["nova"]
        finally:
            self._dropdb(dbname)


if __name__ == "__main__":
    sys.exit(pytest.main([__file__, "-v"]))
