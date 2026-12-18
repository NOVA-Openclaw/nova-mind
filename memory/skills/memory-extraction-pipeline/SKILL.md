---
name: memory-extraction-pipeline
description: Automated pipeline that processes chat messages to extract memories, facts, and vocabulary
---

# Memory Extraction Pipeline

> **Updated (nova-mind#485 documentation audit):** This file described the pre-#174
> shell pipeline (`process-input.sh` → `extract-memories.sh` → `store-memories.sh`,
> orchestrated by `memory-catchup.sh` on every `message.received` event). That pipeline
> was consolidated into a single Python script, `memory/scripts/extract_memories.py`,
> as part of the #174 grammar-parser removal. None of `extract-memories.sh`,
> `store-memories.sh`, or `process-input.sh` exist in `memory/scripts/` anymore, and
> `memory-catchup.sh` is a separate cron-driven session-transcript ingestion path, not
> the real-time extraction trigger. This revision documents the current pipeline. See
> `memory/docs/memory-extraction-pipeline.md` for the full guide (setup, troubleshooting,
> failure-handling/dead-letter path added in #485).

## Trigger

Runs via the `memory-extract` OpenClaw Plugin SDK plugin (`memory/plugins/memory-extract/`, installed to `~/.openclaw/extensions/memory-extract`), which subscribes to `message_received` (inbound extraction + transcript capture) and `message_sent` (`#748` outbound assistant transcript capture) —
**not** via `memory-catchup.sh` and not via cron. `memory-catchup.sh` is a separate,
cron-driven path that ingests session JSONL transcripts into `channel_sessions`/
`channel_transcripts`; it does not perform real-time per-message extraction (its
attempt to also invoke a legacy `process-input.sh` for message-level re-extraction is a
known-broken code path — see `memory/docs/memory-extraction-pipeline.md`'s top-of-file
note).

## Tools

- `memory/plugins/memory-extract` — plugin entry point; upserts `channel_sessions` + `channel_transcripts` (incrementing `message_count` post-dedupe only on new rows, `#860` D10), spawns `extract_memories.py` on inbound `message_received` messages only, captures outbound `message_sent` replies as `role='assistant'` transcript rows (`#748`), and writes to `extraction_failures` on inbound failure (`status='pending'`) or failed outbound delivery (`failure_reason='outbound_send_failed'`, `status='unreplayable'`, migration `098`)
- `memory/scripts/extract_memories.py` — single Python script that calls the configured OpenRouter LLM (`memory-extraction-config.json`, default `deepseek/deepseek-v4-flash`) to parse an inbound message into structured JSON (facts, entities, events, vocabulary) in one pass
- `memory/scripts/dedup_helper.py` — deduplication / reinforcement logic
- `memory/scripts/extraction-replay.sh` — replays dead-lettered failures from
  `extraction_failures` (#485)
- `psql` — database operations

## Context Window

Real-time extraction context resolution happens per-message via the hook's own context
passing — there is no separate cache file for this path. (`memory-catchup.sh`
separately maintains its own rolling cache at `~/.openclaw/memory-message-cache.json`
for its transcript-ingestion path; that cache is unrelated to real-time extraction.)

## Bilateral Transcript Capture vs Inbound-Only Extraction (`#748`)

- **Inbound user messages (`message_received`):** Stored in `channel_transcripts` (`role='user'`) **and** piped to `extract_memories.py` to extract testimony (`facts`, `entities`, `events`, `vocabulary`).
- **Outbound assistant replies (`message_sent`, `#748`):** Stored in `channel_transcripts` (`role='assistant'`) so conversation threads hold both sides (preventing `proactive-gate-check.py` from flagging answered threads as unanswered), **without** ever feeding outbound assistant text to `extract_memories.py` ("the agent's own statements are not testimony"). Failed outbound deliveries (`success: false`) record `failure_reason='outbound_send_failed'` with `status='unreplayable'` in `extraction_failures`.

## Reinforcement (Vote-Based Confidence)

Instead of deduplication, matching data reinforces existing knowledge:

**Schema (`entity_facts`):**
- `extraction_count INTEGER` — incremented on each re-extraction/reinforcement
- `last_confirmed_at TIMESTAMPTZ` — tracks recency of confirmation
- `durability VARCHAR(20)` — `permanent`, `long_term`, `short_term`, `ephemeral`
- `category TEXT` — free-form (e.g., `identity`, `preference`, `observation`)
- `visibility VARCHAR(20)` — `public`, `trusted`, `private`

Source attribution lives in `entity_fact_sources` (one row per fact-source pair), not a
single column on `entity_facts`.

`dedup_helper.py` performs fuzzy matching on entity+key+value to find an existing fact
and reinforce it (increment `extraction_count`, update `last_confirmed_at`) rather than
inserting a duplicate.

## Procedure (Current)

1. `memory-extract` plugin fires on `message_received` (inbound) or `message_sent` (outbound `#748`).
2. Plugin upserts `channel_sessions` + `channel_transcripts`, incrementing `channel_sessions.message_count` post-dedupe only when a new transcript row is inserted (`#860` D10). For outbound `message_sent`, processing finishes here (or logs `outbound_send_failed`/`unreplayable` if `success: false`).
3. For inbound messages, plugin spawns `extract_memories.py` via stdin (never as a shell argument), passing sender/session metadata (`SENDER_NAME`, `SENDER_ID`, `IS_GROUP`, `SOURCE_SESSION_ID`, `SOURCE_TIMESTAMP`, `SOURCE_CHANNEL_TRANSCRIPT_ID`, `SOURCE_CHANNEL_SESSION_ID`).
4. `extract_memories.py` calls the OpenRouter LLM once to extract facts, entities, events, and vocabulary, and writes directly to PostgreSQL (via `dedup_helper.py` for reinforcement logic).
5. **On success:** plugin increments inbound counters. **On failure (`nonzero_exit`, `timeout`, `spawn_error`, or `json_parse_failure`):** plugin writes a `status='pending'` row to `extraction_failures` (#485, #497), replayable via `extraction-replay.sh` or `nova-mind-memory` Maintenance Pass 1.
6. If new vocabulary is added, the STT service picks it up (see the vocabulary docs for
   the current reload mechanism — verify against `extract_memories.py`'s current output
   contract before relying on this)

## Extracted Categories

Per `extract_memories.py`'s current extraction template (see the script for the
authoritative/up-to-date list):
- **facts** — entity-scoped key/value facts, each carrying `subject`, `key`, `value`,
  `category`, `durability`, `confidence`, `visibility` (covers what used to be split
  across separate facts/opinions/preferences categories, disambiguated via `category`)
- **entities** — people, AIs, organizations, places
- **events** — things that happened (with dates)
- **vocabulary** — new words for STT correction

## Privacy

- Source attribution via `entity_fact_sources`, not a single `source_person` column
- `visibility` field (`public`/`trusted`/`private`) on `entity_facts`
- **Visibility enforcement:** `nova-mind-memory` (`#430` F1 ruling) enforces fail-closed visibility for conversation audiences (`visibility = 'public'` `entity_facts` only by default; opt-in `conversation.admitTrustedFacts`), and `turn-context`/`proactive-recall.py` (`#168`) filters group-channel `entity_fact` embeddings to `visibility = 'public'`. Direct `entity-resolver`/`session-init`/SQL reads remain unfiltered — see `memory/ARCHITECTURE.md`.
