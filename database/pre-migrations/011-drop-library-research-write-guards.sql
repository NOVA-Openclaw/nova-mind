-- pre-migration 011: drop the library/research write-guard triggers and
-- functions (nova-mind#810, SE #1673).
--
-- WHY THIS EXISTS: the trigger-based domain lockdown on library_* /
-- research_* tables predates the focus migration. With dedicated
-- focus-* agents running as the host peer (nova-mind#718/#876), the
-- Library/Research domains are served by SAME-BRAIN focus threads of the
-- host peer — the "only athena/scout may write" trigger model no longer
-- matches the operational topology, and every focus-library turn's writes
-- to the host peer's database would 42501-denial-loop against its own
-- host. Domain ownership moves to the advisory-by-convention model the
-- DATABASE_ACCESS document already describes for non-triggered tables.
-- The SEPARATE security guards are NOT touched by this migration:
-- protect_bootstrap_context_writes_v2 (peer SOUL protection),
-- protect_peer_agent_model_changes and protect_turn_context_writes stay
-- 100% enforced (TC-810-005/006 prove it).
--
-- WHY a pre-migration: database/pre-migrations/ auto-runs before every
-- pgschema apply (agent-install.sh), and pgschema is additive-only
-- (nova-mind#498) — schema.sql alone can never DROP existing triggers on
-- upgrading databases. This file is the sanctioned removal path.
--
-- SAFETY / IDEMPOTENCY:
--   * every DROP TRIGGER is guarded by to_regclass(<table>) IS NOT NULL —
--     a minimal/partial database missing some of the 14 tables upgrades
--     cleanly without 42P01 (TC-ADV-007);
--   * DROP TRIGGER IF EXISTS / DROP FUNCTION IF EXISTS make both runs
--     idempotent no-ops (TC-810-002: second run exits 0 with zero
--     errors);
--   * triggers are dropped BEFORE the functions (PostgreSQL refuses to
--     drop a function that triggers still depend on);
--   * table-level REVOKE/GRANT privilege lines are deliberately NOT
--     touched (ADJ-1 scope note): they encode the production privilege
--     state; removing the trigger guards does not re-grant anything.
--
-- Run as: the agent database owner (nova / nova-staging), BEFORE pgschema.

DO $drop_guards$
DECLARE
    v_row record;
BEGIN
    FOR v_row IN
        SELECT * FROM (VALUES
            -- 6 library_* triggers
            ('protect_library_authors',             'library_authors'),
            ('protect_library_tags',                'library_tags'),
            ('protect_library_work_authors',        'library_work_authors'),
            ('protect_library_work_relationships',  'library_work_relationships'),
            ('protect_library_work_tags',           'library_work_tags'),
            ('protect_library_works',               'library_works'),
            -- 8 research_* triggers
            ('protect_research_citations',          'research_citations'),
            ('protect_research_conclusions',        'research_conclusions'),
            ('protect_research_findings',           'research_findings'),
            ('protect_research_projects',           'research_projects'),
            ('protect_research_provenance',         'research_provenance'),
            ('protect_research_taggings',           'research_taggings'),
            ('protect_research_tags',               'research_tags'),
            ('protect_research_tasks',              'research_tasks')
        ) AS guards(trigger_name, table_name)
    LOOP
        -- to_regclass guard: a partial database missing the table skips
        -- the trigger drop instead of failing with 42P01 (TC-ADV-007).
        IF to_regclass(format('public.%I', v_row.table_name)) IS NOT NULL THEN
            EXECUTE format('DROP TRIGGER IF EXISTS %I ON public.%I',
                           v_row.trigger_name, v_row.table_name);
        END IF;
    END LOOP;
END
$drop_guards$;

-- The two guard functions (IF EXISTS: absent on fresh installs).
DROP FUNCTION IF EXISTS protect_library_writes();
DROP FUNCTION IF EXISTS protect_research_writes();
