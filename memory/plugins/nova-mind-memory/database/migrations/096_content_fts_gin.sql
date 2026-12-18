-- Migration 096: GIN full-text indexes for the memory-corpus keyword half
-- Issue #430 (SE #1509 C14, TC-430-119 fix component).
--
-- The C13b production-scale latency gates measured the keyword half of the
-- hybrid search as a ~479ms unindexed scan over 119,845 memory_embeddings
-- rows (to_tsvector computed per row per query; no GIN existed on the
-- expression).  The expression index below is served by the keyword limb's
-- WHERE clause verbatim (buildHybridSql) — the planner requires the index
-- expression to match the query expression exactly.
--
-- Additive only (no DROPs), idempotent (IF NOT EXISTS), and built
-- CONCURRENTLY so a live deployment never blocks writes.  CONCURRENTLY
-- cannot run inside a transaction block — the installer's psql -f path
-- runs statements in autocommit, which satisfies it.
--
-- KNOWN psql/PG caveat, documented: if a CONCURRENTLY build is interrupted
-- it can leave an INVALID index behind, and IF NOT EXISTS then skips
-- rebuilding it.  Recovery: DROP INDEX ... and re-run this migration (a
-- live deployment can detect this via pg_index.indisvalid = false).

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_memory_embeddings_content_fts
    ON memory_embeddings USING gin (to_tsvector('english', content));

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_nova_flush_notes_content_fts
    ON nova_flush_notes USING gin (to_tsvector('english', content));
