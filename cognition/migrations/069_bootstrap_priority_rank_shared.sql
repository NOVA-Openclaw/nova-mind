-- Migration 069: bootstrap priority_rank — SHARED SIDE (shared_memory).
-- nova-mind#850 drop-order rework, SE #1572, topology-corrected 2026-12-05
-- (I)ruid msg 1578665492359422013).
--
-- RUN AGAINST shared_memory (as its managing role — Newhart), NOT the peer
-- databases. This is the BASE table the peers' shared_bootstrap_context
-- foreign tables map to (schema_name=public, table_name=agent_bootstrap_context).
--
-- ADDITIVE ONLY. One unique load/drop rank per record, per the RANK contract
-- (test-design-v3.md §7): peers' local AGENT/SYSTEM rows carry their own
-- ranks in their own databases (migration 068); the UNIQUE/GLOBAL/DOMAIN
-- rows federated from here carry these ranks into every peer's assembled
-- set. Cross-table (federated-vs-peer) collisions cannot be index-enforced
-- across the federation boundary — bootstrap_assert_no_rank_conflicts()
-- (peer side, 068) is the validation point, and the hook orders ties
-- deterministically (rank, then shared-before-local, then id) with a loud
-- warning. The seed convention (bands with 90-gaps, steps of 10) keeps the
-- local AGENT band disjoint from the shared bands in practice.
--
-- Placeholders for the hook-generated records (GENERATED_DOMAIN_LIST /
-- GENERATED_WORKFLOWS anchor / GENERATED_SCOPE) live HERE, in shared_memory,
-- because they are shared: every peer's assembled set includes them at the
-- same ranks. The hook generates their CONTENT per bootstrap; these rows are
-- only the rank anchors (empty content, never delivered as-is).
--
-- SEED: sql/seed-priority-ranks.sql (NOT auto-applied) proposes initial
-- ranks for these rows; Newhart performs the real ranking pass after deploy
-- and also splits large records (>6000 chars) into smaller ranked ones
-- (candidates listed in SE #1572 run notes).

-- 0. ROUTE GUARD: this migration is for shared_memory ONLY. Applying it to
--    a peer DB would create a second, divergent shared base. Scratch/test
--    databases (name contains test|scratch|rehearsal) are allowed so
--    fixtures and the FDW rehearsal can mirror production.
DO $route_guard$
BEGIN
    IF current_database() <> 'shared_memory'
       AND current_database() !~ '(test|scratch|rehearsal)' THEN
        RAISE EXCEPTION
            'migration 069 (bootstrap priority rank, SHARED side) must run on shared_memory, not % — peer DBs get migration 068 instead',
            current_database();
    END IF;
END
$route_guard$;

-- 1. The column (idempotent).
ALTER TABLE agent_bootstrap_context
    ADD COLUMN IF NOT EXISTS priority_rank integer;

COMMENT ON COLUMN agent_bootstrap_context.priority_rank IS 'Unique load/drop rank (ascending; drops from the END/highest when over budget). NULL = not yet ranked: loads after all ranked rows, ordered by id, with a warning. Federates to every peer via their shared_bootstrap_context foreign table. See nova-mind#850 drop-order rework.';

-- 2. Widen the context_type CHECK so the shared GENERATED placeholders are
--    legal (compatible alteration: every existing value stays valid).
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'agent_bootstrap_context_context_type_check'
          AND conrelid = 'agent_bootstrap_context'::regclass
    ) THEN
        ALTER TABLE agent_bootstrap_context
            DROP CONSTRAINT agent_bootstrap_context_context_type_check;
    END IF;
    ALTER TABLE agent_bootstrap_context
        ADD CONSTRAINT agent_bootstrap_context_context_type_check
        CHECK (context_type IN ('UNIVERSAL'::text, 'GLOBAL'::text, 'DOMAIN'::text,
                                'AGENT'::text, 'SYSTEM'::text, 'GENERATED'::text));
END
$$;

-- 3. Unique rank per record in THIS base table (partial: NULLs exempt —
--    multiple unranked rows are allowed by design).
CREATE UNIQUE INDEX IF NOT EXISTS agent_bootstrap_context_priority_rank_uidx
    ON agent_bootstrap_context (priority_rank)
    WHERE priority_rank IS NOT NULL;

-- 4. Placeholder rank anchors for the hook-generated items. Explicit ids
--    (900010..900012, far above live ids) so this also applies cleanly to
--    scratch/materialized copies of the base table; idempotent.
INSERT INTO agent_bootstrap_context
    (id, context_type, file_key, content, description, updated_by)
SELECT
    900010,
    'GENERATED',
    'GENERATED_DOMAIN_LIST',
    '',
    'Rank placeholder for the hook-generated live domain list (content generated per bootstrap in each peer; the row here is only the rank anchor).',
    current_user
WHERE NOT EXISTS (
    SELECT 1 FROM agent_bootstrap_context
    WHERE file_key = 'GENERATED_DOMAIN_LIST' AND context_type = 'GENERATED'
);

INSERT INTO agent_bootstrap_context
    (id, context_type, file_key, content, description, updated_by)
SELECT
    900011,
    'GENERATED',
    'GENERATED_WORKFLOWS',
    '',
    'Rank anchor for the generated WORKFLOW summaries (N per call; the hook assigns anchor + index so every delivered record keeps a unique rank).',
    current_user
WHERE NOT EXISTS (
    SELECT 1 FROM agent_bootstrap_context
    WHERE file_key = 'GENERATED_WORKFLOWS' AND context_type = 'GENERATED'
);

INSERT INTO agent_bootstrap_context
    (id, context_type, file_key, content, description, updated_by)
SELECT
    900012,
    'GENERATED',
    'GENERATED_SCOPE',
    '',
    'Rank placeholder for the focus scope clause (content generated per bootstrap by get_agent_focus_bootstrap in each peer; the row here is only the rank anchor).',
    current_user
WHERE NOT EXISTS (
    SELECT 1 FROM agent_bootstrap_context
    WHERE file_key = 'GENERATED_SCOPE' AND context_type = 'GENERATED'
);