-- Migration 093: nova_reflections — theme-reflection artifacts (pass 3)
-- Issue #430 (SE #1509 C9a): pass 3 of the maintenance cycle records
-- recurring-topic reflections per agent, scoped by audience so a
-- reflection never blends cross-agent content.  Deterministic v1
-- (keyword co-occurrence clustering, no LLM); the design allows an
-- optional LLM-backed enhancement later behind a config flag.
--
-- Additive only (no DROPs), idempotent, re-runnable; auto-applied by
-- the installer's plugin-migration path (agent-install.sh:1027) and
-- declared in database/schema.sql (the 087/090/091/092 convention).

CREATE TABLE IF NOT EXISTS nova_reflections (
    id BIGSERIAL PRIMARY KEY,
    agent_id TEXT NOT NULL,
    -- Audience scope: 'agent-wide' (owner-private/operator) or the
    -- conversation session key — a reflection never blends cross-agent
    -- or cross-conversation content (TC-430-054).
    audience_scope TEXT NOT NULL DEFAULT 'agent-wide',
    -- The recurring theme's display label (deterministic: the highest-
    -- frequency keyword).
    theme TEXT NOT NULL,
    -- Keywords that co-occurred to form the theme.
    keywords JSONB NOT NULL DEFAULT '[]',
    -- The reflection text (deterministic v1: a summary sentence from
    -- the clustered facts; LLM-optional later).
    reflection TEXT NOT NULL,
    -- Supporting fact IDs for lineage/verification (TC-430-105).
    source_fact_ids JSONB NOT NULL DEFAULT '[]',
    -- Recurrence strength (how many distinct sources touched the theme).
    recurrence_count INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    -- Cycle idempotency: the maintenance cycle that created this
    -- reflection; a re-run of the same cycle is a no-op (TC-430-108).
    cycle_id TEXT,
    CONSTRAINT idx_nova_reflections_agent_theme UNIQUE (agent_id, audience_scope, theme, cycle_id)
);

CREATE INDEX IF NOT EXISTS idx_nova_reflections_agent
    ON nova_reflections (agent_id, created_at DESC);

COMMENT ON TABLE nova_reflections IS 'Theme-reflection artifacts from the nova-mind-memory maintenance pass 3 (issue #430, migration 093). Deterministic v1: keyword co-occurrence clustering over entity_facts, scoped by agent and audience. The cycle_id unique constraint makes double-runs verified no-ops (TC-430-108).';
