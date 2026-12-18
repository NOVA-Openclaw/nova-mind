-- Migration 098: widen extraction_failures_failure_reason_check with
-- 'outbound_send_failed' (nova-mind#860 D7, SE #1509 fix loop, TC-430-068).
--
-- The memory-extract outbound path (message_sent with success: false) dead-
-- letters the failed send into extraction_failures with
-- failure_reason='outbound_send_failed' (#748): observability without a
-- channel_transcripts assistant row (the answered-gate must not see a
-- delivery that never happened).  The CHECK predates that reason and
-- rejected it on real PostgreSQL (0 rows inserted).
--
-- NOTE (D7b): rows with failure_reason='outbound_send_failed' are inserted
-- with status='unreplayable' by the plugin — a failed OUTBOUND text must
-- NEVER be replayed into the INBOUND Python memory extractor (#748 item 3).
-- The status CHECK already allows 'unreplayable'; no status change here.
--
-- Additive + idempotent: guarded by to_regclass (fresh DBs where the table
-- does not exist yet no-op — the base schema creates the widened CHECK),
-- DROP CONSTRAINT IF EXISTS + re-ADD with the full widened set so re-runs
-- converge.  Runs on the agent memory DB via agent-install.sh's autocommit
-- psql -f runner (NO -1 flag needed — plain DDL, but the runner's convention
-- is autocommit, which is always safe here).
DO $$
BEGIN
    IF to_regclass('public.extraction_failures') IS NOT NULL THEN
        ALTER TABLE extraction_failures
            DROP CONSTRAINT IF EXISTS extraction_failures_failure_reason_check;
        ALTER TABLE extraction_failures
            ADD CONSTRAINT extraction_failures_failure_reason_check
            CHECK (failure_reason IS NULL OR (failure_reason::text IN (
                'nonzero_exit'::character varying,
                'timeout'::character varying,
                'spawn_error'::character varying,
                'unreplayable'::character varying,
                'json_parse_failure'::character varying,
                'outbound_send_failed'::character varying
            )));
    END IF;
END $$;
