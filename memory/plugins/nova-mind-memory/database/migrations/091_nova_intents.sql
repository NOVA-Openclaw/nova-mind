-- Migration 091: nova_intents — the nova-mind-memory intent store
-- Issue #430 (SE #1509 C7): the intent tool re-provided by this plugin
-- (Judge ruling D: memory-core registered it unconditionally, so the
-- cutover would silently lose it) persists intents in the per-agent
-- <agent>_memory database.
--
-- Column semantics mirror memory-core's standing_intents row
-- (src/state/openclaw-agent-schema.sql:768-785 — read-only reference):
--   * id: memory-core's source intent id for imported rows (the
--     idempotency key per TC-430-046), or nmm-<uuid> for native rows —
--     the prefixes cannot collide.
--   * origin: 'memory-core' (imported, READ-ONLY source store) | 'native'.
--   * trigger_keywords: JSON array (memory-core stores a delimited
--     string; JSON is unambiguous for our keyword matching).
--   * channel_scope / sender_scope: memory-core's encoded scope arrays
--     (["v1","channel"|"conversation",account,provider,identity] and
--     ["v1",senderId,account,provider] — standing-intents-model.ts:74-105),
--     so imported rows keep their exact scoping semantics.
--   * Defaults match memory-core's constants (standing-intents-model.ts:1-3):
--     cooldown 86400s (24h), max_fires 3.
--   * trigger_embedding is deliberately omitted in v1: memory-core's
--     firing path matches keywords; embeddings were never required.
--
-- Additive only (no DROPs), idempotent, re-runnable.  Applied
-- automatically by agent-install.sh's plugin-migration path (autocommit
-- psql -f — agent-install.sh:1027) and declared in database/schema.sql
-- (the 087/090 precedent).

CREATE TABLE IF NOT EXISTS nova_intents (
    id TEXT PRIMARY KEY,
    origin TEXT NOT NULL DEFAULT 'native',
    description TEXT NOT NULL,
    trigger_keywords TEXT NOT NULL,
    scope TEXT NOT NULL DEFAULT 'channel',
    channel_scope TEXT,
    sender_scope TEXT,
    creator_sender TEXT,
    status TEXT NOT NULL CHECK (status IN ('pending', 'armed', 'fired', 'done', 'cancelled', 'expired')),
    expires_at BIGINT NOT NULL,
    max_fires INTEGER NOT NULL DEFAULT 3 CHECK (max_fires > 0),
    fire_count INTEGER NOT NULL DEFAULT 0 CHECK (fire_count >= 0),
    cooldown_seconds INTEGER NOT NULL DEFAULT 86400 CHECK (cooldown_seconds >= 0),
    last_fired_at BIGINT,
    created_at BIGINT NOT NULL,
    source_session_id TEXT,
    imported_at BIGINT
);

CREATE INDEX IF NOT EXISTS idx_nova_intents_lifecycle
    ON nova_intents (status, expires_at, last_fired_at);

CREATE INDEX IF NOT EXISTS idx_nova_intents_scope
    ON nova_intents (status, channel_scope, sender_scope);

COMMENT ON TABLE nova_intents IS 'Standing-intent store for the nova-mind-memory plugin (issue #430). Imported rows key on memory-core''s source intent id for idempotent every-boot import (TC-430-046); native rows use the nmm- prefix.';
