-- Migration 095: nova_flush_notes — pre-compaction flush notes (C10, tools arm)
--
-- Issue #430 (SE #1509 C10): the pre-compaction memory flush persists the
-- session's pre-compaction context through the plugin's own
-- memory_flush_save tool (the host's MemoryFlushToolsPlan contract,
-- registry-contribution-types.ts:208-218).  Storage decision: a NEW table,
-- not memory_embeddings —
--   * memory_embeddings carries no session lineage and no unique
--     constraint usable for flush-id dedupe (a retrofitted UNIQUE risks
--     colliding with existing rows: not additive in spirit, 2026-08-17
--     ruling); a new table makes the flush lineage first-class.
--   * Additive only (no DROPs), idempotent, re-runnable; declared in
--     database/schema.sql (the 090-094 convention).
--
-- Audience: a flush write is owner-scoped to the agent and session that
-- compacted — agent isolation comes from the per-agent database
-- (<agent>_memory, C3), session lineage from session_key below, and the
-- read side serves flush notes through the memory corpus (owner-private
-- and operator scopes only, the C4/C5 corpus rule).
-- Dedupe: flush_id UNIQUE — a retried flush (same derived flushId,
-- memory-flush-session.ts deriveMemoryFlushId) inserts nothing
-- (TC-430-061).

CREATE TABLE IF NOT EXISTS nova_flush_notes (
    id BIGSERIAL PRIMARY KEY,
    -- Owner scope: the agent whose database this is (defence in depth on
    -- top of the per-agent DB isolation).
    agent_id TEXT NOT NULL,
    -- The session that compacted (lineage; the audience root).
    session_key TEXT NOT NULL,
    -- The host-derived flush id (agent-tools.memory-flush.types.ts:3):
    -- deterministic per (sourceSessionId, lifecycleRevision,
    -- compactionCount) — the retry dedupe key.
    flush_id TEXT NOT NULL,
    content TEXT NOT NULL,
    -- The snowflake-arctic-embed2 vector (1024 dims) when embedding
    -- succeeded; NULL = keyword-only coverage until re-embedded.
    embedding vector(1024),
    embedding_model text,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_nova_flush_notes_flush_id UNIQUE (flush_id)
);

CREATE INDEX IF NOT EXISTS idx_nova_flush_notes_agent
    ON nova_flush_notes (agent_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_nova_flush_notes_vector
    ON nova_flush_notes USING ivfflat (embedding vector_cosine_ops);

COMMENT ON TABLE nova_flush_notes IS 'Pre-compaction flush notes (issue #430, migration 095, SE #1509 C10). Written only by the memory_flush_save tool during a tools-arm flush run; deduped on the host-derived flush_id so retried flushes insert nothing; searchable through memory_search (memory corpus: owner-private/operator scopes).';