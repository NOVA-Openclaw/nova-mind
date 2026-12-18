-- Migration 094: nova_sweep_extraction_queue — dedicated queue for
-- sweep-found missed messages awaiting extraction.
--
-- Issue #430 (SE #1509 C8 fix loop, HIGH): the sweep previously
-- enqueued into extraction_failures with failure_reason=
-- 'sweep-enqueued', which violates the
-- extraction_failures_failure_reason_check CHECK constraint
-- (database/schema.sql:1419 — allows only nonzero_exit|timeout|
-- spawn_error|unreplayable|json_parse_failure).
--
-- Option (a) per the ruling: a dedicated additive queue table.  The
-- sweep's lifecycle (found-miss → extract → resolved) is separate from
-- memory-extract's live-failure lifecycle, so a dedicated queue keeps
-- the semantics clean without touching the existing constraint.
--
-- Additive only (no DROPs); idempotent; auto-applied by the installer
-- (agent-install.sh:1027); declared in database/schema.sql (090-093
-- convention).

CREATE TABLE IF NOT EXISTS nova_sweep_extraction_queue (
    id BIGSERIAL PRIMARY KEY,
    channel_transcript_id BIGINT NOT NULL,
    session_key TEXT NOT NULL,
    content TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'resolved', 'failed', 'unreplayable')),
    retry_count INTEGER NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
    last_attempt_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_nova_sweep_queue_pending
    ON nova_sweep_extraction_queue (status, created_at);

COMMENT ON TABLE nova_sweep_extraction_queue IS 'Dedicated queue for sweep-found missed inbound messages awaiting extraction (issue #430, migration 094). The pass-1 sweep enqueues here, NOT into extraction_failures (whose CHECK constraint forbids new reasons). The dead-letter replay drains this queue with the same extraction-replay semantics.';
