-- pre-migration 010: ensure bootstrap priority_rank on standalone
-- (non-FDW) agent databases (nova-mind#860 D13b, SE #1509 fix loop).
--
-- WHY THIS EXISTS (the staging blocker): schema.sql (Focus v3,
-- nova-mind#850) now declares priority_rank on BOTH bootstrap base tables
-- (agent_bootstrap_context_local AND, via the 069-shaped shared layout,
-- shared_bootstrap_context) plus a partial UNIQUE INDEX on the column.
-- On a PRE-EXISTING standalone staging database — where
-- shared_bootstrap_context is a LOCAL regular table (the severed-FDW
-- staging shape) and migrations 067/068 have not run — pgschema's plan
-- pairs the declared UNIQUE INDEX agent_bootstrap_context_local_priority_rank_uidx
-- with a column that does not exist yet, and the schema apply blocks until
-- the column is added out-of-band.  Running this pre-migration BEFORE the
-- schema apply adds the column idempotently, so the plan resolves cleanly
-- without requiring the Focus v3 deploy migrations by hand.
--
-- SAFETY (the relkind rule):
--   * guarded by to_regclass — no-ops on fresh installs where the tables
--     do not exist yet (the base schema creates them with the column);
--   * guarded by pg_class.relkind — ONLY ever ALTERs a REGULAR table ('r');
--     a foreign table ('f') or view is owned by the FDW deploy path
--     (migration 069 refreshes the shared foreign-table definition), and
--     ALTER FOREIGN TABLE must never run from here;
--   * idempotent — information_schema.columns guard, re-runnable.
--   * no unique index is created here: the base schema apply owns the
--     declared indexes; this only unblocks the column dependency.
--
-- Run as: the agent database owner (nova / nova-staging), BEFORE pgschema.
DO $$
DECLARE
    target text;
BEGIN
    IF current_database() = 'shared_memory' THEN
        -- Route parity with migration 068: the shared base's column is
        -- owned by migration 069 on shared_memory.
        RAISE EXCEPTION
            'pre-migration 010 must not run on shared_memory — apply migration 069 there instead';
    END IF;

    FOR target IN
        SELECT unnest(ARRAY['shared_bootstrap_context', 'agent_bootstrap_context_local'])
    LOOP
        IF to_regclass(format('public.%I', target)) IS NULL THEN
            CONTINUE;  -- fresh install: the base schema creates the table WITH the column
        END IF;
        IF (SELECT relkind FROM pg_class WHERE oid = format('public.%I', target)::regclass) <> 'r' THEN
            CONTINUE;  -- foreign table / view: the FDW deploy path owns it — never ALTER FOREIGN TABLE
        END IF;
        IF NOT EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_schema = 'public'
              AND table_name = target
              AND column_name = 'priority_rank'
        ) THEN
            EXECUTE format('ALTER TABLE public.%I ADD COLUMN priority_rank integer', target);
        END IF;
    END LOOP;
END $$;
