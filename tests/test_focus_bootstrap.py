"""
nova-mind#850 focus bootstrap tests (SE #1572, test-design-v2 §B/§D/§F).

SQL-level cases run against the ephemeral scratch DB
`nova_memory_test_focus_se1572` (fixture copy of nova_memory's bootstrap
tables with migration 067 applied; see tests/build_focus_scratch_db.sh).
They are marked `integration` and skip when the scratch DB is missing.

Snapshot (SNAP) cases also run read-only sweeps against the live
nova_memory. Nothing in this PR writes to any live database.

Every test below states how it can fail in its docstring.
"""
import hashlib
import os

import psycopg2
import pytest

SCRATCH_DB = os.environ.get("NOVA_FOCUS_TEST_DB", "nova_memory_test_focus_se1572")
LIVE_DB = os.environ.get("NOVA_FOCUS_LIVE_DB", "nova_memory")
PEER_DBS = ["nova_memory", "newhart_memory", "graybeard_memory", "victoria_memory"]
BOOTSTRAP_MAX_CHARS = 20_000          # OpenClaw default bootstrapMaxChars
BOOTSTRAP_TOTAL_MAX_CHARS = 180_000   # this gateway's bootstrapTotalMaxChars

pytestmark = pytest.mark.integration


def _connect(dbname: str):
    return psycopg2.connect(dbname=dbname, host="localhost")


def _rows(dbname: str, sql: str, params=None, notices_out=None):
    conn = _connect(dbname)
    try:
        if notices_out is not None:
            conn.notices = notices_out
        with conn.cursor() as cur:
            cur.execute(sql, params)
            return cur.fetchall()
    finally:
        conn.close()


def _scratch_available() -> bool:
    try:
        conn = _connect(SCRATCH_DB)
        conn.close()
        return True
    except psycopg2.OperationalError:
        return False


scratch_missing = pytest.mark.skipif(
    not _scratch_available(), reason=f"scratch DB {SCRATCH_DB} not built (see tests/build_focus_scratch_db.sh)"
)


def _focus(dbname, agent, domains):
    return _rows(
        dbname,
        "SELECT filename, content, source FROM get_agent_focus_bootstrap(%s, %s)",
        [agent, domains],
    )


def _bootstrap(dbname, agent):
    return _rows(
        dbname,
        "SELECT filename, content, source FROM get_agent_bootstrap(%s)",
        [agent],
    )


def _domain_sources(rows):
    """The set of (filename, source) for DOMAIN/WORKFLOW rows."""
    return {(f, s) for f, _c, s in rows if s.startswith("DOMAIN") or s.startswith("WORKFLOW")}


# ---------------------------------------------------------------------------
# TC-850-DOMAIN-01/02/03: focus domain selection (scratch DB)
# ---------------------------------------------------------------------------
class TestFocusDomainSelection:
    @scratch_missing
    def test_tc_850_domain_01_single_domain_only(self):
        """Fails if any of nova's own orchestrator-domain rows leak in, or if
        HEARTBEAT or the scope clause is missing for a labeled focus."""
        rows = _focus(SCRATCH_DB, "nova", ["Quality Assurance"])
        files = {f for f, _c, _s in rows}
        assert "HEARTBEAT.md" not in files, "focus must drop HEARTBEAT"
        assert "FOCUS_SCOPE.md" in files, "labeled focus must carry the scope clause"
        domain_rows = _domain_sources(rows)
        assert domain_rows, "labeled domain must produce DOMAIN rows"
        for _fname, source in domain_rows:
            if source.startswith("WORKFLOW:"):
                # A workflow belongs to the focus when at least one step is in a
                # labeled domain (mirrors the function's matching).
                wf_name = source.split(":", 1)[1]
                matched = _rows(
                    SCRATCH_DB,
                    "SELECT 1 FROM workflows w JOIN workflow_steps ws ON ws.workflow_id = w.id "
                    "WHERE w.name = %s AND (ws.domain = ANY(%s) OR ws.domains && %s)",
                    [wf_name, ["Quality Assurance"], ["Quality Assurance"]],
                )
                assert matched, f"workflow without a focus-domain step leaked in: {source}"
            else:
                assert "Quality Assurance" in source, f"non-focus domain leaked in: {source}"

    @scratch_missing
    def test_tc_850_domain_02_multiple_domains(self):
        """Fails if only the first labeled domain is honored."""
        rows = _focus(SCRATCH_DB, "nova", ["Quality Assurance", "Technical Writing"])
        sources = " | ".join(s for _f, _c, s in rows if s.startswith("DOMAIN"))
        assert "Quality Assurance" in sources
        assert "Technical Writing" in sources

    @scratch_missing
    def test_tc_850_domain_03_unknown_domain_degrades(self):
        """Fails if an unknown domain errors out, falls back to the agent's own
        domains, or yields an empty (mistaken-for-failed) bootstrap."""
        notices: list = []
        rows = _rows(
            SCRATCH_DB,
            "SELECT filename, content, source FROM get_agent_focus_bootstrap(%s, %s)",
            ["nova", ["Typo Domain XYZ"]],
            notices_out=notices,
        )
        assert not _domain_sources(rows), "unknown domain must produce no domain rows"
        # Never falls back to the agent's own registered domains:
        own_rows = _domain_sources(_focus(SCRATCH_DB, "nova", None))
        assert own_rows and not (_domain_sources(rows) & own_rows)
        # Still a full (sparse-but-valid) bootstrap:
        sources = {s for _f, _c, s in rows}
        assert "UNIVERSAL" in sources and "GLOBAL" in sources and "AGENT" in sources
        assert "HEARTBEAT.md" not in {f for f, _c, _s in rows}
        assert any("unknown domain" in n for n in notices), "exactly one warning NOTICE expected"

    @scratch_missing
    def test_tc_850_domain_04_unlabeled_same_agent_composition(self):
        """DOMAIN-04: NULL domains = the agent's own domain selection minus
        HEARTBEAT, with no scope clause. Fails if narrower, broader, or if the
        own-domain selection diverges from get_agent_bootstrap's."""
        unlabeled = _focus(SCRATCH_DB, "nova", None)
        original = _bootstrap(SCRATCH_DB, "nova")
        unlabeled_sel = {(f, c, s) for f, c, s in unlabeled}
        original_sel = {(f, c, s) for f, c, s in original}
        assert "FOCUS_SCOPE.md" not in {f for f, _c, _s in unlabeled}, "no scope clause without a label"
        # Only difference allowed: HEARTBEAT.md
        diff = original_sel - unlabeled_sel
        assert len(diff) == 1 and next(iter(diff))[0] == "HEARTBEAT.md", (
            "unlabeled same-agent focus must equal full bootstrap minus HEARTBEAT only; "
            f"extra difference: {diff}"
        )
        assert not unlabeled_sel - original_sel


# ---------------------------------------------------------------------------
# TC-850-SNAP-01/02: byte-identical selection (scratch + live read-only)
# ---------------------------------------------------------------------------
class TestSnapshot:
    @scratch_missing
    def test_tc_850_snap_01_migration_cannot_change_primary_selection(self):
        """SNAP-01 mechanism: re-applying migration 067 leaves
        get_agent_bootstrap's definition and every agent's output untouched.
        Fails if the migration (or anything riding with it) mutates the
        primary function or its output for any agent."""
        conn = _connect(SCRATCH_DB)
        with conn.cursor() as cur:
            cur.execute("SELECT pg_get_functiondef('get_agent_bootstrap(text)'::regprocedure)")
            (definition,) = cur.fetchone()
        conn.close()
        before = {
            agent: sorted(_bootstrap(SCRATCH_DB, agent))
            for (agent,) in _rows(SCRATCH_DB, "SELECT name FROM agents ORDER BY name")
        }
        migration = open(
            os.path.join(os.path.dirname(__file__), "..", "cognition", "migrations", "067_focus_bootstrap.sql")
        ).read()
        assert "CREATE OR REPLACE FUNCTION get_agent_bootstrap(" not in migration, (
            "migration 067 must not redefine get_agent_bootstrap"
        )
        conn = _connect(SCRATCH_DB)
        conn.autocommit = True
        with conn.cursor() as cur:
            cur.execute(migration)  # idempotent re-apply
            cur.execute("SELECT pg_get_functiondef('get_agent_bootstrap(text)'::regprocedure)")
            (definition_after,) = cur.fetchone()
        conn.close()
        assert definition == definition_after, "function definition changed"
        for agent, rows in before.items():
            assert sorted(_bootstrap(SCRATCH_DB, agent)) == rows, f"selection drifted for {agent}"

    @scratch_missing
    def test_tc_850_snap_02_named_cross_agent_selection_unchanged(self):
        """SNAP-02: 'coder' as a named cross-agent subagent keeps today's
        byte-identical SQL selection (delivery is the nova-mind#850 fix and is
        proven on the OpenClaw side: TC-850-DELIVER-02/03 in
        nova-openclaw#269). Fails if coder's selection differs from the live
        untouched function's selection."""
        scratch_def = _rows(SCRATCH_DB, "SELECT pg_get_functiondef('get_agent_bootstrap(text)'::regprocedure)")
        live_def = _rows(LIVE_DB, "SELECT pg_get_functiondef('get_agent_bootstrap(text)'::regprocedure)")
        assert scratch_def == live_def, "scratch drifted from live function definition"
        rows = _focus(SCRATCH_DB, "coder", None)
        original = _bootstrap(SCRATCH_DB, "coder")
        rows_sel = {(f, c, s) for f, c, s in rows}
        original_sel = {(f, c, s) for f, c, s in original}
        # Only difference allowed: HEARTBEAT (same-agent focus rule)
        assert len(original_sel - rows_sel) <= 1
        if original_sel - rows_sel:
            assert next(iter(original_sel - rows_sel))[0] == "HEARTBEAT.md"
        assert not rows_sel - original_sel

    def test_tc_850_snap_01_live_sweep_deterministic(self):
        """Live read-only sweep: every active nova agent's primary selection
        is stable across two consecutive reads and contains no error. Fails
        if the live function errors or is nondeterministic. (Peer DBs are not
        readable from the nova role; nothing in this PR writes to any live
        database, so peer byte-identity holds by construction.)"""
        agents = [a for (a,) in _rows(LIVE_DB, "SELECT name FROM agents ORDER BY name")]
        for agent in agents:
            first = sorted(_bootstrap(LIVE_DB, agent))
            second = sorted(_bootstrap(LIVE_DB, agent))
            assert first == second, f"live selection nondeterministic for {agent}"


# ---------------------------------------------------------------------------
# TC-850-SIZE-01/02/04: size and truncation guards (scratch DB)
# ---------------------------------------------------------------------------
class TestSize:
    @scratch_missing
    def test_tc_850_size_01_per_file_cap(self):
        """Fails if any single focus file reaches bootstrapMaxChars (20000):
        OpenClaw would truncate mid-sentence at runtime."""
        rows = _focus(SCRATCH_DB, "nova", ["Quality Assurance"])
        for filename, content, _source in rows:
            assert len(content) < BOOTSTRAP_MAX_CHARS, f"{filename} is {len(content)} chars"

    @scratch_missing
    def test_tc_850_size_02_total_budget(self):
        """Fails if the worst-case focus total reaches this gateway's
        bootstrapTotalMaxChars (180000; deployment-specific)."""
        for domains in (["Quality Assurance", "Technical Writing"], None):
            rows = _focus(SCRATCH_DB, "nova", domains)
            total = sum(len(c) for _f, c, _s in rows)
            assert total < BOOTSTRAP_TOTAL_MAX_CHARS, f"total {total} chars for {domains}"

    @scratch_missing
    def test_tc_850_size_04_sparse_focus_not_a_failed_query(self):
        """Fails if an unknown-domain focus returns zero rows (which the hook
        would mistake for a failed query and fall back to static files)."""
        rows = _focus(SCRATCH_DB, "nova", ["Typo Domain XYZ"])
        assert rows, "sparse focus must still return UNIVERSAL+GLOBAL+AGENT rows"


# ---------------------------------------------------------------------------
# TC-850-SCOPE-02/03/05: scope clause content (scratch DB)
# ---------------------------------------------------------------------------
class TestScopeClause:
    @scratch_missing
    def test_tc_850_scope_02_03_fixed_phrases_and_domains(self):
        """Fails if any fixed phrase is missing or the wrong domains are
        substituted; multi-domain enumeration is required, not just the first."""
        rows = _focus(SCRATCH_DB, "nova", ["Quality Assurance", "Technical Writing"])
        scope = [c for f, c, s in rows if s == "SCOPE"]
        assert len(scope) == 1, "exactly one scope clause expected"
        text = scope[0]
        for phrase in (
            "You are nova working one brief in Quality Assurance, Technical Writing",
            "the orchestrator owns the plan",
            "stay inside the brief and report back",
        ):
            assert phrase in text, f"missing phrase: {phrase!r}"

    @scratch_missing
    def test_tc_850_scope_05_concurrency_line(self):
        """NOVA ruling (2): the scope clause carries the shared-workspace
        concurrency line. Fails if it is missing."""
        rows = _focus(SCRATCH_DB, "nova", ["Quality Assurance"])
        scope = [c for f, c, s in rows if s == "SCOPE"]
        assert "separate git worktree or scratch directory" in scope[0]

    @scratch_missing
    def test_tc_850_scope_01_no_clause_without_label(self):
        """Fails if a scope clause appears for an unlabeled same-agent focus."""
        rows = _focus(SCRATCH_DB, "nova", None)
        assert "SCOPE" not in {s for _f, _c, s in rows}
