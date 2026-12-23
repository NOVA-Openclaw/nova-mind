"""Suite D (#885, SE Run #1680): database/schema.sql COMMENT parity, stale
function removal, retired-role grant removal, DDL scope discipline and
scratch-DB apply verification.

Covers TC-885-DB-001..010 from tests/… (design: memory/se-runs/
se-1680-test-cases.md §4):

* DB-001..006, DB-010..011 — offline (pglast AST + raw text + git diff)
  plus DB-011's live unfiltered pgschema plan on a throwaway scratch DB.
* DB-007 — live scratch-DB pipeline (nova_mind_885_* names, dropped in
  teardown via the imported TC-866 fixture; zero production DB access).
* DB-008 — Step 6/8 READ-ONLY live nova_memory parity gate, opt-in only
  via NOVA_VERIFY_LIVE_PARITY=1 so offline CI never connects to prod.
* DB-009 — regression sub-runs of the existing schema/plan-reorder suites
  (skips cleanly when the runners are unavailable).

Runner: the nova-mind .venv pytest (pglast). DB-009's second sub-run uses a
psycopg2-capable interpreter (system python3), mirroring the TC-866 suite's
_psycopg2_python() resolution.
"""

from __future__ import annotations

import json
import os
import secrets
import shutil
import re
import tempfile
import subprocess
import sys
from pathlib import Path

import pglast
import pytest

TESTS_DIR = Path(__file__).resolve().parent
REPO_ROOT = TESTS_DIR.parent
sys.path.insert(0, str(REPO_ROOT))       # database.plan_reorder import (TC-866 module)
sys.path.insert(0, str(TESTS_DIR))       # TC-866 module + guard helper

from retired_subagent_guard import retired_subagent_matches  # noqa: E402
import test_plan_reorder_issue_866 as tc866  # noqa: E402
from test_plan_reorder_issue_866 import _applied_empty_schema  # noqa: F401,E402  (pytest fixture)

SCHEMA_SQL = REPO_ROOT / "database" / "schema.sql"
CHECK_MANIFEST_PY = REPO_ROOT / "database" / "check_schema_manifest.py"
DATABASE_TESTS = REPO_ROOT / "database" / "tests"

from pglast.enums import ObjectType

# The 28 previously-stale COMMENT ON targets (design §4, TC-885-DB-002):
# every one must exist as a comment target AND be clean of retired names.
STALE_TARGETS_TABLES = [
    "comms_checks", "comms_digests", "comms_state", "comms_items",
    "social_interactions", "library_authors", "library_tags", "library_works",
    "media_consumed", "music_library", "music_analysis",
    "research_projects", "research_provenance", "research_tags",
    "research_taggings", "research_tasks", "research_conclusions",
    "research_findings", "research_citations",
]
STALE_TARGETS_COLUMNS = [
    ("agents", "parent_agents"),
    ("comms_items", "status"),
    ("comms_items", "reported_at"),
    ("comms_responses", "draft_response"),
    ("git_issue_queue", "labels"),
    ("library_works", "summary"),
    ("library_works", "insights"),
    ("media_consumed", "summary"),
    ("social_interactions", "kind"),
]
STALE_TARGET_FUNCTIONS = ["queue_test_failure"]

# ─── Round 3 (Step 7 staging blocker): dropped PG roles ──────────────────────
# All 16 retired subagent PostgreSQL login roles were dropped cluster-wide;
# schema.sql must carry zero statements targeting them, and the installer
# pipeline must plan the UNFILTERED schema.sql without SQLSTATE 42704.
RETIRED_PG_ROLES: frozenset[str] = frozenset({
    "argus", "athena", "cadence", "coder", "conductor", "erato", "flint",
    "gem", "gidget", "hermes", "iris", "marcie", "quill", "scout",
    "scribe", "ticker",
})
# Active cluster roles whose grants MUST remain 100% intact.
ACTIVE_CLUSTER_ROLES: tuple[str, ...] = (
    "bootstrap_reader", "graybeard", "newhart", "nova", "openproject",
    "openproject_user", "victoria",
)
_GRANT_LINE_RE = re.compile(
    r"^(GRANT|REVOKE)\b.*\b(?:TO|FROM)\s+([A-Za-z_][A-Za-z0-9_]*)\s*;\s*$",
    re.IGNORECASE,
)


def _schema_sql() -> str:
    return SCHEMA_SQL.read_text(encoding="utf-8")


def _parse() -> list:
    return pglast.parse_sql(_schema_sql())


def _comment_stmts(tree) -> list:
    return [s.stmt for s in tree if s.stmt.__class__.__name__ == "CommentStmt"]


def _create_function_stmts(tree) -> list:
    return [s.stmt for s in tree if s.stmt.__class__.__name__ == "CreateFunctionStmt"]


def _table_comments() -> dict[str, str]:
    """Map table name -> comment text from schema.sql (OBJECT_TABLE stmts)."""
    out: dict[str, str] = {}
    for c in _comment_stmts(_parse()):
        if int(c.objtype) == int(ObjectType.OBJECT_TABLE):
            out[c.object[-1].sval] = c.comment
    return out


def _column_comments() -> dict[tuple[str, str], str]:
    out: dict[tuple[str, str], str] = {}
    for c in _comment_stmts(_parse()):
        if int(c.objtype) == int(ObjectType.OBJECT_COLUMN):
            out[(c.object[-2].sval, c.object[-1].sval)] = c.comment
    return out


# ─── TC-885-DB-001: SQL syntax & AST validity ─────────────────────────────────

class TestSchemaAstValidity:
    def test_tc885_db_001_parses_cleanly_and_comment_count_consistent(self):
        sql = _schema_sql()
        tree = pglast.parse_sql(sql)  # raises pglast.Error on any syntax break
        comments = _comment_stmts(tree)
        # Consistency: every COMMENT ON statement found by line-scan in the
        # raw text is represented in the AST (no truncated/broken removals).
        textual = len(re.findall(r"(?im)^COMMENT ON ", sql))
        assert len(comments) == textual, (len(comments), textual)
        # No accidental mass deletion of unrelated comments (~303 baseline).
        assert len(comments) >= 290, f"CommentStmt count dropped: {len(comments)}"


# ─── TC-885-DB-002/003: zero retired names; Focus[<Domain>]/nova semantics ────

class TestSchemaCommentsCleanAndAccurate:
    def test_tc885_db_002_zero_retired_names_in_all_comment_stmts(self):
        bad = []
        for c in _comment_stmts(_parse()):
            hits = retired_subagent_matches(c.comment)
            if hits:
                bad.append((c.comment[:80], hits))
        assert bad == [], f"retired names remain in COMMENT ON statements: {bad}"

    def test_tc885_db_002b_all_28_stale_targets_present_and_clean(self):
        tables = _table_comments()
        columns = _column_comments()
        functions = {}
        for c in _comment_stmts(_parse()):
            if int(c.objtype) == int(ObjectType.OBJECT_FUNCTION):
                functions[c.object.objname[0].sval] = c.comment
        for name in STALE_TARGETS_TABLES:
            assert name in tables, f"missing table comment target: {name}"
            assert retired_subagent_matches(tables[name]) == [], name
        for tcol in STALE_TARGETS_COLUMNS:
            assert tcol in columns, f"missing column comment target: {tcol}"
            assert retired_subagent_matches(columns[tcol]) == [], tcol
        for name in STALE_TARGET_FUNCTIONS:
            assert name in functions, f"missing function comment target: {name}"
            assert retired_subagent_matches(functions[name]) == [], name

    def test_tc885_db_003_positive_focus_and_nova_semantics(self):
        tables = _table_comments()
        columns = _column_comments()

        for name in ("comms_checks", "comms_digests", "comms_state", "comms_items"):
            assert "Focus[Communications]" in tables[name] or "Communications domain" in tables[name], name
        assert "Focus[Communications]" in columns[("social_interactions", "kind")] or \
               "Communications" in tables["social_interactions"]
        assert "Focus[Communications]" in columns[("comms_responses", "draft_response")]
        for name in ("library_authors", "library_tags", "library_works"):
            assert "Focus[Library]" in tables[name], name
        assert "Focus[Library]" in columns[("library_works", "summary")]
        assert "Focus[Library]" in columns[("library_works", "insights")]
        assert "Focus[Library]" in columns[("media_consumed", "summary")]
        for name in ("music_library", "music_analysis"):
            assert "Focus[Music]" in tables[name], name
        for name in ("research_projects", "research_provenance", "research_tags",
                     "research_taggings", "research_tasks", "research_conclusions",
                     "research_findings", "research_citations"):
            text = tables[name]
            assert "Focus[Research]" in text and "nova" in text, name
            # Post-#810 accuracy: no comment may claim scout-only gating.
            assert "only DB user scout" not in text, name
        assert "Focus[Quality Assurance]" in columns[("git_issue_queue", "labels")]
        qtf = next(
            c.comment for c in _comment_stmts(_parse())
            if int(c.objtype) == int(ObjectType.OBJECT_FUNCTION)
            and c.object.objname[0].sval == "queue_test_failure"
        )
        assert "Focus[Software Development]" in qtf


# ─── TC-885-DB-004: complete removal of nova_reset_hermes_password() ──────────

class TestHermesPasswordFunctionRemoval:
    def test_tc885_db_004_function_fully_removed(self):
        tree = _parse()
        names = [f.funcname[0].sval for f in _create_function_stmts(tree)]
        assert "nova_reset_hermes_password" not in names
        sql = _schema_sql()
        assert "nova_reset_hermes_password" not in sql, (
            "nova_reset_hermes_password still referenced (header comment, GRANT/REVOKE, or COMMENT)"
        )
        assert "hermes-agent-2024" not in sql, "hardcoded credential literal still present"
        # Managed function count is now exactly the new floor's derivation: 93.
        assert len(names) == 93, f"expected 93 managed functions, found {len(names)}"


# ─── TC-885-DB-005: preservation of peers, English comments, security guards ──

class TestPreservedSchemaContent:
    def test_tc885_db_005_peers_english_comments_and_guards_preserved(self):
        sql = _schema_sql()
        # Peer references preserved in comments.
        assert "Newhart" in sql
        assert re.search(r"(?<![A-Za-z0-9])NOVA(?![A-Za-z0-9])", sql)
        # Legitimate English-word comments preserved verbatim.
        assert "COMMENT ON COLUMN artwork.image_width IS 'Image width in pixels';" in sql
        assert "COMMENT ON COLUMN artwork.image_height IS 'Image height in pixels';" in sql
        assert 'Sentinel "unknown:pre-tracking"' in sql
        # vector(1024) columns and search_vector untouched.
        assert "vector(1024)" in sql
        assert "search_vector" in sql
        # Security trigger functions preserved.
        names = {f.funcname[0].sval for f in _create_function_stmts(_parse())}
        for guard in (
            "protect_bootstrap_context_writes_v2",
            "protect_peer_agent_model_changes",
            "protect_turn_context_writes",
        ):
            assert guard in names, f"security guard {guard} removed"


# ─── TC-885-DB-006: schema manifest gate ──────────────────────────────────────

class TestSchemaManifestGate:
    def test_tc885_db_006_manifest_backstop_passes(self):
        r = subprocess.run(
            [sys.executable, str(CHECK_MANIFEST_PY), "--schema", str(SCHEMA_SQL)],
            capture_output=True, text=True, cwd=str(REPO_ROOT), timeout=120,
        )
        assert r.returncode == 0, f"check_schema_manifest failed:\n{r.stdout[-1500:]}\n{r.stderr[-800:]}"

    def test_tc885_db_006b_manifest_pytest_suite_passes(self):
        r = subprocess.run(
            [sys.executable, "-m", "pytest", "-q",
             str(DATABASE_TESTS / "test_check_schema_manifest.py")],
            capture_output=True, text=True, cwd=str(REPO_ROOT), timeout=300,
        )
        assert r.returncode == 0, f"manifest pytest suite failed:\n{r.stdout[-1500:]}\n{r.stderr[-800:]}"


# ─── TC-885-DB-007: live scratch-DB apply, catalog comments, idempotency ───────

try:
    import tomllib
except ModuleNotFoundError:  # pragma: no cover — .venv python is 3.12
    tomllib = None


def _ignored_tables() -> set[str]:
    """Table names excluded from pgschema management (database/.pgschemaignore).

    Their schema.sql COMMENT ON statements are intentionally NOT applied by
    the pipeline (out-of-band / agent-local objects), so catalog parity must
    skip them.
    """
    ignored: set[str] = set()
    if tomllib is None:
        return ignored
    manifest = tomllib.loads((REPO_ROOT / "database" / ".pgschemaignore").read_text())
    for pattern in manifest.get("tables", {}).get("patterns", []):
        if pattern == "*_local":
            continue  # handled via the suffix rule below
        if "*" in pattern or "?" in pattern:
            continue  # other glob patterns: none currently match schema.sql comments
        ignored.add(pattern)
    return ignored


def _is_ignored_table(table: str) -> bool:
    return table.endswith("_local") or table in _ignored_tables()


def _expected_catalog_comments() -> dict[str, dict]:
    tables = {
        name: comment
        for name, comment in _table_comments().items()
        if not _is_ignored_table(name)
    }
    columns = {
        f"{t}.{c}": v
        for (t, c), v in _column_comments().items()
        if not _is_ignored_table(t)
    }
    return {"tables": tables, "columns": columns}


def _actual_catalog_comments_json(dbname: str) -> dict:
    sql = (
        "SELECT jsonb_build_object("
        "'tables', (SELECT coalesce(jsonb_object_agg(c.relname, obj_description(c.oid,'pg_class')), '{}'::jsonb)"
        "           FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace"
        "           WHERE n.nspname='public' AND c.relkind IN ('r','p','f')),"
        "'columns', (SELECT coalesce(jsonb_object_agg(c.relname||'.'||a.attname, col_description(c.oid,a.attnum)), '{}'::jsonb)"
        "            FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace"
        "            JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped"
        "            WHERE n.nspname='public' AND c.relkind IN ('r','p','f'))"
        ");"
    )
    r = tc866._psql(dbname, sql)
    return json.loads(r.stdout.strip())


@pytest.mark.skipif(not tc866._LIVE_OK, reason="live PostgreSQL/pgschema not available")
def test_tc885_db_007_scratch_apply_catalog_parity_and_idempotency(_applied_empty_schema):
    """TC-885-DB-007: full pipeline apply on a nova_mind_885_* scratch DB.

    Deviation note (disclosed): the second-plan idempotency bound follows the
    empirically-verified TC-866-031 tolerance — at most the single known
    out-of-band CREATE OR REPLACE VIEW agent_bootstrap_context
    re-normalization step (TC-864-041), not a literal zero steps, because
    the applied scratch DB seeds that view out-of-band by design.
    """
    ctx = _applied_empty_schema
    dbname = ctx.dbname
    work = ctx.work

    # The scratch DB name carries the run tag for leak traceability.
    assert "nova_mind" in dbname

    # Stale function absent from the applied catalog.
    r = tc866._psql(
        dbname,
        "SELECT count(*) FROM pg_proc WHERE proname = 'nova_reset_hermes_password';",
    )
    assert r.stdout.strip() == "0"

    # Managed function count meets the new TC-866-030 floor (>= 93).
    r = tc866._psql(
        dbname,
        "SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON p.pronamespace=n.oid "
        "WHERE n.nspname='public';",
    )
    assert int(r.stdout.strip()) >= 93

    # Every schema.sql table/column comment matches the applied catalog
    # (zero retired names, zero spurious churn).
    expected = _expected_catalog_comments()
    actual = _actual_catalog_comments_json(dbname)
    for kind in ("tables", "columns"):
        for key, want in expected[kind].items():
            got = actual[kind].get(key)
            assert got == want, f"{kind[:-1]} comment mismatch for {key!r}:\n want={want!r}\n  got={got!r}"

    # Second plan idempotency (TC-866-031 tolerance).
    schema_path = str(work / "schema.sql")
    plan2_path = str(work / "plan2_885.json")
    tc866._pgschema_plan(dbname, schema_path, plan2_path, str(work))
    reordered2_path = str(work / "reordered2_885.json")
    r = subprocess.run(
        [sys.executable, str(tc866.PLAN_REORDER_PY), "--plan", plan2_path,
         "--output", reordered2_path],
        capture_output=True, text=True,
    )
    assert r.returncode == 0, f"plan_reorder CLI on second plan failed: {r.stderr}"
    filtered2_path = str(work / "filtered2_885.json")
    r = subprocess.run(
        [sys.executable, str(tc866.STRIP_DESTRUCTIVE_PY), "--plan", reordered2_path,
         "--output", filtered2_path, "--db-user", tc866.DBUSER, "--dbname", dbname,
         "--host", tc866.PGHOST, "--port", tc866.PGPORT],
        capture_output=True, text=True,
    )
    assert r.returncode == 0, f"strip_destructive on second plan failed: {r.stderr}"
    filtered2 = json.loads(Path(filtered2_path).read_text())
    f2_sqls = [
        tc866._strip_comment_banner(s["sql"])
        for g in filtered2["groups"] for s in g["steps"]
    ]
    assert all(
        s.startswith("CREATE OR REPLACE VIEW agent_bootstrap_context") for s in f2_sqls
    ), f"unexpected post-strip second-plan steps: {[s[:100] for s in f2_sqls]}"
    assert len(f2_sqls) <= 1, f"more than the single bounded view step: {f2_sqls}"


@pytest.mark.skipif(not tc866._LIVE_OK, reason="live PostgreSQL/pgschema not available")
def test_tc885_db_007b_zero_scratch_db_leaks():
    """TC-885-DB-007 safety gate, genuinely non-vacuous (F-4 fix).

    No fixture parameter — this runs as a standalone catalog probe AFTER the
    module's `_applied_empty_schema` fixture has been finalized (pytest tears
    it down after TC-885-DB-007, the last test requesting it, which precedes
    this test). Covers every scratch-DB naming family the #885/#866/#718
    suites create: `nova_mind_885_%`, `nova_mind_866_%` (including the
    `_empty_` stand-in family) and `nova_mind_718_%`.

    A database whose embedded owning PID is still ALIVE is tolerated (it
    belongs to a concurrently running suite in another process — e.g. a
    parallel QA invocation — or the live module fixture if one is somehow
    still active); a database whose owning PID is dead is a genuine leak and
    fails the test. The check is therefore never vacuous.
    """
    def _pid_is_alive(dbname: str) -> bool:
        # Naming scheme: nova_mind_<tag>_<...>_<pid>_<rand> — the owning pid
        # is the second-to-last underscore-separated component.
        parts = dbname.split("_")
        if len(parts) < 2:
            return False
        pid = parts[-2]
        return pid.isdigit() and Path(f"/proc/{pid}").exists()

    r = subprocess.run(
        ["psql", "-w", "-U", tc866.DBUSER, "-h", tc866.PGHOST, "-p", tc866.PGPORT,
         "-d", "postgres", "-tAc",
         "SELECT datname FROM pg_database WHERE datname LIKE 'nova\\_mind\\_885\\_%' "
         "OR datname LIKE 'nova\\_mind\\_866\\_%' "
         "OR datname LIKE 'nova\\_mind\\_718\\_%' "
         "ORDER BY 1;"],
        capture_output=True, text=True, timeout=60,
    )
    assert r.returncode == 0, r.stderr
    names = [ln.strip() for ln in r.stdout.splitlines() if ln.strip()]
    leaked = [name for name in names if not _pid_is_alive(name)]
    assert leaked == [], f"leaked scratch databases (owning process dead): {leaked}"


# ─── TC-885-DB-008: Step 6/8 read-only live nova_memory parity gate ────────────

_LIVE_PARITY_OPTIN = os.environ.get("NOVA_VERIFY_LIVE_PARITY", "") == "1"


@pytest.mark.skipif(
    not _LIVE_PARITY_OPTIN,
    reason="Step 6/8 gate: set NOVA_VERIFY_LIVE_PARITY=1 to run live read-only parity",
)
def test_tc885_db_008_live_nova_memory_comment_parity():
    """READ-ONLY. Compares schema.sql comments against live nova_memory and
    reports whether nova_reset_hermes_password still needs a deliberate
    manual DROP at deploy (installers are additive-only — nova-mind#498)."""
    dbname = "nova_memory"
    r = subprocess.run(
        ["psql", "-w", "-d", dbname, "-tAc",
         "SELECT count(*) FROM pg_proc WHERE proname = 'nova_reset_hermes_password';"],
        capture_output=True, text=True, timeout=60,
    )
    assert r.returncode == 0, r.stderr
    assert r.stdout.strip() == "0", (
        "nova_reset_hermes_password still exists in live nova_memory — deploy requires a "
        "deliberate manual DROP FUNCTION IF EXISTS public.nova_reset_hermes_password(); "
        "(schema applies are additive-only, nova-mind#498)"
    )
    expected = _expected_catalog_comments()
    sql = (
        "SELECT jsonb_build_object("
        "'tables', (SELECT coalesce(jsonb_object_agg(c.relname, obj_description(c.oid,'pg_class')), '{}'::jsonb)"
        "           FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace"
        "           WHERE n.nspname='public' AND c.relkind IN ('r','p','f')),"
        "'columns', (SELECT coalesce(jsonb_object_agg(c.relname||'.'||a.attname, col_description(c.oid,a.attnum)), '{}'::jsonb)"
        "            FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace"
        "            JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped"
        "            WHERE n.nspname='public' AND c.relkind IN ('r','p','f'))"
        ");"
    )
    r = subprocess.run(
        ["psql", "-w", "-d", dbname, "-tAc", sql],
        capture_output=True, text=True, timeout=120,
    )
    assert r.returncode == 0, r.stderr
    actual = json.loads(r.stdout.strip())
    mismatches = []
    for kind in ("tables", "columns"):
        for key, want in expected[kind].items():
            got = actual[kind].get(key)
            if got != want:
                mismatches.append((kind, key, want, got))
    assert mismatches == [], f"live nova_memory comment drift ({len(mismatches)} objects): {mismatches[:5]}"


# ─── TC-885-DB-009: regression sub-runs of existing suites ─────────────────────

def _venv_pytest() -> str | None:
    for cand in (
        os.environ.get("NOVA_MIND_PYTEST"),
        str(Path.home() / ".venv" / "bin" / "pytest"),
        "/home/nova/nova-mind/.venv/bin/pytest",
    ):
        if cand and Path(cand).exists():
            return cand
    return None


@pytest.mark.skipif(_venv_pytest() is None, reason="nova-mind .venv pytest not found")
def test_tc885_db_009a_plan_reorder_and_718_regression():
    pytest_bin = _venv_pytest()
    env = dict(os.environ)
    env["PYTHONPATH"] = str(REPO_ROOT) + os.pathsep + env.get("PYTHONPATH", "")
    r = subprocess.run(
        [pytest_bin, "-q",
         "tests/test_plan_reorder.py", "tests/test_plan_reorder_chunk2.py",
         "tests/test_plan_reorder_invariants.py", "tests/test_plan_reorder_comment_grant.py",
         "tests/test_plan_reorder_issue_864.py", "tests/test_plan_reorder_issue_866.py",
         "tests/test_issue_718_foundation_db.py"],
        capture_output=True, text=True, cwd=str(REPO_ROOT), env=env, timeout=1800,
    )
    assert r.returncode == 0, f"plan_reorder/718 regression failed:\n{r.stdout[-2000:]}\n{r.stderr[-1000:]}"


@pytest.mark.skipif(
    tc866._psycopg2_python() is None,
    reason="no psycopg2-capable interpreter for database/tests regression",
)
def test_tc885_db_009b_database_tests_regression():
    py = tc866._psycopg2_python()
    r = subprocess.run(
        [py, "-m", "pytest", "-q", str(DATABASE_TESTS), "-k", "not test_all_grantees"],
        capture_output=True, text=True, cwd=str(REPO_ROOT), timeout=1800,
    )
    assert r.returncode == 0, f"database/tests regression failed:\n{r.stdout[-2000:]}\n{r.stderr[-1000:]}"


# ─── TC-885-DB-010: additive-only DDL discipline on the schema.sql diff ───────

class TestSchemaDiffDiscipline:
    def _schema_diff(self) -> str:
        r = subprocess.run(
            ["git", "diff", "-U0", "main", "--", "database/schema.sql"],
            capture_output=True, text=True, cwd=str(REPO_ROOT), check=True,
        )
        return r.stdout

    def _removed_lines(self, diff_out: str) -> list[str]:
        return [
            ln[1:].rstrip("\n")
            for ln in diff_out.splitlines()
            if ln.startswith("-") and not ln.startswith("---") and ln[1:].strip()
        ]

    def test_tc885_db_010_additive_only_ddl_discipline(self):
        # UNCONDITIONAL assertions on the committed content — these hold on
        # the feature branch AND post-merge on main.
        sql = _schema_sql()
        assert re.search(r"generated_by text DEFAULT 'nova' NOT NULL", sql)
        assert "nova_reset_hermes_password" not in sql
        assert "hermes-agent-2024" not in sql

        # Branch-diff discipline: only meaningful while a diff against main
        # exists. Post-merge on main the diff is empty and the removed-lines
        # inspection is skipped cleanly (no `assert removed` landmine).
        diff_out = self._schema_diff()
        if not diff_out.strip():
            return
        removed = self._removed_lines(diff_out)
        assert removed, "non-empty diff but no removed lines parsed"
        # Grant/REVOKE removals are permitted ONLY when the grantee is
        # exclusively one of the 16 retired, cluster-wide-dropped roles
        # (Round 3, Step 7 staging blocker fix). Removal of any ACTIVE
        # role's grants stays forbidden, as do all destructive operations.
        for ln in removed:
            m = _GRANT_LINE_RE.match(ln)
            if m:
                grantee = m.group(2).lower()
                assert grantee in RETIRED_PG_ROLES, (
                    f"grant/privilege removal for non-retired role {grantee!r}: {ln!r}"
                )
                continue
            for forbidden in ("DROP TABLE", "DROP COLUMN", "DROP ROLE", "DROP FUNCTION",
                              "ALTER DEFAULT PRIVILEGES"):
                assert forbidden not in ln, f"forbidden removal: {ln!r}"

        # Every removed line must belong to the sanctioned classes:
        # (a) the nova_reset_hermes_password function block, (b) replaced
        # COMMENT ON lines, (c) the comms_digests.generated_by DEFAULT line.
        fn_block_markers = {
            "--", "CREATE OR REPLACE FUNCTION nova_reset_hermes_password()",
            "RETURNS text", "LANGUAGE plpgsql", "VOLATILE", "SECURITY DEFINER",
            "AS $$", "BEGIN",
            "  EXECUTE 'ALTER USER hermes WITH PASSWORD ' || quote_literal('hermes-agent-2024');",
            "  RETURN 'done';", "END;", "$$;",
            "-- Name: nova_reset_hermes_password(); Type: FUNCTION; Schema: -; Owner: -",
        }
        stray = []
        for ln in removed:
            m = _GRANT_LINE_RE.match(ln)
            if m and m.group(2).lower() in RETIRED_PG_ROLES:
                continue  # sanctioned retired-role grant removal
            if ln in fn_block_markers or "nova_reset_hermes_password" in ln or "hermes-agent-2024" in ln:
                continue
            if ln.lstrip().startswith("COMMENT ON "):
                continue
            if "generated_by text DEFAULT" in ln and "'hermes'" in ln:
                continue
            stray.append(ln)
        assert stray == [], f"out-of-scope removals from schema.sql: {stray}"


# ─── TC-885-DB-011: zero retired-role grants + UNFILTERED pgschema plan ──────

def _grantee_role_names(stmt) -> set[str]:
    """Grantee role names of a GrantStmt/GrantRoleStmt (incl. ADP-wrapped)."""
    obj = stmt.action if stmt.__class__.__name__ == "AlterDefaultPrivilegesStmt" else stmt
    return {r.rolename for r in getattr(obj, "grantees", ()) or ()}


def test_tc885_db_011a_zero_retired_role_grants_all_active_roles_intact():
    """TC-885-DB-011(a): AST-level guarantee that schema.sql carries zero
    statements targeting any of the 16 cluster-wide-dropped roles, while
    every active cluster role's grants remain intact.

    Root cause (Step 7 staging blocker): all 16 retired subagent PG login
    roles were dropped cluster-wide; schema.sql still carried 2,082
    GRANT/REVOKE statements naming them, and `pgschema plan` aborted with
    SQLSTATE 42704 (role "athena" does not exist) at [2/3] MEMORY. The
    TC-866 fixture's grantee-role filter masked this in Step 6 — this test
    pins the unfiltered reality.
    """
    tree = _parse()
    retired_refs = []
    grantees_seen: set[str] = set()
    for raw in tree:
        s = raw.stmt
        cn = s.__class__.__name__
        if cn in ("GrantStmt", "GrantRoleStmt", "AlterDefaultPrivilegesStmt"):
            names = _grantee_role_names(s)
            grantees_seen |= names
            if names & RETIRED_PG_ROLES:
                retired_refs.append((cn, sorted(names)))
        elif cn == "AlterOwnerStmt":
            grantees_seen.add(s.newowner.rolename)
            if s.newowner.rolename in RETIRED_PG_ROLES:
                retired_refs.append((cn, s.newowner.rolename))
    assert retired_refs == [], f"statements targeting dropped roles remain: {retired_refs}"
    # All 7 active cluster roles' grants remain intact (PUBLIC/postgres are
    # tolerated but not required — "where present").
    missing = [r for r in ACTIVE_CLUSTER_ROLES if r not in grantees_seen]
    assert missing == [], f"active cluster roles lost their grants: {missing}"
    # And the raw text carries no retired-role mention at all (belt+suspenders:
    # comments included — 0 lines in the whole file).
    rx = re.compile(r"\b(" + "|".join(sorted(RETIRED_PG_ROLES)) + r")\b", re.IGNORECASE)
    residual = [ln for ln in _schema_sql().splitlines() if rx.search(ln)]
    assert residual == [], f"residual dropped-role references: {residual[:5]}"


@pytest.mark.skipif(not tc866._LIVE_OK, reason="live PostgreSQL/pgschema not available")
def test_tc885_db_011b_unfiltered_pgschema_plan_no_missing_role_errors():
    """TC-885-DB-011(b): run `pgschema plan` against the UNFILTERED
    database/schema.sql (NO grantee-role stripping shim) on a throwaway
    nova_mind_885_unfiltered_<pid> scratch DB and assert the exact staging
    failure class is gone: exit 0, zero SQLSTATE 42704 / role-does-not-exist
    errors.

    The out-of-band bootstrap stand-ins (shared_bootstrap_context FDW table,
    agent_bootstrap_context_local) are seeded exactly like production
    databases carry them — that is object topology, NOT role filtering;
    the plan input itself is the raw schema.sql. Extensions (vector,
    pg_trgm) are inherited from template1 on this cluster; the explicit
    IF NOT EXISTS creates are tolerant no-ops elsewhere.
    """
    dbname = f"nova_mind_885_unfiltered_{os.getpid()}_{secrets.token_hex(4)}"
    subprocess.run(
        ["createdb", "-w", "-U", tc866.DBUSER, dbname],
        check=True, capture_output=True,
    )
    try:
        # Extensions: inherited from template1 here; tolerate absence of the
        # CREATE privilege on clusters that pre-provision them differently.
        tc866._psql(
            dbname,
            "CREATE EXTENSION IF NOT EXISTS vector; "
            "CREATE EXTENSION IF NOT EXISTS pg_trgm;",
            check=False,
        )
        with tempfile.TemporaryDirectory(prefix="pgschema-885unf-") as work_str:
            work = Path(work_str)
            shutil.copy(tc866.PGSCHEMA_IGNORE, work / ".pgschemaignore")
            # RAW, UNFILTERED schema.sql — the exact file staging plans.
            shutil.copy(SCHEMA_SQL, work / "schema.sql")
            tc866._psql(dbname, tc866.STANDIN_DDL)
            tc866._psql(dbname, tc866.LOCAL_STANDIN_DDL)
            existing_roles = set(
                tc866._psql(dbname, "SELECT rolname FROM pg_roles;").stdout.split()
            )
            converge = tc866._oob_convergence_sql(work, existing_roles)
            if converge.strip():
                tc866._psql(dbname, converge)

            plan_path = str(work / "plan.json")
            cmd = [
                "pgschema", "plan",
                "--host", tc866.PGHOST, "--port", tc866.PGPORT,
                "--user", tc866.DBUSER, "--db", dbname,
                "--plan-host", tc866.PGHOST, "--plan-port", tc866.PGPORT,
                "--plan-db", dbname, "--plan-user", tc866.DBUSER,
                "--schema", "public", "--file", str(work / "schema.sql"),
                "--output-json", plan_path, "--no-color",
            ]
            r = subprocess.run(
                cmd, capture_output=True, text=True, cwd=str(work), timeout=600,
            )
            combined = r.stdout + r.stderr
            assert r.returncode == 0, (
                f"unfiltered pgschema plan failed (rc={r.returncode}):\n{combined[-2000:]}"
            )
            assert "42704" not in combined, f"SQLSTATE 42704 in plan output:\n{combined[-1500:]}"
            role_missing = re.search(r'role "[^"]+" does not exist', combined)
            assert role_missing is None, f"missing-role error in plan output: {role_missing.group(0)}"
            plan = json.loads(Path(plan_path).read_text())
            steps = sum(len(g["steps"]) for g in plan["groups"])
            assert len(plan["groups"]) >= 1 and steps >= 500, (
                f"plan unexpectedly small: {len(plan['groups'])} groups / {steps} steps"
            )
    finally:
        # Unconditional drop: a failed test must never leak the scratch DB.
        subprocess.run(
            ["dropdb", "-w", "-U", tc866.DBUSER, dbname], capture_output=True,
        )
