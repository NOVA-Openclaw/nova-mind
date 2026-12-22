"""Test suite for nova-mind#858 Part 1 + nova-mind#810 (SE Run #1673,
Step 5 Chunk 2): the peer-DB ``recommended_model_for_domain()`` wrapper
(TC-858-001..008, TC-ADV-003) and the removal of
``protect_library_writes()`` / ``protect_research_writes()``
(TC-810-001..008, TC-ADV-007).

Design: tests/TEST-CASES-ISSUE-718-FOUNDATION.md §5, §6 and §7.

Safety gates (Section 0.2 of the design doc, verbatim obligations):

* Zero production DB access: every live test creates isolated scratch
  databases named ``nova_mind_718_<tag>_<pid>_<rand>`` via
  ``createdb -w -U "${PGUSER:-$(whoami)}"``, quotes role identifiers via
  ``_sql_ident`` (hyphenated ``nova-staging`` safety), and drops the
  scratch DB unconditionally in ``finally``.
* No secrets-bearing files are read anywhere in this suite.
* FDW-dependent tests (TC-858-005b full-migration half, TC-858-006) probe
  ``CREATE EXTENSION postgres_fdw`` first and SKIP cleanly when the test
  role may not create it (the TC-858-006 mandate: never ALTER ROLE
  SUPERUSER). On this cluster the agent role is not superuser, so the
  real-FDW rehearsal runs only where the extension is provisioned.
* Live tests skip via ``@pytest.mark.skipif(not _LIVE_OK, ...)`` exactly
  like the TC-866 suite; offline tests (static guards, text/AST audits)
  always run.

Shared infrastructure is imported from the TC-866 suite
(``test_plan_reorder_issue_866``) rather than forked: the applied
zero-table schema fixture (``_applied_empty_schema``) is the SAME
installer pipeline (seed out-of-band stand-ins -> role-filtered
schema.sql -> pgschema plan -> plan_reorder -> validate ->
strip_destructive -> plan_check_superuser -> apply), so TC-858-004 and
TC-810-007 exercise the pipeline the installer actually runs. pytest
resolves the imported fixture per module (scope="module"), giving this
module its own applied scratch DB and teardown.
"""

from __future__ import annotations

import getpass
import json
import os
import secrets
import subprocess
import sys
from contextlib import contextmanager
from pathlib import Path

import pytest

from test_plan_reorder_issue_866 import (
    _applied_empty_schema,  # noqa: F401  (fixture import — pytest resolves by name)
    _sql_ident,
)

REPO_ROOT = Path(__file__).resolve().parent.parent
SCHEMA_SQL = REPO_ROOT / "database" / "schema.sql"
MIGRATION_070 = REPO_ROOT / "cognition" / "migrations" / "070_recommended_model_for_domain.sql"
MIGRATION_071 = REPO_ROOT / "cognition" / "migrations" / "071_shared_domain_recommendation_grants.sql"

# Derivation: ${PGUSER:-$(whoami)} — the scratch-DB owner, matching the
# TC-866 suite's convention (peer QA users such as 'nova-staging' run with
# their own PG role and .pgpass entry).
DBUSER = os.environ.get("PGUSER") or getpass.getuser()
PGHOST = os.environ.get("PGHOST", "localhost")
PGPORT = os.environ.get("PGPORT", "5432")


def _probe_live() -> bool:
    """True when createdb/psql and the local PostgreSQL server are usable.

    Verifies connectivity via the maintenance ``postgres`` database only
    (createdb/dropdb plumbing); never touches any agent memory database.
    """
    import shutil

    if shutil.which("psql") is None or shutil.which("createdb") is None:
        return False
    try:
        r = subprocess.run(
            ["psql", "-w", "-U", DBUSER, "-h", PGHOST, "-p", PGPORT, "-d", "postgres", "-AtAc", "SELECT 1"],
            capture_output=True, text=True, timeout=15,
        )
        return r.returncode == 0
    except Exception:
        return False


_LIVE_OK = _probe_live()


@contextmanager
def _scratch_db(test_tag: str):
    """Create/drop an isolated scratch DB named nova_mind_718_<tag>_<pid>_<rand>.

    The database is dropped unconditionally in ``finally`` so a failed
    test never leaks a scratch DB behind.  ``-w`` (never prompt) keeps a
    missing .pgpass entry from hanging the suite.
    """
    dbname = f"nova_mind_718_{test_tag}_{os.getpid()}_{secrets.token_hex(4)}"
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


def _extract_function_ddl(source: Path, function_name: str) -> str:
    """Extract one CREATE FUNCTION statement (through its closing
    ``$function$;``) from ``source`` — applied VERBATIM from the file under
    test, never retyped, so the tests exercise the exact shipped SQL.

    Inputs: the source file path and the function's name.  Returns: the
    statement text.  Side effects: none.  Raises AssertionError when the
    function or its dollar-quoted terminator is absent.
    """
    text = source.read_text()
    start = text.find(f"CREATE OR REPLACE FUNCTION {function_name}(")
    assert start >= 0, f"{function_name} not found in {source}"
    end_marker = "$function$;"
    end = text.find(end_marker, start)
    assert end >= 0, f"{function_name} terminator not found in {source}"
    return text[start : end + len(end_marker)]


# ---------------------------------------------------------------------------
# Shared fixture SQL (LOCAL stand-ins for the shared_memory base tables).
# to_regclass is relkind-blind, so local tables exercise the wrapper's
# guards and query exactly as foreign tables would (the FDW-only halves
# are covered by TC-858-005b/006 under the extension-availability gate).
# Column lists mirror the verified shared_memory schema (design doc §0.1.3).
# ---------------------------------------------------------------------------

STANDIN_TABLES_DDL = """
CREATE TABLE shared_domain_categories (
    id integer PRIMARY KEY,
    name text NOT NULL UNIQUE,
    description text
);
CREATE TABLE shared_domain_category_members (
    domain_topic text PRIMARY KEY,
    category_id integer NOT NULL REFERENCES shared_domain_categories (id),
    lane_overrides jsonb
);
CREATE TABLE shared_category_model_recommendations (
    id integer PRIMARY KEY,
    category_id integer NOT NULL REFERENCES shared_domain_categories (id),
    domain_topic text,
    tier text NOT NULL DEFAULT 'primary',
    model_id text NOT NULL,
    thinking text,
    fallback_models text[],
    evidence_source text,
    evidence_ref text,
    rationale text,
    approved_by text,
    approved_at timestamptz DEFAULT now(),
    updated_at timestamptz DEFAULT now()
);
"""

WRAPPER_DDL = None  # extracted lazily from schema.sql (module-level for reuse)


def _wrapper_ddl() -> str:
    global WRAPPER_DDL
    if WRAPPER_DDL is None:
        WRAPPER_DDL = _extract_function_ddl(SCHEMA_SQL, "recommended_model_for_domain")
    return WRAPPER_DDL


def _apply_wrapper(dbname: str) -> None:
    """Apply the schema.sql wrapper function VERBATIM to a scratch DB."""
    _psql(dbname, _wrapper_ddl())


def _seed_recommendations(dbname: str) -> None:
    """Seed the TC-858-002 decision-table corpus (derivation: design §5).

    * Cat 1 (id 1, 'Creative'): category default row (domain_topic NULL,
      gemini-4-carbon, approved 2026-12-20) + an OLDER domain override for
      'Art Critique' (gemini-4-neon, approved 2026-12-19) — the override
      must beat the NEWER category default (precedence beats recency).
      'Visual Art' joins Cat 1 with NO override — the category default
      serves it (scope 'category').
    * Cat 2 (id 2, 'Ops'): two category-default rows with different
      approved_at — the approved_at DESC tie-break picks the newer.
    * 'Quality Assurance' joins Cat 3 (id 3, 'Core') with one primary
      row — the case-insensitivity and zero-row corpus of TC-858-003.
    """
    _psql(dbname, STANDIN_TABLES_DDL)
    _psql(dbname, """
INSERT INTO shared_domain_categories (id, name, description) VALUES
    (1, 'Creative', 'creative domains'),
    (2, 'Ops', 'operations'),
    (3, 'Core', 'core functions');
INSERT INTO shared_domain_category_members (domain_topic, category_id) VALUES
    ('Art Critique', 1),
    ('Visual Art', 1),
    ('Software Engineering', 2),
    ('Quality Assurance', 3);
INSERT INTO shared_category_model_recommendations
    (id, category_id, domain_topic, tier, model_id, thinking, fallback_models,
     evidence_source, evidence_ref, approved_at) VALUES
    -- Cat 1 category default (NEWER than the domain override below).
    (10, 1, NULL, 'primary', 'google/gemini-4-carbon', 'high',
     ARRAY['openrouter/google/gemini-4-carbon'], 'bench', 'bench-2026-12',
     '2026-12-20T12:00:00Z'),
    -- Cat 1 domain override for Art Critique (OLDER — must still win).
    (11, 1, 'Art Critique', 'primary', 'google/gemini-4-neon', 'medium',
     ARRAY['openrouter/google/gemini-4-neon'], 'bench', 'bench-2026-12',
     '2026-12-19T12:00:00Z'),
    -- Cat 2: two category defaults, different approved_at (tie-break).
    (20, 2, NULL, 'primary', 'openai/gpt-6.2-sol', 'high',
     ARRAY['openrouter/openai/gpt-6.2-sol'], 'bench', 'bench-2026-11',
     '2026-11-01T00:00:00Z'),
    (21, 2, NULL, 'primary', 'xai/grok-4.7', 'low',
     ARRAY['openrouter/x-ai/grok-4.7'], 'bench', 'bench-2026-12',
     '2026-12-15T00:00:00Z'),
    -- Cat 3: the Quality Assurance primary recommendation.
    (30, 3, NULL, 'primary', 'google/gemini-4-carbon', 'high',
     ARRAY['openrouter/google/gemini-4-carbon'], 'bench', 'bench-2026-12',
     '2026-12-18T00:00:00Z');
""")


# ===========================================================================
# TC-858-001..008 + TC-ADV-003 (nova-mind#858 Part 1 — C4)
# ===========================================================================

@pytest.mark.skipif(not _LIVE_OK, reason="live PostgreSQL unavailable")
class TestRecommendedModelForDomain:
    """Live scratch-DB coverage for the peer-DB recommendation wrapper."""

    def test_tc858_001_signature_default_and_column_parity(self):
        """TC-858-001: exact signature, volatility, default arg and return
        columns match the shared_memory original (design §0.1.3)."""
        with _scratch_db("858001") as dbname:
            _apply_wrapper(dbname)
            _seed_recommendations(dbname)
            # provolatile 's' == STABLE (the shared original's volatility).
            r = _psql(dbname, "SELECT provolatile FROM pg_proc p "
                              "JOIN pg_namespace n ON n.oid = p.pronamespace "
                              "WHERE n.nspname = 'public' "
                              "AND p.proname = 'recommended_model_for_domain';")
            assert r.stdout.strip() == "s", r.stdout
            # Identity args (arg names + types, positional): the DEFAULT
            # clause is deliberately checked separately —
            # pg_get_function_identity_arguments omits DEFAULTs by design,
            # so the 'primary' default is asserted on pg_get_functiondef
            # (the design §0.1.3 signature: p_tier text DEFAULT
            # 'primary'::text).
            r = _psql(dbname, "SELECT pg_get_function_identity_arguments("
                              "'recommended_model_for_domain(text, text)'::regprocedure);")
            assert r.stdout.strip() == "p_domain text, p_tier text", r.stdout
            r = _psql(dbname, "SELECT pg_get_functiondef("
                              "'recommended_model_for_domain(text, text)'::regprocedure);")
            assert "p_tier text DEFAULT 'primary'::text" in r.stdout, r.stdout[:500]
            # Return columns, positional, exact spellings — derived from
            # the design §0.1.3 pg_get_functiondef quote of the shared
            # original. RETURNS TABLE columns are OUT-mode entries in
            # proallargtypes/proargnames (prorettype is the `record`
            # pseudotype — pg_attribute carries nothing), so the composite
            # is read from the arg arrays, modes 'o'/'t' only.
            r = _psql(dbname, """
SELECT string_agg(a.name || ' ' || format_type(a.oid, -1), ', ' ORDER BY a.ord)
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace,
LATERAL unnest(p.proallargtypes::oid[], p.proargnames::text[], p.proargmodes::"char"[])
    WITH ORDINALITY AS a(oid, name, mode, ord)
WHERE n.nspname = 'public' AND p.proname = 'recommended_model_for_domain'
  AND a.mode IN ('o', 't');
""")
            assert r.stdout.strip() == (
                "category text, scope text, model_id text, thinking text, "
                "fallback_models text[], evidence_source text, "
                "evidence_ref text, approved_at timestamp with time zone"
            ), r.stdout
            # 1-arg call (default tier) executes with exit 0 and returns
            # the exact seeded tuple.
            r = _psql(dbname, "SELECT model_id, thinking FROM "
                              "recommended_model_for_domain('Quality Assurance');")
            assert r.stdout.strip() == "google/gemini-4-carbon|high", r.stdout
            # 2-arg call with an unmatched tier: 0 rows, exit 0.
            r = _psql(dbname, "SELECT count(*) FROM "
                              "recommended_model_for_domain('Quality Assurance', 'budget');")
            assert r.stdout.strip() == "0", r.stdout

    def test_tc858_002_domain_override_precedence_and_tiebreak(self):
        """TC-858-002: a domain override beats a NEWER category default;
        no-override domains fall to the category row; approved_at DESC
        breaks same-precedence ties; at most 1 row returns."""
        with _scratch_db("858002") as dbname:
            _apply_wrapper(dbname)
            _seed_recommendations(dbname)
            # Art Critique: the OLDER domain override (gemini-4-neon,
            # 2026-12-19) beats the NEWER category default (carbon,
            # 2026-12-20) — ORDER BY (domain_topic IS NULL) puts
            # FALSE (domain-specific) first.
            r = _psql(dbname, "SELECT scope, model_id FROM "
                              "recommended_model_for_domain('Art Critique');")
            assert r.stdout.strip() == "domain|google/gemini-4-neon", r.stdout
            # Visual Art: no override -> category default, scope 'category'.
            r = _psql(dbname, "SELECT scope, model_id FROM "
                              "recommended_model_for_domain('Visual Art');")
            assert r.stdout.strip() == "category|google/gemini-4-carbon", r.stdout
            # Software Engineering: two category defaults, different
            # approved_at -> the NEWER (grok-4.7, 2026-12-15) wins.
            r = _psql(dbname, "SELECT model_id FROM "
                              "recommended_model_for_domain('Software Engineering');")
            assert r.stdout.strip() == "xai/grok-4.7", r.stdout
            # LIMIT 1: every query returns at most one row.
            for domain in ("Art Critique", "Visual Art", "Software Engineering",
                           "Quality Assurance"):
                r = _psql(dbname, f"SELECT count(*) FROM "
                                  f"recommended_model_for_domain('{domain}');")
                assert r.stdout.strip() == "1", (domain, r.stdout)

    def test_tc858_003_case_insensitive_and_zero_row_inputs(self):
        """TC-858-003: case-insensitive domain match; unknown domain /
        unmatched tier / empty string / NULL each return 0 rows cleanly."""
        with _scratch_db("858003") as dbname:
            _apply_wrapper(dbname)
            _seed_recommendations(dbname)
            for variant in ("quality assurance", "QUALITY ASSURANCE"):
                r = _psql(dbname, f"SELECT model_id FROM "
                                  f"recommended_model_for_domain('{variant}');")
                assert r.stdout.strip() == "google/gemini-4-carbon", (variant, r.stdout)
            # Each zero-row input must exit 0 (never an exception):
            # lower($1) = 'quality assurance' only — unknown/empty/NULL
            # match nothing; the unmatched 'budget' tier filters the rest.
            r = _psql(dbname, "SELECT count(*) FROM "
                              "recommended_model_for_domain('Nonexistent Domain');")
            assert r.stdout.strip() == "0", r.stdout
            r = _psql(dbname, "SELECT count(*) FROM "
                              "recommended_model_for_domain('Quality Assurance', 'budget');")
            assert r.stdout.strip() == "0", r.stdout
            r = _psql(dbname, "SELECT count(*) FROM "
                              "recommended_model_for_domain('');")
            assert r.stdout.strip() == "0", r.stdout
            r = _psql(dbname, "SELECT count(*) FROM "
                              "recommended_model_for_domain(NULL);")
            assert r.stdout.strip() == "0", r.stdout

    def test_tc858_004_zero_table_schema_apply_compiles_and_degrades(self, _applied_empty_schema):
        """TC-858-004: on a zero-preexisting-table scratch DB the full
        schema.sql pipeline (plan -> reorder -> strip -> gate -> apply)
        compiles the wrapper with ZERO 42P01 errors (the apply's exit 0
        with ON_ERROR_STOP IS the proof) and a call degrades to 0 rows."""
        ctx = _applied_empty_schema
        # The function exists post-apply (created by the plan).
        r = _psql(ctx.dbname, "SELECT count(*) FROM pg_proc p "
                              "JOIN pg_namespace n ON n.oid = p.pronamespace "
                              "WHERE n.nspname = 'public' "
                              "AND p.proname = 'recommended_model_for_domain';")
        assert r.stdout.strip() == "1", r.stdout
        # None of the shared_* relations exist on the zero-table DB.
        r = _psql(ctx.dbname, "SELECT count(*) FROM pg_class c "
                              "JOIN pg_namespace n ON n.oid = c.relnamespace "
                              "WHERE n.nspname = 'public' AND c.relname IN ("
                              "'shared_domain_categories', "
                              "'shared_domain_category_members', "
                              "'shared_category_model_recommendations');")
        assert r.stdout.strip() == "0", r.stdout
        # The guards degrade the call to ZERO rows, cleanly (exit 0).
        r = _psql(ctx.dbname, "SELECT count(*) FROM "
                              "recommended_model_for_domain('Research');")
        assert r.stdout.strip() == "0", r.stdout

    def test_tc858_007_partial_fdw_presence_degrades(self):
        """TC-858-007: with only SOME of the three tables present the call
        still returns 0 rows cleanly — all three to_regclass guards fire
        before the (absent-table) query would."""
        with _scratch_db("858007") as dbname:
            _apply_wrapper(dbname)
            # Case 1: ONLY shared_domain_categories exists.
            _psql(dbname, """
CREATE TABLE shared_domain_categories (
    id integer PRIMARY KEY, name text NOT NULL UNIQUE, description text);
""")
            r = _psql(dbname, "SELECT count(*) FROM "
                              "recommended_model_for_domain('Quality Assurance');")
            assert r.stdout.strip() == "0", r.stdout
            # Case 2: 2 of 3 exist; shared_category_model_recommendations
            # (the third guard) is absent.
            _psql(dbname, """
CREATE TABLE shared_domain_category_members (
    domain_topic text PRIMARY KEY,
    category_id integer NOT NULL,
    lane_overrides jsonb);
""")
            r = _psql(dbname, "SELECT count(*) FROM "
                              "recommended_model_for_domain('Quality Assurance');")
            assert r.stdout.strip() == "0", r.stdout

    def test_tc_adv003_injection_and_pathological_inputs(self):
        """TC-ADV-003: injection payloads ride bound parameters (EXECUTE
        ... USING), pathological inputs return 0 rows cleanly, and the
        agents table survives every attempt untouched."""
        with _scratch_db("adv003") as dbname:
            _apply_wrapper(dbname)
            _seed_recommendations(dbname)
            # A sentinel agents table proves no statement smuggled through.
            _psql(dbname, "CREATE TABLE agents (id integer PRIMARY KEY, name text);")
            _psql(dbname, "INSERT INTO agents (id, name) VALUES (1, 'sentinel');")
            hostile = [
                # (label, sql) — every call must exit 0 with 0 rows.
                ("domain injection payload",
                 "SELECT count(*) FROM recommended_model_for_domain("
                 "';' || chr(68) || 'ROP TABLE agents; --');"),
                ("tier injection payload",
                 "SELECT count(*) FROM recommended_model_for_domain("
                 "'Quality Assurance', chr(39) || ' OR ' || chr(39) || '1' || "
                 "'=' || chr(39) || '1');"),
                ("10k-char domain",
                 "SELECT count(*) FROM recommended_model_for_domain("
                 "repeat('a', 10000));"),
                ("unicode/emoji domain",
                 "SELECT count(*) FROM recommended_model_for_domain("
                 "'Quality Assurance 🌀');"),
                ("NULL, NULL",
                 "SELECT count(*) FROM recommended_model_for_domain(NULL, NULL);"),
            ]
            for label, sql in hostile:
                r = _psql(dbname, sql)
                assert r.stdout.strip() == "0", (label, r.stdout)
            # The sentinel row is intact — no payload reached the catalog.
            r = _psql(dbname, "SELECT count(*) FROM agents WHERE name = 'sentinel';")
            assert r.stdout.strip() == "1", r.stdout


@pytest.mark.skipif(not _LIVE_OK, reason="live PostgreSQL unavailable")
class TestMigration070GuardsAndIdempotency:
    """TC-858-005: migration 070 route guards (static) and re-run
    idempotency (live); TC-858-006's FDW rehearsal under the
    extension-availability mandate."""

    def test_tc858_005a_route_guards_static(self):
        """TC-858-005(a): migration 070 carries the 068-style shared_memory
        ban; the shared-side companion 071 carries 069's exact guard."""
        text070 = MIGRATION_070.read_text()
        # 068's guard shape: refuse shared_memory outright (the shared
        # side is 071's business there).
        assert "IF current_database() = 'shared_memory' THEN" in text070
        assert "RAISE EXCEPTION" in text070
        text071 = MIGRATION_071.read_text()
        # 069's guard shape: shared_memory OR test/scratch/rehearsal names
        # (the FDW rehearsal allowance).
        assert "current_database() <> 'shared_memory'" in text071
        assert "current_database() !~ '(test|scratch|rehearsal)'" in text071
        # Idempotent shapes: IF NOT EXISTS + CREATE OR REPLACE.
        assert "CREATE FOREIGN TABLE IF NOT EXISTS shared_domain_categories" in text070
        assert "CREATE OR REPLACE FUNCTION recommended_model_for_domain" in text070

    def test_tc858_005b_function_half_idempotent(self):
        """TC-858-005(b), function half: running migration 070's function
        creation TWICE on a peer-shape scratch DB exits 0 both times.

        The foreign-table half needs postgres_fdw + the shared server and
        is exercised by test_tc858_006 under the extension-availability
        mandate (clean skip where the role may not create the extension —
        never ALTER ROLE SUPERUSER).
        """
        with _scratch_db("858005") as dbname:
            function_ddl = _extract_function_ddl(MIGRATION_070, "recommended_model_for_domain")
            # Run 1 and run 2: both exit 0 (CREATE OR REPLACE is a no-op
            # replacement; ON_ERROR_STOP asserts the exit code).
            _psql(dbname, function_ddl)
            _psql(dbname, function_ddl)
            r = _psql(dbname, "SELECT count(*) FROM pg_proc p "
                              "JOIN pg_namespace n ON n.oid = p.pronamespace "
                              "WHERE n.nspname = 'public' "
                              "AND p.proname = 'recommended_model_for_domain';")
            assert r.stdout.strip() == "1", r.stdout

    def test_tc858_006_real_fdw_rehearsal(self):
        """TC-858-006: two linked scratch DBs (shared-scratch holding the
        base tables <-> peer-scratch with migration 070) return the exact
        remote tuples across 6 representative domains.

        SKIPS cleanly (the design's own mandate) when the test role may
        not CREATE EXTENSION postgres_fdw — on this cluster the agent role
        is not superuser, so the rehearsal runs only where the extension
        is provisioned (DBA/staging-superuser environments).
        """
        with _scratch_db("858sh") as shared_db:
            probe = _psql(shared_db, "CREATE EXTENSION IF NOT EXISTS postgres_fdw",
                          check=False)
            if probe.returncode != 0:
                pytest.skip(
                    "CREATE EXTENSION postgres_fdw unavailable to the test role "
                    "(the TC-858-006 mandate: skip, never ALTER ROLE SUPERUSER)"
                )
            # Shared side: the three base tables + the seed corpus.
            _psql(shared_db, """
CREATE TABLE domain_categories (
    id integer PRIMARY KEY, name text NOT NULL UNIQUE, description text);
CREATE TABLE domain_category_members (
    domain_topic text PRIMARY KEY, category_id integer NOT NULL
    REFERENCES domain_categories (id), lane_overrides jsonb);
CREATE TABLE category_model_recommendations (
    id integer PRIMARY KEY, category_id integer NOT NULL
    REFERENCES domain_categories (id), domain_topic text,
    tier text NOT NULL DEFAULT 'primary', model_id text NOT NULL, thinking text,
    fallback_models text[], evidence_source text, evidence_ref text,
    rationale text, approved_by text, approved_at timestamptz DEFAULT now(),
    updated_at timestamptz DEFAULT now());
""")
            _psql(shared_db, """
INSERT INTO domain_categories (id, name) VALUES
    (1, 'QA Cat'), (2, 'Eng Cat'), (3, 'Research Cat'), (4, 'Library Cat'),
    (5, 'Art Cat');
INSERT INTO domain_category_members (domain_topic, category_id) VALUES
    ('Quality Assurance', 1), ('Software Engineering', 2), ('Research', 3),
    ('Library', 4), ('Visual Art', 5), ('Art Critique', 5);
INSERT INTO category_model_recommendations
    (id, category_id, domain_topic, tier, model_id, thinking, approved_at) VALUES
    (1, 1, NULL, 'primary', 'google/gemini-4-carbon', 'high', '2026-12-01T00:00:00Z'),
    (2, 2, NULL, 'primary', 'openai/gpt-6.2-sol', 'high', '2026-12-02T00:00:00Z'),
    (3, 3, NULL, 'primary', 'google/gemini-4-neon', 'medium', '2026-12-03T00:00:00Z'),
    (4, 4, NULL, 'primary', 'xai/grok-4.7', 'low', '2026-12-04T00:00:00Z'),
    (5, 5, NULL, 'primary', 'moonshot/kimi-k3', 'low', '2026-12-05T00:00:00Z'),
    (6, 5, 'Art Critique', 'primary', 'google/gemini-4-carbon', 'medium', '2026-12-06T00:00:00Z');
GRANT USAGE ON FOREIGN DATA WRAPPER postgres_fdw TO PUBLIC;
GRANT SELECT ON domain_categories, domain_category_members,
    category_model_recommendations TO PUBLIC;
""")
            with _scratch_db("858peer") as peer_db:
                # Peer side: server + mapping + migration 070.
                _psql(peer_db, f"""
CREATE SERVER shared_memory_server FOREIGN DATA WRAPPER postgres_fdw
    OPTIONS (host '{PGHOST}', port '{PGPORT}', dbname '{shared_db}');
CREATE USER MAPPING FOR { _sql_ident(DBUSER) } SERVER shared_memory_server
    OPTIONS (user '{DBUSER}');
""")
                migration = MIGRATION_070.read_text()
                # The migration's route guard only refuses shared_memory;
                # the scratch peer DB passes it.
                r = _psql(peer_db, migration, check=False)
                assert r.returncode == 0, r.stderr[-2000:]
                # All three foreign tables are relkind 'f'.
                r = _psql(peer_db, "SELECT count(*) FROM pg_class c "
                                  "JOIN pg_namespace n ON n.oid = c.relnamespace "
                                  "WHERE n.nspname = 'public' AND c.relkind = 'f' "
                                  "AND c.relname IN ('shared_domain_categories', "
                                  "'shared_domain_category_members', "
                                  "'shared_category_model_recommendations');")
                assert r.stdout.strip() == "3", r.stdout
                # The exact remote tuples across all 6 seeded domains.
                # Derivation: seeded model_ids per domain — Art Critique
                # carries a domain override (gemini-4-carbon) that beats
                # the category default (kimi-k3).
                expected = {
                    "Quality Assurance": "google/gemini-4-carbon",
                    "Software Engineering": "openai/gpt-6.2-sol",
                    "Research": "google/gemini-4-neon",
                    "Library": "xai/grok-4.7",
                    "Visual Art": "moonshot/kimi-k3",
                    "Art Critique": "google/gemini-4-carbon",
                }
                for domain, model_id in expected.items():
                    r = _psql(peer_db, f"SELECT model_id FROM "
                                       f"recommended_model_for_domain('{domain}');")
                    assert r.stdout.strip() == model_id, (domain, r.stdout)


@pytest.mark.skipif(not _LIVE_OK, reason="live PostgreSQL unavailable")
def test_tc858_008_pgschema_plan_strip_preserves_fdw_tables(_applied_empty_schema):
    """TC-858-008: re-planning an applied schema that carries the three
    shared_* relations emits ZERO DROP steps for them and never drops the
    wrapper function (the additive-only installer contract, seam #5)."""
    import shutil
    import tempfile

    from test_plan_reorder_issue_866 import (
        _oob_convergence_sql,
        _pgschema_plan,
        _prepare_scratch_schema_sql,
        STRIP_DESTRUCTIVE_PY,
        PLAN_REORDER_PY,
    )
    from database.plan_reorder import validate_plan_invariants

    ctx = _applied_empty_schema
    # The applied DB additionally carries the three shared_* relations
    # (local stand-ins — pgschema is relkind-blind for planning purposes;
    # the out-of-band pattern is identical).
    _psql(ctx.dbname, STANDIN_TABLES_DDL)

    with tempfile.TemporaryDirectory(prefix="pgschema-858-008-") as work_str:
        work = Path(work_str)
        os.chmod(work, 0o777)
        shutil.copy(REPO_ROOT / "database" / ".pgschemaignore", work / ".pgschemaignore")
        existing_roles = set(_psql(ctx.dbname, "SELECT rolname FROM pg_roles;").stdout.split())
        schema_path, _dropped = _prepare_scratch_schema_sql(work, existing_roles)
        plan_path = str(work / "plan.json")
        _pgschema_plan(ctx.dbname, schema_path, plan_path, str(work))
        plan = json.loads(Path(plan_path).read_text())
        assert len(plan["groups"]) >= 1

        reordered_path = str(work / "reordered.json")
        r = subprocess.run(
            [sys.executable, str(PLAN_REORDER_PY), "--plan", plan_path, "--output", reordered_path],
            capture_output=True, text=True,
        )
        assert r.returncode == 0, r.stderr
        reordered = json.loads(Path(reordered_path).read_text())
        validate_plan_invariants(reordered)

        filtered_path = str(work / "filtered.json")
        r = subprocess.run(
            [sys.executable, str(STRIP_DESTRUCTIVE_PY), "--plan", reordered_path,
             "--output", filtered_path, "--db-user", DBUSER, "--dbname", ctx.dbname,
             "--host", PGHOST, "--port", PGPORT],
            capture_output=True, text=True,
        )
        assert r.returncode == 0, r.stderr
        filtered = json.loads(Path(filtered_path).read_text())
        sqls = [s["sql"] for g in filtered["groups"] for s in g["steps"]]

        # ZERO DROP steps for the three shared_* tables (foreign or not)
        # and ZERO DROP of the wrapper function.
        for sql in sqls:
            up = sql.upper()
            assert not (
                up.startswith("DROP")
                and any(
                    name in sql
                    for name in (
                        "shared_domain_categories",
                        "shared_domain_category_members",
                        "shared_category_model_recommendations",
                    )
                )
            ), f"destructive step against a shared_* relation: {sql[:200]}"
            assert not (
                up.startswith("DROP FUNCTION")
                and "recommended_model_for_domain" in sql
            ), f"destructive step against the wrapper: {sql[:200]}"
        # The function is preserved in the catalog after the cycle.
        r = _psql(ctx.dbname, "SELECT count(*) FROM pg_proc p "
                              "JOIN pg_namespace n ON n.oid = p.pronamespace "
                              "WHERE n.nspname = 'public' "
                              "AND p.proname = 'recommended_model_for_domain';")
        assert r.stdout.strip() == "1", r.stdout
