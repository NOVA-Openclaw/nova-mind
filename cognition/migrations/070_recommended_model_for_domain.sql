-- Migration 070: peer-DB recommended_model_for_domain() wrapper
-- (nova-mind#858 Part 1, SE #1673).
--
-- RUN AGAINST EACH PEER memory DB (<peer>_memory), NOT shared_memory.
-- The shared BASE tables (domain_categories, domain_category_members,
-- category_model_recommendations) live in shared_memory and are reached
-- through the postgres_fdw foreign tables this migration creates — the
-- same out-of-band pattern as shared_bootstrap_context (migration 068's
-- peer side) and shared_ai_models. database/schema.sql declares ONLY the
-- wrapper function (never the foreign tables), so:
--   * fresh installs get the function from the schema apply;
--   * this migration additionally wires the FDW foreign tables and
--     (re)creates the function for pre-existing peers whose next schema
--     apply may be far away.
--
-- PREREQUISITES (DBA out-of-band, superuser-only — never from here):
--   * postgres_fdw extension available on the peer DB;
--   * the shared_memory_server FDW server (the existing bootstrap-context
--     stack's server) with a USER MAPPING for the peer's DB role;
--   * migration 071's SELECT grants on the shared base tables.
--
-- IDEMPOTENT: CREATE FOREIGN TABLE IF NOT EXISTS + CREATE OR REPLACE
-- FUNCTION — re-running exits 0 cleanly (TC-858-005b).
--
-- SCOPE DISTINCTION (Step 6 QA F-5): this MIGRATION and database/
-- schema.sql's wrapper play different roles —
--   * schema.sql's recommended_model_for_domain() is STANDALONE-SAFE by
--     itself: a LANGUAGE plpgsql body with to_regclass guards compiles
--     and runs on ANY database (fresh installs, severed-FDW staging,
--     standalone single-agent installs) with zero 42P01 risk, degrading
--     to zero rows while the FDW tables are absent.
--   * THIS migration, in contrast, REQUIRES the peer FDW stack for its
--     foreign-table statements: CREATE FOREIGN TABLE ... SERVER
--     shared_memory_server fails unless postgres_fdw + the server + a
--     user mapping already exist (the DBA out-of-band prerequisites
--     above). Apply it ONLY on peers with the FDW stack wired; peers
--     WITHOUT it should rely on the schema.sql wrapper (zero rows
--     until the stack is wired) and apply 070 after the DBA does.
-- The function half of this migration is the same standalone-safe body —
-- it exists so pre-existing peers get the wrapper ahead of their next
-- full schema apply.

-- 0. ROUTE GUARD (matches migration 068's peer-side guard): this
--    migration must never run on shared_memory — the base tables and
--    their grants are 071's business there.
DO $route_guard$
BEGIN
    IF current_database() = 'shared_memory' THEN
        RAISE EXCEPTION
            'migration 070 (recommended_model_for_domain, PEER side) must never run on shared_memory — apply migration 071 there instead';
    END IF;
END
$route_guard$;

-- 1. The FDW foreign tables (out-of-band objects, deliberately NOT in
--    schema.sql — the same rule .pgschemaignore-peer documents for the
--    bootstrap-context stack). IF NOT EXISTS keeps re-runs clean.
CREATE FOREIGN TABLE IF NOT EXISTS shared_domain_categories (
    id integer,
    name text,
    description text
) SERVER shared_memory_server
OPTIONS (schema_name 'public', table_name 'domain_categories');

CREATE FOREIGN TABLE IF NOT EXISTS shared_domain_category_members (
    domain_topic text,
    category_id integer,
    lane_overrides jsonb
) SERVER shared_memory_server
OPTIONS (schema_name 'public', table_name 'domain_category_members');

CREATE FOREIGN TABLE IF NOT EXISTS shared_category_model_recommendations (
    id integer,
    category_id integer,
    domain_topic text,
    tier text,
    model_id text,
    thinking text,
    fallback_models text[],
    evidence_source text,
    evidence_ref text,
    rationale text,
    approved_by text,
    approved_at timestamptz,
    updated_at timestamptz
) SERVER shared_memory_server
OPTIONS (schema_name 'public', table_name 'category_model_recommendations');

-- 2. The wrapper function — BYTE-IDENTICAL to database/schema.sql's copy
--    (the schema file is the source of truth; this re-creation serves
--    pre-existing peers ahead of their next schema apply). Any change to
--    one copy MUST land in the other in the same commit.
CREATE OR REPLACE FUNCTION recommended_model_for_domain(p_domain text, p_tier text DEFAULT 'primary'::text)
 RETURNS TABLE(category text, scope text, model_id text, thinking text, fallback_models text[], evidence_source text, evidence_ref text, approved_at timestamp with time zone)
 LANGUAGE plpgsql
 STABLE
AS $function$
BEGIN
    -- Standalone/zero-table safety (TC-858-004/007): any absent FDW
    -- table degrades the call to zero rows, never an exception.
    IF to_regclass('public.shared_domain_categories') IS NULL
       OR to_regclass('public.shared_domain_category_members') IS NULL
       OR to_regclass('public.shared_category_model_recommendations') IS NULL
    THEN
        RETURN;
    END IF;
    RETURN QUERY EXECUTE $query$
        SELECT c.name::text AS category,
               CASE WHEN r.domain_topic IS NULL THEN 'category'::text ELSE 'domain'::text END AS scope,
               r.model_id::text AS model_id,
               r.thinking::text AS thinking,
               r.fallback_models::text[] AS fallback_models,
               r.evidence_source::text AS evidence_source,
               r.evidence_ref::text AS evidence_ref,
               r.approved_at::timestamp with time zone AS approved_at
        FROM shared_domain_category_members m
        JOIN shared_domain_categories c ON c.id = m.category_id
        JOIN shared_category_model_recommendations r ON r.category_id = m.category_id
        WHERE lower(m.domain_topic) = lower($1)
          AND r.tier = $2
          AND (r.domain_topic IS NULL OR r.domain_topic = m.domain_topic)
        ORDER BY (r.domain_topic IS NULL), r.approved_at DESC
        LIMIT 1
    $query$
    USING p_domain, p_tier;
END;
$function$;

COMMENT ON FUNCTION recommended_model_for_domain(text, text) IS 'Per-domain model recommendation lookup, federated from shared_memory via the shared_domain_* FDW tables (nova-mind#858). Contract parity with shared_memory.recommended_model_for_domain: domain-specific override rows beat category defaults (ORDER BY domain_topic IS NULL), approved_at DESC breaks ties, LIMIT 1. Degrades to zero rows when the FDW tables are absent (standalone installs); inputs are bound via EXECUTE USING (injection-immune).';
