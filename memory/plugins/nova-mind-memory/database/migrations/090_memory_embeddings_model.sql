-- Migration 090: embedding_model provenance column on memory_embeddings
-- Issue #430 (SE #1509 C5): AC1 requires a single embedding model —
-- snowflake-arctic-embed2 — with no mixed-model fallback. To honour
-- "never blend models" at query time, the search engine must be able to
-- exclude any row embedded with a different model (TC-430-035).
--
-- Additive only (no DROPs, no type changes), idempotent and re-runnable.
--
-- BACKFILL POLICY (C5b ruling): backfill ONLY rows whose vector dimension
-- matches the model's fixed 1024-dim output, verified per row via
-- vector_dims() — never a blind label. The fleet HAS had mixed-model
-- history, so an unverified backfill would launder foreign-model vectors
-- into the trusted set, which is exactly what TC-430-035 guards against.
-- Rows with any other dimensionality stay NULL (unattributed): the search
-- engine skips them and health counts them as an integrity issue.
--
-- Production distribution at deploy time (read-only count, 2026-12-04):
--   vector_dims(embedding) | count
--   1024                   | 119795   (all embedded rows; none NULL, none other)
-- So the verified backfill labels every current row on the NOVA fleet,
-- but the dimension gate remains for peer databases and future drift.
--
-- LOCK DISCIPLINE (2026-10-11 lock-contention lesson): the backfill runs
-- in bounded batches inside a DO loop that COMMITs after every batch, so
-- no long-held lock ever blocks live ingestion. Each batch takes its rows
-- with FOR UPDATE SKIP LOCKED — concurrent writers are never waited on —
-- and the UPDATE re-checks embedding_model IS NULL so re-runs and racing
-- ingestion cannot double-stamp.
--
-- The archive table (memory_embeddings_archive) is historical/backup-only
-- and never read by the search path; it is deliberately left untouched.
--
-- DEPLOY PATH (SE #1509 C5c verification, 2026-12-04):
--   * This file lives in the PLUGIN's database/migrations/ directory, which
--     agent-install.sh applies automatically (agent-install.sh:1015-1027:
--     `psql -U "$DB_USER" -d "$DB_NAME" -v ON_ERROR_STOP=1 -f <file>` —
--     autocommit, NO -1/--single-transaction, so the DO-block's per-batch
--     COMMIT is legal on this path).  Plugin stages run AFTER the pgschema
--     schema apply, so the column (also declared declaratively in
--     database/schema.sql per the 087 precedent) exists before this runs;
--     the ALTER is then a no-op and only the verified backfill executes.
--   * Manual apply for pre-installer-stage deploys (peers):
--       psql -U <agent_user> -d <agent>_memory \
--         -v ON_ERROR_STOP=1 \
--         -f memory/plugins/nova-mind-memory/database/migrations/090_memory_embeddings_model.sql
--     Autocommit is REQUIRED: wrapping in a single transaction (-1) makes
--     the DO-block's COMMIT fail with 'invalid transaction termination'.
--   * Idempotent and re-runnable in any order relative to the pgschema
--     apply: every statement guards itself (IF NOT EXISTS / IS NULL /
--     SKIP LOCKED re-check).

ALTER TABLE memory_embeddings
    ADD COLUMN IF NOT EXISTS embedding_model text;

DO $$
DECLARE
    -- 5000 rows per batch: bounded lock window per commit; sized well
    -- under statement_timeout ceilings used by the plugin's connections.
    batch_size constant integer := 5000;
    updated integer;
BEGIN
    LOOP
        WITH batch AS (
            SELECT me.id
            FROM memory_embeddings me
            WHERE me.embedding_model IS NULL
              AND me.embedding IS NOT NULL
              AND vector_dims(me.embedding) = 1024
            ORDER BY me.id
            LIMIT batch_size
            FOR UPDATE SKIP LOCKED
        )
        UPDATE memory_embeddings me
        SET embedding_model = 'snowflake-arctic-embed2'
        FROM batch
        WHERE me.id = batch.id
          AND me.embedding_model IS NULL;
        GET DIAGNOSTICS updated = ROW_COUNT;
        -- Release this batch's locks before scanning the next.
        COMMIT;
        EXIT WHEN updated = 0;
    END LOOP;
END $$;

-- Partial index mirroring the search engine's eligibility filter: rows the
-- engine would consider (embedded, attributed to some model). Keeps the
-- ivfflat cosine scan from touching unattributed rows.
CREATE INDEX IF NOT EXISTS idx_memory_embeddings_model
    ON memory_embeddings (embedding_model)
    WHERE embedding IS NOT NULL;

COMMENT ON COLUMN memory_embeddings.embedding_model IS
    'Embedding model that produced this vector (AC1: single model, no fallback). NULL = unattributed or foreign-dimension; the nova-mind-memory search skips such rows rather than blending models (issue #430, TC-430-035). Backfill verified each row via vector_dims() = 1024.';
