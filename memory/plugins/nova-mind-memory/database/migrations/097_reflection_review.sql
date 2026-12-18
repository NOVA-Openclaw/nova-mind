-- Migration 097: reflection-review columns on nova_reflections
-- Issue #430 (SE #1509, F3, I)ruid ruling 2026-12-05): pass 3's keyword
-- co-occurrence detector can false-positive, so a REASONING MODEL reviews
-- each detected candidate before it is accepted as a reflection.
--
-- Additive only (no DROPs), idempotent (IF NOT EXISTS), applied via the
-- installer's psql path.  No table is created here — nova_reflections is
-- migration 093's; this adds the review lifecycle columns to it.
--
-- review_status lifecycle:
--   'pending'   — candidate detected, review not yet conclusive (LLM
--                 error/timeout/malformed output); retried next cycle,
--                 NEVER auto-accepted; after REVIEW_MAX_ATTEMPTS the
--                 row flips to 'rejected' (rationale: retry budget
--                 exhausted).
--   'confirmed' — the reasoning model confirmed the pattern; the
--                 reflection text IS the model's one-sentence pattern
--                 statement.  Pre-F3 rows default 'confirmed' (the
--                 ruling is forward-looking; history is not re-reviewed).
--   'rejected'  — the model rejected the candidate (or the retry budget
--                 expired); persisted WITH the rationale so the
--                 keyword-detector false-positive rate can be measured.
-- Pass 4 (promotion) reads ONLY confirmed reflections; pending and
-- rejected never promote.

ALTER TABLE nova_reflections ADD COLUMN IF NOT EXISTS review_status varchar(20) NOT NULL DEFAULT 'confirmed';
ALTER TABLE nova_reflections ADD COLUMN IF NOT EXISTS review_model text;
ALTER TABLE nova_reflections ADD COLUMN IF NOT EXISTS review_pattern text;
ALTER TABLE nova_reflections ADD COLUMN IF NOT EXISTS review_rationale text;
ALTER TABLE nova_reflections ADD COLUMN IF NOT EXISTS review_attempts integer NOT NULL DEFAULT 0;

-- Review-status vocabulary check (additive constraint; existing rows all
-- satisfy it via the DEFAULT above).
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'nova_reflections_review_status_check'
    ) THEN
        ALTER TABLE nova_reflections ADD CONSTRAINT nova_reflections_review_status_check
            CHECK (review_status IN ('pending', 'confirmed', 'rejected'));
    END IF;
END $$;
