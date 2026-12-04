-- Migration 090: embedding_model provenance column on memory_embeddings
-- Issue #430 (SE #1509 C5): AC1 requires a single embedding model —
-- snowflake-arctic-embed2 — with no mixed-model fallback. To honour
-- "never blend models" at query time, the search engine must be able to
-- exclude any row embedded with a different model (TC-430-035).
--
-- Additive only (no DROPs, no type changes):
--   * memory_embeddings gains a nullable embedding_model text column.
--   * Existing rows are backfilled to 'snowflake-arctic-embed2': the fleet
--     has only ever embedded with this model (embedding-config.json is the
--     single source of truth and names nothing else), so unattributed rows
--     are legacy-snowflake by provenance, not unknown-origin.
--   * New writers must record the model; the nova-mind-memory plugin's
--     search treats NULL as unattributed and skips those rows
--     conservatively (never blended).
--
-- The archive table (memory_embeddings_archive) is historical/backup-only
-- and never read by the search path; it is deliberately left untouched.

ALTER TABLE memory_embeddings
    ADD COLUMN IF NOT EXISTS embedding_model text;

-- Backfill once: guarded so re-applying never re-stamps rows whose model was
-- later corrected (e.g. by an explicit re-embed with attribution).
UPDATE memory_embeddings
    SET embedding_model = 'snowflake-arctic-embed2'
    WHERE embedding_model IS NULL;

-- Partial index mirroring the search engine's eligibility filter: rows the
-- engine would consider (embedded, attributed to the configured model).
-- Keeps the ivfflat cosine scan from touching foreign-model rows.
CREATE INDEX IF NOT EXISTS idx_memory_embeddings_model
    ON memory_embeddings (embedding_model)
    WHERE embedding IS NOT NULL;

COMMENT ON COLUMN memory_embeddings.embedding_model IS
    'Embedding model that produced this vector (AC1: single model, no fallback). NULL = unattributed; the nova-mind-memory search skips such rows rather than blending models (issue #430, TC-430-035).';
