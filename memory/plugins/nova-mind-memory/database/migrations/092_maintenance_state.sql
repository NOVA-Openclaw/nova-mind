-- Migration 092: nova_maintenance_state — durable scheduler state
-- Issue #430 (SE #1509 C8b, review item 2): the gateway restarts daily,
-- so in-memory maintenance state loses /dreaming's last-cycle time and
-- pass history every day.  This table persists the minimal state per
-- agent: last cycle start/end, each pass marker + result, and the
-- enabled flag.
--
-- One row per agent (singleton keyed by agent_id): the scheduler upserts
-- it at the end of every cycle and /dreaming reads it.  Additive only,
-- idempotent, re-runnable; auto-applied by the installer's plugin
-- migration path (agent-install.sh:1027) and declared in
-- database/schema.sql (the 087/090/091 convention).

CREATE TABLE IF NOT EXISTS nova_maintenance_state (
    agent_id TEXT PRIMARY KEY,
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    last_cycle_at BIGINT,
    last_cycle_result JSONB,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE nova_maintenance_state IS 'Durable maintenance-scheduler state for the nova-mind-memory plugin (issue #430, migration 092): last cycle time, per-pass markers/results (JSONB), and the enabled flag — one row per agent so /dreaming status survives gateway restarts.';
