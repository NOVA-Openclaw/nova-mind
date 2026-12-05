-- SEED: initial priority_rank proposal (nova-mind#850 drop-order rework, SE #1572).
--
-- FOR NOVA'S REVIEW — do NOT auto-apply to production. Run by hand (or by the
-- scratch fixture builder) on the target database:
--
--   psql -d <db> -f cognition/focus/bootstrap-context/sql/seed-priority-ranks.sql
--
-- Tiers are only the SEED order (they are not load-bearing anymore): the
-- hook sorts purely by priority_rank, drops from the END (highest rank).
-- Bands per tier with a 90-gap between bands; steps of 10 inside a band, so
-- bootstrap_set_rank() can insert/move records inside the gaps without
-- colliding with the next band. One unique rank per record (the partial
-- unique index enforces it per backing table).
--
-- Band layout (computed at run time, counts vary):
--   1. AGENT rows            (agent_name, file_key order)   — local table
--   2. UNIVERSAL rows        (file_key order)               — shared table
--   3. GLOBAL rows           (file_key order)               — shared table
--   4. GENERATED_DOMAIN_LIST placeholder                    — local table
--   5. DOMAIN rows           (file_key order)               — shared table
--   6. GENERATED_WORKFLOWS anchor placeholder               — local table
--   7. GENERATED_SCOPE placeholder                          — local table
--
-- FEDERATION: GLOBAL/UNIVERSAL/DOMAIN rows federated from nova_memory (via
-- shared_bootstrap_context -> shared_memory) carry these ranks into every
-- peer's assembled set. Peers rank their own local rows with the same band
-- layout starting at 10; the shared bands sit far above the local AGENT band
-- in this seed, so assembled sets stay collision-free. NOVA maintains the
-- shared bands (and her own AGENT rows); peers maintain theirs.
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

    -- 4. Generated domain list placeholder (local).
    UPDATE agent_bootstrap_context_local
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

    -- 6. Generated workflow summaries anchor (local).
    UPDATE agent_bootstrap_context_local
    SET priority_rank = band
    WHERE file_key = 'GENERATED_WORKFLOWS' AND context_type = 'GENERATED';
    band := band + 100;

    -- 7. Generated scope clause placeholder (local).
    UPDATE agent_bootstrap_context_local
    SET priority_rank = band
    WHERE file_key = 'GENERATED_SCOPE' AND context_type = 'GENERATED';
END
$seed$;

-- Report the seeded layout (informational).
SELECT 'local' AS table, agent_name, file_key, priority_rank
FROM agent_bootstrap_context_local WHERE priority_rank IS NOT NULL
UNION ALL
SELECT 'shared', agent_name, file_key, priority_rank
FROM shared_bootstrap_context WHERE priority_rank IS NOT NULL
ORDER BY priority_rank;