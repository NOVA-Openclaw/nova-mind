-- SEED: initial priority_rank proposal (nova-mind#850 drop-order rework, SE #1572).
--
-- FOR NOVA'S REVIEW — do NOT auto-apply. Newhart performs the REAL ranking
-- pass after deploy (and splits large records). This proposal can be run by
-- hand on a peer DB (e.g. nova_memory) — the shared halves write through the
-- shared_bootstrap_context foreign table into shared_memory (needs the
-- managing role's grants) — or directly on shared_memory with
-- 'shared_bootstrap_context' read as 'agent_bootstrap_context'. The
-- scratch fixture builder applies a table-name-mapped copy.
-- Tiers are only the SEED order (they are not load-bearing anymore): the
-- hook sorts purely by priority_rank, drops from the END (highest rank).
-- Bands per tier with a 90-gap between bands; steps of 10 inside a band, so
-- bootstrap_set_rank() can insert/move records inside the gaps without
-- colliding with the next band. One unique rank per record (the partial
-- unique index enforces it per backing table).
--
-- Band layout (computed at run time, counts vary):
--   1. AGENT rows            (agent_name, file_key order)   — local base
--   2. UNIVERSAL rows        (file_key order)               — shared base
--   3. GLOBAL rows           (file_key order)               — shared base
--   4. GENERATED_DOMAIN_LIST placeholder                    — shared base
--   5. DOMAIN rows           (file_key order)               — shared base
--   6. GENERATED_WORKFLOWS anchor placeholder               — shared base
--   7. GENERATED_SCOPE placeholder                          — shared base
--
-- TOPOLOGY (corrected 2026-12-05): each peer's agent_bootstrap_context is a
-- VIEW; UNIVERSAL/GLOBAL/DOMAIN (+ the shared GENERATED placeholders) come
-- from shared_bootstrap_context -> shared_memory.agent_bootstrap_context;
-- AGENT/SYSTEM rows come from the local agent_bootstrap_context_local base.
-- The shared bands federate into every peer's assembled set; peers rank
-- their own local rows (this script covers BOTH tables — run against
-- shared_memory with the shared halves, and against each peer DB with the
-- local half; both halves are idempotent). NOVA/Newhart maintain the shared
-- bands; each peer's role maintains its local AGENT rows.
--
-- Idempotent: re-running recomputes the same bands (it does not preserve
-- hand-moved ranks — this is a SEED, not a merge; review before re-running
-- on a ranked database).

DO $seed$
DECLARE
    band integer := 10;
    r record;
    i integer;
BEGIN
    -- 1. AGENT rows (local).
    i := 0;
    FOR r IN
        SELECT id FROM agent_bootstrap_context_local
        WHERE context_type = 'AGENT'
        ORDER BY agent_name NULLS FIRST, file_key
    LOOP
        UPDATE agent_bootstrap_context_local SET priority_rank = band + 10 * i WHERE id = r.id;
        i := i + 1;
    END LOOP;
    band := band + 10 * i + 90;

    -- 2. UNIVERSAL rows (shared/federated).
    i := 0;
    FOR r IN
        SELECT id FROM shared_bootstrap_context
        WHERE context_type = 'UNIVERSAL'
        ORDER BY file_key
    LOOP
        UPDATE shared_bootstrap_context SET priority_rank = band + 10 * i WHERE id = r.id;
        i := i + 1;
    END LOOP;
    band := band + 10 * i + 90;

    -- 3. GLOBAL rows (shared/federated).
    i := 0;
    FOR r IN
        SELECT id FROM shared_bootstrap_context
        WHERE context_type = 'GLOBAL'
        ORDER BY file_key
    LOOP
        UPDATE shared_bootstrap_context SET priority_rank = band + 10 * i WHERE id = r.id;
        i := i + 1;
    END LOOP;
    band := band + 10 * i + 90;

    -- 4. Generated domain list placeholder (shared base).
    UPDATE shared_bootstrap_context
    SET priority_rank = band
    WHERE file_key = 'GENERATED_DOMAIN_LIST' AND context_type = 'GENERATED';
    band := band + 100;

    -- 5. DOMAIN rows (shared/federated).
    i := 0;
    FOR r IN
        SELECT id FROM shared_bootstrap_context
        WHERE context_type = 'DOMAIN'
        ORDER BY file_key
    LOOP
        UPDATE shared_bootstrap_context SET priority_rank = band + 10 * i WHERE id = r.id;
        i := i + 1;
    END LOOP;
    band := band + 10 * i + 90;

    -- 6. Generated workflow summaries anchor (shared base).
    UPDATE shared_bootstrap_context
    SET priority_rank = band
    WHERE file_key = 'GENERATED_WORKFLOWS' AND context_type = 'GENERATED';
    band := band + 100;

    -- 7. Generated scope clause placeholder (shared base).
    UPDATE shared_bootstrap_context
    SET priority_rank = band
    WHERE file_key = 'GENERATED_SCOPE' AND context_type = 'GENERATED';
END
$seed$;

-- Report the seeded layout (informational; both halves).
SELECT 'local' AS backing, context_type, agent_name, file_key, priority_rank
FROM agent_bootstrap_context_local WHERE priority_rank IS NOT NULL
UNION ALL
SELECT 'shared', context_type, agent_name, file_key, priority_rank
FROM shared_bootstrap_context WHERE priority_rank IS NOT NULL
ORDER BY priority_rank;