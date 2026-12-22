-- Migration 071: shared_memory grants for the domain-recommendation FDW
-- (nova-mind#858 Part 1, SE #1673) — the SHARED-SIDE companion of
-- migration 070 (run THAT on each peer DB).
--
-- RUN AGAINST shared_memory (as its managing role — Newhart), NOT the
-- peer databases. The base tables (domain_categories,
-- domain_category_members, category_model_recommendations) live here and
-- must grant SELECT to the roles the peers' FDW USER MAPPINGS authenticate
-- as, or every peer's shared_domain_* foreign table returns zero rows
-- (FDW reads run as the mapped role, by design).
--
-- Scratch/test databases (name contains test|scratch|rehearsal) are
-- allowed so the FDW rehearsal fixtures (TC-858-006) can mirror
-- production — the same allowance migration 069 carries.
--
-- The base tables themselves are created by the shared_memory schema
-- owner out-of-band (they predate this migration); this file ONLY grants.
-- Idempotent: GRANT is a no-op when the privilege already holds, and each
-- role is guarded by to_regrole so an absent role skips instead of
-- failing.

-- 0. ROUTE GUARD (matches migration 069's shared-side guard).
DO $route_guard$
BEGIN
    IF current_database() <> 'shared_memory'
       AND current_database() !~ '(test|scratch|rehearsal)' THEN
        RAISE EXCEPTION
            'migration 071 (shared domain-recommendation grants, SHARED side) must run on shared_memory, not % — peer DBs get migration 070 instead',
            current_database();
    END IF;
END
$route_guard$;

-- 1. SELECT grants for every peer FDW role that exists on this cluster
--    (to_regrole-guarded: absent roles skip; GRANT itself is idempotent).
--    The peer list mirrors the deployed ecosystem roles; a new peer needs
--    its role added here (or granted directly by the DBA).
DO $grants$
DECLARE
    v_role text;
BEGIN
    FOREACH v_role IN ARRAY ARRAY[
        'nova', 'newhart', 'graybeard', 'victoria', 'nova-staging',
        -- bootstrap_reader: the production FDW user-mapping role
        -- (database/BOOTSTRAP-FDW-REPLICATION.md:22,89) — the same
        -- mapping the shared_bootstrap_context stack reads through.
        'bootstrap_reader'
    ]
    LOOP
        IF to_regrole(v_role) IS NOT NULL THEN
            EXECUTE format('GRANT SELECT ON public.domain_categories TO %I', v_role);
            EXECUTE format('GRANT SELECT ON public.domain_category_members TO %I', v_role);
            EXECUTE format('GRANT SELECT ON public.category_model_recommendations TO %I', v_role);
        END IF;
    END LOOP;
END
$grants$;
