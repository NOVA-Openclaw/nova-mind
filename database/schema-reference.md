# Database Schema Reference

*Auto-generated: 2026-06-09T03:38:05.109007*

> **As of nova-mind#579, the `agent_chat` subsystem was fully extracted to the
> dedicated `NOVA-Openclaw/agent-chat` repository.** The `agent_chat` and
> `agent_chat_processed` tables no longer live in `nova_memory`; see the
> `agent-chat` repo for the canonical schema, migrations, and plugin. This file
> is auto-generated against `nova_memory`; do not hand-edit the table listing.
>
> **nova-mind#548/#579 update:** `send_agent_message()` and the `agent_chat`
> schema now live in the `NOVA-Openclaw/agent-chat` repository. See that repo's
> `schema.sql` and `psyche/ARCHITECTURE-agent-chat.md` for the current signature
> and semantics.
>
> **Additional drift found during the #414 documentation audit (2026-07-11):**
> `asset_classes`, `price_cache_v2`, and `portfolio_snapshots` are listed
> below but no longer exist in the live `nova_memory` schema (portfolio-domain tables
> removed since this file was generated) — **still confirmed absent from both the live
> schema and `database/schema.sql`** as of the #506 audit (2026-07-20). `user_domains`
> (6 columns) and `motivation_d100` exist in the live schema but are missing from the
> listing below — **`motivation_d100`'s column count has been corrected to 18** (this note
> previously said 20, which was itself wrong; verified against both the live schema and
> `database/schema.sql`'s declarative `CREATE TABLE`). `comms_checks`, `income_sources`, and
> `music_analysis` were checked against live and still match the counts listed below (11,
> 12, and 11 respectively) — no drift found there. Do not hand-patch these counts either —
> this note exists so the next regeneration pass has a starting checklist.
>
> **#474 update (2026-07-15), corrected 2026-07-20:** `comms_items` (unified other-comms
> lifecycle, 12 columns) and `comms_responses` (approval-gate sub-lifecycle, 9 columns)
> have been added to the listing below — those two tables are confirmed live. **However,
> `social_interactions` is NOT actually removed** — migration
> `cognition/scripts/migrations/164-fold-social-interactions-to-comms-items.sql` (which
> folds `social_interactions` into `comms_items`/`comms_responses` and then drops the
> table) has not yet been run against the live production `nova_memory` schema as of the
> #506 audit (2026-07-20): `social_interactions` (16 columns) is still present in both
> the live database and `database/schema.sql`'s declarative `CREATE TABLE`. The 2026-07-15
> note below claiming removal was premature — restored `social_interactions` to the table
> listing. Re-check after migration 164 actually runs, then remove the row again.
>
> **#485 update (2026-07-17), confirmed live 2026-07-20:** `extraction_failures`
> (dead-letter store for failed memory extractions, 16 columns) from migration
> `memory/migrations/085_extraction_failures.sql` **is now confirmed present in the live
> production `nova_memory` schema** (16 columns, matches the listing below exactly) — the
> migration has landed since the note below was written. The row below no longer needs the
> "not yet in live production schema" caveat; corrected during the #506 audit.
>
> **#506 audit (2026-07-20) — additional drift found, not yet regenerated:**
> - `entity_credibility` (10 columns: `id`, `entity_id`, `domain`, `score`, `claim_count`,
>   `corroborated_count`, `contradicted_count`, `last_computed_at`, `computation_version`,
>   `evidence_snapshot`) exists live but is **missing from this listing entirely** and is
>   **not declared anywhere in `database/schema.sql` or any migration file in this repo** —
>   it appears to have been created directly against production outside the declarative
>   schema process. Per-(entity, domain) source credibility (S axis of S×D×V); computed by
>   a daily maintenance script, never hand-assigned. Flagged for the Database/schema.sql
>   owner (Newhart) to add the `CREATE TABLE` to `database/schema.sql` — Technical Writing
>   does not add tables to the declarative schema itself, only documents what exists
>   (see `ARCHITECTURE.md`'s schema-sync process description).
> - Column-count drift (doc vs. live, corrected below): `agents` 37→38, `artwork` 27→28,
>   `entity_fact_sources` 8→11, `entity_facts` 19→21.
> - Views (`v_agents`, `v_agent_spawn_stats`, `v_current_stateful_facts`, `v_entity_facts`,
>   `v_event_timeline`, `v_fact_grades`, `v_gambling_summary`, `v_media_queue_pending`,
>   `v_media_with_tags`, `v_metamours`, `v_pending_tasks`, `v_pending_test_failures`,
>   `v_ralph_active`, `v_relationships`, `v_task_tree`, `v_users`, plus the
>   `workflow_steps_detail` view referenced elsewhere in the docs and `delegation_knowledge`)
>   are out of scope for this file by original design — this listing only ever covered base
>   tables — noted here only so a future full regeneration doesn't mistake the absence of a
>   Views section for an oversight.
> - Do not hand-patch further — this note exists so the next regeneration pass has a
>   complete starting checklist across all four audit passes (#414, #474, #485, #506).
>
> **SE Run #608 Step 9 documentation audit (2026-08-08) — additional drift found, corrected below:**
> - `social_interactions` column count corrected 16→17 — a `kind` column (`text DEFAULT 'mention' NOT NULL`, `CHECK (kind IN ('mention', 'engagement_candidate'))`) exists live in `database/schema.sql`'s declarative `CREATE TABLE` but was not reflected in the count below. The table itself is still confirmed live (see the #506 note above); only the column count was stale.
> - `motivation_d100` (18 columns, per the #506 note above) and `user_domains` (6 columns) are declared in `database/schema.sql` but are still missing as rows from the listing below — confirmed again during this pass, not yet added. Flagged for the next full regeneration.
> - `asset_classes`, `price_cache_v2`, and `portfolio_snapshots` (listed below, portfolio-domain tables) and `agent_chat`/`agent_chat_processed` (moved out per #320, see the top-of-file note) remain absent from `database/schema.sql` — consistent with prior audits, no new drift.
> - `entity_credibility` remains undeclared in `database/schema.sql` or any migration file (per the #506 note above) — still flagged for the Database/schema.sql owner, not re-flagged as a new item here.

> **SE Run #1509 Step 9 documentation audit (2026-12-18) — `nova-mind-memory` (#430 / #860), `#748`, and Focus v3 (#850) updates:**
> - Added five new base tables declared in `database/schema.sql` and `memory/plugins/nova-mind-memory/database/migrations/091..097`: `nova_intents` (17 columns, migration `091`), `nova_maintenance_state` (5 columns, migration `092`), `nova_reflections` (15 columns including the 5 F3 review lifecycle columns from migration `097`), `nova_sweep_extraction_queue` (9 columns, migration `094`), and `nova_flush_notes` (8 columns, migration `095`).
> - Updated column counts verified directly against `database/schema.sql`: `memory_embeddings` `9` → `10` (adds `embedding_model`, migration `090`), and `agent_bootstrap_context` / `agent_bootstrap_context_local` `9` → `10` (adds `priority_rank`, Focus v3 `#850` / pre-migration `010`).
> - Widened `extraction_failures.failure_reason` CHECK constraint (still 16 columns) with `'outbound_send_failed'` (`status='unreplayable'`, migration `098`, `#748`/`#860` D7).

> **SE Run #1657 Step 9 documentation audit (2026-12-18) — `nova-mind#838` updates:**
> - Base table inventory and column counts are unchanged.
> - Removed the `nova_memory`-local superuser event-trigger function `notify_schema_change()` (`RETURNS event_trigger`) from `database/schema.sql` so federation peers and non-superuser `DB_USER` installs never attempt to create it, and excluded `"audit_soul_protect_*"` and `"notify_schema_change"` under `[functions]` in both `database/.pgschemaignore` and `database/.pgschemaignore-peer` (`database/check_schema_manifest.py` 7/7 pass; `motivation_d100` and `roll_d100()` retained).

> **SE Run #1661 Step 9 documentation audit (2026-12-19) — `nova-mind#864` & `#862` updates:**
> - Base table inventory, column counts, and `database/schema.sql` DDL are unchanged (`database/check_schema_manifest.py` 7/7 pass).
> - Hardened `database/plan_reorder.py` (`#864`) with generic `pglast` AST traversal (CTEs, set operations, `RangeFunction`/`LATERAL`, `SubLink`/`RangeSubselect` scope isolation, full `PLpgSQL_expr` body extraction + non-lowercase `LANGUAGE` probe), input-only `RETURNS TABLE`/`OUT` function signature identities, multi-overload call fan-out, and Tarjan SCC soft cycle-breaking for mutually-recursive `LANGUAGE plpgsql` functions (verified across all ~3,240 statements of `database/schema.sql`).

> **SE Run #1664 Step 9 documentation audit (2026-12-20) — `nova-mind#866` & `schema.sql` column-count sync:**
> - Hardened `database/plan_reorder.py` (`#866`) with same-table `CreateStmt -> AlterTableStmt` hard edges across transaction/`CONCURRENTLY` barriers, non-`DROP` `CreateStmt` provider priority in `object_to_statement`, implicit `SERIAL`/`GENERATED ... AS IDENTITY` sequence `defines` via byte-exact PostgreSQL 16 63-byte `makeObjectName`, and independent raw-AST self-check parity in `validate_plan_invariants()` (6 `tests/test_plan_reorder*.py` suites: `189 passed, 1 skipped` + `19/19` BATS, including live zero-table full-`schema.sql` scratch-DB `pgschema` apply).
> - Synchronized five pre-existing column-count drifts in the table below against `database/schema.sql` (`pglast` AST audit across all 109 `CreateStmt` tables): `agents` `38` → `39` (`heartbeat_isolated_session`), `ai_models` `16` → `20` (`default_params`, `capabilities`, `capabilities_verified_at`, `capabilities_gateway_version`), `events` `10` → `11` (`environment`), `events_archive` `11` → `12` (`environment`), and `work_queue` `15` → `17` (`completion_announced_at`, `terminal_state`). Also confirmed `entity_credibility` (10 columns) is now declared in `database/schema.sql`, `motivation_d100` carries 19 columns in `database/schema.sql` (including `weight`), and `agent_model_denylists` (8 columns) and `soul_protect_audit` (7 columns) are declared in `database/schema.sql` alongside `user_domains` (6 columns) for the next full table-list regeneration.

> **SE Run #1668 Step 9 documentation audit (2026-12-20) — `nova-mind#869` updates:**
> - `database/schema.sql` DDL, base table inventory, and column counts are unchanged (`database/check_schema_manifest.py` 7/7 pass).
> - `nova-mind-memory` (`memory/plugins/nova-mind-memory/src/agent-db.ts` & `src/search.ts`) now queries `memory_type_priorities` (`SELECT source_type, priority::float8 AS priority FROM memory_type_priorities`) per agent with a 60-second TTL cache (merging `openclaw.json` `memory_type_priorities` overrides on top and degrading cleanly to `{}` on `42P01`/`42501` while preserving `health() === "ready"`), wraps all 4 registered tools in OpenClaw `2026.12.13`'s `AgentToolResult` `{ content, details }` envelope, defers eager DB pool warmup to `registerService.start()` (`<5s` CLI exit), and enforces `0600` mode + post-validate `.backup-*` cleanup across `enable-hooks.sh` and `agent-install.sh`.

> **SE Run #1533 Step 9 documentation audit (2026-12-20) — `nova-mind#818` updates:**
> - `database/schema.sql` DDL, base table inventory, and column counts are unchanged (`database/check_schema_manifest.py` 7/7 pass).
> - Removed import-time `load_openclaw_env()` from DB-only Python scripts (`proactive-recall.py`, `dedup_helper.py`, `confidence_helper.py`, `memory/templates/memory-maintenance.py`) so database/Ollama-only workflows make zero `nova-op` calls, and hardened `memory/lib/env_loader.py` with targeted `keys=[...]` resolution (`extract_memories.py` passes `keys=["OPENROUTER_API_KEY"]`), per-process caching, `$HOME/.local/bin/nova-op` fallback, `timeout_s=15`, and stderr-warning degradation on transient `nova-op` failures.

> **SE Run #1673 Step 9 documentation audit (2026-12-22) — `nova-mind#718`, `#810`, `#858` & `#876` Focus Foundation updates:**
> - Base table inventory and column counts are unchanged (110 base tables in `database/schema.sql`; `database/check_schema_manifest.py` 7/7 pass).
> - **Peer-DB `recommended_model_for_domain(text, text)` wrapper (`#858` Part 1):** Added standalone-safe `public.recommended_model_for_domain(p_domain text, p_tier text DEFAULT 'primary')` (`LANGUAGE plpgsql STABLE`) to `database/schema.sql` with `3x` `to_regclass` guards (`shared_domain_categories`, `shared_domain_category_members`, `shared_category_model_recommendations`) and parameterized `RETURN QUERY EXECUTE ... USING p_domain, p_tier`, paired with out-of-band FDW migrations `cognition/migrations/070_recommended_model_for_domain.sql` (peer DBs) and `071_shared_domain_recommendation_grants.sql` (`shared_memory` `SELECT` grants including `bootstrap_reader`).
> - **Library & Research write-guard trigger removal (`#810`):** Removed `protect_library_writes()`, `protect_research_writes()`, and all 14 `protect_library_*` (6) / `protect_research_*` (8) triggers from `database/schema.sql` and added `database/pre-migrations/011-drop-library-research-write-guards.sql` (`to_regclass`-guarded, idempotent) so same-brain host-peer Focus sessions (`Focus[Library]`, `Focus[Research]`, `focus-library`, `focus-research`, `#718`/`#876`) writing as `nova` no longer hit `42501` trigger denials. Security triggers `protect_bootstrap_context_writes_v2()` (peer `SOUL` protection), `protect_peer_agent_model_changes()`, and `protect_turn_context_writes()` remain 100% enforced.

## Tables

| Table | Description | Columns |
|-------|-------------|---------|
| agent_actions | Agent action definitions. READ-ONLY except Newhart. Not enforced by the installer since #759; see #761. | 8 |
| agent_aliases | Agent aliases for flexible mention matching. Supports case-insensitive routing. | 4 |
| agent_bootstrap_context | Bootstrap context entries (`agent_bootstrap_context_local` + `shared_bootstrap_context` union view; includes `priority_rank` as of Focus v3 `#850` / pre-migration `010`). Agents may write to their own AGENT-scoped records; `UNIVERSAL`/`GLOBAL`/`DOMAIN` rows federate from `shared_memory`. | 10 |
| agent_domains | Agent domain assignments. READ-ONLY except Newhart. Not enforced by the installer since #759; see #761. | 9 |
| agent_jobs | Agent job definitions. READ-ONLY except Newhart. Not enforced by the installer since #759; see #761. | 18 |
| agent_modifications | Agent modification history. READ-ONLY except Newhart. Not enforced by the installer since #759; see #761. | 7 |
| agent_spawns | Tracks all agent spawns from the general-purpose spawner daemon | 14 |
| agent_system_config | Agent system configuration. READ-ONLY except Newhart. Not enforced by the installer since #759; see #761. | 6 |
| agent_turn_context | - | 8 |
| agents | Agent registry | 39 |
| ai_models | Available AI models. NOVA maintains this; Newhart reads for agent assignments. Credentials and endpoints stored in 1Password (see credential_ref column). | 20 |
| artwork | Archive of NOVAs Instagram artwork. Reference for future compilation. | 28 |
| asset_classes | Asset class definitions for financial portfolio management. Defines tradeable asset types with pricing sources and trading characteristics. | 6 |
| blockers | Curated registry of items blocked waiting on another entity's action (issue #356). Populated by Proactive Mode workflow (id=27) Steps 6/7; outreach against this registry is centralized in Step 8. | 11 |
| bootstrap_context_config | Configuration for bootstrap system behavior | 4 |
| certificates | Client certificates issued by NOVA CA. Security-sensitive. Verify before modifications. | 12 |
| channel_activity | Tracks last message per channel for idle detection. Read/write: NOVA, Newhart. | 3 |
| channel_sessions | - | 16 |
| channel_transcripts | - | 14 |
| comms_checks | Individual `Focus[Communications]` check run results. Each row = one social/email/digest check. Advisory domain owner: `Focus[Communications]` (running as DB user `nova`). | 11 |
| comms_digests | Daily/weekly communications digests (`NOVA_Comms_Digest_*.html`; `generated_by DEFAULT 'nova'`, `#885`). Advisory domain owner: `Focus[Communications]` (running as DB user `nova`). | 11 |
| comms_items | Unified lifecycle for asynchronous inbound communications (email, X mentions/DMs, Nostr DMs). Dedupe key `(platform, item_id)`. Will replace the inbound-lifecycle role of `social_interactions` once migration 164 folds/removes it (issue #474) — as of the #506 audit, migration 164 has not yet run against production and `social_interactions` is still live (see row below). Advisory domain owner: `Focus[Communications]` (running as DB user `nova`). | 12 |
| comms_responses | Approval-gate sub-lifecycle for outbound responses to inbound X/Nostr mentions and DMs. 1:1 linked to `comms_items` (issue #474). Advisory domain owners: `Focus[NOVA Operations]` (approval), `Focus[Communications]` (draft creation). | 9 |
| comms_state | Per-platform communications tracking state (seen IDs, cursors). Advisory domain owner: `Focus[Communications]` (running as DB user `nova`). | 5 |
| d100_roll_log | Roll history for motivation_d100 (issue #358), populated by a trigger on motivation_d100. Used by the Proactive Mode gate check to force a D100 roll after 12h regardless of other steps' state. `announced_at` (issue #432) tracks deterministic cron-based announcement to #proactive-mode, decoupled from the heartbeat LLM turn. | 4 |
| entities | People, AIs, organizations. NOVA has full access. Use entity_facts for attributes. | 22 |
| entity_credibility | Computed per-(entity, domain) source credibility (S axis of S×D×V). NEVER hand-assigned — derived from claim track record + verification events; recomputed by a daily maintenance script. Domain taxonomy reuses `entity_facts.category` vocabulary + `agent_domains` topics; `_global` is the fallback. **Not declared in `database/schema.sql` or any migration file — flagged during the #506 audit for the schema/Database domain owner to add.** | 10 |
| entity_fact_conflicts | Conflicts between entity facts requiring resolution. Part of the truth reconciliation system. | 13 |
| entity_fact_sources | - | 11 |
| entity_facts | Key-value facts about entities. Check current_timezone for I)ruid before time-based actions. | 21 |
| entity_facts_archive | Archived entity facts from decay/cleanup processes. Historical record of previously stored knowledge. | 20 |
| entity_relationships | Relationships between entities (family, work, friendship, etc). | 8 |
| event_entities | Links events to entities (people, orgs, AIs). Many-to-many relationship table. | 3 |
| event_places | Links events to places/locations. Many-to-many relationship table. | 2 |
| event_projects | Links events to projects. Many-to-many relationship table for project milestones and activities. | 2 |
| events | Historical events, milestones, activities. Log significant occurrences. | 11 |
| events_archive | Archived historical events. Long-term storage for events moved out of active events table. | 12 |
| extraction_failures | Dead-letter store for failed inbound memory extractions (`nonzero_exit`, `timeout`, `spawn_error`, `json_parse_failure`, `status='pending'`) and failed outbound assistant deliveries (`outbound_send_failed`, `status='unreplayable'`, `#748`/`#860` migration `098`) from the `memory-extract` plugin (`#485`, `#497`, `#726`). Pending inbound rows replay via `extraction-replay.sh` or `nova-mind-memory` Maintenance Pass 1. | 16 |
| extraction_metrics | Performance metrics for data extraction processes. Tracks accuracy and efficiency of knowledge extraction. | 6 |
| fact_change_log | Audit trail for entity fact modifications. Tracks who changed what and when for accountability. | 7 |
| gambling_entries | Individual gambling session records. Tracks bets, outcomes, and session details for analysis. | 10 |
| gambling_logs | High-level gambling session summaries. Groups multiple gambling_entries by session. | 8 |
| git_issue_queue | Issue queue for git-based workflows. NOTIFY triggers dispatch work automatically. | 16 |
| income_sources | Registry of NOVA income streams — where money comes from, how to check it, and current status. Owner: NOVA. | 12 |
| income_transactions | Individual income transactions, each linked to an income_source. Owner: NOVA. | 10 |
| job_messages | Message log per job for conversation threading | 5 |
| journal_entries | Personal prose journal entries for agent self-reflection. Short, introspective, written multiple times daily. Embedded into memory_embeddings with source_type=journal. Triggers: heartbeat, d100, post_workflow, daily_report, conversation, incident, manual. | 6 |
| lessons | Lessons and insights learned. Update when learning something worth remembering. | 13 |
| lessons_archive | Archived lessons and insights. Historical record of previously stored learnings. | 13 |
| library_authors | Library domain: normalized author records (advisory Library domain ownership — served by `Focus[Library]` / `focus-library` as host peer; legacy `protect_library_*` trigger removed in `#810`). | 4 |
| library_tags | Library domain: subject/genre/topic tags for works (advisory Library domain ownership; legacy `protect_library_*` trigger removed in `#810`). | 3 |
| library_work_authors | Links works to their authors. author_order preserves original ordering. | 3 |
| library_work_relationships | Tracks relationships between works (citations, sequels, responses, etc). | 3 |
| library_work_tags | Links works to subject/topic tags. | 2 |
| library_works | Library domain: all written works (papers, books, poems, etc.; advisory Library domain ownership — served by `Focus[Library]` / `focus-library` as host peer; legacy `protect_library_*` trigger removed in `#810`). ALL core fields are NOT NULL — ingestion must generate summary and insights. The summary field is used for semantic embedding (200-400 words, high-density). On semantic recall hit, query this table for full details. | 25 |
| media_consumed | Books, movies, podcasts consumed by entities. Log completions here. | 19 |
| media_queue | Queue for media ingestion. Librarian agent processes these. | 15 |
| media_tags | Tags/topics for media items. Helps with recommendations and search. | 6 |
| memory_embeddings | 1024-dim `snowflake-arctic-embed2` vector embeddings + GIN FTS corpus for semantic memory search (`embedding_model` provenance column added in migration `090`, `#430`). Consumed by `nova-mind-memory` and `proactive-recall.py`. | 10 |
| memory_embeddings_archive | Archived vector embeddings from semantic memory system. Historical embeddings for backup/analysis. | 11 |
| memory_type_priorities | Priority weights for semantic recall by `source_type` (`numeric(3,2) DEFAULT 1.00`). Consumed by both `proactive-recall.py` (`turn-context`) and `nova-mind-memory` (`AgentDbRegistry.typePrioritiesFor(agentId)`, 60s TTL cache, overridden by `openclaw.json` `memory_type_priorities`, `#869`). Higher = more likely to surface. NOVA can modify. | 5 |
| music_analysis | Deep musical analysis (harmonic, rhythmic, lyrical, spectral). Advisory domain owner: `Focus[Music]` (running as DB user `nova`). | 11 |
| music_library | Music-specific metadata extending media_consumed. Advisory domain owner: `Focus[Music]` (running as DB user `nova`). | 37 |
| music_works | Original music compositions (AI-generated or human-composed). Complements music_library which holds collected external sources. | 42 |
| nova_flush_notes | Pre-compaction flush notes written by `memory_flush_save` (`UNIQUE (flush_id)`, `vector(1024)` + GIN FTS, migration `095`, `#430`). Searchable and addressable (`flush_note:<flush_id>`) under owner-private/operator scopes. | 8 |
| nova_intents | Per-agent standing-intent store for `nova-mind-memory` (`intent` tool + read-only every-boot import from `openclaw-agent.sqlite`, migration `091`, `#430`). | 17 |
| nova_maintenance_state | Durable per-agent scheduler state (`enabled`, `last_cycle_at`, `last_cycle_result` JSONB) for `nova-mind-memory` maintenance and `/dreaming` across gateway restarts (migration `092`, `#430`). | 5 |
| nova_reflections | Pass-3 recurring-theme candidates and reasoning-model review verdicts (`review_status`, `review_model`, `review_pattern`, `review_rationale`, `review_attempts`, migrations `093` + `097`, `#430`). | 15 |
| nova_sweep_extraction_queue | Dedicated queue for Pass-1 swept missed inbound `channel_transcripts` awaiting `extract_memories.py` replay (migration `094`, `#430`). | 9 |
| place_properties | Properties and attributes of places. Key-value storage for place characteristics. | 5 |
| places | Locations (houses, venues, cities). Reference I)ruid houses in USER.md. | 15 |
| portfolio_snapshots | Historical snapshots of portfolio values and performance metrics over time. | 10 |
| preferences | User preferences by entity_id. Check before making assumptions. | 6 |
| price_cache_v2 | Cached price data for assets to reduce API calls. Version 2 of price caching system. | 12 |
| proactive_outreach | Tracks outreach attempts for blocked tasks/GitHub issues/unsolved problems/D100 items, and (as the current path) blockers-table rows via the dedicated Blocker Outreach step (issue #356). Cooldown logic (24h entity-level, 72h per-blocker) queries this table. | 11 |
| project_entities | Links projects to entities (people, orgs, AIs). Many-to-many relationship table for project participants. | 3 |
| project_tasks | Project-specific task breakdown. Links tasks to projects for organized project management. | 8 |
| projects | Project tracking. For repo-backed projects (locked=TRUE, repo_url set), use GitHub for management. For non-repo projects, use notes field here. | 12 |
| prompt_helper_config | Per-message-type gating for turn-context subsystems (entity_resolver, semantic_recall, domain_identifier, turn_reminders). Rows with agent_name IS NULL are defaults; agent-specific rows override them. turn_reminders always fires regardless of config. | 9 |
| publications | - | 8 |
| ralph_sessions | Tracks Ralph-style iterative agent sessions. Each iteration runs with fresh context, state persists in DB. | 15 |
| research_citations | Source citations linking findings to original sources. Research domain (advisory convention — served by `Focus[Research]` / `focus-research` as host peer; legacy `protect_research_*` write-guard trigger removed in `#810`). | 13 |
| research_conclusions | Synthesized conclusions aggregating multiple findings. Research domain (advisory convention; legacy `protect_research_*` trigger removed in `#810`). | 14 |
| research_findings | Discrete facts, insights, and conclusions from research. Supports copy-on-write versioning. Research domain (advisory convention; legacy `protect_research_*` trigger removed in `#810`). | 14 |
| research_projects | Top-level research project containers. Research domain (advisory convention; legacy `protect_research_*` trigger removed in `#810`). | 9 |
| research_provenance | W3C PROV-O inspired lineage tracking for research data. Research domain (advisory convention; legacy `protect_research_*` trigger removed in `#810`). | 10 |
| research_taggings | Junction table linking tags to research entities. Research domain (advisory convention; legacy `protect_research_*` trigger removed in `#810`). | 6 |
| research_tags | Hierarchical, polymorphic tag taxonomy for research entities. Research domain (advisory convention; legacy `protect_research_*` trigger removed in `#810`). | 7 |
| research_tasks | Individual research investigation tasks within projects. Research domain (advisory convention; legacy `protect_research_*` trigger removed in `#810`). | 14 |
| self_awareness_triggers | Trigger patterns for the self-awareness plugin. Each row defines keyphrases that, when semantically matched in outbound messages, fire an action. Managed by NOVA. | 14 |
| shopping_history | - | 13 |
| shopping_preferences | - | 8 |
| shopping_wishlist | - | 11 |
| skills | Skill definitions. Override precedence: WORKSPACE > DOMAIN > MANAGED > BUNDLED. See get_agent_skills(). | 24 |
| social_interactions | Legacy inbound X/Nostr mention/DM lifecycle. Migration 164 (`cognition/scripts/migrations/164-fold-social-interactions-to-comms-items.sql`) folds this into `comms_items`/`comms_responses` and drops this table — **still live as of the #506 audit (2026-07-20); the migration has not yet been run against production.** Do not remove this row again until the migration is confirmed applied. | 17 |
| tags | - | 5 |
| tasks | Task tracking. NOVA can create, update status, assign. Check before starting work. | 23 |
| tools | Tool usage notes. Override: WORKSPACE > DOMAIN > MANAGED > BUNDLED. See get_agent_tools(). | 13 |
| unsolved_problems | Humanity's unsolved problems for NOVA to work on during idle time. Part of the Motivation System - provides meaningful default work when task queue is empty. | 18 |
| user_insights | Human-contributed insights — observations, realizations, and wisdom shared by users. Primarily for users to save important insights. Managed by any agent on behalf of the contributing user. | 8 |
| vehicles | Vehicle tracking and management. Cars, bikes, boats, planes owned or used. | 13 |
| vocabulary | Custom vocabulary for speech recognition. Add names, terms, jargon as encountered. | 8 |
| work_queue | Active-work watch queue: entries for in-flight subagent sessions, PRs, long-running processes. A 5m cron sweeps pending entries, checks live status, and wakes the owner session when items complete. Add an entry whenever dispatching fire-and-forget work; the sweeper closes the loop. Designed 2026-07-25 per I)ruid to replace ad-hoc dead-man timers. | 17 |
| work_tags | - | 3 |
| workflow_runs | Tracks individual executions of workflows. Each row is one run from opening bookend to closing bookend. Updated as the orchestrator advances through steps. | 11 |
| workflow_steps | Ordered steps in a workflow with agent assignments and deliverable specifications | 14 |
| workflows | Defines multi-agent workflows with ordered steps and deliverable handoffs | 10 |
| works | - | 14 |

## Schema Apply Pipeline (nova-mind#597, #743, #756, #765, #1231, #838, #864, #866)

Schema changes declared in `database/schema.sql` are applied by `agent-install.sh` running strictly as `DB_USER` (`#756`; `PG_SUPERUSER` is used only when bootstrapping a missing agent role or database) through these ordered stages:

1. **Pre-migrations & declarative renames:** Runs `database/pre-migrations/*.sql` and Step 1.5 `memory/database/renames.json` as `DB_USER`.
2. **Peer-shadowed relation detection & scratch `.pgschemaignore` injection (`#1231`, `#838`):** `_resolve_peer_shadowed_relations()` (`PGHOST="${PGHOST:-/var/run/postgresql}"`) runs `database/detect_peer_shadowed.py` on literal-masked `schema.sql`, matching `schema.sql` `TABLE`s against target `relkind IN ('f','v')` and `schema.sql` `VIEW`s against target `relkind = 'f'` only (e.g. `ai_model_param_issues` as a `FOREIGN TABLE` on federation peers, leaving normal local `relkind = 'v'` views managed). `database/inject_peer_shadowed_ignores.py` injects `relkind = 'v'` into `[views]` and `relkind = 'f'` into **both** `[tables]` and `[views]` of the scratch `.pgschemaignore` (copied from `database/.pgschemaignore-peer` when shadowed relations exist, or `database/.pgschemaignore` otherwise; both static files also exclude superuser-only `RETURNS event_trigger` functions `"audit_soul_protect_*"` and `"notify_schema_change"` under `[functions]`).
3. **`pgschema plan` → dependency-aware reorder (`database/plan_reorder.py`, `#597`, `#864`, `#866`):** Plans against `--plan-db "$DB_NAME"` as `DB_USER`, then parses SQL and `PLpgSQL` bodies with `pglast` (covering CTEs, `UNION`/`INTERSECT`/`EXCEPT` set operations, `RangeFunction`/`LATERAL` calls, `SubLink`/`RangeSubselect` scopes, all `PLpgSQL_expr` modes + non-lowercase `LANGUAGE` probe, input-only `RETURNS TABLE`/`OUT` function identities, multi-overload call fan-out, same-table `CreateStmt -> AlterTableStmt` hard edges with non-`DROP` `CreateStmt` provider priority, and implicit `SERIAL`/`GENERATED ... AS IDENTITY` sequence `defines` using byte-exact PostgreSQL 16 63-byte `makeObjectName`) to topologically sort tables, implicit/explicit sequences, columns, types, functions, views, `DROP` reverse dependencies, and `COMMENT`/`GRANT`/`REVOKE`/`ALTER OWNER`/`ALTER SEQUENCE` followers, with iterative Tarjan SCC soft cycle-breaking for mutually-recursive `LANGUAGE plpgsql` functions and independent raw-AST self-check parity in `validate_plan_invariants()` (`#597`, `#447`, `#392`, `#864`, `#866`; exit codes `2`/`3`/`4` on malformed plan, unparseable statement, or hard `LANGUAGE sql`/view/table/FK cycle; verified by 6 `tests/test_plan_reorder*.py` suites [`189 passed, 1 skipped`] + `19/19` BATS; minor residual edge cases such as `DROP TYPE` `TypeName` defines-edges, star-projected `SELECT *` CTE column tracing, and `OBJECT_KIND_MAP` `SCHEMA`/`DOMAIN`/`EXTENSION`/`MATVIEW` kinds remain tracked in `nova-mind#600`).
4. **Destructive & non-owned step stripping (`database/strip_destructive.py`, `#498`, `#765`, `#838`):** Removes `DROP` steps, ADP `REVOKE`s / foreign-role ADPs, peer-shadowed objects (`--ignore-objects`), and steps targeting existing catalog objects not owned by `DB_USER` (with table-scoped `(schema, table, name)` trigger lookups and `procedure` / `view.comment` / `function.comment` support).
5. **Superuser & ownership plan gate (`database/plan_check_superuser.py`, `#743`, `#838`):** Fails closed if any remaining step requires superuser (`CREATE EXTENSION`, `CREATE SERVER`, `CREATE USER MAPPING`, `CREATE EVENT TRIGGER`, `RETURNS event_trigger`, untrusted `LANGUAGE c`/`internal`, or non-`sql`/`plpgsql` `SECURITY DEFINER`, scanned on literal/comment-masked SQL via `_mask_sql_literals()`) or targets an existing object not owned by `DB_USER`. Trusted-language (`sql`/`plpgsql`) `SECURITY DEFINER` functions/procedures pass when `owners == []` (on `CREATE`/`CREATE OR REPLACE`) or all existing overloads are owned by `DB_USER`; `CREATE OR REPLACE FUNCTION | PROCEDURE | VIEW` passes on missing targets; and `CREATE [OR REPLACE] TRIGGER` is ownership-gated via table-scoped `pg_trigger` and parent relation (`relkind IN ('r','p','v','m','f')`) or earlier same-plan `CREATE TABLE | VIEW | MATERIALIZED VIEW`.
6. **`pgschema apply` & post-apply grant reconciliation (`#452`, `#756`, `#1231`):** Applies the gated plan as `DB_USER`, filters explicit `GRANT`/`REVOKE` lines from `schema.sql` via `database/filter_shadowed_grants.py`, executes remaining grants as `DB_USER`, and verifies privilege/protected-object snapshots via `database/grant_reconcile_gate.py`.

## Functions

This file's original scope (per its auto-generated header) is table listings only — it has never
catalogued all functions. The entries below were added manually during the `#557` and `#858`
documentation passes for high-traffic cross-agent entrypoints; they do not claim to be a complete
function reference. For the full function catalog (94 managed functions in `database/schema.sql`
as of `#810`/`#858`), query `pg_proc`/`\df` against the live database or read `database/schema.sql`
directly.

| Function | Security | Purpose |
|----------|----------|---------|
| `recommended_model_for_domain(p_domain text, p_tier text DEFAULT 'primary') RETURNS TABLE(category text, scope text, model_id text, thinking text, fallback_models text[], evidence_source text, evidence_ref text, approved_at timestamptz)` | `SECURITY INVOKER`, `LANGUAGE plpgsql STABLE`, SQL-injection-immune `RETURN QUERY EXECUTE ... USING p_domain, p_tier`. | Per-domain model, thinking, and fallback-chain recommendation lookup callable directly in every peer's own `<peer>_memory` database (`nova-mind#858` Part 1, published in `GLOBAL/FOCUS_SPAWNING.md` and `GENERATED/DOMAIN_INDEX.md`). Checks `to_regclass` for all three `shared_domain_*` `postgres_fdw` foreign tables (`shared_domain_categories`, `shared_domain_category_members`, `shared_category_model_recommendations`, created out-of-band by `cognition/migrations/070_recommended_model_for_domain.sql` with `shared_memory` `SELECT` grants in `071_shared_domain_recommendation_grants.sql`), returning `0` rows cleanly on standalone non-FDW installs (`TC-866-030` safe) and matching `shared_memory.recommended_model_for_domain` parity when FDW-wired (domain-specific override rows beat category defaults via `ORDER BY (r.domain_topic IS NULL), r.approved_at DESC LIMIT 1`). |
| `append_run_note(p_run_id integer, p_note text) RETURNS void` | `SECURITY DEFINER`, `search_path=public` pinned. `EXECUTE` granted to all agent roles. | Server-side UTC-timestamped append to `workflow_runs.notes` (nova-mind#557, promotes lesson 757 to enforcement). **This is the write path for run notes** — agents should call `SELECT append_run_note(run_id, 'note text');` rather than `UPDATE workflow_runs SET notes = COALESCE(notes,'')||...` directly. Stamp format: `YYYY-MM-DD HH24:MI UTC — `. Raises on `NULL` note or missing `run_id`; empty-string notes are accepted. **nova-mind#624:** this function was silently removed from `schema.sql`/the live DB by a mechanical schema-dump commit (6b8599e) with no revert trail, then restored and protected in `database/.schema-manifest.toml` (alongside `roll_d100()` and `motivation_d100.weight`), which `nova-workspace/scripts/pg-notify-listener.py`'s `sync_schema_to_github()` (relocated from `cognition/scripts/` in `nova-mind#612`) checks against every fresh dump before committing — a dump that would remove a manifest function by name is refused and reverted rather than silently landing. The listener does **not** check `SECURITY DEFINER`/`search_path` at sync time; those properties are asserted by the CI backstop `database/check_schema_manifest.py` against the already-committed `schema.sql`. Under `nova-mind#838`, `plan_check_superuser.py` permits trusted-language (`plpgsql`) `SECURITY DEFINER` functions owned by `DB_USER` (or created fresh), so manifest-protected `SECURITY DEFINER` functions no longer trip a false-positive superuser halt on agent installs. |

## Schema Sync Safeguards (nova-mind#624)

`database/.schema-manifest.toml` enumerates hand-authored schema objects (`append_run_note(integer, text)` and `roll_d100()` in `[functions]`, `weight numeric DEFAULT 1 NOT NULL,` in `[columns]`) plus `[function_security]` assertions (`SECURITY DEFINER` and `SET search_path = public` on both functions — 7 checks total) that the automated `pgschema dump` → GitHub sync path must never silently remove. Enforced two ways: (1) the listener-side veto in `sync_schema_to_github()` — refuses and reverts the ENTIRE dump if any manifest `[functions]` object is missing by name, before the commit ever lands; (2) `database/check_schema_manifest.py`, a static repo-only CI backstop (no DB connection) wired into `.github/workflows/ci.yml` that additionally asserts the `[function_security]` substrings against the already-committed `schema.sql`, catching the case where `schema.sql` changed via some other path (manual edit, revert, rebase) without the listener ever running. Because the listener does not inspect `SECURITY DEFINER`/`search_path` at sync time, a re-dump that keeps the function name but strips those properties is caught only at the CI layer — a documented commit-to-CI gap. To sanction removing a manifest entry: land a human-reviewed manifest-edit PR first, then perform the live-DB `DROP` separately — never via the listener or any automated path.

## Quick Reference

- **Full schema:** `~/.openclaw/workspace/nova-mind/database/schema.sql` (synced to GitHub)
- **Query tables:** `psql -d nova_memory -c '\dt'`
- **Describe table:** `psql -d nova_memory -c '\d table_name'`
