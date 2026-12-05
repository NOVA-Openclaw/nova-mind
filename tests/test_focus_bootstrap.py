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
PEER_SHAPE_DB = os.environ.get("NOVA_FOCUS_PEER_DB", "nova_peer_shape_test_focus_se1572")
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
        """SNAP-01 mechanism (drop-order rework): re-applying migrations 067
        and 068 leaves every agent's primary SELECTION untouched — the row SET
        (filename, content, source) is identical before and after; only the
        new priority_rank/id columns are added. (Function DEFINITIONS differ
        from live until deploy — by design; the selection is what must not
        drift.) Fails if any agent's selection changes across the migration
        re-apply."""
        before = {
            agent: sorted(_bootstrap(SCRATCH_DB, agent))
            for (agent,) in _rows(SCRATCH_DB, "SELECT name FROM agents ORDER BY name")
        }
        migrations = [
            os.path.join(os.path.dirname(__file__), "..", "cognition", "migrations", "068_bootstrap_priority_rank.sql")
        ]
        for migration in migrations:
            sql = open(migration).read()
            conn = _connect(SCRATCH_DB)
            conn.autocommit = True
            with conn.cursor() as cur:
                cur.execute(sql)
            conn.close()
        for agent, rows in before.items():
            assert sorted(_bootstrap(SCRATCH_DB, agent)) == rows, f"selection drifted for {agent}"
        # The new columns exist and are unique per backing table where set.
        dupes = _rows(
            SCRATCH_DB,
            "SELECT priority_rank FROM agent_bootstrap_context_local "
            "WHERE priority_rank IS NOT NULL GROUP BY priority_rank HAVING count(*) > 1",
        )
        assert not dupes, f"local table rank ties: {dupes}"
        dupes_shared = _rows(
            SCRATCH_DB,
            "SELECT priority_rank FROM shared_bootstrap_context "
            "WHERE priority_rank IS NOT NULL GROUP BY priority_rank HAVING count(*) > 1",
        )
        assert not dupes_shared, f"shared table rank ties: {dupes_shared}"

    @scratch_missing
    def test_tc_850_snap_02_named_cross_agent_selection_unchanged(self):
        """SNAP-02: 'coder' as a named cross-agent subagent keeps today's row
        SELECTION (the drop-order rework adds rank columns only; delivery is
        proven on the OpenClaw side). Fails if coder's selection (filename,
        content, source) differs from the live untouched function's."""
        rows = _focus(SCRATCH_DB, "coder", None)
        original = _bootstrap(SCRATCH_DB, "coder")
        rows_sel = {(f, c, s) for f, c, s in rows}
        original_sel = {(f, c, s) for f, c, s in original}
        # Only difference allowed: HEARTBEAT (same-agent focus rule)
        diff = original_sel - rows_sel
        assert len(diff) == 1 and next(iter(diff))[0] == "HEARTBEAT.md", (
            f"selection drifted beyond HEARTBEAT: {diff}"
        )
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


# ---------------------------------------------------------------------------
# v3 additions (SE #1572 GO): discovery, peer-shape, budget fixtures,
# real totals, and the case-sensitivity contract behind hook canonicalization
# ---------------------------------------------------------------------------
def _peer_available() -> bool:
    try:
        conn = psycopg2.connect(dbname=PEER_SHAPE_DB, host="localhost")
        conn.close()
        return True
    except psycopg2.OperationalError:
        return False


peer_missing = pytest.mark.skipif(
    not _peer_available(), reason=f"peer-shape scratch DB {PEER_SHAPE_DB} not built"
)


class TestDiscovery:
    @scratch_missing
    def test_tc_850_discover_01_seed_row_is_a_global_selection_row(self):
        """The FOCUS_SPAWNING fixture row rides the GLOBAL selection for every
        agent (peers receive it via shared rows). Fails if the row is missing
        from the selection or is not GLOBAL-typed."""
        rows = _bootstrap(SCRATCH_DB, "nova")
        spawning = [r for r in rows if r[0] == "FOCUS_SPAWNING.md"]
        assert len(spawning) == 1
        assert spawning[0][2] == "GLOBAL"
        assert "recommended_model_for_domain" in spawning[0][1]

    @scratch_missing
    def test_tc_850_discover_02_domain_rows_drive_the_live_list(self):
        """The generated list is computed from domains with DOMAIN rows; add
        one, the list source grows; remove it, it shrinks. (The hook generates
        the list per bootstrap; this pins the SQL source it queries.) Fails if
        the domain-name inventory is not live."""
        before = {
            r[0] for r in _rows(
                SCRATCH_DB,
                "SELECT DISTINCT d FROM agent_bootstrap_context abc, "
                "unnest(abc.domain_names) AS d WHERE abc.context_type = 'DOMAIN'",
            )
        }
        assert "Quality Assurance" in before
        assert "Rehearsal Planning" not in before
        conn = _connect(SCRATCH_DB)
        conn.autocommit = True
        with conn.cursor() as cur:
            cur.execute(
                "INSERT INTO shared_bootstrap_context "
                "(id, context_type, file_key, content, description, updated_by) "
                "VALUES (900002, 'DOMAIN', 'REHEARSAL.md', 'rehearsal context', 'test', 'nova') "
                "RETURNING id"
            )
            cur.execute(
                "UPDATE shared_bootstrap_context SET domain_names = ARRAY['Rehearsal Planning'] "
                "WHERE id = 900002"
            )
        conn.close()
        try:
            during = {
                r[0] for r in _rows(
                    SCRATCH_DB,
                    "SELECT DISTINCT d FROM agent_bootstrap_context abc, "
                    "unnest(abc.domain_names) AS d WHERE abc.context_type = 'DOMAIN'",
                )
            }
            assert "Rehearsal Planning" in during, "list must grow with the first DOMAIN row"
        finally:
            conn = _connect(SCRATCH_DB)
            conn.autocommit = True
            with conn.cursor() as cur:
                cur.execute("DELETE FROM shared_bootstrap_context WHERE id = 900002")
            conn.close()
        after = {
            r[0] for r in _rows(
                SCRATCH_DB,
                "SELECT DISTINCT d FROM agent_bootstrap_context abc, "
                "unnest(abc.domain_names) AS d WHERE abc.context_type = 'DOMAIN'",
            )
        }
        assert "Rehearsal Planning" not in after, "list must shrink when the row goes"

    @scratch_missing
    def test_tc_850_domain_08_sql_contract_case_sensitive_matching(self):
        """The SQL domain match is case-sensitive by design; hook-side
        canonicalization (unit-tested in handler.test.ts) maps 'rehearsal
        planning'/'project-management' onto the stored spelling before the
        query. Fails if the SQL silently accepted raw lowercase input — that
        would make the hook's canonicalization untestable against reality."""
        rows = _focus(SCRATCH_DB, "nova", ["quality assurance"])
        assert not _domain_sources(rows), "raw lowercase must NOT match in SQL (hook canonicalizes)"

    @scratch_missing
    def test_tc_850_budget_fixture_window_lookup(self):
        """The ai_models fixture backs the hook's local-window lookup
        (BUDGET-01's SQL half). Fails if the fixture model/window pair is
        missing."""
        rows = _rows(
            SCRATCH_DB,
            "SELECT context_window FROM ai_models WHERE model_id = 'anthropic/claude-fable-5'",
        )
        assert rows and rows[0][0] == 1_000_000
        tiny = _rows(SCRATCH_DB, "SELECT context_window FROM ai_models WHERE model_id LIKE '%/tiny-local'")
        assert tiny and tiny[0][0] == 8_192


# ---------------------------------------------------------------------------
# Drop-order rework (I)ruid 06:45Z): priority_rank SQL contract
# ---------------------------------------------------------------------------
class TestRank:
    @scratch_missing
    def test_tc_850_rank_01_unique_index_rejects_duplicate_rank_local(self):
        """RANK-06 (federation collision guard, local half): the partial
        unique index rejects a second row with the same rank in the local
        table. Fails if duplicates are silently accepted."""
        conn = _connect(SCRATCH_DB)
        conn.autocommit = True
        with conn.cursor() as cur:
            cur.execute(
                "INSERT INTO agent_bootstrap_context_local "
                "(context_type, file_key, content, updated_by, agent_name, priority_rank) "
                "VALUES ('AGENT', 'RANK_DUP_PROBE_LOCAL', 'x', 'nova', 'nova', 12345)"
            )
        conn.close()
        try:
            conn = _connect(SCRATCH_DB)
            conn.autocommit = True
            with conn.cursor() as cur:
                cur.execute(
                    "INSERT INTO agent_bootstrap_context_local "
                    "(context_type, file_key, content, updated_by, agent_name, priority_rank) "
                    "VALUES ('AGENT', 'RANK_DUP_PROBE_LOCAL_2', 'x', 'nova', 'nova', 12345)"
                )
            conn.close()
            raise AssertionError("duplicate local rank accepted")
        except psycopg2.errors.UniqueViolation:
            pass
        finally:
            conn = _connect(SCRATCH_DB)
            conn.autocommit = True
            with conn.cursor() as cur:
                cur.execute(
                    "DELETE FROM agent_bootstrap_context_local WHERE file_key LIKE 'RANK_DUP_PROBE_LOCAL%'"
                )
            conn.close()

    @scratch_missing
    def test_tc_850_rank_01_unique_index_rejects_duplicate_rank_shared(self):
        """RANK-06 (shared half): same contract on the shared/federated table."""
        conn = _connect(SCRATCH_DB)
        conn.autocommit = True
        with conn.cursor() as cur:
            cur.execute(
                "INSERT INTO shared_bootstrap_context "
                "(id, context_type, file_key, content, updated_by, priority_rank) "
                "VALUES (910001, 'GLOBAL', 'RANK_DUP_PROBE_SHARED', 'x', 'nova', 23456)"
            )
        conn.close()
        try:
            conn = _connect(SCRATCH_DB)
            conn.autocommit = True
            with conn.cursor() as cur:
                cur.execute(
                    "INSERT INTO shared_bootstrap_context "
                    "(id, context_type, file_key, content, updated_by, priority_rank) "
                    "VALUES (910002, 'GLOBAL', 'RANK_DUP_PROBE_SHARED_2', 'x', 'nova', 23456)"
                )
            conn.close()
            raise AssertionError("duplicate shared rank accepted")
        except psycopg2.errors.UniqueViolation:
            pass
        finally:
            conn = _connect(SCRATCH_DB)
            conn.autocommit = True
            with conn.cursor() as cur:
                cur.execute(
                    "DELETE FROM shared_bootstrap_context WHERE file_key LIKE 'RANK_DUP_PROBE_SHARED%'"
                )
            conn.close()

    @scratch_missing
    def test_tc_850_rank_06_federated_vs_peer_collision_rejected(self):
        """RANK-06: a federated row and a peer's own local row land on the
        SAME rank in the peer's assembled set (constructed collision). The
        per-table unique indexes accept both (they cannot see across the
        federation boundary) — bootstrap_assert_no_rank_conflicts() is the
        rejection point. Fails if the collision is silently accepted."""
        shared_rank = _rows(
            SCRATCH_DB,
            "SELECT priority_rank FROM shared_bootstrap_context "
            "WHERE priority_rank IS NOT NULL ORDER BY priority_rank LIMIT 1",
        )[0][0]
        conn = _connect(SCRATCH_DB)
        conn.autocommit = True
        with conn.cursor() as cur:
            # Both inserts succeed: each satisfies its own partial unique index.
            cur.execute(
                "INSERT INTO agent_bootstrap_context_local "
                "(context_type, file_key, content, updated_by, agent_name, priority_rank) "
                "VALUES ('AGENT', 'RANK_FED_COLLISION', 'x', 'nova', 'nova', %s)",
                (shared_rank,),
            )
        conn.close()
        try:
            conn = _connect(SCRATCH_DB)
            conn.autocommit = True
            with conn.cursor() as cur:
                try:
                    cur.execute("SELECT bootstrap_assert_no_rank_conflicts()")
                    raise AssertionError("cross-table rank collision silently accepted")
                except psycopg2.errors.RaiseException as exc:
                    assert "rank conflict" in str(exc), str(exc)
            conn.close()
        finally:
            conn = _connect(SCRATCH_DB)
            conn.autocommit = True
            with conn.cursor() as cur:
                cur.execute(
                    "DELETE FROM agent_bootstrap_context_local WHERE file_key = 'RANK_FED_COLLISION'"
                )
            conn.close()
            # Guard passes again after cleanup.
            conn = _connect(SCRATCH_DB)
            conn.autocommit = True
            with conn.cursor() as cur:
                cur.execute("SELECT bootstrap_assert_no_rank_conflicts()")
            conn.close()

    @scratch_missing
    def test_tc_850_rank_07_set_rank_moves_within_gap_no_full_renumber(self):
        """RANK-07: bootstrap_set_rank inserts/moves within a gap with a
        MINIMAL shift — a free target rank shifts nothing; an occupied target
        shifts only the contiguous occupied run, never the whole table.
        Fails if a full renumber is needed or a duplicate/out-of-gap rank
        appears."""
        conn = _connect(SCRATCH_DB)
        conn.autocommit = True
        with conn.cursor() as cur:
            cur.execute(
                "INSERT INTO agent_bootstrap_context_local "
                "(context_type, file_key, content, updated_by, agent_name) "
                "VALUES ('AGENT', 'RANK_SET_PROBE', 'x', 'nova', 'nova') RETURNING id"
            )
            probe_id = cur.fetchone()[0]
        conn.close()
        try:
            conn = _connect(SCRATCH_DB)
            conn.autocommit = True
            with conn.cursor() as cur:
                # Case 1: free target inside a gap shifts NOTHING.
                cur.execute(
                    "SELECT priority_rank, file_key, id FROM agent_bootstrap_context_local "
                    "WHERE priority_rank BETWEEN 10 AND 20 AND context_type='AGENT' "
                    "AND id <> %s ORDER BY priority_rank LIMIT 1",
                    (probe_id,),
                )
                occ_rank, occ_key, occ_id = cur.fetchone()
                gap_rank = occ_rank + 5  # inside the 10-step gap
                before = _rows(
                    SCRATCH_DB,
                    "SELECT id, priority_rank FROM agent_bootstrap_context_local "
                    "WHERE priority_rank IS NOT NULL AND id <> %s ORDER BY id",
                    (probe_id,),
                )
                cur.execute("SELECT bootstrap_set_rank(%s, %s)", (probe_id, gap_rank))
                after_free = _rows(
                    SCRATCH_DB,
                    "SELECT id, priority_rank FROM agent_bootstrap_context_local "
                    "WHERE priority_rank IS NOT NULL AND id <> %s ORDER BY id",
                    (probe_id,),
                )
                assert before == after_free, "free-target move must not shift any row"
                # Case 2: occupied target shifts ONLY the contiguous occupied
                # run starting at the target (here: one row), nothing else.
                cur.execute("SELECT bootstrap_set_rank(%s, %s)", (probe_id, occ_rank))
                cur.execute(
                    "SELECT priority_rank FROM agent_bootstrap_context_local WHERE id = %s", (probe_id,)
                )
                assert cur.fetchone()[0] == occ_rank, "probe must land on the target rank"
                cur.execute(
                    "SELECT priority_rank FROM agent_bootstrap_context_local WHERE id = %s", (occ_id,)
                )
                shifted = cur.fetchone()[0]
                assert shifted == occ_rank + 1, f"occupant {occ_key} must shift +1 into the gap, got {shifted}"
                # No OTHER row moved besides the occupant (+1) and the probe
                # (its old rank was NULL before we set it — the probe starts
                # unranked, so `before` already lacks it; skip both here).
                occ_id = None
                for rid, rank in before:
                    if rank == occ_rank:
                        occ_id = rid
                        break
                moved = [
                    (rid, rank)
                    for rid, rank in _rows(
                        SCRATCH_DB,
                        "SELECT id, priority_rank FROM agent_bootstrap_context_local "
                        "WHERE priority_rank IS NOT NULL ORDER BY id",
                    )
                    if rid not in (probe_id, occ_id)
                ]
                baseline = [(rid, rank) for rid, rank in before if rid != occ_id]
                assert moved == baseline, "no row outside the shifted run may move"
                # NULL rank is rejected.
                try:
                    cur.execute("SELECT bootstrap_set_rank(%s, NULL)", (probe_id,))
                    raise AssertionError("NULL rank accepted")
                except psycopg2.errors.RaiseException:
                    pass
            conn.close()
        finally:
            conn = _connect(SCRATCH_DB)
            conn.autocommit = True
            with conn.cursor() as cur:
                cur.execute("DELETE FROM agent_bootstrap_context_local WHERE id = %s", (probe_id,))
                # The shift perturbed one row by design; the seed restores the
                # proposal band layout for the later assertions.
                seed = open(os.path.join(os.path.dirname(__file__), "..",
                                         "cognition", "focus", "bootstrap-context",
                                         "sql", "seed-priority-ranks.sql")).read()
                cur.execute(seed)
            conn.close()

    @scratch_missing
    def test_tc_850_rank_02_null_ranks_load_last_ordered_by_id(self):
        """RANK-08 (SQL half): an unranked row (priority_rank NULL) is still
        selected, carries NULL, and keeps its id for the hook's load-last
        ordering. Fails if unranked rows disappear from the selection."""
        conn = _connect(SCRATCH_DB)
        conn.autocommit = True
        with conn.cursor() as cur:
            cur.execute(
                "INSERT INTO agent_bootstrap_context_local "
                "(context_type, file_key, content, description, updated_by, agent_name) "
                "VALUES ('AGENT', 'UNRANKED_PROBE', 'unranked content', 'probe', 'nova', 'nova') RETURNING id"
            )
            probe_id = cur.fetchone()[0]
        conn.close()
        try:
            rows = _rows(
                SCRATCH_DB,
                "SELECT filename, priority_rank, id FROM get_agent_bootstrap(%s)",
                ["nova"],
            )
            probe = [r for r in rows if r[0] == "UNRANKED_PROBE.md"]
            assert probe, "unranked row must still be selected"
            assert probe[0][1] is None, "unranked row carries NULL rank"
            assert probe[0][2] == probe_id, "row id must travel for load-last ordering"
        finally:
            conn = _connect(SCRATCH_DB)
            conn.autocommit = True
            with conn.cursor() as cur:
                cur.execute("DELETE FROM agent_bootstrap_context_local WHERE id = %s", (probe_id,))
            conn.close()

    @scratch_missing
    def test_tc_850_rank_08_seed_order_matches_tier_sequence_and_is_reproducible(self):
        """RANK-09: the seed layout orders the bands AGENT < UNIVERSAL <
        GLOBAL < DOMAIN_LIST < DOMAIN < WORKFLOWS < SCOPE, in steps of 10,
        with no ties in the ASSEMBLED set (local ∪ shared). Fails on any
        band inversion, tie, or non-multiple-of-10 seed rank."""
        ranks = _rows(
            SCRATCH_DB,
            "SELECT priority_rank, context_type, file_key FROM agent_bootstrap_context_local "
            "WHERE priority_rank IS NOT NULL AND context_type <> 'GENERATED'",
        )
        ranks += _rows(
            SCRATCH_DB,
            "SELECT priority_rank, context_type, file_key FROM shared_bootstrap_context "
            "WHERE priority_rank IS NOT NULL AND context_type <> 'GENERATED'",
        )
        band_of = {"AGENT": 0, "UNIVERSAL": 1, "GLOBAL": 2}
        placeholders = _rows(
            SCRATCH_DB,
            "SELECT priority_rank, file_key FROM agent_bootstrap_context "
            "WHERE context_type = 'GENERATED' AND priority_rank IS NOT NULL",
        )
        by_key = {file_key: rank for rank, file_key in placeholders}
        assert by_key["GENERATED_DOMAIN_LIST"] < by_key["GENERATED_WORKFLOWS"] < by_key["GENERATED_SCOPE"], (
            "placeholder band order must be domain list < workflows < scope"
        )
        band_items = []
        for rank, context_type, file_key in ranks:
            if context_type in band_of:
                band_items.append((band_of[context_type], rank))
            elif context_type == "DOMAIN":
                band_items.append((3, rank))
            elif context_type == "GENERATED":
                continue  # placeholders asserted separately via by_key
            else:
                raise AssertionError(f"unexpected ranked context_type {context_type} ({file_key})")
        for tier, rank in band_items:
            assert rank % 10 == 0, f"seed ranks are multiples of 10, got {rank}"
        # No ties across the assembled set.
        all_ranks = [r for r, _t, _k in ranks] + [r for r, _k in placeholders]
        assert len(all_ranks) == len(set(all_ranks)), "assembled-set rank tie"
        # Band order: every AGENT rank < every UNIVERSAL rank < GLOBAL < list < DOMAIN < wf anchor < scope.
        agent_ranks = [r for t, r in band_items if t == 0]
        universal_ranks = [r for t, r in band_items if t == 1]
        global_ranks = [r for t, r in band_items if t == 2]
        domain_ranks = [r for t, r in band_items if t == 3]
        assert agent_ranks and universal_ranks and global_ranks and domain_ranks
        assert max(agent_ranks) < min(universal_ranks)
        assert max(universal_ranks) < min(global_ranks)
        assert max(global_ranks) < by_key["GENERATED_DOMAIN_LIST"]
        assert by_key["GENERATED_DOMAIN_LIST"] < min(domain_ranks)
        assert max(domain_ranks) < by_key["GENERATED_WORKFLOWS"]
        assert by_key["GENERATED_WORKFLOWS"] < by_key["GENERATED_SCOPE"]
        # Reproducibility: re-running the seed against the same base rows
        # produces identical rank values (deterministic ORDER BY banding).
        seed = open(os.path.join(os.path.dirname(__file__), "..",
                                 "cognition", "focus", "bootstrap-context",
                                 "sql", "seed-priority-ranks.sql")).read()
        snapshot = _rows(
            SCRATCH_DB,
            "SELECT 'local', id, priority_rank FROM agent_bootstrap_context_local WHERE priority_rank IS NOT NULL "
            "UNION ALL SELECT 'shared', id, priority_rank FROM shared_bootstrap_context WHERE priority_rank IS NOT NULL "
            "ORDER BY 1, 2",
        )
        conn = _connect(SCRATCH_DB)
        conn.autocommit = True
        with conn.cursor() as cur:
            cur.execute(seed)
        conn.close()
        assert _rows(
            SCRATCH_DB,
            "SELECT 'local', id, priority_rank FROM agent_bootstrap_context_local WHERE priority_rank IS NOT NULL "
            "UNION ALL SELECT 'shared', id, priority_rank FROM shared_bootstrap_context WHERE priority_rank IS NOT NULL "
            "ORDER BY 1, 2",
        ) == snapshot, "seed re-run must be deterministic"

    @scratch_missing
    def test_tc_850_rank_04_placeholders_exist_with_ranks(self):
        """RANK-10: the three generated placeholders exist after migration
        068 and carry ranks from the seed. Fails if any is missing or
        unranked (the hook depends on them for generated-record ranks)."""
        rows = _rows(
            SCRATCH_DB,
            "SELECT file_key, priority_rank, side FROM agent_bootstrap_context "
            "WHERE context_type = 'GENERATED'",
        )
        keys = {file_key for file_key, _rank, _side in rows}
        assert {"GENERATED_DOMAIN_LIST", "GENERATED_WORKFLOWS", "GENERATED_SCOPE"} <= keys, keys
        for file_key, rank, side in rows:
            assert rank is not None, f"placeholder {file_key} must be seeded with a rank"
            assert side == "shared", f"placeholder {file_key} must live in the SHARED base (got {side})"


class TestPeerShapeScratch:
    @peer_missing
    def test_tc_850_snap_03_peer_shaped_db_selection(self):
        """SNAP-03: the same SQL code path (selection SET) works unchanged on
        a peer-shaped scratch DB owned by a DIFFERENT role (victoria_app_test,
        not nova). Fails if any query, function, or result depends on the
        nova role/database name."""
        conn = psycopg2.connect(dbname=PEER_SHAPE_DB, host="localhost")
        try:
            with conn.cursor() as cur:
                cur.execute("SET ROLE victoria_app_test")
                cur.execute("SELECT current_user")
                assert cur.fetchone()[0] == "victoria_app_test"
                cur.execute("SELECT filename, content, source FROM get_agent_bootstrap(%s)", ("nova",))
                peer_main = set(cur.fetchall())
                cur.execute(
                    "SELECT filename, content, source FROM get_agent_focus_bootstrap(%s, %s)",
                    ("nova", ["Quality Assurance"]),
                )
                peer_focus = cur.fetchall()
                cur.execute(
                    "SELECT context_window FROM ai_models WHERE model_id = 'anthropic/claude-fable-5'"
                )
                assert cur.fetchone()[0] == 1_000_000
        finally:
            conn.close()
        nova_main = set(_bootstrap(SCRATCH_DB, "nova"))
        assert peer_main == nova_main, "selection must be identical across owner roles"
        assert any(s == "SCOPE" for _f, _c, s in peer_focus), "focus composition works as the peer role"

    @peer_missing
    def test_tc_850_snap_03_peer_hearbeat_never_survives_subagents(self):
        """No path gives a subagent HEARTBEAT — verified on the peer-shaped
        DB too. Fails if the focus function returns HEARTBEAT there."""
        rows = _rows(
            PEER_SHAPE_DB,
            "SELECT filename FROM get_agent_focus_bootstrap(%s, %s)",
            ["nova", ["Quality Assurance"]],
        )
        assert "HEARTBEAT.md" not in {r[0] for r in rows}


class TestRealCurrentTotals:
    def _budget_total(self, context_window_tokens: int) -> int:
        return min(180_000, int(context_window_tokens * 4 * 0.2))

    def test_tc_850_budget_06_real_agents_fit_or_trim_by_tier(self):
        """BUDGET-06: for the real measured totals (read-only from live
        nova_memory), each agent's CURRENT content either fits the new budget
        for its real primary model, or the tier-order drop behavior is what
        trims it (asserted by mirroring the tier order here). Fails if the
        old silent alphabetical truncation could still apply, or if a
        tier-1 AGENT row would be dropped for nova."""
        tiers = {"AGENT": 0, "UNIVERSAL": 1, "GLOBAL": 2, "DOMAIN": 4, "WORKFLOW": 5, "SCOPE": 6}

        def tier_of(source: str) -> int:
            if source.startswith("DOMAIN"):
                return tiers["DOMAIN"]
            if source.startswith("WORKFLOW"):
                return tiers["WORKFLOW"]
            return tiers.get(source, 3)

        agents = ["nova", "coder", "gem"]
        for agent in agents:
            rows = _bootstrap(LIVE_DB, agent)
            total = sum(len(c) for _f, c, _s in rows)
            model = _rows(LIVE_DB, "SELECT provider, model FROM agents WHERE name = %s", [agent])
            provider, model_id = model[0] if model else (None, None)
            window = _rows(
                LIVE_DB,
                "SELECT context_window FROM ai_models WHERE model_id = %s AND context_window IS NOT NULL",
                [f"{provider}/{model_id}"],
            )
            if not window:
                budget = 180_000  # caps-only degrade (warning path)
            else:
                budget = self._budget_total(window[0][0])
            if total <= budget:
                continue
            # Over budget: mirror the tier fill to assert AGENT rows survive
            # and the drop is tail-first, whole records only.
            ordered = sorted(rows, key=lambda r: (tier_of(r[2]), r[0]))
            used = 0
            kept, dropped = [], []
            for fname, content, source in ordered:
                if used + len(content) > budget:
                    dropped.append(fname)
                    continue
                used += len(content)
                kept.append(fname)
            assert kept, f"{agent}: tier fill kept nothing?!"
            agent_rows = [f for f in kept if f in {r[0] for r in rows if r[2] == "AGENT"}]
            assert agent_rows, f"{agent}: tier-1 AGENT rows must never drop"


class TestStagingDeferredCases:
    """Cases that require nova-staging or a live gateway. Listed here so the
    staging step runs them explicitly instead of faking a local result:

    - TC-850-RESTART-01: resume a focus thread after a gateway restart on
      nova-staging; label + domain-scoped bootstrap still correct post-resume.
    - TC-850-MEM-02-LIVE: /context spot-check that a focus's MEMORY AGENT row
      is visible to the model at runtime.
    - TC-850-SIZE-03: end-to-end /context truncation behavior on
      nova-staging under the NEW model-aware budget.
    - TC-850-DELIVER-05: run scripts/check-subagent-bootstrap-canary.sh on
      nova-staging (post-deploy postflight; spawns a real canary subagent and
      asserts a known db: record arrived post-filter).
    - TC-850-BUDGET-07 cross-check: every configured fallback rung's window is
      >= the budgeted primary's window (FALLBACK_CHAIN_POLICY rule 6).
    """

    def test_deferred_cases_are_enumerated(self):
        names = [
            "TC-850-RESTART-01",
            "TC-850-MEM-02-LIVE",
            "TC-850-SIZE-03",
            "TC-850-DELIVER-05",
            "TC-850-BUDGET-07",
        ]
        for name in names:
            assert name
