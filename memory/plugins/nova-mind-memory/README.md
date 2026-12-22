# nova-mind-memory

OpenClaw **memory-slot plugin** (`id: "nova-mind-memory"`, `kind: "memory"`) that
replaces `memory-core` for NOVA, peer agents, spawned subagents, and dedicated
channel-bound `focus-*` route agents with the per-agent nova-mind
PostgreSQL/pgvector database (`nova-mind#430`, `nova-mind#860`, `nova-mind#869`, `nova-mind#876`, `nova-mind#882`, SE runs `#1509`, `#1668`, `#1673` & `#1677`).

## Status (v1 complete — OpenClaw v2026.11.10 & v2026.12.13 live Code Mode verified, SE #1509, #1668, #1673 & #1677)

All v1 implementation, staging-hardening, and live cutover-fix chunks are complete:

- **Slot, capability & `AgentToolResult` envelope contract (C2, C10, C11b, C12a, D2, `#869`):** All eight `MemoryPluginCapability` keys explicitly declared on own properties; synchronous `providerFlushPlanResolver` returning `MemoryFlushToolsPlan`; exact-name tools `memory_search`, `memory_get`, `intent`, and `memory_flush_save` declared in `contracts.tools`, with every `execute()` return path (16 return statements / 17 logical branches) wrapped via `jsonToolResult(payload)` (`src/tool-result.ts`) in OpenClaw `2026.12.13`'s required `AgentToolResult<TDetails>` envelope (`{ content: [{ type: "text", text: JSON.stringify(payload) }], details: payload }`, compile-time typed as `Promise<AgentToolResult<unknown>>`) so host Zod activity recording, Code Mode iterable unwrap, and `wrapPersistenceTool` / `isToolResultError` compaction-flush failure classification all succeed; `## Memory Recall` prompt section conditioned on `availableTools` with zero markdown-file phrasing; `/learn` degrades cleanly to the host's generic remedy.
- **Per-agent PostgreSQL registry, host-peer subagent/`focus-*` routing & IVFFlat canary (C3, D1/E1, TC-430-137, `#876`):** `<agent>_memory` convention plus `Object.hasOwn`-guarded `agentDatabases` overrides (`TC-ADV-002`); context-aware `resolveDbAgentId()` / `AgentDbRegistry.resolveTurnDbAgentId()` across all 5 caller surfaces (`tools.ts`, `intents.ts`, `index.ts`, `flush.ts`, `capability.ts`) redirects unmapped `:subagent:` spawn turns (`coder`, `gem`, `scribe`, `gidget`) and dedicated `^focus-*` route agents (`focus-library`, `focus-research`, `focus-law`, `#718`) to the host peer's `<parent>_memory` pool **before** registry entry lookup — preventing `3D000` unprovisioned-DB errors and `TC-430-086` physical-DB identity collisions while preserving `sessionAgentId` for `resolveReadScope` audience matching (`TC-430-025`) and intent/flush lineage (`nova_flush_notes.agent_id`), honoring explicit `agentDatabases` overrides, and keeping direct peer convention lookups (`TC-430-031/033`) unchanged; physical `(system_identifier, database oid)` collision detection fails closed (`same_physical_database`) across distinct mapped entries; zero-env-write `pg.Pool` loader (`~/.openclaw/postgres.json`); one-time read-only per-process/per-DB empty-built IVFFlat canary surfacing `REINDEX INDEX CONCURRENTLY idx_memory_embeddings_vector` in `health()` when degraded.
- **Audience isolation (C4, F1):** Caller-bound `providerRuntime` handles (`context.assertCurrent()` before I/O and after every `await`); `owner-private` and `operator` authorities get agent-wide hybrid corpus + sessions access; `conversation` audiences read privacy-filtered `entity_facts` (`visibility = 'public'`, plus opt-in `conversation.admitTrustedFacts`) and own-session `channel_transcripts` only.
- **KNN-split hybrid `memory_search`, live DB `memory_type_priorities` & `memory_get` (C5, C6, C14, D7, D9, `#869`):** `snowflake-arctic-embed2` (1024-dim, zero mixed-model fallback via `embedding_model` provenance column, migration `090`); KNN `ivfflat` (`ivfflat.probes = 10`) + GIN full-text expression indexes (migration `096`) meeting all five production-scale latency gates (`TC-430-119..123`, p95 178ms at 119,845 embeddings); per-agent PostgreSQL `memory_type_priorities` loading (`AgentDbRegistry.typePrioritiesFor(agentId)`, 60s TTL cache, skipped on `corpus: "sessions"`, degrading cleanly to `{}` on `42P01`/`42501` without degrading `health()`) merged under `openclaw.json` `memory_type_priorities` overrides (`{ ...dbPriorities, ...config.memoryTypePriorities }`); deterministic 4-line header rendering and byte-identical round-trips across `<source_type>:<source_id>`, `flush_note:<flush_id>`, and `channel_transcripts:<id>`.
- **Standing intents & pre-compaction flush (C7, C9c, C10, `#869`):** `intent` (`create`/`list`/`cancel`) persisted in `nova_intents` (migration `091`) with service-start read-only idempotent import from `openclaw-agent.sqlite` (`OPENCLAW_STATE_DIR`-aware, D6, `#869`) and `before_prompt_build` keyword/scope firing; `memory_flush_save` persisting deduped pre-compaction notes in `nova_flush_notes` (migration `095`) with `AgentToolResult.details` status/error payloads classified accurately by OpenClaw's `isToolResultError`.
- **Five-pass maintenance scheduler, off-thread PK-indexed sweep, gateway-only `service.start()` warmup & `/dreaming` (C8, C9, F3, G1/G2, S1, R4-1, `#869`, `#882`):** Background DB warmup (`openForAgent`), durable-state hydration (`loadMaintenanceState`), and idempotent SQLite intent import (`importMemoryCoreIntents`) run inside `registerService.start()` (before `if (!ctx.getCron) return;`) rather than bare `register(api)`, paired with `api.lifecycle?.onDispose?.(() => registry.closeAll())` and in-flight `inflightOpens` draining in `AgentDbRegistry.closeAll()` (`#869`); default cron deterministically staggered per host peer across `03:15–03:55 UTC` via `resolveDefaultMaintenanceCron(resolveHostPeerDbAgent(config))` (`SHA-256` `15 + (hash % 41)` -> `"<min> 3 * * *"`: `graybeard=19, victoria=34, nova-staging=36, nova=44, newhart=50`; explicit `config.dreaming.frequency` overrides preserved verbatim; `DEFAULT_MAINTENANCE_CRON = "0 3 * * *"` fallback, `#882` D4) and reconciled via `CronService.add`, claimed in `before_agent_reply` (`{ handled: true }`, zero agent-turn dispatch), serialized via session-level PostgreSQL advisory lock, durable state in `nova_maintenance_state` (migration `092`), zero on-disk markdown writes, off-main-thread `node:worker_threads` PK-indexed Pass-1 SQLite sweep (`15s` worker timeout, `v47` `event_zstd` 4 MiB bomb cap, inline strict filtering, and epoch-ms + ISO-8601 timestamp handling, `#882` D1–D3), ESM `child_process.spawn` dead-letter replay (D5), reasoning-model reflection review (`nova_reflections`, migrations `093`/`097`, F3) with `health()` `reflectionStall` detail (G2), confirmed-only contradiction-neutral promotion (G1, D11), `/dreaming status|on|off` owner-gated via `requiredScopes: ["operator.write"]` (D12), and `stop()` guaranteed to run `registry.closeAll()` in `finally` (D2, R4-1).
- **Sub-5s CLI & Installer integration (C11a, C12b-2, H1, S1 D13a, S2 D3/D13b, `#869`):** `openclaw memory status|search|index` registered with explicit `{ commands: ["memory"] }` metadata, zero eager registration-time pools across OpenClaw's 3 CLI plugin loads (`<5s` natural process exit without `process.exit()`, down from `30–37s` `idleTimeoutMillis` hangs), writing directly to `stdout` with stable error reason codes (including `AgentDatabaseUnavailableError` → `db_unreachable` and `AgentDatabaseFailedClosedError` → `db_failed_closed`) and `finally` + `onDispose` pool teardown; installed by `agent-install.sh` (`_install_nova_mind_memory_plugin`) with autocommit migrations `090–098`, strict `0600` mode enforcement (`_enforce_openclaw_config_mode`) + post-validate `.backup-*` deletion across all config write paths (`#869`), and canary/rollback-safe `NOVA_MIND_MEMORY_SLOT` precedence.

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
3. Updates `~/.openclaw/openclaw.json` under `UNIVERSAL/CONFIG_SAFETY` (`install -m 600` backup, staged edit, `_enforce_openclaw_config_mode` `chmod 600` remediation even from a drifted `0664` config under `umask 0002`, `OPENCLAW_CONFIG_PATH="$cfg" openclaw config validate`, automatic `0600` rollback + backup cleanup on failure, immediate backup deletion on pass — `#869`):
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

- **Agent tools (`contracts.tools`):** `memory_search`, `memory_get`, `intent` (`create` | `list` | `cancel`, factory exported as `createIntentTool`), and `memory_flush_save` (active only when `ctx.memoryFlush.flushId` is present; refuses writes outside a flush run).
  - **`AgentToolResult` return envelope (`nova-mind#869`):** Every `execute()` branch across all four tools resolves via `jsonToolResult(payload)` (`src/tool-result.ts`, re-exported from `src/index.ts`) to `{ content: [{ type: "text", text: JSON.stringify(payload) }], details: payload }` (exact two-key `AgentToolResult<TDetails>` envelope, typed at compile time as `Promise<AgentToolResult<unknown>>`). This satisfies OpenClaw `2026.12.13`'s Zod activity recorder (`content` non-empty text block array), Code Mode bridge (`for..of result.content`), and `wrapPersistenceTool` / `isToolResultError` (`details.status` / `details.error` inspection on `memory_flush_save`).
- **CLI (`openclaw memory status|search|index`):** Registered via `api.registerCli(registrar, { commands: ["memory"] })`. Because bare `register(api)` opens zero pools (moving background `openForAgent` / `loadMaintenanceState` / `importMemoryCoreIntents` into `registerService.start()`), wires `api.lifecycle?.onDispose?.(() => registry.closeAll())`, and `AgentDbRegistry.closeAll()` drains `inflightOpens` before ending pools (`#869`), all three subcommands exit naturally in `<5s` across OpenClaw's multi-pass CLI plugin loads without `process.exit()`. Writes directly to `process.stdout` (including `--json`, safe to pipe into `jq`), maps driver and registry errors through `classifyCliError()` into stable reason codes (`db_unreachable`, `db_failed_closed`, `db_auth_failed`, `db_host_unresolved`, `db_timeout`, `db_connection_reset`, `db_missing`, `embedding_unavailable`, `embedding_model_mismatch`, `internal_error`) without leaking DSNs, hostnames, usernames, or database names, and calls `registry.closeAll()` in `finally`.
  - `index` re-embeds pending `nova_flush_notes` rows (`embedding IS NULL` from a prior Ollama outage) in bounded batches (`CLI_INDEX_BATCH = 100`) guarded by `AND embedding IS NULL`.
- **Slash command (`/dreaming status|on|off`):** Registered with `requiredScopes: ["operator.write"]` so non-bundled command execution receives `ctx.senderIsOwner`. Status is readable by operators; `on`/`off` mutations require `senderIsOwner === true` and persist durable state to `nova_maintenance_state` (resolving target agent via `resolveDbAgentId({ agentId: ctx.agentId, sessionKey: ctx.sessionKey, config }) ?? first agentDatabases key ?? OS user ?? "main"`, D12 + `#876` `F-1`).

## Hybrid Search, IVFFlat Canary & Record Addressing

### `memory_search` (C5, C14)

- **Single embedding model (AC1):** Pinned to local Ollama `snowflake-arctic-embed2` (1024 dimensions). Only rows matching `embedding_model = 'snowflake-arctic-embed2'` are compared; unattributed or foreign-model rows are excluded from both limbs, reported via integrity warnings, and mark `health()` degraded (`TC-430-035`).
- **KNN-split hybrid SQL (`buildHybridSql` + `mergeHybridLimbs`):** Runs separate index-assisted limbs and merges per record in JS (`W_VECTOR = 0.5`, `W_KEYWORD = 0.5`, keyword `ts_rank` calibrated via `r / (r + 0.0027)`, multiplied by effective `memory_type_priorities`):
  - Vector limb: `ORDER BY embedding <=> $2::vector LIMIT $4` using `idx_memory_embeddings_vector` / `idx_nova_flush_notes_vector` with `SET ivfflat.probes = 10` on pool connections.
  - Keyword limb: `to_tsvector('english', content) @@ plainto_tsquery('english', $1)` using GIN expression indexes `idx_memory_embeddings_content_fts` and `idx_nova_flush_notes_content_fts` (migration `096`).
- **Per-agent PostgreSQL `memory_type_priorities` & override precedence (`nova-mind#869`):** Whenever `memory_search` ranks the memory corpus (`corpus: "memory"` or `"all"`, including conversation-audience public facts; skipped completely on `corpus: "sessions"`), `AgentDbRegistry.typePrioritiesFor(agentId)` loads `SELECT source_type, priority::float8 AS priority FROM memory_type_priorities` from that agent's database with a 60-second per-agent TTL cache (`TYPE_PRIORITIES_TTL_MS = 60_000`, cleared by `closeAll()`), validating each row to ignore malformed/negative/non-finite entries. `openclaw.json` `memory_type_priorities` overrides merge on top (`{ ...dbPriorities, ...config.memoryTypePriorities }`, including `0.0` zero-weight suppression), omitted types default to `1.0`, and `42P01` (missing table), `42501` (permission denied), or unreachable DB errors degrade cleanly to `{}` inside `withAgent` so `health()` remains `"ready"`.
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

### Five-Pass Maintenance Scheduler (C8/C9, F3, G1/G2, S1, R4-1, `#882`)

When `dreaming.enabled` is `false` in `openclaw.json` (keeping `memory-core`'s sidecar unloaded), `nova-mind-memory` reconciles its own isolated cron job (`nova-mind-memory:memory-maintenance`) via `CronService.add` (handling `AGENT_SELECTION_REQUIRED` cleanly, D4). When `config.dreaming.frequency` is unset or blank, `resolveDefaultMaintenanceCron(resolveHostPeerDbAgent(config))` (`#882` D4) deterministically staggers the schedule across `03:15–03:55 UTC` via `SHA-256` (`15 + (hash % 41)` -> `"<min> 3 * * *"`, yielding distinct minutes `graybeard=19`, `victoria=34`, `nova-staging=36`, `nova=44`, `newhart=50` clear of `02:00–02:45 UTC` backups so multi-peer hosts never cold-cache stampede at `03:00:00 UTC`; `DEFAULT_MAINTENANCE_CRON = "0 3 * * *"` remains the fallback constant when no agent ID is available, and any explicit `config.dreaming.frequency` override — including `"0 3 * * *"` — is used verbatim). When the job fires, `before_agent_reply` claims the turn (`{ handled: true }`) so no agent model turn is dispatched. Cycles serialize per database via a session-level PostgreSQL advisory lock (`pg_try_advisory_lock(6213373700760694)` on a dedicated client), never write to on-disk markdown (`MEMORY.md`, `DREAMS.md`, `memory/*.md`), persist pass timing/details to `nova_maintenance_state`, and run five ordered passes:

1. **Pass 1 — Off-thread PK-indexed missed-message sweep & dead-letter replay (`src/sweep.ts`, `#882` D1–D3):** Fast-skips missing stores (`existsSync`) and otherwise spawns a short-lived `node:worker_threads` `Worker` (`eval: true` inline worker source so TypeScript Vitest and compiled `dist/*.js` behave identically; `workerTimeoutMs` default `15,000ms`, `worker.terminate()`, warn-and-return-`[]` fallback so cold SQLite page-ins never stall gateway `/readyz` or WebSocket heartbeats) opening `<state>/agents/<id>/agent/openclaw-agent.sqlite` (`OPENCLAW_STATE_DIR`-aware, `readOnly: true`, 250ms busy timeout) over a 7-day window. Inside the worker, `buildSessionDiscoverySql` prunes `session_nodes` via `updated_at >= cutoff` (when the `v47` column exists per `PRAGMA table_info(session_nodes)`) across positive channel session shapes (`agent:%:{channel,direct,dm,group}:%`, excluding `heartbeat`, `main`, `cron:`, `subagent:`, `agent_chat`, `daily-`, `acp`, `boot`) with `GROUP BY current_session_id` + `MIN(session_key)` fan-out dedupe, and `buildTranscriptScanSql` walks each session backward via `PRIMARY KEY (session_id, seq DESC)` `.iterate()` (zero full-table `SCAN transcript_events`, zero temp B-tree), breaking early at `created_at < cutoff` or `sessionQualifying >= 200` (`SWEEP_STORE_BATCH`). Each row is decoded — supporting inline `event_json`, OpenClaw `v47` `event_zstd` via `zlib.zstdDecompressSync` with `maxOutputLength: 4_194_304` (4 MiB bomb cap), and skipping corrupt/oversize blobs or both-`NULL` pruned navigation rows — and strict-filtered inline inside the scan loop (`F-1` noise-starvation fix) before merging the globally newest `200` qualifying candidates across sessions. `insertMissingTranscripts` trims and classifies numeric/digit-string epoch-ms (`/^-?\d+(\.\d+)?$/` -> `Number`) vs ISO-8601 (`Date.parse`) with a per-row `Number.isFinite(new Date(ms).getTime())` check (`±8.64e15` ms safe, warn-and-skip on unusable timestamps so Passes 2–5 never abort), content-dedupes against `channel_transcripts` (±5 min window), inserts missed user/assistant transcripts, enqueues **only** newly inserted inbound user rows into `nova_sweep_extraction_queue` (outbound assistant rows are never extracted), and replays pending batches from `extraction_failures` and `nova_sweep_extraction_queue` into `extract_memories.py` via top-level ESM `child_process.spawn` stdin pipes using live interpreter resolution (`memory-extraction-config.json` → `~/.local/share/<user>/venv/bin/python3` → `python3`).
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
| `agentDatabases` | Per-agent database override map (`{ "<agent>": { "database": "<agent>_memory", host?, port?, user? } }`, checked via `Object.hasOwn`); omitted peer agents resolve by convention to `<agent>_memory` on direct lookups (`TC-430-031/033`), while unmapped `:subagent:` spawn turns and `^focus-*` route agents redirect to the host peer's database via `resolveDbAgentId()` / `registry.resolveTurnDbAgentId()` (`#876`; an explicit `agentDatabases` entry for a subagent or `focus-*` agent overrides the redirect, `TC-876-005`). Seeded with the local agent by `agent-install.sh` (D13b). |
| `databaseDefaults` | Shared connection defaults (`host`, `port`, `user`, `password`). Credentials normally load from `~/.openclaw/postgres.json`; `databaseDefaults.password` is declared in `configContracts.secretInputs`. |
| `memory_type_priorities` | Optional operator overrides merged **on top of** live per-agent PostgreSQL `memory_type_priorities` rows (`{ ...dbPriorities, ...config.memoryTypePriorities }`, 60s TTL cache, `#869`). Explicit config weights (including `0.0` suppression) beat DB weights; omitted types absent from both default to **1.0** (`TC-430-043`, `TC-869-012..015`). |
| `dreaming` | Maintenance settings. `enabled` **must** be `false` in deployed `openclaw.json` to keep `memory-core`'s dreaming sidecar unloaded; `frequency` overrides the cron schedule verbatim (including an explicit `"0 3 * * *"` pin). When `frequency` is omitted/blank, `resolveDefaultMaintenanceCron(resolveHostPeerDbAgent(config))` deterministically staggers each peer into `03:15–03:55 UTC` (`"<min> 3 * * *"`, `15 + (sha256(agentId) % 41)`: `graybeard=19, victoria=34, nova-staging=36, nova=44, newhart=50`; `DEFAULT_MAINTENANCE_CRON = "0 3 * * *"` fallback when no agent ID is available, `#882` D4). |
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

- **PostgreSQL (`database/schema.sql`):** Extracts exact table/type/function/index/FK slices and applies them via `psql -f` onto throwaway `nova_mind_430_*` / `nova_mind_869_*` / `nova_mind_718_*` / `nova_mind_882_*` databases. The `vitest-tests/` suite comprises **41** files (**324 passed, 1 skipped** = 325 tests: 27 non-`-live` suites — including the `#882` PK-indexed sweep / worker-thread / `event_zstd` / timestamp / cron-stagger suite [23 tests] and the `#876` host-peer subagent/`focus-*` routing & `/dreaming` session-key forwarding suites alongside 24 pre-existing hermetic unit suites mocking `pg` via `vi.mock('pg')` [E2, R4-1] — plus 14 `-live` staging PostgreSQL suites including `nova-mind-memory-issue-882-live.vitest.test.ts` [3 tests]), complemented by 2 host-harness suites (`vitest-tests-c12a/`), 4 latency-gate suites (`vitest-tests-latency/`), and 2 installer BATS suites (`tests/install/test_nova_mind_memory_install_430.bats` [`9/9`] + `tests/install/test_nova_mind_memory_install_869.bats` [`9/9`] = `18/18`).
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
