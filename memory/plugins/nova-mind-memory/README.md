# nova-mind-memory

OpenClaw **memory-slot plugin** (`id: "nova-mind-memory"`, `kind: "memory"`) that
replaces `memory-core` for NOVA and peer agents with the per-agent nova-mind
PostgreSQL/pgvector database (`nova-mind#430`, `nova-mind#860`, SE run `#1509`).

## Status (v1 complete — OpenClaw v2026.11.10 & v2026.12.13 verified, SE #1509)

All v1 implementation and staging-hardening chunks are complete:

- **Slot & capability contract (C2, C10, C11b, C12a, D2):** All eight `MemoryPluginCapability` keys explicitly declared on own properties; synchronous `providerFlushPlanResolver` returning `MemoryFlushToolsPlan`; exact-name tools `memory_search`, `memory_get`, `intent`, and `memory_flush_save` declared in `contracts.tools`; `## Memory Recall` prompt section conditioned on `availableTools` with zero markdown-file phrasing; `/learn` degrades cleanly to the host's generic remedy.
- **Per-agent PostgreSQL registry & IVFFlat canary (C3, D1/E1, TC-430-137):** `<agent>_memory` convention plus `agentDatabases` overrides; subagent session keys resolve to their parent peer database; physical `(system_identifier, database oid)` collision detection fails closed (`same_physical_database`); zero-env-write `pg.Pool` loader (`~/.openclaw/postgres.json`); one-time read-only per-process/per-DB empty-built IVFFlat canary surfacing `REINDEX INDEX CONCURRENTLY idx_memory_embeddings_vector` in `health()` when degraded.
- **Audience isolation (C4, F1):** Caller-bound `providerRuntime` handles (`context.assertCurrent()` before I/O and after every `await`); `owner-private` and `operator` authorities get agent-wide hybrid corpus + sessions access; `conversation` audiences read privacy-filtered `entity_facts` (`visibility = 'public'`, plus opt-in `conversation.admitTrustedFacts`) and own-session `channel_transcripts` only.
- **KNN-split hybrid `memory_search` & `memory_get` (C5, C6, C14, D7, D9):** `snowflake-arctic-embed2` (1024-dim, zero mixed-model fallback via `embedding_model` provenance column, migration `090`); KNN `ivfflat` (`ivfflat.probes = 10`) + GIN full-text expression indexes (migration `096`) meeting all five production-scale latency gates (`TC-430-119..123`, p95 178ms at 119,845 embeddings); deterministic 4-line header rendering and byte-identical round-trips across `<source_type>:<source_id>`, `flush_note:<flush_id>`, and `channel_transcripts:<id>`.
- **Standing intents & pre-compaction flush (C7, C9c, C10):** `intent` (`create`/`list`/`cancel`) persisted in `nova_intents` (migration `091`) with every-boot read-only idempotent import from `openclaw-agent.sqlite` (`OPENCLAW_STATE_DIR`-aware, D6) and `before_prompt_build` keyword/scope firing; `memory_flush_save` persisting deduped pre-compaction notes in `nova_flush_notes` (migration `095`).
- **Five-pass maintenance scheduler & `/dreaming` (C8, C9, F3, G1/G2, S1, R4-1):** Reconciled via `CronService.add` (`0 3 * * *`), claimed in `before_agent_reply` (`{ handled: true }`, zero agent-turn dispatch), serialized via session-level PostgreSQL advisory lock, durable state in `nova_maintenance_state` (migration `092`), zero on-disk markdown writes, ESM `child_process.spawn` dead-letter replay (D5), reasoning-model reflection review (`nova_reflections`, migrations `093`/`097`, F3) with `health()` `reflectionStall` detail (G2), confirmed-only contradiction-neutral promotion (G1, D11), `/dreaming status|on|off` owner-gated via `requiredScopes: ["operator.write"]` (D12), and `stop()` guaranteed to run `registry.closeAll()` in `finally` (D2, R4-1).
- **CLI & Installer integration (C11a, C12b-2, H1, S1 D13a, S2 D3/D13b):** `openclaw memory status|search|index` registered with explicit `{ commands: ["memory"] }` metadata, writing directly to `stdout` with stable error reason codes and `finally` pool teardown; installed by `agent-install.sh` (`_install_nova_mind_memory_plugin`) with autocommit migrations `090–098` and canary/rollback-safe `NOVA_MIND_MEMORY_SLOT` precedence.

> **Verification boundary notes:** Capability-surface parity for `TC-430-076b/089/090` runs in-worker via `memoryCoreRuntimeSearch()` (un-skipped in C12b-2). Direct host-admitted tool-factory execution outside a live agent run remains tracked under `nova-mind#851`, and three `memory-core` source-checkout child-boot legs on OpenClaw v2026.12.13 hit upstream `nova-openclaw#281` (`agentprofiles` ESM-only exports under `tsx`).

## Deployed Config & Installer Wiring

See `config.example.json`. The three load-bearing `openclaw.json` settings are:

```json
{
  "plugins": {
    "slots": { "memory": "nova-mind-memory" },
    "entries": {
      "nova-mind-memory": {
        "enabled": true,
        "hooks": { "allowConversationAccess": true },
        "config": {
          "dreaming": { "enabled": false },
          "agentDatabases": {
            "nova": { "database": "nova_memory" }
          }
        }
      }
    }
  }
}
```

- **`plugins.slots.memory: "nova-mind-memory"`** selects this plugin as the memory-slot owner for `memory_search`, `memory_get`, `intent`, `memory_flush_save`, `openclaw memory`, and the memory capability.
- **`hooks.allowConversationAccess: true`** is **required for a non-bundled plugin** (D3, `nova-mind#860`): without it, OpenClaw silently blocks `before_prompt_build` and `before_agent_reply` hooks, disabling standing-intent firing and zero-model maintenance turn claiming.
- **`config.dreaming.enabled: false`** is **required**: when `plugins.slots.memory` selects `nova-mind-memory`, setting `dreaming.enabled: false` prevents `memory-core` from loading as the dreaming sidecar (`resolveAuthorizedDreamingSidecar`). `nova-mind-memory` manages its own maintenance schedule.

**Instant config-only rollback (`TC-430-074/075`):** Set `plugins.slots.memory` back to `"memory-core"` and restart/reload. Toggling `dreaming.enabled` to `true` is **not** a rollback — it only re-attaches `memory-core` as a dreaming sidecar while recall tools stay on `nova-mind-memory` (`TC-430-078`).

### `agent-install.sh` deployment (`_install_nova_mind_memory_plugin`)

Running `bash agent-install.sh` from the `nova-mind` repo root:

1. Builds TypeScript in `memory/plugins/nova-mind-memory` (`tsc`), installs a clean `dist/` plus **runtime-only** npm dependencies into `~/.openclaw/extensions/nova-mind-memory`.
2. Applies `database/migrations/090_*.sql` through `098_*.sql` in lexicographic order via **autocommit** `psql -U "$DB_USER" -d "$DB_NAME" -v ON_ERROR_STOP=1 -f <file>` (never `-1`/`--single-transaction`, because migration `090` commits per 5,000-row batch inside a `DO` block and migration `096` executes `CREATE INDEX CONCURRENTLY`).
3. Updates `~/.openclaw/openclaw.json` under `UNIVERSAL/CONFIG_SAFETY` (mode-`0600` backup, staged edit, `OPENCLAW_CONFIG_PATH="$cfg" openclaw config validate`, automatic rollback on failure, immediate backup deletion on pass):
   - Appends `~/.openclaw/extensions/nova-mind-memory` to `plugins.load.paths`.
   - Appends `"nova-mind-memory"` to `plugins.allow` **only** when `plugins.allow` already exists as an array (never creates a restrictive allowlist on minimal staging configs).
   - Preserves existing operator keys while seeding `enabled: true`, `hooks.allowConversationAccess: true` (D3), `config.dreaming.enabled: false`, and `config.agentDatabases[<agent>] = { "database": "<DB_NAME>" }` (D13b, so `openclaw memory status` works without `--agent`).
   - Resolves `plugins.slots.memory` with canary-safe precedence: `NOVA_MIND_MEMORY_SLOT` env override (if non-empty) → preserve existing non-empty `plugins.slots.memory` (pre-cutover production or operator rollback) → `"nova-mind-memory"` on fresh installs.

## Capability Contract & Registered Surfaces

`registerMemoryCapability` declares **all eight keys explicitly** as own properties so OpenClaw's field-by-field sidecar merge (`{...contributor, ...owner}`) never falls through to a sidecar:

- `providerRuntime` — caller-bound `open()`, aggregate `health()`
- `runtime` — explicitly `undefined` (`providerRuntime` is the active surface)
- `promptBuilder` — synchronous `## Memory Recall` builder conditioned on `availableTools`
- `providerFlushPlanResolver` — **synchronous** resolver returning `MemoryFlushToolsPlan` (`persistenceToolNames: ["memory_flush_save"]`, `lookupToolNames: ["memory_search", "memory_get"]`, no `relativePath`)
- `recallToolNames` — `["memory_search", "memory_get"]`
- `deterministicRecallToolName` — `"memory_search"`
- `supportsPrivateTranscriptRecall` — `true`
- `publicArtifacts` — `{ listArtifacts: () => [] }` in v1

### Tools, CLI, and Commands

- **Agent tools (`contracts.tools`):** `memory_search`, `memory_get`, `intent` (`create` | `list` | `cancel`), `memory_flush_save` (active only when `ctx.memoryFlush.flushId` is present; refuses writes outside a flush run).
- **CLI (`openclaw memory status|search|index`):** Registered via `api.registerCli(registrar, { commands: ["memory"] })`. Writes directly to `process.stdout` (including `--json`, safe to pipe into `jq`), maps driver errors through `classifyCliError()` into stable reason codes (`db_unreachable`, `db_auth_failed`, `db_host_unresolved`, `db_timeout`, `db_connection_reset`, `db_missing`, `embedding_unavailable`, `embedding_model_mismatch`, `internal_error`) without leaking DSNs, hostnames, usernames, or database names, and calls `registry.closeAll()` in `finally`.
  - `index` re-embeds pending `nova_flush_notes` rows (`embedding IS NULL` from a prior Ollama outage) in bounded batches (`CLI_INDEX_BATCH = 100`) guarded by `AND embedding IS NULL`.
- **Slash command (`/dreaming status|on|off`):** Registered with `requiredScopes: ["operator.write"]` so non-bundled command execution receives `ctx.senderIsOwner`. Status is readable by operators; `on`/`off` mutations require `senderIsOwner === true` and persist durable state to `nova_maintenance_state` (resolving target agent via `ctx.agentId ?? first agentDatabases key ?? OS user ?? "main"`, D12).

## Hybrid Search, IVFFlat Canary & Record Addressing

### `memory_search` (C5, C14)

- **Single embedding model (AC1):** Pinned to local Ollama `snowflake-arctic-embed2` (1024 dimensions). Only rows matching `embedding_model = 'snowflake-arctic-embed2'` are compared; unattributed or foreign-model rows are excluded from both limbs, reported via integrity warnings, and mark `health()` degraded (`TC-430-035`).
- **KNN-split hybrid SQL (`buildHybridSql` + `mergeHybridLimbs`):** Runs separate index-assisted limbs and merges per record in JS (`W_VECTOR = 0.5`, `W_KEYWORD = 0.5`, keyword `ts_rank` calibrated via `r / (r + 0.0027)`, multiplied by `memory_type_priorities`):
  - Vector limb: `ORDER BY embedding <=> $2::vector LIMIT $4` using `idx_memory_embeddings_vector` / `idx_nova_flush_notes_vector` with `SET ivfflat.probes = 10` on pool connections.
  - Keyword limb: `to_tsvector('english', content) @@ plainto_tsquery('english', $1)` using GIN expression indexes `idx_memory_embeddings_content_fts` and `idx_nova_flush_notes_content_fts` (migration `096`).
- **Graceful degradation (`TC-430-036`):** If Ollama is unreachable, `memory_search` falls back to the keyword limb with a top-level `warning` and marks `health()` degraded until an embedding call succeeds again.
- **`corpus="sessions"` (C5c):** Queries `channel_transcripts` joined to `channel_sessions` (`ORDER BY kw_rank DESC`), running the vector half automatically if a transcript `embedding` column is present and reporting `sessionsVectorHalf` (`"ran"` | `"skipped-no-transcript-embeddings"`).
- **IVFFlat empty-table canary (`TC-430-137`, D1/E1):** An IVFFlat index created on an empty table has degenerate centroids. Once per process per database at pool open (unless `NMM_IVFFLAT_CANARY=off`), a read-only rolled-back probe compares `enable_seqscan=off` against a sequential cross-check on a perturbed member vector. If rows exist and sequential scan returns hits while the index returns zero, `health()` reports `degraded` with remediation `REINDEX INDEX CONCURRENTLY idx_memory_embeddings_vector`.

### `memory_get` Addressing & Rendering (C6, D7, D9)

`memory_get` resolves three strict two-component `<table_or_type>:<id>` shapes (file paths, slashes, `..`, and metacharacters fail validation before any I/O with zero filesystem access; all identifiers are SQL constants and keys bind as `$1`/`$2`):

- **`<source_type>:<source_id>`** — `memory_embeddings` records (`lesson`, `entity_fact`, `event`, `research`, `research_finding`, `memory_file`, `vocabulary`, `workflow_run`, `entity`, etc.). Requires `owner-private` or `operator` scope.
- **`flush_note:<flush_id>`** — `nova_flush_notes` pre-compaction flush records (D9, `nova-mind#860`). Requires `owner-private` or `operator` scope; round-trips `flush_note:<flush_id>` hits returned by `memory_search`.
- **`channel_transcripts:<id>`** — `channel_transcripts` rows (`corpus: "sessions"`). Accessible agent-wide under `owner-private`/`operator`, and restricted to `cs.session_key === scope.sessionKey` under `conversation` scope (foreign sessions return a clean `not_found` without leaking existence).

Every record renders deterministically with a fixed 4-line header (`memory`: `[type]`/`[id]`/`[created]`/`[confidence]`; `flush_note`: `[type]`/`[id]`/`[created]`/`[session]`; `sessions`: `[session]`/`[timestamp]`/`[role]`/`[source]`) followed by content, windowed by 1-based `from`/`lines` (default 50 lines) with `truncated` and `nextFrom` continuation.

## Audience Isolation & Maintenance Architecture (v1 Rulings)

### Audience Isolation (F1 Ruling, 2026-12-05)

Read scope is derived once per handle at `providerRuntime.open()` from the host-minted `MemoryCallerAuthority` (`src/audience.ts`):

- **`owner-private` and `operator` (`agent-wide` scope):** Read the full agent database — hybrid `memory_embeddings`, `nova_flush_notes`, and agent-wide `channel_transcripts`.
- **`conversation` (`conversation` scope, bound to `audience.sessionKey` matching the opened `agentId`):**
  - **Memory corpus (`memory_search` + `providerRuntime`):** Serves **privacy-filtered `entity_facts`** — by default **only** rows with `visibility = 'public'` (keyword-ranked via `to_tsvector`, no Ollama call). Setting `conversation.admitTrustedFacts: true` (default `false`) additionally admits `visibility = 'trusted'`.
  - **Fail-closed exclusions:** `visibility = 'private'` is **never** admitted to conversations in v1 (even when `privacy_scope` lists entity IDs, because session keys do not carry a verified viewer-entity mapping); `NULL`/unknown visibility is excluded; unmarked corpora (`memory_embeddings`, `nova_flush_notes`) are completely excluded because unmarked rows carry no audience visibility label.
  - **Sessions corpus:** Restricted strictly to the conversation's own `channel_transcripts` (`cs.session_key = scope.sessionKey`).
  - **`memory_get`:** Denies `memory` and `flush_note` paths for conversation audiences (`status: "not_found"` with scope warning); admits `channel_transcripts:<id>` only for the conversation's own `sessionKey`.
- **`host` authority:** Denied all stored-memory reads (`health()` only).
- **`conversationRecall`:** Parsed on session authority without widening the audience-derived scope in v1.

### Five-Pass Maintenance Scheduler (C8/C9, F3, G1/G2, S1, R4-1)

When `dreaming.enabled` is `false` in `openclaw.json` (keeping `memory-core`'s sidecar unloaded), `nova-mind-memory` reconciles its own isolated cron job (`nova-mind-memory:memory-maintenance`, default `0 3 * * *`) via `CronService.add` (handling `AGENT_SELECTION_REQUIRED` cleanly, D4). When the job fires, `before_agent_reply` claims the turn (`{ handled: true }`) so no agent model turn is dispatched. Cycles serialize per database via a session-level PostgreSQL advisory lock (`pg_try_advisory_lock(6213373700760694)` on a dedicated client), never write to on-disk markdown (`MEMORY.md`, `DREAMS.md`, `memory/*.md`), persist pass timing/details to `nova_maintenance_state`, and run five ordered passes:

1. **Pass 1 — Missed-message sweep & dead-letter replay (`src/sweep.ts`):** Opens `<state>/agents/<id>/agent/openclaw-agent.sqlite` (`OPENCLAW_STATE_DIR`-aware, `readOnly: true`, 250ms busy timeout) over a 7-day window for `agent:%:discord:channel:%` sessions, content-dedupes against `channel_transcripts` (±5 min window), inserts missed user/assistant transcripts, enqueues **only** newly inserted inbound user rows into `nova_sweep_extraction_queue` (outbound assistant rows are never extracted), and replays pending batches from `extraction_failures` and `nova_sweep_extraction_queue` into `extract_memories.py` via top-level ESM `child_process.spawn` stdin pipes using live interpreter resolution (`memory-extraction-config.json` → `~/.local/share/<user>/venv/bin/python3` → `python3`).
2. **Pass 2 — Deduplicate & consolidate (`src/passes.ts`):** Merges same-entity, same-key `entity_facts` pairs via `merge_facts()` **only** when values match after case-sensitive whitespace collapse and trailing-punctuation stripping. Case differences (`US` vs `us`) and contradictions are strictly preserved ("facts are testimony").
3. **Pass 3 — Candidate theme detection & reasoning-model review (`src/passes.ts`, F3 + G2):** Clusters recurring keywords across recent `entity_facts` (7-day window, `recurrence_count >= 2`, 24-hour theme dedupe window) into **candidates**, then reviews up to `reflection.reviewCapPerCycle` (default `5`) candidates/retries per cycle via `api.runtime.llm.complete()` under a strict-JSON contract (`reflection.reviewModel` defaults to the agent's primary model; zero candidates = zero LLM calls).
   - `confirm` → persisted in `nova_reflections` with `review_status = 'confirmed'` and the model's one-sentence `pattern` stored in `reflection` and `review_pattern`.
   - `reject` → persisted with `review_status = 'rejected'` and `review_rationale` so detector false-positive rates are measurable.
   - LLM error / timeout / malformed JSON / missing reviewer → `review_status = 'pending'`, retried up to `3` attempts (`REFLECTION_REVIEW_MAX_ATTEMPTS`) before flipping to `rejected` (never auto-accepted). If `api.runtime.llm` is absent, `health()` surfaces `details.agents.<id>.reflectionStall` as a non-fatal detail without degrading search health, auto-clearing once a reviewer-backed cycle runs (G2).
4. **Pass 4 — Confirmed-only contradiction-neutral promotion (`src/passes.ts`, C9b + G1 + D11):** Selects **only** `review_status = 'confirmed'` reflections (`recurrence_count >= 2`, 7-day window). Promotes metadata (`durability -> 'long_term'` without downgrading `'permanent'`, `last_confirmed_at = NOW()`) **only** on source facts that have **no** contradicting sibling (`entity_id` + `key` with a non-equivalent value); never modifies `confidence`, `value`, `visibility`, `privacy_scope`, or `extraction_count`. When `maintenance.promoteLessons` is `true` (default `false`), creates or merges (`reinforced_at = NOW()`) `lessons` rows preferring F3's confirmed `review_pattern` wording (`review_pattern || reflection || lessonTextForTheme`, D11).
5. **Pass 5 — Standing-intent lifecycle sweep (`src/intent-sweep.ts`, C9c):** Expires `pending`/`armed`/`fired` rows in `nova_intents` with `expires_at <= now` and re-arms `fired` rows once `cooldown_seconds` has elapsed and `fire_count < max_fires`.

## Configuration Keys

| Key | Meaning |
| --- | --- |
| `agentDatabases` | Per-agent database override map (`{ "<agent>": { "database": "<agent>_memory", host?, port?, user? } }`); omitted agents resolve by convention to `<agent>_memory` (`TC-430-033`). Seeded with the local agent by `agent-install.sh` (D13b). |
| `databaseDefaults` | Shared connection defaults (`host`, `port`, `user`, `password`). Credentials normally load from `~/.openclaw/postgres.json`; `databaseDefaults.password` is declared in `configContracts.secretInputs`. |
| `memory_type_priorities` | Per-source-type ranking weights multiplied into hybrid relevance. Omitted types default to **1.0** — never excluded (`TC-430-043`). |
| `dreaming` | Maintenance settings. `enabled` **must** be `false` in deployed `openclaw.json` to keep `memory-core`'s dreaming sidecar unloaded; `frequency` sets the cron schedule for `nova-mind-memory`'s own maintenance job (default `0 3 * * *`). |
| `embedding` | `model` accepts only `"snowflake-arctic-embed2"` (1024-dim, no fallback — AC1); `embedding.apiKey` is declared in `configContracts.secretInputs`. |
| `maintenance` | Pass-4 settings. `promoteLessons` defaults to **`false`** (opt-in lesson creation/merging from confirmed Pass-3 reflections; metadata-only durability promotion runs regardless). |
| `conversation` | Conversation-audience visibility settings (F1). `admitTrustedFacts` defaults to **`false`** (only `entity_facts.visibility = 'public'` admitted by default; when `true`, `visibility = 'trusted'` is also admitted; `'private'` and unmarked corpora are never admitted). |
| `reflection` | Pass-3 reasoning-model review settings (F3). `reviewModel` (e.g. `'google/gemini-4-carbon'`; omit to use the agent's primary model; zero `anthropic/*` slugs per `#1043989`) and `reviewCapPerCycle` (default **`5`**, minimum `1`). |

Wrong-typed values (including stringified booleans like `"false"`) are rejected at load time with actionable `PluginConfigError` diagnostics by both the manifest JSON schema and `normalizePluginConfig()` (`TC-430-079`).

## Database Migrations (`090–098`)

All migrations under `database/migrations/` are additive, idempotent, declared in root `database/schema.sql`, and applied automatically in autocommit `psql -f` mode by `agent-install.sh`:

| Migration | Objects & Purpose |
| --- | --- |
| `090_memory_embeddings_model.sql` | Adds `memory_embeddings.embedding_model`, partial index `idx_memory_embeddings_model`, and 5,000-row `FOR UPDATE SKIP LOCKED` batched backfill verifying `vector_dims(embedding) = 1024`. |
| `091_nova_intents.sql` | Creates `nova_intents` standing-intent store + lifecycle/scope indexes (`nmm-<uuid>` native IDs; source IDs for idempotent `memory-core` imports). |
| `092_maintenance_state.sql` | Creates `nova_maintenance_state` (`agent_id` PK, `enabled`, `last_cycle_at`, `last_cycle_result` JSONB) so `/dreaming` survives gateway restarts. |
| `093_maintenance_passes.sql` | Creates `nova_reflections` for Pass-3 theme reflections (`UNIQUE (agent_id, audience_scope, theme, cycle_id)`). |
| `094_sweep_extraction_queue.sql` | Creates `nova_sweep_extraction_queue` for Pass-1 missed inbound transcripts awaiting `extract_memories.py` replay. |
| `095_flush_notes.sql` | Creates `nova_flush_notes` (`UNIQUE (flush_id)`, `vector(1024)` + IVFFlat index) for `memory_flush_save` pre-compaction notes. |
| `096_content_fts_gin.sql` | Builds `CONCURRENTLY` GIN full-text indexes `idx_memory_embeddings_content_fts` and `idx_nova_flush_notes_content_fts` (`to_tsvector('english', content)`). |
| `097_reflection_review.sql` | Adds Pass-3 review lifecycle columns (`review_status`, `review_model`, `review_pattern`, `review_rationale`, `review_attempts`) + CHECK constraint on `nova_reflections`. |
| `098_extraction_failures_outbound_send_failed.sql` | Widens `extraction_failures_failure_reason_check` with `'outbound_send_failed'` (D7, `nova-mind#860`, `#748`). |

## Credentials

`src/shared/pg-pool.ts` follows the `turn-context` `#408`/SE-`#375` zero-env-write pattern: `process.env.PG*` (read-only, non-empty) → `~/.openclaw/postgres.json` → house defaults, passed as an explicit `{host, port, database, user, password}` object directly to `new pg.Pool(...)`. `process.env` is never mutated and credentials/DSNs are never logged (`TC-430-113/114/118`).

## Known Capture Gaps (By Design, Tracked)

- **`nova-mind#847`** — Dashboard/webchat replies fire no `message_sent`-equivalent host hook; assistant-side transcript capture is unavailable on webchat until the host adds a hook.
- **`nova-mind#848`** — `agent_chat` replies sent via the `agent_chat_send` tool bypass the host delivery core and fire no `message_sent`.

Consumers of `channel_transcripts` must treat those two surfaces as user-side-only until the upstream follow-ups land.

## Test Fixtures, Host Harness & Dual-Host CI

### Real-schema fixtures (never hand-written DDL)

Live suites extract canonical DDL programmatically via `vitest-tests/helpers/real-ddl.ts`:

- **PostgreSQL (`database/schema.sql`):** Extracts exact table/type/function/index/FK slices and applies them via `psql -f` onto throwaway `nova_mind_430_*` databases (`schema.sql` cannot be applied whole to an empty non-FDW database because views reference `shared_bootstrap_context`, `nova-mind#834`/`#608`). Unit suites (`c2`, `c8a`, `c8b`, `c11a`, etc.) mock `pg` hermetically (`vi.mock('pg')`) so zero connections ever touch live agent databases (E2, R4-1).
- **SQLite (`<host-src>/src/state/openclaw-agent-schema.sql`):** Resolved via `OPENCLAW_HOST_SRC_OVERRIDE` for `standing_intents` (+ `standing_intents_fts` triggers), `session_nodes`, `session_windows`, `conversations`, and `transcript_events`.

### Host harness (C12a) & Dual-host CI (C13a / C13b)

```bash
# Prime plugin build (package-lock.json is the single lockfile source of truth;
# pnpm-workspace.yaml also carries allowBuilds/onlyBuiltDependencies for pnpm >= 11)
cd memory/plugins/nova-mind-memory
npm ci --no-audit --no-fund && npm run build

# Run real-loader host harness against an OpenClaw checkout under MemoryMax=2G
./harness/run-host-harness.sh <openclaw-host-worktree>

# Run tsc + unit/live suites + host harness across two pinned host worktrees
./ci/run-dual-host.sh <host-worktree-a> <host-worktree-b>

# Run production-scale latency gates (TC-430-119..123, 119,845 embeddings)
./ci/run-latency-gates.sh
```

Passfiles created by the harness under `se-runs/1509/harness/` embed the owning PID (`.pgpass.<pid>.<token>`, mode `0600`), sweep only dead-PID or `>15m`-stale files before launch, and clean up via `EXIT`/`INT`/`TERM`/`HUP` traps so concurrent harness runs never collide.
