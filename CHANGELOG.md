# Changelog

### Residual Retired Named-Subagent Cleanup, Immutable Installer Target Diagnostics & Schema Grant Purge (nova-mind#885, nova-mind#881, SE #1680)

- **Extraction prompt updated to post-`#718` roster (`memory/scripts/extract_memories.py`, Suite A, `#885`):** Replaced the retired named-subagent roster line (`Coder`/`Gidget`/`Scout`/`IRIS`/`Hermes`/`Scribe`/`Ticker`/`Athena`) in `build_extraction_prompt`'s `DELEGATION CONTEXT` block with the active ecosystem roster — **NOVA** (same-self `Focus[<Domain>]` threads and channel-bound `focus-library` / `focus-research` / `focus-law` routes), **Newhart** (agent architecture), **Graybeard** (systems administration), and **Victoria** (peer agent) — with explicit instruction to attribute `Focus[<Domain>]` work to NOVA and never mint entities or facts for retired subagent names. Peers and English-word entities (e.g., Cadence Design Systems, Pixel 9 Pro, Ruby Gem) remain untouched.
- **Emergency fallback bootstrap & dual-copy `agent-ecosystem` skill cleanup (`cognition/focus/bootstrap-context/fallback/AGENTS.md`, `skills/agent-ecosystem/SKILL.md`, `cognition/focus/skills/agent-ecosystem/SKILL.md`, `cognition/skills/introspect/SKILL.md`, Suites B1 & C, `#885`):** Replaced `Coder`/`Scout` in `fallback/AGENTS.md` with `Focus[<Domain>]`, the three channel-bound `focus-*` routes, and all four peer agents (`NOVA`, `Newhart`, `Graybeard`, `Victoria`), preserving the 3-argument `send_agent_message(..., ARRAY['newhart'])` and `UNIVERSAL/AGENTS` recovery query. Removed residual `Coder`/`Scribe`/`Gidget`/`Gem` routing fallbacks from both byte-identical `agent-ecosystem/SKILL.md` copies (preserving SHA-256 parity, `Focus[<domain>]` spawning contract, `recommended_model_for_domain()`, and standing policies with zero `(as ...)` prefixes). Converted `Scout`/`Scribe`/`Quill`/`Athena` examples in `cognition/skills/introspect/SKILL.md` to `Focus[Research]`/`[Technical Writing]`/`[Creative Writing]`/`[Library]`.
- **Actionable immutable/unwritable installer diagnostics (`agent-install.sh`, `cognition/focus/bootstrap-context/install.sh`, Suite B2, `#881`):** Added `_immutable_or_unwritable_target` (writeability check first so detection works on tmpfs/overlayfs or without `lsattr`; matches `lsattr -d` **attribute field 1 only** so filenames containing `i` such as `IDENTITY.md` never false-positive; `set -euo pipefail`-safe) and `_report_immutable_target` (prints exact `target`, `source`, and `sudo chattr -i` / `install -o root -g root -m 0444` / `chattr +i` remediation) to `agent-install.sh`. `sync_directory` skips checksum-identical targets quietly even when locked, reports changed immutable/unwritable targets via `SYNC_IMMUTABLE` without aborting sibling files, and includes `immutable-skipped` in the summary. Replaced the silently swallowed `cp ... 2>/dev/null || true` in `cognition/focus/bootstrap-context/install.sh` with `sync_fallback_files` reporting honest `copied`/`unchanged`/`not updated (immutable/unwritable)` counts.
- **Database schema cleanup & 2,082 retired-role `GRANT`/`REVOKE` removals (`database/schema.sql`, Suite D, `#885`, `#881`):** Removed `nova_reset_hermes_password()` and its hardcoded `'hermes-agent-2024'` credential literal; changed `comms_digests.generated_by DEFAULT` from `'hermes'` to `'nova'`; aligned all 28 stale `COMMENT ON` statements (`comms_*`, `library_*`, `music_*`, `research_*`, `git_issue_queue.labels`, `agents.parent_agents`, `media_consumed.summary`) byte-for-byte with live `nova_memory` `Focus[<Domain>] (running as DB user nova)` wording (noting post-`#810` advisory `research_*` ownership); and removed all **2,082** single-grantee `GRANT`/`REVOKE` statements referencing the 16 dropped retired subagent login roles (`argus`, `athena`, `cadence`, `coder`, `conductor`, `erato`, `flint`, `gem`, `gidget`, `hermes`, `iris`, `marcie`, `quill`, `scout`, `scribe`, `ticker`), unblocking `pgschema plan` `SQLSTATE 42704` (`role "athena" does not exist`) during staging installs while keeping all **430** grants on the 7 active cluster roles (`bootstrap_reader`, `graybeard`, `newhart`, `nova`, `openproject`, `openproject_user`, `victoria`) intact. Flagged (out of schema scope): `agent-install.sh` still installs the `hermes-comms-check` cron wrapper which re-execs `sudo -u hermes` against the now-dropped `hermes` PG role.
- **Regression suites & baseline calibration (`tests/retired_subagent_guard.py`, `tests/test_issue_885_*.py`, `tests/install/test_issue_881_immutable_fallback_sync.bats`, `memory/tests/test_issue_885_extract_memories_focus.py`, `tests/test_plan_reorder_issue_{864,866}.py`):** Added the calibrated shared guard helper and 42+ automated tests covering Suites A, B1, B2, C, D, and E (including Step 6 Cold Gauntlet fixes F-1..F-4 and permanent unfiltered `pgschema plan` regression `TC-885-DB-011b`), and updated `TC-866-030` managed-function floor (`94 -> 93`), `TC-866-022`/`TC-864-040` full-schema statement corpus floor (`> 3000 -> > 1000` for the `3,225 -> 1,143` reduction), and `TC-866-030`/`_applied_empty_schema` plan-step floor (`>= 2000 -> >= 900` for `~2,479 -> ~959`).
- **Active documentation audit (Step 9):** Aligned `README.md`, `database/schema-reference.md`, `cognition/focus/bootstrap-context/README.md`, `cognition/focus/bootstrap-context/docs/MANAGEMENT.md`, `cognition/docs/{delegation-context,installation,pitfalls,philosophy,multi-agent-addressing,agent-workflow-language,awl-getting-started,awl-quick-reference,quickstart,system-level-controls}.md`, `cognition/focus/agent-config-sync/README.md`, `cognition/focus/protocols/{agent-chat,code-docs-git-workflow,jobs-system}.md`, `cognition/focus/protocols/workflows/README.md`, `cognition/focus/protocols/workflows/getting-started/README.md`, `cognition/focus/templates/context-seed.md`, `cognition/README.md`, `memory/{README,INSTALLATION}.md`, `memory/skills/semantic-memory/SKILL.md`, `memory/docs/{DATABASE-ALIASING,agent-delegation-memory,database-schema-guide,fact-judgement-model,integration-overview}.md`, `motivation/{README,ARCHITECTURE}.md`, `psyche/README.md`, and `relationships/docs/web-of-trust.md` with the post-`#718`/`#885` `Focus[<Domain>]` architecture and `#881` immutable-target diagnostics.

### `nova-mind-memory` Off-Thread PK-Indexed Sweep, `v47` `event_zstd` Bomb Cap, Epoch-ms Timestamp Parsing & Per-Agent Maintenance Cron Stagger (nova-mind#882, SE #1677)

- **`session_nodes`-first channel discovery, PK-indexed per-session backward `.iterate()`, inline strict filtering & `v47` `event_zstd` 4 MiB decode (`memory/plugins/nova-mind-memory/src/sweep.ts`, `src/node-sqlite.types.d.ts`, `D1` + `F-1`):** Replaced `readMissedWindow`'s single `LEFT JOIN` `SCAN transcript_events` + `USE TEMP B-TREE FOR ORDER BY` query with two index-backed queries exported as `buildSessionDiscoverySql(hasUpdatedAt)` (`PRAGMA table_info(session_nodes)` `updated_at >= ?` pruning with legacy-schema fallback, inverted + positive channel `session_key` filter across `channel|direct|dm|group`, and `GROUP BY current_session_id` + `MIN(session_key)` fan-out dedupe) and `buildTranscriptScanSql(hasEventZstd)` (`WHERE session_id = ? AND message_role IN ('user','assistant') ORDER BY seq DESC` riding `PRIMARY KEY (session_id, seq)` autoindex `sqlite_autoindex_transcript_events_1` via `DatabaseSyncStatement.iterate()`). Breaks early on `!Number.isFinite(createdAt) || createdAt < cutoff` or `sessionQualifying >= 200` (`SWEEP_STORE_BATCH`), runs `JSON.parse` + strict inbound/outbound filtering inside the per-session scan loop (`F-1` noise-starvation fix so recent non-qualifying turns never starve older qualifying messages or buffer raw 4 MiB payloads), decompresses OpenClaw `v47` `event_zstd` blobs via `zlib.zstdDecompressSync` with `maxOutputLength: 4_194_304` (`EVENT_ZSTD_MAX_OUTPUT_BYTES`, 4 MiB decompression-bomb cap; corrupt/oversize blobs and both-`NULL` pruned navigation rows skip cleanly), and merges the globally newest `200` qualifying messages across sessions. Ambient type declarations for `DatabaseSyncStatement.iterate()` and `node:zlib` `zstdDecompressSync` were added to `src/node-sqlite.types.d.ts` without bumping `@types/node`.
- **Off-main-thread `node:worker_threads` SQLite scan with bounded timeout (`src/sweep.ts`, `D2`):** Moved the read-only `DatabaseSync` (`readOnly: true`, `timeout: 250`) sweep off the gateway main event-loop thread into a short-lived `Worker` (`eval: true` inline `SWEEP_WORKER_SOURCE` receiving single-sourced SQL via `workerData` so TypeScript Vitest and compiled `dist/*.js` execute identically), keeping the fast-path `existsSync(storePath)` check main-thread-cheap (zero worker spawn or warning on uninitialized stores) and enforcing configurable `workerTimeoutMs` (default `SWEEP_WORKER_TIMEOUT_MS = 15_000` ms) with `worker.terminate()` and warn-and-return-`[]` fallback. Live `nova-staging` `/readyz` max latency during a 5-pass sweep dropped to `19ms` (vs `45.1s` pre-fix main-thread freezes).
- **Epoch-ms & malformed `message.timestamp` resilience in `insertMissingTranscripts` (`src/sweep.ts`, `D3`):** Trims `String(message.timestamp ?? "")` before routing numeric/digit-string epoch-ms (`/^-?\d+(\.\d+)?$/` -> `Number(raw)`) vs ISO-8601 (`Date.parse(raw)`), validates `Number.isFinite(new Date(parsedMs).getTime())` (rejecting both `NaN` and finite-but-overflowing values such as `1e20` beyond ECMAScript's `±8.64e15` ms `Date` ceiling), and logs a secret-safe per-row skip warning (`runSweepPass` forwards `logger`) instead of throwing `RangeError: Invalid time value` and aborting Passes 2–5 (`dedupe`, `reflect`, `promote`, `intents`).
- **Deterministic per-agent `03:15–03:55 UTC` default maintenance cron stagger (`src/maintenance.ts`, `src/index.ts`, `D4`):** Added `resolveDefaultMaintenanceCron(agentId?)` (re-exported from `src/index.ts`), hashing trimmed non-empty agent IDs with `SHA-256` (`15 + Number(digest.readBigUInt64BE(0) % 41n)`) into `"<min> 3 * * *"` across `03:15–03:55 UTC` (`graybeard=19`, `victoria=34`, `nova-staging=36`, `nova=44`, `newhart=50` — collision-free across peers, clear of `02:00–02:45 UTC` SQLite backups, and cron-injection-immune because `agentId` never enters the cron expression). `registerService.start()` preserves explicit non-blank `config.dreaming.frequency` overrides verbatim (including `"0 3 * * *"`) and defaults to `resolveDefaultMaintenanceCron(resolveHostPeerDbAgent(config))`, while keeping `DEFAULT_MAINTENANCE_CRON = "0 3 * * *"` verbatim for blank/non-string inputs and existing suite compatibility.
- **26-test `#882` hermetic & live scratch-PG suites (`tests/TEST-CASES-ISSUE-882.md`, `memory/plugins/nova-mind-memory/vitest-tests/nova-mind-memory-issue-882-{sweep,live}.vitest.test.ts`):** Added 23 hermetic tests (`TC-882-001..006`, `008..013`, `015`, `017..025`, including `EXPLAIN QUERY PLAN` PK-index kill-check `TC-882-001` and hardened 4 MiB zstd bomb kill-check `TC-882-022`) and 3 live throwaway-PG (`nova_mind_882_*`) + canonical `v47` SQLite tests (`TC-882-007`, `014`, `016`) with zero edits to pre-existing suites, expanding `nova-mind-memory` `vitest-tests/` to **41 files (`324 passed, 1 skipped`)**.

### Channel-Bound Focus Agent Bootstrap, Host-Peer Memory Routing, Peer-DB `recommended_model_for_domain()` Wrapper & Library/Research Write-Guard Removal (nova-mind#718, nova-mind#876, nova-mind#858, nova-mind#810, SE #1673)

- **Channel-bound `^focus-<slug>` route-agent bootstrap in `db-bootstrap-context` (`cognition/focus/bootstrap-context/hook/handler.ts`, `nova-mind#718`):** Extended Focus composition beyond `:subagent:` spawns to dedicated channel-bound Focus route agents (`focus-library`, `focus-research`, `focus-law`, etc., matched case-insensitively via `matchFocusAgentId()`; bare `'focus'`, empty/whitespace `'focus-'`, and non-prefixed `'my-focus-library'` excluded) running on non-`:subagent:` channel sessions (`agent:focus-<slug>:discord:channel:<id>` via OpenClaw `RouteBindingSchema`) or spawned directly. Resolves `AGENT` bootstrap rows from the **host peer** (`resolveHostPeer()`, defaulting to `osUser` with multi-peer test seam `setHostPeerOverride()`), resolves domains with strict precedence **`Focus[...]` spawn label > `agent_domains` table assignment (`fetchFocusAgentDomains()`, e.g. `focus-law` -> `Delaware Law`, `Law`, `Texas Law`) > canonicalized slug** (never `NULL`, preventing host-peer orchestrator domain leakage, with case/separator canonicalization against `liveDomains` and order-preserving deduplication), fails closed on unknown slugs (`NOTICE` + `0` `DOMAIN`/`WORKFLOW` rows), excludes `HEARTBEAT.md` across both DB survivor filtering and `loadFallbackFiles(agentName, isFocusTurn)`, delivers discovery records (`FOCUS_SPAWNING` + `db:GENERATED/DOMAIN_INDEX.md`), and preserves native `db:<source>/<filename>` filenames when `!isSubagentSessionKey` vs `name: "AGENTS.md"` when `isSubagentSessionKey`.
- **Context-aware host-peer `<parent>_memory` routing across all 5 `nova-mind-memory` surfaces (`memory/plugins/nova-mind-memory/src/`, `nova-mind#876`):** Added `resolveDbAgentId()`, `AgentDbRegistry.resolveTurnDbAgentId()`, `isSubagentTurnSessionKey()`, `isFocusAgentId()`, and `resolveHostPeerDbAgent()` (`src/agent-db.ts`), hardened `resolveAgentDatabaseName()` with `Object.hasOwn(config.agentDatabases, agentId)` (`src/config.ts`, closing prototype-chain lookup bugs), consolidated `resolveAgentIdFromSessionKey(sessionKey)` derivation when `ctx.agentId` is omitted/blank (`F-1`, including forwarding `ctx.sessionKey` in `/dreaming`), and wired all 5 caller surfaces (`src/tools.ts` `memory_search`/`memory_get`, `src/intents.ts` `fireIntents`, `src/index.ts` `createIntentTool` + `before_agent_reply` maintenance claim + `/dreaming`, `src/flush.ts` `createMemoryFlushSaveTool`/`persistFlushNote`, and `src/capability.ts` `providerRuntime.open`). Unmapped `:subagent:` turns (`coder`, `gem`, `scribe`, `gidget`) and `^focus-*` agents (`focus-library`, `focus-research`, `focus-law`) redirect to the host peer's `<parent>_memory` pool **before** `AgentDbRegistry` entry indexing — eliminating `3D000` (`coder_memory`/`focus_library_memory`) errors and preventing `TC-430-086` physical DB identity collisions — while keeping `sessionAgentId` for `resolveReadScope` audience matching (`TC-430-025`) and intent/flush lineage (`nova_flush_notes.agent_id`), preserving `TC-430-027`'s single `context.authority` read site in `capability.ts`, honoring explicit `agentDatabases` overrides, and leaving direct peer convention helpers (`TC-430-031/033`) unchanged.
- **Peer-DB `public.recommended_model_for_domain()` wrapper & FDW recommendation migrations (`database/schema.sql`, `cognition/migrations/070_recommended_model_for_domain.sql`, `071_shared_domain_recommendation_grants.sql`, `nova-mind#858` Part 1):** Added standalone-safe `public.recommended_model_for_domain(p_domain text, p_tier text DEFAULT 'primary')` (`LANGUAGE plpgsql STABLE`) to `database/schema.sql` with `3x` `to_regclass` guards (`shared_domain_categories`, `shared_domain_category_members`, `shared_category_model_recommendations`) and SQL-injection-immune `RETURN QUERY EXECUTE ... USING p_domain, p_tier`, so standalone/zero-table installs (`TC-866-030`) compile and return `0` rows cleanly without FDW while FDW-wired peer DBs query live `shared_memory` domain/category recommendations directly from `<peer>_memory` without `42883` errors. Companion migration `070` (peer-DB route-guarded) creates the three `shared_domain_*` `postgres_fdw` foreign tables over `shared_memory_server` and installs the byte-identical wrapper; companion migration `071` (`shared_memory` route-guarded, `to_regrole`-safe) grants `SELECT` on `domain_categories`, `domain_category_members`, and `category_model_recommendations` to `nova`, `newhart`, `graybeard`, `victoria`, `nova-staging`, and `bootstrap_reader`.
- **Removal of legacy subagent-only `protect_library_writes()` / `protect_research_writes()` triggers (`database/schema.sql`, `database/pre-migrations/011-drop-library-research-write-guards.sql`, `nova-mind#810`):** Removed `protect_library_writes()`, `protect_research_writes()`, and all 14 `protect_library_*` (6) / `protect_research_*` (8) triggers from `database/schema.sql` and added idempotent, `to_regclass`-guarded pre-migration `011-drop-library-research-write-guards.sql` (required because `pgschema` applies are additive-only per `#498`) so host-peer Focus sessions (`Focus[Library]`, `Focus[Research]`, `focus-library`, `focus-research`) writing as `nova` no longer hit `42501` trigger denials. Security triggers `protect_bootstrap_context_writes_v2()` (peer `SOUL` protection), `protect_peer_agent_model_changes()`, and `protect_turn_context_writes()` remain 100% intact (`database/check_schema_manifest.py` `7/7` pass; `tests/test_plan_reorder_issue_866.py` `TC-866-030` managed function floor updated `95 -> 94` for the `-2 + 1` function delta).
- **50-case Focus Foundation test specification & regression suites (`tests/TEST-CASES-ISSUE-718-FOUNDATION.md`, `cognition/focus/bootstrap-context/hook/handler.test.ts`, `memory/plugins/nova-mind-memory/vitest-tests/nova-mind-memory-issue-876-*.vitest.test.ts`, `tests/test_issue_718_foundation_db.py`):** Added `TC-718-001..011`, `TC-876-001..010`, `TC-858-001..008`, `TC-810-001..008`, `TC-ADV-001..008`, and `TC-STG-001..005`: `handler.test.ts` reaches **61/61 passing tests**, `nova-mind-memory` `vitest-tests/` reaches **39 suites (`298 passed, 1 skipped`)**, and `tests/test_issue_718_foundation_db.py` adds 20 static, scratch-DB, and FDW-rehearsal pytest items.

### Targeted `env_loader.py` Secret Resolution & Removal of `load_openclaw_env()` from DB-Only Python Scripts (nova-mind#818, SE #1533)

- **Removed import-time `load_openclaw_env()` from DB-only Python scripts (`memory/scripts/proactive-recall.py`, `memory/scripts/dedup_helper.py`, `memory/scripts/confidence_helper.py`, `memory/templates/memory-maintenance.py`):** Eliminated sequential 13-key `nova-op item get --reveal` subprocess sweeps (~5.5s) from scripts that need only PostgreSQL (`pg_env.py` / `~/.pgpass`) and local Ollama (`embedding_config.py`), resolving 100% `turn-context` semantic-recall timeouts against `SPAWN_TIMEOUT_MS = 5000` and `memory-maintenance.py` crashes under minimal launcher `PATH`s. `memory/scripts/extract_memories.py` is now the sole Python production caller and passes `keys=["OPENROUTER_API_KEY"]`. (Shell scripts sourcing `memory/lib/env-loader.sh` are unchanged.)
- **Targeted `keys=[...]` resolution, skip-if-present short-circuit, per-process cache, `$HOME/.local/bin` fallback & warning-not-crash degradation (`memory/lib/env_loader.py`):** `load_openclaw_env(config_path=None, keys=None, timeout_s=15)` resolves only requested `keys` (preserving legacy full-map behavior when `keys=None`), short-circuits before opening the item map or probing `nova-op` when all requested keys are already non-empty in `os.environ`, caches resolved secrets per `(resolved_config_path, var_name)`, locates `nova-op` on `PATH` with fallback to `$HOME/.local/bin/nova-op`, enforces a per-call `timeout_s=15` timeout, degrades transient `nova-op` runtime/availability errors (missing binary, timeout, non-zero exit, empty output) to stderr-only warnings while preserving any already-present requested keys in the returned dict (`641ae4b`), and continues raising `RuntimeError` on structural item-map authoring errors (missing/unreadable map, malformed JSON, incomplete entry, `REPLACE_WITH_*` placeholders).
- **50-case `env_loader` regression suite & documentation sync (`memory/tests/test_env_loader.py`, `memory/tests/TEST-CASES-818.md`, `memory/docs/deployment-setup-guide.md`, `memory/INSTALLATION.md`, `ARCHITECTURE.md`):** Added Categories A–H (`TC-A1`..`TC-H3`, including Step-6 mixed-key regressions `TC-D3b`/`TC-D3c`, hermetic `proactive-recall.py` slow-stub subprocess timing `TC-B1`, and whole-repo caller sweep `TC-G3` alongside the 13 existing checks = `50 passed, 0 failed`), verified live on `nova-staging` (`TC-B2`), and synchronized active documentation across `memory/`, `cognition/`, `relationships/`, `motivation/`, and root `ARCHITECTURE.md`.

### `nova-mind-memory` Live Cutover Fixes: `AgentToolResult` Envelope, Zero-Eager-Pool CLI Lifecycle, DB `memory_type_priorities` Ranking & Installer `0600` / Backup Hygiene (nova-mind#869, SE #1668)

- **`AgentToolResult<TDetails>` `{ content, details }` envelope across all 4 registered tools (`src/tool-result.ts`, `src/plugin-types.ts`, `src/tools.ts`, `src/index.ts`, `src/flush.ts`, Unit A):** Added `jsonToolResult(payload)` returning OpenClaw `2026.12.13`'s required `{ content: [{ type: "text", text: JSON.stringify(payload) }], details: payload }` two-key envelope, narrowed `AnyAgentTool.execute` and exported `createIntentTool.execute` to `Promise<AgentToolResult<unknown>>` at compile time (`CP-3`), and wrapped every return path across `memory_search` (2), `memory_get` (3), `intent` (6 return expressions / 7 logical paths), and `memory_flush_save` (6, adding `CP-1` `deps?: { persistFn?: typeof persistFlushNote }` testability seam). Resolves Code Mode `TypeError: w.content is not iterable`, activity-recorder `tool_recording_failed` `ZodError` (`details.result.content:invalid_type`), and `wrapPersistenceTool` / `isToolResultError` compaction-flush failure classification (`details.status` / `details.error`).
- **Zero-eager-pool CLI lifecycle, `api.lifecycle.onDispose`, in-flight pool drain & typed CLI error codes (`src/index.ts`, `src/agent-db.ts`, `src/cli.ts`, Unit B):** Moved the three registration-time fire-and-forget DB loops (`openForAgent`, `loadMaintenanceState`, `importMemoryCoreIntents`) out of bare `register(api)` into `registerService.start()` (ahead of `if (!ctx.getCron) return;`, matching bundled `memory-core`), wired `api.lifecycle?.onDispose?.(() => registry.closeAll())`, updated `AgentDbRegistry.closeAll()` to snapshot and await `Promise.allSettled(inflight)` on `inflightOpens` before calling `entry.pool?.end()` (and clear `typePriorities`), and mapped `AgentDatabaseUnavailableError` → `"db_unreachable"` and `AgentDatabaseFailedClosedError` → `"db_failed_closed"` in `classifyCliError()`. Cuts `openclaw memory status|search|index` natural CLI exit latency from `30–37s` (`idleTimeoutMillis` socket hang across OpenClaw's 3 CLI plugin-registry loads) to `<5s` with `0` lingering `pg_stat_activity` connections.
- **Per-agent PostgreSQL `memory_type_priorities` loading, 60s TTL cache & config override precedence (`src/agent-db.ts`, `src/search.ts`, Unit B):** `AgentDbRegistry.typePrioritiesFor(agentId)` loads `SELECT source_type, priority::float8 AS priority FROM memory_type_priorities` per agent with a 60-second TTL cache (`TYPE_PRIORITIES_TTL_MS = 60_000`), validating each row to ignore malformed/negative/non-finite entries, skipping on `corpus: "sessions"`, and catching `42P01` (missing table) / `42501` (permission denied) inside `withAgent` to degrade cleanly to `{}` while keeping `health()` `"ready"`. `searchMemory` merges `effectivePriorities = { ...dbPriorities, ...params.config.memoryTypePriorities }` so `openclaw.json` `memory_type_priorities` overrides take precedence over DB rows (including `0.0` zero-weight suppression).
- **Installer `0600` `openclaw.json` mode enforcement & post-validate `.backup-*` cleanup (`memory/scripts/enable-hooks.sh`, `agent-install.sh`, Unit C):** `enable-hooks.sh` creates backups via `install -m 600`, enforces `chmod 600 "$CONFIG_FILE"` on update and rollback, validates via `OPENCLAW_CONFIG_PATH="$CONFIG_FILE" openclaw config validate` when `openclaw` is present (restoring byte-for-byte at `0600` and removing `$BACKUP_FILE` on failure), and deletes `$BACKUP_FILE` immediately on validation pass (`UNIVERSAL/CONFIG_SAFETY`). `agent-install.sh` adds `_enforce_openclaw_config_mode()` (`chmod 600 "$1"`) across every `openclaw.json` write and restore site, remediating drifted `0664` configs and preventing `.tmp` + `mv` widening under `umask 0002`.
- **Expanded Vitest, BATS & live `:18820` Code Mode suites (`memory/plugins/nova-mind-memory/TEST-CASES-ISSUE-869.md`, `vitest-tests/nova-mind-memory-issue-869-*.vitest.test.ts`, `tests/install/test_nova_mind_memory_install_869.bats`):** Migrated all 5 tool-calling existing Vitest files (`c2`, `c6a`, `c9b-live`, `c10a`, `c10a-live`) to `expectAgentToolResult` and added 3 new Vitest suites + 1 BATS suite (`TC-869-001`..`019`; 6/6 Step 6 mutants killed), bringing `nova-mind-memory` `vitest-tests/` to **37 passed suites (`281 passed, 1 skipped`)**, installer BATS to **`18/18`** (`test_nova_mind_memory_install_869.bats` `9/9` + `test_nova_mind_memory_install_430.bats` `9/9`), and live `nova-staging` `:18820` OpenClaw `2026.12.13` Code Mode turn verification (`memory_search` `7.7774x` DB priority ratio, `memory_get`, `intent`, `0` journal errors).

### Plan Reorderer Same-Table `CREATE TABLE` -> `ALTER TABLE` Edges, Implicit `SERIAL`/`IDENTITY` Sequence Dependencies & Independent AST Invariant Self-Check (nova-mind#866, SE #1664)

- **Same-table `CreateStmt -> AlterTableStmt` hard ordering & `object_to_statement` provider priority (`database/plan_reorder.py`, Gap A):** `analyze_statement()` now records `creates_table` on `CreateStmt` and `alters_table` on non-`DROP`, non-`AT_ChangeOwner` `AlterTableStmt` while keeping `defines`/`refs` unchanged for backward compatibility (`TC-04`, `TC-18a..d`, `TC-56`, `TC-59`). `_build_statement_graph()` excludes `is_drop=True` statements from `object_to_statement` (routing drops exclusively to `object_to_drop_statement`), gives the earliest non-`DROP` `CreateStmt` priority over any earlier `AlterTableStmt` for the `table:<t>` provider slot (so `COMMENT ON TABLE`, `GRANT ON TABLE`, `CREATE INDEX [CONCURRENTLY]`, and cross-table FK circularity breakers resolve to table creation rather than an earlier `ALTER`), and emits hard non-relaxable `create_idx -> alter_idx` edges across transaction and `CREATE INDEX CONCURRENTLY` group barriers (eliminating `42P01 relation "<t>" does not exist` when a table `DEFAULT` moves `CREATE TABLE` into a later group, as uncovered by Graybeard's 37-group `G1..G37` topological audit on `graybeard_memory`). Also guards `GrantStmt` `privileges == None` iteration so `REVOKE ALL` / `GRANT ALL PRIVILEGES` never raise `TypeError`.
- **Implicit `SERIAL` / `GENERATED ... AS IDENTITY` sequence `defines` & byte-exact PostgreSQL 16 `makeObjectName` (`database/plan_reorder.py`, Gap B):** `_column_auto_sequence_name(table, coldef)` emits `table:<seq>` defines on both `CreateStmt` and `AlterTableStmt` (`AT_AddColumn`) for unqualified or `pg_catalog`-qualified `serial` / `smallserial` / `bigserial` / `serial2` / `serial4` / `serial8` columns and `CONSTR_IDENTITY` (`GENERATED {ALWAYS | BY DEFAULT} AS IDENTITY`) constraints — explicitly avoiding `pglast v6.16`'s `ColumnDef.identity == '\x00'` trap (`bool('\x00') == True` on every ordinary column). Sequence names are derived via `_pg_make_object_name(table, col, 'seq')`, reproducing PostgreSQL 16 `src/backend/commands/indexcmds.c` `makeObjectName` byte-for-byte (`avail = 58` UTF-8 byte-decrement loop trimming the longer part with ties trimming `name2`, followed by a post-loop `pg_mbcliplen` UTF-8 character-boundary clip, verified 100% against a live PostgreSQL 16 `pg_get_serial_sequence` oracle) so all 1,253 sequence `GRANT`/`REVOKE`/`COMMENT`/`ALTER OWNER`/`ALTER SEQUENCE` followers across `database/schema.sql`'s 91 implicit sequences order after table/column creation.
- **Strengthened `validate_plan_invariants()` independent AST self-check parity (`database/plan_reorder.py`):** Re-parses flattened plan steps directly from raw `pglast` ASTs — independent of `creates_table`/`alters_table` analyzer metadata — to verify (i) every non-`DROP` `OBJECT_TABLE` `AlterTableStmt` (including `AT_ChangeOwner`) appears strictly after any non-`DROP` `CreateStmt` for that table, and (ii) every `OBJECT_SEQUENCE` `GrantStmt` / `RevokeStmt` / `CommentStmt` / `AlterOwnerStmt` / `SecLabelStmt`, `ALTER SEQUENCE ... OWNER TO` (parsed by `pglast v6.16` as `AlterTableStmt` carrying `objtype = OBJECT_SEQUENCE`, `QA Defect 1`), and `AlterSeqStmt` (`OWNED BY` / `RESTART`) targeting an implicitly created sequence appears strictly after its defining `CreateStmt` or `AT_AddColumn`.
- **Expanded 6-file `plan_reorder` suite & zero-table scratch-DB apply gate (`tests/test_plan_reorder_issue_866.py`, `tests/TEST-CASES-ISSUE-866.md`):** Added 42 pytest items covering all 20 designed test cases (`TC-866-001`..`044`, including hardened `TC-866-003` cross-table FK circularity kill-check [`QA Defect 2`], live PG 16 `pg_get_serial_sequence` 63-byte BVA & multi-byte UTF-8 truncation oracle `TC-866-014`, full 3,240-statement natural & reversed `database/schema.sql` invariant verification `TC-866-022`, and live zero-preexisting-application-table full-`schema.sql` scratch-DB `pgschema plan -> reorder -> strip -> apply` + second-plan idempotency gate `TC-866-030`/`031`). Full 6-file Python `test_plan_reorder*.py` regression suite increases from 5 suites / 147 passing tests to **6 suites / `189 passed, 1 skipped`** (`39 passed, 3 skipped` offline on `test_plan_reorder_issue_866.py` with `PGPORT=1`) alongside **`19/19`** BATS (`tests/install/test_plan_reorder_exit_codes.bats`).

### Plan Reorderer SQL/PLpgSQL Function Dependencies, `RETURNS TABLE` Identity, Multi-Overload Resolution & SCC Soft Cycle-Breaking (nova-mind#864, closes nova-mind#862, SE #1661)

- **Generic `pglast` AST traversal, query-scope isolation & CTE / set-op / lateral extraction (`database/plan_reorder.py`, `#864`):** Replaced `_ReferenceExtractor._visit_children`'s hardcoded 24-attribute tuple with generic `pglast.ast.Node` attribute iteration, filtering built-in/extension names on `ColumnDef.typeName` (`_BUILTIN_COLUMN_TYPE_NAMES`) so custom enum/domain columns emit `type:<name>` edges while plain `text`/`serial`/`vector` columns preserve `TC-04`/`TC-59`. Resets `table_stack` per non-setop `SelectStmt` (restoring outer scope on exit) for `SubLink`/`RangeSubselect` scope isolation; traverses set operations (`UNION`/`INTERSECT`/`EXCEPT` `larg`/`rarg`), `windowClause`, `valuesLists`, and isolated `lockingClause`; registers `WITH`/`WITH RECURSIVE` CTE names in two passes across both `SelectStmt` and DML (`InsertStmt`/`UpdateStmt`/`DeleteStmt`/`MergeStmt`) before visiting CTE bodies; pushes `None` sentinels and registers non-table aliases for `RangeFunction` (`FROM get_agent_skills(...)`, `CROSS JOIN LATERAL`), `RangeSubselect`, and CTE `RangeVar`s; and cleanly shadows/unshadows real-table aliases vs non-table bindings (`QA Defect 2`).
- **Full `PLpgSQL_expr` body extraction & non-lowercase `LANGUAGE` fallback probe (`database/plan_reorder.py`, `#864`):** `_extract_plpgsql_refs` walks every `PLpgSQL_expr` outside `PLpgSQL_stmt_dynexecute` (`TC-58` preserved) across `parseMode == 0` (raw SQL: `execsql`, `PERFORM`, `RETURN QUERY`, `FOR-in`), `parseMode == 2` (`SELECT <expr>`: `RETURN`, `IF`/`ELSIF`, `EXIT WHEN`), and `parseMode in (3, 4)` (`SELECT <rhs>` after `:=`), suppressing PL/pgSQL datum `refname`s (`NEW`, `OLD`, `FOUND`, parameters, `DECLARE`d variables/records) as non-table aliases. Normalizes `func_language` to lowercase and falls back to `_plpgsql_probe` when `pglast.parse_plpgsql` silently returns a contentless tree on non-lowercase spellings such as `LANGUAGE "PLPGSQL"` or `LANGUAGE PLPGSQL` (`QA Defect 1`).
- **Input-only function signature identity for `RETURNS TABLE(...)` & `OUT` parameters (`database/plan_reorder.py`, `#864`):** `_function_identity_from_create` excludes `FUNC_PARAM_OUT` (`'o'`) and `FUNC_PARAM_TABLE` (`'t'`) parameters so `RETURNS TABLE(...)` and `OUT`-parameter functions (e.g. `get_agent_skills(text)`, `roll_d100()`, `get_next_coder_issue()`) match PostgreSQL's input-argument `ObjectWithArgs` identity in `COMMENT ON FUNCTION`, `GRANT`, `ALTER FUNCTION ... OWNER TO`, and `DROP FUNCTION`, while retaining custom `type:<name>` dependencies on `OUT` and `RETURNS TABLE` column types.
- **Multi-overload call fan-out, `DROP FUNCTION` bare-name reverse edges & Tarjan SCC soft cycle-breaking (`database/plan_reorder.py`, `#864`):** `simple_func_to_statements` fans bare `function:<name>` call sites out to every overload defined in the plan (skipping self-edges) instead of collapsing 2+ overloads to `""`, and `DROP FUNCTION` reverse-dependency resolution matches bare `function:<name>` entries in `obj_deps`. Edges backed solely by a `LANGUAGE plpgsql` body calling `function:*` are classified as `soft_edges`; when Kahn's topological sort stalls, iterative Tarjan SCC decomposition (`_tarjan_sccs`) relaxes **only** SCC-internal soft edges (prioritizing exit-node edges so the entire cycle orders before external downstream dependents), keeping hard cycles (`LANGUAGE sql`, views, tables, FKs, types) fatal with `CycleError` (exit `4`), enforcing exact SCC-scoped parity in `validate_plan_invariants()`, and rejecting non-dict steps or non-string `sql` fields cleanly with `PlanFormatError` (exit `2`) in `_validate_plan()`.
- **Self-contained `TC-42` fixture (`#862`) & non-`nova` user test portability (`tests/test_plan_reorder_issue_864.py`, `tests/test_plan_reorder_chunk2.py`, `tests/test_plan_reorder_invariants.py`, `tests/install/test_plan_reorder_exit_codes.bats`, `tests/TEST-CASES-ISSUE-864.md`):** Added 43 pytest items (`TC-864-001`..`055`, including full 3,240-statement `database/schema.sql` reorder/invariant validation and live scratch-DB reproduction of the SE #1657 Stage 3 `graybeard_memory` apply failure); made `test_tc42_validate_invariants_catches_stranded_view` (`#862`) self-contained over checked-in `fixtures/plan_reorder/pgschema-debug-plan-r2.json` with zero external host paths; and fixed hyphenated non-`nova` user (`nova-staging`) harness portability (`_sql_ident()`, `PermissionError`-safe `STAGING_PLAN.exists()`, and `TEST_PGUSER="${PGUSER:-$(whoami)}"` with `psql -w`/`createdb -w`/`dropdb -w` in BATS).

### Installer Plan Gate, Peer-Shadowed View Detection & Event-Trigger Exclusions (nova-mind#838, SE #1657)

- **Ownership-gated `SECURITY DEFINER` & literal/comment-masked superuser scan (`database/plan_check_superuser.py`, Defect 1):** Removed the unconditional `SECURITY DEFINER` regex halt. Added `_mask_sql_literals()` (single-pass masking of `$$ ... $$` / `$tag$ ... $tag$` bodies, `''`-aware single-quoted literals with `LANGUAGE '<lang>'` preservation, `--` line comments, and `/* ... */` block comments) so pre- and post-body clauses are scanned without false positives inside function bodies. Unconditional superuser-only halts now target `CREATE EXTENSION`, `CREATE SERVER`, `CREATE USER MAPPING`, `CREATE EVENT TRIGGER`, `RETURNS [SETOF] [pg_catalog.]"event_trigger"`, untrusted `LANGUAGE c` / `internal`, and `SECURITY DEFINER` with a `LANGUAGE` outside `{sql, plpgsql}`. Trusted-language (`sql` / `plpgsql`) `SECURITY DEFINER` functions and procedures are allowed when catalog lookup confirms `owners == []` (on `CREATE` / `CREATE OR REPLACE`) or every existing overload is owned by `db_user`, failing closed whenever any overload is owned by another role, `db_user`/resolver is absent, or the catalog is unreachable.
- **`CREATE OR REPLACE` on missing targets & table-scoped trigger ownership (`database/plan_check_superuser.py`, `database/strip_destructive.py`, Defect 2):** `CREATE OR REPLACE FUNCTION | PROCEDURE | VIEW` steps whose target does not yet exist (`owners == []`) are allowed as plain `CREATE`s owned by `db_user`. Added `procedure`, `view.comment`, and `function.comment` category mappings across both `plan_check_superuser.py` and `strip_destructive.py`. Trigger steps never bypass ownership via `_is_create_only()`: both helpers resolve `(schema, table, trigger)` via table-scoped `pg_trigger` lookups (3-part path required in the gate), and `plan_check_superuser.py` judges missing `CREATE [OR REPLACE] TRIGGER` steps by their parent relation owner (`relkind IN ('r','p','v','m','f')`) or an earlier same-plan `CREATE TABLE | VIEW | MATERIALIZED VIEW` (`_relations_created_in_step()`), failing closed on `DROP`/`ALTER`/`COMMENT` against missing triggers or malformed plan documents (`_validate_plan_document()`).
- **Peer-shadowed `schema.sql` `VIEW` detection & dual-section `relkind='f'` ignore injection (`database/detect_peer_shadowed.py`, `database/inject_peer_shadowed_ignores.py`, `agent-install.sh`, Defect 3):** `detect_peer_shadowed.py` now extracts top-level `CREATE [OR REPLACE] VIEW` declarations alongside `CREATE TABLE` from literal-masked `schema.sql` (failing closed with exit `2` if neither is extractable), matching `schema.sql` `TABLE`s against target `relkind IN ('f','v')` and `schema.sql` `VIEW`s **only** against target `relkind = 'f'` (`FOREIGN TABLE`, e.g. `ai_model_param_issues` on federation peers — leaving normal local `relkind = 'v'` views managed by `pgschema`), and includes `"declared": "TABLE" | "VIEW"` in JSON output. `inject_peer_shadowed_ignores.py` injects `relkind = 'v'` into `[views]` only and `relkind = 'f'` into **both** `[tables]` and `[views]` in the scratch `.pgschemaignore`. `_resolve_peer_shadowed_relations()` in `agent-install.sh` now defaults `PGHOST="${PGHOST:-/var/run/postgresql}"` so hosts without an exported `PGHOST` do not fail under `set -u`.
- **Event-trigger exclusions & `notify_schema_change()` removal (`database/.pgschemaignore`, `database/.pgschemaignore-peer`, `database/schema.sql`, Scope Item 4):** Excluded superuser-only `RETURNS event_trigger` functions `"audit_soul_protect_*"` (DBA-installed out-of-band) and `"notify_schema_change"` (`nova_memory`-local schema-dumper helper) under `[functions]` in both ignore files, and removed `notify_schema_change()` from `database/schema.sql` (`motivation_d100` and `roll_d100()` retained; `check_schema_manifest.py` 7/7 pass).
- **Automated installer plan-gate suites (`tests/test_issue_838_plan_gate.py`, `tests/install/test_issue_838_plan_gate.bats`, `tests/TEST-CASES-ISSUE-838.md`):** Added pytest and BATS suites covering all four defect areas plus updated peer-shadowed and SE #1231/#743 BATS regression suites.

### nova-mind-memory: R4-1 — c8b unit hermeticity + `stop()` teardown-always-finally (nova-mind#860, nova-mind#430)

- **c8b unit hermeticity (`10e9e0f`):** Fixed the `c8b` `register()`/`before_agent_reply` test that ran without `vi.mock('pg')`, opening real `pg.Pool` connections to `nova_memory` and spawning `extract_memories.py` once D5 enabled ESM `child_process.spawn`. `c8b` now uses `vi.mock('pg')` `FakePool` with an in-test module-graph proof, scratch overrides for `NMM_SESSION_STORE_PATH_OVERRIDE` / `NMM_INTENTS_STORE_PATH_OVERRIDE`, and `/bin/false` extractor overrides. Verified across all 34 test files with live `pg_stat_activity` sampling showing zero suite-caused `nova_memory` connections.
- **`stop()` teardown resilience (`src/index.ts`):** Wrapped `await schedulerHandle.stop()` / legacy `cancel()` inside `try { ... } finally { schedulerHandle = undefined; await registry.closeAll(); }` so connection pools always close even when scheduler teardown rejects.

### Batch S1 & S2: OpenClaw v2026.12.13 live staging fixes across nova-mind-memory, memory-extract & installer (nova-mind#860, closes nova-mind#841)

Fixes all 13 defects surfaced during Workflow 34 live OpenClaw v2026.12.13 staging verification on `nova-staging`:

- **D1 — Retired `agents.defaults.heartbeat` installer writes removed (`agent-install.sh`, closes `nova-mind#841`, TC-430-INST-002):** Removed the `.agents.defaults.heartbeat` config injection block (retired in OpenClaw 2026.11.5 under `#824`/`#1538` when heartbeats moved to automations; rejected at boot on OpenClaw 2026.12.13 with `status=78/CONFIG: Unrecognized key: heartbeat`). Replaced with a read-only warning when an existing `openclaw.json` still carries the stale key. Also resolved 4 pre-existing `shellcheck` warnings in `shell-install.sh`.
- **D2 — Plugin retirement shutdown (`nova-mind-memory/src/index.ts`, TC-430-124/125):** `stop()` awaits `schedulerHandle.stop()` (the OpenClaw 2026.12.13 SDK scope handle, keeping `cancel?.()` as a legacy mock fallback) and `registry.closeAll()`, eliminating 90s `TimeoutStopSec` shutdown hangs.
- **D3 — Non-bundled hook access seed (`agent-install.sh`, `config.example.json`, `README.md`):** `_nova_mind_memory_config_edit` seeds `plugins.entries["nova-mind-memory"].hooks.allowConversationAccess = true` (preserving explicit operator values) so OpenClaw 2026.12.13 admits `before_prompt_build` and `before_agent_reply` for the non-bundled plugin.
- **D4 — `CronService.add` & owner-required handling (`src/maintenance.ts`, TC-430-049/050):** `reconcileMaintenanceCron` calls `cron.add(desired)` (the real `CronService` method, not `create`) and treats `AGENT_SELECTION_REQUIRED` as a clean owner-required outcome.
- **D5 — ESM `child_process.spawn` in Pass 1 replay (`src/sweep.ts`, TC-430-051/052):** Replaced in-function CJS `require("node:child_process")` (which threw `require is not defined` under `"type": "module"`) with a top-level ESM `spawn` import.
- **D6 — Canonical SQLite store path & `OPENCLAW_STATE_DIR` parity (`src/intents.ts`, `src/sweep.ts`, TC-430-046):** Dropped the bogus `state/` segment from `resolveMemoryCoreStorePath` so both intent import and Pass 1 sweep resolve `<stateDir>/agents/<agentId>/agent/openclaw-agent.sqlite` identically.
- **D7 — Outbound dead-letter CHECK & `unreplayable` status (`memory-extract/src/extraction.ts`, `database/schema.sql`, migration `098`, TC-430-068):** Widened `extraction_failures_failure_reason_check` with `'outbound_send_failed'` (migration `098_extraction_failures_outbound_send_failed.sql`) and set `status = 'unreplayable'` on failed outbound sends so outbound assistant replies are never replayed into the inbound Python extractor (`#748` item 3).
- **D8 — Validated staged config commit (`agent-install.sh`, TC-430-INST-003):** Added `_commit_staged_config` (mode-`0600` backup, atomic `mv`, `OPENCLAW_CONFIG_PATH="$cfg" openclaw config validate`, restore on failure, immediate backup deletion on pass) and called it across all three `_wire_memory_extract_secretref` return paths so fresh hosts without `op_openrouter` no longer drop the `memory-extract` plugin registration; conditionally appends `"memory-extract"` to `plugins.allow` when already an array.
- **D9 — `flush_note:<flush_id>` round-trip in `memory_get` (`src/get.ts`, TC-430-062/096):** `memory_get` parses and renders `flush_note:<flush_id>` from `nova_flush_notes` under `owner-private`/`operator` scope (denied with `not_found` to conversation audiences), completing `memory_search` → `memory_get` round-trips for pre-compaction flush notes.
- **D10 — Retry-safe post-dedupe `channel_sessions.message_count` (`memory-extract/src/extraction.ts`, TC-430-070/071):** Moved `message_count + 1` out of the `channel_sessions` upsert (which starts fresh sessions at `0`) into a gated `UPDATE` executed **only** when `INSERT INTO channel_transcripts ... ON CONFLICT DO NOTHING RETURNING id` inserts a new row, preventing retried deliveries from inflating counts on both inbound and outbound paths.
- **D11 — Confirmed `review_pattern` wording in Pass 4 lessons (`src/passes.ts`, TC-430-055):** `runPromotePass` prefers F3's confirmed reasoning-model statement (`review_pattern || reflection || lessonTextForTheme`) when `maintenance.promoteLessons` is enabled.
- **D12 — `/dreaming` target agent resolution & post-toggle status (`src/index.ts`, TC-430-057/058):** Resolves `ctx.agentId ?? first agentDatabases key ?? OS user ?? "main"` and formats status after applying `on`/`off` toggles.
- **D13a & D13b — CLI stdout/pool teardown, default `agentDatabases` seed & standalone pre-migration `010` (`src/cli.ts`, `agent-install.sh`, `database/pre-migrations/010-ensure-bootstrap-priority-rank.sql`, TC-430-017/018):** `openclaw memory status|search|index` writes to `process.stdout` (supporting `--json | jq`) and runs `registry.closeAll()` in `finally`; `_nova_mind_memory_config_edit` seeds `config.agentDatabases[$AGENT_NAME]` and validates with `OPENCLAW_CONFIG_PATH`; pre-migration `010` idempotently adds `priority_rank` on regular (`relkind = 'r'`) bootstrap tables in standalone non-FDW staging DBs before `pgschema` builds Focus v3 unique indexes (refusing `shared_memory`, where migration `069` owns the column).

### nova-mind-memory: H1 — installer wiring, `verify_config` & BATS suite (nova-mind#430)

- **`_install_nova_mind_memory_plugin` (`agent-install.sh`, `33d7d55`):** Builds TypeScript in `memory/plugins/nova-mind-memory`, deploys clean `dist/` + runtime-only dependencies to `~/.openclaw/extensions/nova-mind-memory`, runs plugin migrations in autocommit `psql -f` mode, updates `openclaw.json` via `_nova_mind_memory_config_edit` with canary/rollback-safe `plugins.slots.memory` precedence (`NOVA_MIND_MEMORY_SLOT` override → preserve existing non-empty slot → default `"nova-mind-memory"` on fresh installs) and conditional `plugins.allow` append, and checks artifacts/config/active-slot in `verify_config()`.
- **Installer BATS coverage (`tests/install/test_nova_mind_memory_install_430.bats`):** Hermetic runtime-only build verification, fresh vs rollback/prod slot precedence, `NOVA_MIND_MEMORY_SLOT` override, and live throwaway-DB autocommit migration idempotency.

### nova-mind-memory: OpenClaw 2026.12.13 harness sync & Zero-Anthropic schema purge (#1043989, nova-mind#430)

- **Zero-Anthropic policy (`9e5119f`, `#1043989`):** Replaced the `anthropic/*` example model slug in `openclaw.plugin.json`'s `reflection.reviewModel` description with `'google/gemini-4-carbon'` following the 2026-12-13 ecosystem-wide Anthropic removal.
- **OpenClaw 2026.12.13 `tool-surface-plan.ts` sync (`4334b80`):** Updated `TC-430-021` to support both 2026.12.13's `directToolNames.push("web_fetch", "memory_search", "memory_get")` and pre-12.13 literal array shapes; documented upstream `nova-openclaw#281` (`agentprofiles` ESM-only exports under `tsx` in `memory-core` source child boots).

### nova-mind-memory: F1, F3, G1 & G2 — conversation-audience public facts & reviewed theme reflections (nova-mind#430)

- **F1 — Privacy-filtered `PUBLIC` facts for conversation audiences (`6c23c11`, I)ruid ruling 2026-12-05):** Closed an unscoped `searchMemory` conversation leak and implemented fail-closed conversation fact search across both `memory_search` and `providerRuntime`: conversation audiences read `entity_facts` with `visibility = 'public'` (keyword-ranked, zero Ollama calls) plus own-session `channel_transcripts`. `visibility = 'trusted'` is excluded by default behind `conversation.admitTrustedFacts` (default `false`); `'private'` (even with `privacy_scope`), `NULL` visibility, and unmarked `memory_embeddings`/`nova_flush_notes` remain excluded.
- **F3 — Keyword candidate detector + reasoning-model strict-JSON review (`61d1a9c`, `31b98b3`, migration `097`, I)ruid ruling 2026-12-05):** Pass 3 keyword co-occurrence clusters now emit candidates reviewed via `api.runtime.llm.complete()` (`reflection.reviewModel` defaulting to agent primary model, `reviewCapPerCycle` default `5`; zero candidates = zero LLM calls). Migration `097_reflection_review.sql` adds `review_status` (`pending` | `confirmed` | `rejected`), `review_model`, `review_pattern`, `review_rationale`, and `review_attempts` (bounded at 3 retries before `rejected`, never auto-accepted).
- **G1 & G2 — Confirmed-only promotion live proof & `reflectionStall` health detail (`9e02858`, `b592eae`):** Live throwaway-DB test proving Pass 4 promotes **only** `review_status = 'confirmed'` reflections; when `api.runtime.llm` is absent, `health()` surfaces `details.agents.<id>.reflectionStall` as an auto-clearing non-fatal detail without degrading core search status.

### nova-mind-memory: QA Step-6 loop-backs D1–D9 & E1–E2 (nova-mind#430)

- **D1 & E1 — IVFFlat empty-table canary (`587c2a5`, `a791014`, TC-430-137):** One-time read-only per-process/per-DB rolled-back probe at pool open (`NMM_IVFFLAT_CANARY=off` opt-out) detecting degenerate centroids on IVFFlat indexes built over empty tables, marking `health()` `degraded` with `REINDEX INDEX CONCURRENTLY idx_memory_embeddings_vector` remediation, fixing all-degraded aggregate `health()` reporting (`degraded` rather than `unavailable`), and proving exact single-probe caching.
- **D2, D3, D7 & E2 — Regression guards & hermetic unit mocks (`ba94f16`, `012410e`, `b3b1194`, `1742529`):** Synchronous `resolveFlushPlan()` non-Promise guard; `registerCli` `{ commands: ["memory"] }` metadata guard; byte-identical SHA-256 `memory_get` full-field rendering parity; hermetic `vi.mock('pg')` replacement in `c11a`.
- **D9 (QA step 6) — `memory-extract` signal-listener registry (`0df9021`):** Process-global `__nmeLifecycleHandlers` registry removes `SIGTERM`/`SIGINT`/`beforeExit` listeners across module reloads and `stopLifecycleTimers()`, eliminating `MaxListenersExceededWarning`.
- **D4–D6 & D8 (QA step 6) — Test/CI documentation alignment (`fe09278`, `06f2093`, `4745801`, `e463120`):** Documented `TC-430-089/090` capability-surface substitution (`nova-mind#851`), updated `ci/run-latency-gates.sh` post-C14 green benchmarks, and clarified `TC-430-114` `ENV -> postgres.json -> defaults` resolution.

### nova-mind-memory: C13a, C13b & C14 — dual-host CI, production-scale latency gates & KNN-split hybrid search (nova-mind#430)

- **C13a & PID-liveness passfile sweep (`94ef951`, `88378f6`, TC-430-091):** Added `ci/run-dual-host.sh` running `tsc`, unit/live suites, and both host-worktree harnesses under `MemoryMax=2G`, plus PID-tagged mode-`0600` passfiles (`.pgpass.<pid>.<token>`) with dead-PID / `>15m`-mtime pre-sweeps and guaranteed signal-trap cleanup.
- **C13b & C14 — Production-scale latency gates & KNN-split `ivfflat` + GIN FTS (`ecbee59`, `c274cf9`, migration `096`, TC-430-119..123):** Added `ci/run-latency-gates.sh` against production row counts (119,845 `memory_embeddings`, 22,044 `entity_facts`, 45,770 `channel_transcripts`). Replaced full-table hybrid scans with index-assisted KNN vector limbs (`ORDER BY embedding <=> $2 LIMIT $4`, `ivfflat.probes = 10`) + GIN full-text keyword limbs (`096_content_fts_gin.sql`, built `CONCURRENTLY`) merged in JS (`mergeHybridLimbs`), reducing `TC-430-119` search p95 from **1,330 ms to 178 ms** (p50 131 ms; `TC-430-120` `memory_get` p95 1 ms; `TC-430-122` 3-agent concurrent p95 191–231 ms) with all five gates passing and 10/10 clustered `recall@10`.

### nova-mind-memory: C12b-2 — in-worker parity, CLI reason codes, live fs-watch & load-shape proofs (nova-mind#430)

- **Lockfile hygiene (`66e49ce`):** Standardized on `package-lock.json` (`npm ci`) with `pnpm-workspace.yaml` `allowBuilds`/`onlyBuiltDependencies` for `pnpm >= 11`.
- **In-worker `memory-core` parity (`8c0a483`):** Un-skipped `TC-430-076b/089/090` via `memoryCoreRuntimeSearch()` in-worker capability-surface execution.
- **Secret-safe CLI error codes (`de2b874`):** Added `classifyCliError()` so `openclaw memory status|index` emit stable reason codes (`db_unreachable`, `db_auth_failed`, etc.) rather than raw `pg` driver error text containing host/port or usernames.
- **Live extractor parity, `fs.watch`, load-shape & TCP collision tests (`e0f870b`..`9abd12f`):** Matched `resolveExtractorCommand()` to `memory-extract`'s venv/config Python resolution (`ca1d551`); validated `stopReason='stop'` outbound sweep filter against 663 archived messages (291/291 delivered turns preserved, `e9d31c1`) and `session_nodes` archive-on-rotation join invariant (`bd4edc5`); proved zero on-disk markdown writes via live `fs.watch` across 4 maintenance cycles (`TC-430-056`, `593eb2d`); proved concurrent maintenance holds ingestion p95 at 3 ms vs 3 ms baseline (`TC-430-112`, `5d11b72`); and added `NMM_TEST_TCP_DSN`-gated Unix-socket vs TCP physical-DB collision coverage (`TC-430-086`, `9abd12f`).

### nova-mind-memory: C12b-1 (post-restart) — harness infra + lifecycle 3/3 + rollback 3/4 legs (nova-mind#430)

Restart recovery: the 10:00Z gateway restart killed the C12b run
mid-work; the uncommitted state was salvaged and continued from.

- Harness infra (f462650): the host's hermetic test env strips
  credential env vars and redirects HOME — the runner now bridges the
  postgres.json password via a mode-0600 passfile under se-runs
  (trap-deleted); applyRealDdl threads psql passwords deterministically;
  the runner passes file filters through to vitest.
- Lifecycle TC-430-124/126/127 (297a2c3): 3/3 on host-1110 —
  graceful-closeAll releases every connection (pg_stat_activity
  before/after), an ungraceful SIGKILL of a child holding the advisory
  lock leaves nothing behind (backend reaped; session-scoped lock dies
  with it — pg_locks bigint split classid/objid/objsubid verified live),
  and a 10-cycle boot/close soak holds the same baseline after every
  cycle.
- Rollback TC-430-074..078 (9d425d5): 074/075 (config-only slot flip
  restores memory-core's own tools + prompt builder, same package
  rootDir, no reinstall), 077 (flip-flop re-suppression), 078
  (dreaming:true alone is NOT a rollback — sidecar attaches, our tools
  keep resolving) all GREEN through the real loader.  Boots run in
  disposable CHILD processes (memory-core's registration leaves open
  handles; in-worker boots hang worker teardown).  BLOCKED: the
  tool-execution halves of 076(b)/089/090 — the loader's inspected tool
  factory returns null outside an admitted host run context; fix needs
  the host's admission machinery or a capability-surface rescoping
  ruling.

### nova-mind-memory: C12a — real-loader host harness & registrar contract fixes (nova-mind#430)

- **Real-registrar contract fixes (`8e82b77`, `42064c8`, `479f6f9`, `1b5f1d0`):** Declared `contracts.tools` (`memory_search`, `memory_get`, `intent`, `memory_flush_save`) in `openclaw.plugin.json`; passed explicit `{ commands: ["memory"] }` metadata to `api.registerCli`; added `requiredScopes: ["operator.write"]` on `/dreaming` so non-bundled command handlers receive `ctx.senderIsOwner`; and made `providerFlushPlanResolver` synchronous to match `memory-state.ts`'s non-awaited `source.resolve()` call.
- **Portable host harness (`harness/run-host-harness.sh`, `harness/vitest.host.config.ts`, `7953037`..`5bffe61`):** Isolated `mkdtemp` state, zero channels/credentials, `activate: false`, `systemd-run --user --scope -p MemoryMax=2G`, verifying real loader boot, 8-key capability merge, `memory-core` sidecar exclusion (`dreaming.enabled: false`), slot-off disablement, doctor health findings (`TC-430-019`), flush-plan carry-through, active-memory recall detection (`TC-430-007/008`), status reactions (`TC-430-011`), and native provider detection (`TC-430-021`) across pinned OpenClaw host worktrees.

### nova-mind-memory: C11a — CLI `openclaw memory status|search|index` (nova-mind#430)

api.registerCli wiring (register → registrar(ctx) with the host's
Commander program; routing per src/cli/command-catalog.ts:661-679 — the
`["memory"]` path carries pluginRegistry scope memory, so the SLOT
OWNER serves it; registrar ctx per
plugin-registration.types.ts:142-156):
- status: per-agent DB health + counts (parity with memory-core
  cli-status.runtime.ts:182-191's provider labelling; `--agent`,
  `--json`; bounded by CLI_AGENT_CAP).
- search: positional query or --query, --agent, --max-results (capped),
  --json; hit lines mirror cli-search-output.ts:46-47
  (`score path:startLine-endLine` + muted snippet); missing query throws
  memory-core cli.ts:197's message shape.
- index (DB-backed semantics, stated): re-embeds PENDING nova_flush_notes
  rows (NULL embedding from an embedding outage) in a bounded batch —
  tsvector + ivfflat are live Postgres indices; clean report when none
  pending; embedding outage reported cleanly.
- NO secrets in ANY output incl. error paths: no DSN/host/password, and
  per the C3 convention no database NAMES either — agents by id, counts
  by number.  Intent list output aligned with memory-core's StandingIntent
  (standing-intents-model.ts:11-27): channelScope/senderScope/
  creatorSender/sourceSessionId added (triggerEmbedding always null — 091
  has no embedding column); `origin` stays our extension.

TCs: 017/018 (unit: wiring + output discipline; live on real DDL:
plugin identity + per-agent health, pgvector-sourced search with
<type>:<id> paths, never file paths).

### nova-mind-memory: C11b — promptBuilder fidelity + /learn regression (nova-mind#430)

TC-430-128/129/130: the "## Memory Recall" section (capability.ts
buildPromptSection; host consumer memory-state.ts:271-289
buildSynchronousMemoryPromptSection) is conditioned on availableTools —
present with memory_search/memory_get, early-exit [] without them
(memory-core's buildMemoryPromptSection parity); guidance names exactly
our two tools (no memory_recall/memory_store/memory_forget), genuinely
parameterized (toggling a tool changes the text); ZERO memory-core
file phrasing (no MEMORY.md/USER.md/"Markdown files"/"under memory/"),
and memory_get guidance describes OUR path-based addressing
(<source_type>:<id>, TC-430-095), not a markdown line-range excerpt.

TC-430-131 (Q8 ruling): register() registers NO LearnContribution —
/learn medium=memory degrades to the host's generic remedy text
(registry-contribution-types.ts:346 LearnMedium, :369-412
LearnContribution), never an error.

### nova-mind-memory: C10a — the pre-compaction flush, tools arm (nova-mind#430)

The C2 null stub is replaced by the real MemoryFlushToolsPlan
(src/plugins/registry-contribution-types.ts:207-218):
prompt + systemPrompt + persistenceToolNames [memory_flush_save] +
lookupToolNames [memory_search, memory_get]; timing omitted (the host
fills it, memory-flush-plan.ts:96-102) and relativePath absent by
contract (:213) — memory-core's file flush is structurally impossible
from our plan, and with memory-core unloaded
(config.example.json: slots.memory = nova-mind-memory, entries without
memory-core) ours is the honoured plan (memory-flush-plan.ts:83-86).

- Storage: NEW table nova_flush_notes (migration 095, declared in
  schema.sql, additive only) — memory_embeddings has no session lineage
  and no usable unique constraint (a retrofitted UNIQUE risks colliding
  with existing rows: not additive in spirit).  flush_id UNIQUE is the
  retry dedupe (the host derives it per sourceSessionId +
  lifecycleRevision + compactionCount,
  agent-tools.memory-flush.types.ts:2-8).
- Search: buildHybridSql UNION ALLs nova_flush_notes into the memory
  corpus (both halves computed per row, TC-430-040/041's nuance kept),
  included ONLY when the table exists (to_regclass probe —
  pre-migration DBs keep the legacy query).  Embedded via the
  snowflake-arctic-embed2 client; a flush-time embedding outage
  degrades to keyword-only (NULL embedding), stated, never a blocked
  flush.
- Audience: the write carries agent_id + session_key of the compacting
  session (per-agent DB isolation on top); reads serve flush notes
  through the memory corpus (owner-private/operator scopes, the C4/C5
  rule).
- Failure: persistFlushNote never throws — DB unreachable resolves to a
  clean unavailable result the tool surfaces as an error result; the
  single-row INSERT is atomic (no partial rows on rollback).
- Tool: memory_flush_save registered via the host factory ctx; reads
  ctx.memoryFlush.flushId (tool-types.ts:138); params bounded
  (notes maxLength 60000, additionalProperties:false); outside a flush
  run it refuses with zero writes.

TCs: 020/060 (plan + slot ownership), 061 (flushId dedupe, live retried
flush = 1 row), 062 (searchable via memory_search, embedded AND
keyword-only live), 063 (guard simulation + deployed-config proof), 064
(clean failure, unit + live).  Disclosed assertion edits: c2
TC-430-004 (null -> tools plan), c9b-live TC-430-106 negative (3 -> 4
registered surfaces, flush tool driven and refused without flush ctx).

### nova-mind-memory: C9c — pass 5 intent sweep / terminalization (memory-core semantics, nova-mind#430)

The maintenance cycle is FIVE passes: sweep, dedupe, reflect, promote,
intents. `runIntentSweepPass` (src/intent-sweep.ts) applies memory-core's
lifecycle semantics against the per-agent `nova_intents` store
(migration 091), cited from
extensions/memory-core/src/standing-intents-kernel.ts:

- EXPIRE (kernel:66-72): `status IN ('pending','armed','fired') AND
  expires_at <= now` -> `expired`, bounded batch.
- RE-ARM (kernel:74-102): `fired` + `expires_at > now` +
  `fire_count < max_fires` + cooldown elapsed
  (`last_fired_at + cooldown_seconds*1000 <= now`, kernel:100-101,
  arithmetic in JS) -> `armed`.
- The sweep NEVER fires (kernel:294-320 owns fire_count+1,
  last_fired_at, and the `done` transition at kernel:305-310), never
  touches done/cancelled/expired (terminal), and is idempotent —
  expired is terminal, re-armed rows leave the fired pool.
- The list afterwards matches kernel:143-160: lifecycle settles, then
  statuses read back; the active window (intents.ts:477
  `status IN ('pending','armed','fired')`) drops expired intents.

Placement: LAST, after promote — the lifecycle janitor is cheap,
self-contained and independent of passes 2-4's outputs; closing the
cycle with it means the log line reflects the settled lifecycle state.
The four-pass order assertions (c8a/c8c-live TC-430-050/051) re-pinned to
five passes (disclosed).

Tests: c9c unit (3) — expire/re-arm/terminal matrix against the fake
store, second-run idempotency, batch bounding; c9c live (3) — real 091
DDL via psql on a throwaway DB with the deterministic injected clock,
the post-sweep list + active window, and the five-pass cycle order with
the real intents body.

### nova-mind-memory: pass-4 contradiction neutrality — confidence never changes; contradicted facts stay byte-identical (review adjustment 2, nova-mind#430)

The fact-judgement directive: both sides of a contradiction persist and
"both degrade equally; no mechanism to artificially suppress one side".
Pass 4 previously bumped confidence (+0.05) and durability on recurring
facts — tilting testimony toward whichever side happened to recur.

- Rule 1: pass 4 NEVER changes confidence — on entity_facts (SET list is
  now durability CASE + last_confirmed_at only) and on lessons merges
  (weight = reinforced_at only).
- Rule 2: durability/last_confirmed_at promotions apply ONLY to facts
  with NO contradicting sibling (same entity + key, different value,
  pass 2's strict JS normalization).  A fact WITH a contradicting
  sibling is left byte-identical, and so is the sibling — both ids go
  into the neutral set before any UPDATE.
- Detail line now reports `neutral N contradicted`.
- Live test: blue recurs, green is its sibling — both rows byte-identical
  across every metadata column after a promote run; a clean recurring
  fact still promotes (durability -> long_term, last_confirmed_at), with
  confidence unchanged at the seeded value.

### nova-mind-memory: pass-4 lesson creation is OPT-IN — maintenance.promoteLessons, default false (review adjustment 1, nova-mind#430)

Pass 3 is a deterministic keyword-co-occurrence v1; its themes
auto-creating lessons rows was exactly the "lessons filed too fast and
too many" failure I)ruid ruled against (2026-11-12: merge, weight by
count, fewer and better). Lesson creation/merging now sits behind
`maintenance.promoteLessons` (default false) — with the flag off, pass 4
touches the lessons table not at all, not even a read; fact METADATA
promotion (durability, last_confirmed_at — never confidence, never
content) runs regardless. Config schema (openclaw.plugin.json),
config.example.json, README keys table and the config normalizer in the
same commit. Tests cover both flag states (unit: default emits zero
lessons SQL incl. the fetch; live: flag-off run leaves count AND
reinforced state byte-identical).

### nova-mind-memory: SQLite fixtures build from the host's canonical schema (C8 re-verify follow-up, nova-mind#430)

Every remaining hand-written SQLite DDL block in the suites is replaced by
programmatic extraction from the HOST's canonical
`src/state/openclaw-agent-schema.sql` (resolved through
`OPENCLAW_HOST_SRC_OVERRIDE`, the TC-430-012 pattern, so the 12.2 CI leg
uses the mirror's copy):

- `helpers/real-ddl.ts`: `splitSqliteStatements` (comment/quote/trigger
  BEGIN..END aware) + `extractSqliteDdl` (tables, indexes ON them,
  triggers ON them, and the `<table>_fts` virtual table + its sync
  triggers; loud failure on a missing host tree or object).
- c8b + c8c-live: `transcript_events`/`session_nodes` fixtures build
  from the canonical statements; `session_windows` + `conversations`
  ride along as the FK closure — node:sqlite enforces `foreign_keys` by
  default, so parents are inserted before the transcripts that reference
  them; `created_at` is epoch millis (canonical INTEGER; sweep.ts:97
  compares a millis window).
- c7a (3 sites) + c7b-live: `standing_intents` fixtures exec the
  canonical slice (table + lifecycle/scope indexes + fts5 virtual table +
  insert/delete/update sync triggers — inserts stay fts-synced);
  readOnly/locked-store probes insert with the column lists the real
  NOT NULLs demand.
- c9a-live: the `entities` FK stub was already replaced by the real
  database/schema.sql statements in the C9b fixture conversion
  (5c1ee6b) — verified, no stub remains.
- README: test-fixture section documents both extraction sources and
  why database/schema.sql cannot be applied whole (the
  shared_bootstrap_context views, nova-mind#834/#608) — recorded for C12.

### nova-mind-memory: C9b — pass 4 (promotion) + the fact-judgement boundary (nova-mind#430, SE #1509)

#### Pass 2 normalization re-check (review directive)
- The lowercase fold is REMOVED from `normalizeFactValue`: case-only
  pairs like 'US'/'us' or 'May'/'may' could wrongly merge (acronym vs
  pronoun, month vs modal — a semantic distinction no deterministic
  rule can make, and the boundary must never be).  Whitespace collapse
  and trailing-punctuation strip stay (provably content-free).  Safe
  direction: the merge set only shrinks; a skipped merge leaves a
  redundant row (nightly re-run catches it), a wrong merge destroys
  testimony.  Disclosed assertion updates in the c9a unit + live suites.

#### Pass 3 (TC-430-108 reflection dedupe)
- `REFLECT_DEDUPE_WINDOW_HOURS = 24`: a theme already reflected for the
  agent inside the window is skipped, so back-to-back full cycles
  stack no duplicate reflections (cycle_id uniqueness alone only
  covered same-cycle re-runs).

#### Pass 4 — promotion (TC-430-055/106/107/108)
- `runPromotePass`: corpus = recent reflections with
  `recurrence_count >= PROMOTION_MIN_RECURRENCE` (2 — the same bar pass 3
  already requires; enforced in SQL AND in code, defense in depth).
- MAY (107a): metadata-only promotion on EXISTING source facts —
  durability -> 'long_term' (never downgrading 'permanent'), confidence
  +0.05 bounded <= 1.0 (chk_confidence), last_confirmed_at = now().
  extraction_count untouched (it counts real extraction events).
- MAY (107b): create one `lessons` row per qualifying theme (the ONLY
  content creation in pass 4) — deterministic text, keywords context,
  source='nova-mind-memory', recurrence-scaled confidence.
- NEVER (106/107c/d/e): no INSERT INTO entity_facts anywhere in pass 4;
  SET list is exactly durability/confidence/last_confirmed_at — never
  value/key/visibility/privacy_scope.  Unit tests assert the negative
  over every emitted SQL text; the live TC-106 drives every registered
  tool surface (memory_search, memory_get, intent create/list) and
  proves the key/value snapshot byte-identical, with the intent tool's
  adjacent write landing in nova_intents (the distinguishing clause).
- TC-430-108: lessons dedupe by normalized text (fetch-and-compare) —
  merge by weight (reinforced_at + bounded confidence) instead of
  near-duplicate inserts; second back-to-back full cycle verified:
  zero new lessons, zero fact-value changes, zero new reflections.

### nova-mind-memory: C8 fix loop — sweep dead-letter constraint (HIGH) + /dreaming wiring (LOW) (nova-mind#430, SE #1509)

Independent verification of 700712f returned FAIL; two fixes, one named
commit each.

#### Fix 1 (HIGH): sweep enqueue violated extraction_failures CHECK
- The sweep's dead-letter insert used failure_reason='sweep-enqueued',
  which the extraction_failures_failure_reason_check CHECK constraint
  (database/schema.sql:1419) forbids — every true-miss enqueue would
  fail in production.  Chosen option (a): a dedicated additive queue
  table nova_sweep_extraction_queue (migration 094, declared in
  database/schema.sql); the pass-1 replay drains it with the same
  extraction-replay semantics; extraction_failures untouched, no CHECK
  redefinition, no DROPs (additive-only ruling 2026-08-17).
- Test-gap fix (dc8d81d lesson, third time): the c8c live fixture now
  builds extraction_failures from the REAL database/schema.sql DDL
  slice and applies migration 094 via psql; a new live assertion
  proves the old 'sweep-enqueued' insert REJECTS against the real
  constraint, so a hand-written fixture DDL can never hide it again.
- Single-flight dependency documented in sweep.ts: the within-loop
  dedupe is not transaction-isolated; the advisory lock is the guard
  (flint finding, information-only).

#### Fix 2 (LOW): /dreaming was never actually registered
- register() now calls api.registerCommand for /dreaming
  (status|on|off, owner-gated toggles, durable-state persist
  best-effort).  New register-level test drives the REAL register()
  and invokes the captured command handler end-to-end (status → off →
  non-owner rejection → on).

### nova-mind-memory: maintenance passes 2-3 — dedupe/consolidate + theme reflection (nova-mind#430, SE #1509 C9a)

C9 split at the announced seam: C9a = passes 2-3 + citation fix; C9b =
pass 4 + fact-judgement boundary; C9c = intent sweep/terminalization.

#### Citation drift fix (own commit d3be57a)
- StandingIntentSchema citations corrected: index.ts:36-73 →
  index.ts:86-109 (verified: the const is at line 86).

#### Pass 2 (dedupe/consolidate) — TC-430-053/103/104
- `runDedupePass` in `src/passes.ts`: finds same-entity/same-key
  entity_facts pairs, then merges ONLY value-equivalent duplicates
  through the `merge_facts()` primitive (migration 072: sums
  extraction_count, MAX confidence, merges entity_fact_sources rows —
  every source pointer preserved).  Contradicting facts are NEVER merged
  or deleted (I)ruid's directive: "facts are testimony" — TC-430-103).
- The near-identical boundary (TC-430-104) is deterministic:
  `normalizeFactValue` strips trailing punctuation, collapses
  whitespace, lowercases — exact match after normalization, never
  fuzzy.  "works at Acme Corp" vs "Works at Acme Corp." merge;
  "works at Acme Corp" vs "used to work at Acme Corp" do NOT.
- WHY strict, not fuzzy: a fuzzy boundary is nondeterministic and the
  directive requires contradictions to BOTH persist.  A strict
  normalization is the only boundary that can never merge a
  contradiction.
- Bounded batches (MAINTENANCE_BATCH_LIMIT); reuses the C8
  single-flight and statement_timeout.

#### Pass 3 (theme reflection) — TC-430-054
- `runReflectPass` in `src/passes.ts`: deterministic v1 — keyword
  co-occurrence clustering over recent entity_facts (7d window).
  Produces reflection artifacts in `nova_reflections` (migration 093),
  scoped by agent and audience, with source_fact_ids for lineage
  (TC-430-105).
- Deterministic only in v1 — NO LLM.  The design allows an optional
  LLM enhancement later behind a config flag; a reflection pass must
  never fire an uncontrolled model call.
- The cycle_id unique constraint (agent_id, audience_scope, theme,
  cycle_id) makes double-runs verified no-ops (TC-430-108).

#### Migration 093
- `nova_reflections` table (agent_id, audience_scope, theme, keywords,
  reflection, source_fact_ids, recurrence_count, cycle_id) — additive,
  idempotent, auto-applied, declared in schema.sql (087/090-092
  convention).

#### Test coverage (unit + live)
- Unit (5 tests): normalizeFactValue, isValueEquivalent boundary pairs,
  pass-2 merge-only-equivalent (contradictions skipped), theme
  extraction clustering, pass-3 cycle-id no-op.
- Live (2 tests, real DDL on throwaway nova_mind_430_c9_* DBs):
  merge_facts with lineage verification (both source pointers on the
  survivor), contradictions surviving with values unchanged, reflection
  artifacts with source lineage recorded, double-run idempotency via
  the real unique constraint.

139 plugin tests green (132 + 5 unit + 2 live), tsc + build clean,
memory-extract sanity green, c9 leftover DBs = 0.

### nova-mind-memory: live maintenance verification + advisory lock + JSONB fix (nova-mind#430, SE #1509 C8c)

Live tests on throwaway nova_mind_430_c8_* DBs: migrations 091/092 applied
via psql, migration 067 channel tables, real Postgres advisory locks, a
fixture SQLite session store, and the stub extractor only.

#### Defects fixed during bring-up (each disclosed, in this commit)
- pg_try_advisory_lock name: the source used pg_advisory_try_lock —
  word-order reversed; the function does not exist.  Discovered live.
- MAINTENANCE_LOCK_KEY export gap: defined in maintenance.ts but not
  re-exported from index.ts (the live test imported undefined).
- MAINTENANCE_LOCK_KEY BigInt -> Number: the value 6213373700760694 is
  under Number.MAX_SAFE_INTEGER; JS BigInt confused pg's parameter
  serialization (42883 on every attempt).  Changed to a plain Number
  with the ::bigint SQL cast on the literal.
- JSONB deserialization: pg AUTO-PARSES jsonb columns into JS objects,
  so JSON.parse(String(obj)) on the already-parsed object threw
  silently in a catch block and the state always reloaded as null.
  Fixed to use the object directly when not a string.

#### Live coverage (6 tests, real Postgres + real DDL)
- TC-430-109: two overlapping cycles on real Postgres — exactly one
  runs (the other's pg_try_advisory_lock returns false on its own
  dedicated client), zero pass execution for the loser.
- TC-430-109: crash-release — a dedicated client takes the lock and is
  destroyed without unlock; a second client on the SAME database
  verifies the lock is held (advisory locks are per-database — the
  first test's check from the postgres database was checking a
  different lock space); the crash releases it; a fresh cycle acquires
  immediately.
- TC-430-050/051: four passes in order, persisted to the real
  nova_maintenance_state table, reloaded via a fresh registry (the
  JSONB fix above was required for this).
- TC-430-052: the sweep against real channel tables + a fixture store —
  content-hash dedupe (a C1 row for the same message blocks the
  insert), both directions, true-miss-only dead-letter, re-sweep zero.
- TC-430-111: statement_timeout (10s) on maintenance connections.
- TC-430-125: cron reconcile idempotency (added/noop/noop across boots,
  memory-core's job untouched).

Guardrails as C3b; afterEach releases any lingering advisory lock;
post-run leftover DBs = 0.

### nova-mind-memory: sweep correctness — content dedupe, true-miss-only enqueue, strict filtering (nova-mind#430, SE #1509 C8c)

Three review-item fixes BEFORE the live tests, in one named commit:

#### Fix 1: content-hash dedupe, not id-prefix isolation (review item 1)
- The gw: prefix guaranteed C1 rows and sweep rows never collided — by
  id, which meant every C1-captured message was inserted twice on the
  first sweep.  Fixed: dedupe by (session, role, NORMALIZED CONTENT,
  timestamp window).  The SQL narrows candidates by session+role within
  the window; the source compares whitespace-collapsed, lowercased
  content in JS.  DEDUPE_TIMESTAMP_WINDOW_MS = 300_000 (±5 min,
  derivation: C1 captures at hook-fire (arrival) with wall-clock ISO;
  the store records the platform's own timestamp in epoch ms; the skew
  is sub-second in practice, and ±5 min gives enormous headroom against
  clock drift while staying far below the inter-message gap that would
  cause false cross-message matches).
- Tested: a session already holding C1 rows sweeps to ZERO inserts; a
  genuinely missing message inserts exactly once; re-sweeps insert zero.

#### Fix 2: true-miss-only enqueue (review item 2)
- Only rows the sweep actually INSERTS (pass the content dedupe) get a
  dead-letter row.  A row C1 already captured was already extracted by
  the live path — re-enqueuing it would extract it twice and duplicate
  facts.  The enqueue sits AFTER the dedupe check + insert, so a
  matched row never reaches it.

#### Fix 3: strict event filtering (review item 3)
- Channel sessions only: `sn.session_key LIKE 'agent:%:discord:channel:%'`
  excludes heartbeat (1145 events/7d), main (1096), daily-* (792),
  agent_chat (857), cron, subagent, and null-key sessions.  Cited: the
  session-key shape is the discriminator (session_nodes maps
  current_session_id -> session_key; the shapes are
  agent:<id>:heartbeat, agent:<id>:main, agent:<id>:cron:<uuid>,
  agent:<id>:agent_chat:<peer>, agent:<id>:daily-<name>,
  agent:<id>:discord:channel:<id>).
- Inbound: excludes compaction continuations ('Continue the'),
  subagent completions ('[Subagent'), inter-session injections
  ('[Inter-sessi'), tool-result JSON ('[{"'), and content under 10 chars.
- Outbound: limited to stopReason='stop' with non-empty, non-silent
  content (NO_REPLY, HEARTBEAT_OK excluded).  Delivery is NOT marked in
  the store (verified: stopReason carries toolUse/stop/null/error/
  aborted but no delivered flag) — C12's harness verifies against live
  delivery data.
- Filter keep/drop counts (read-only from the live store, 7d window,
  counts only, no content):
  * user: 397 in channel sessions, 221 dropped (system/inter/subagent/
    continue/null), 176 kept
  * assistant: 1911 in channel sessions, 1423 dropped (toolUse 1012,
    null stopReason 343, error 41, aborted 2, silent 25), 488 kept

#### My own defect during bring-up (disclosed)
- The content-dedupe SQL initially matched on role+timestamp alone —
  different messages in the same window would falsely dedupe.  Fixed to
  fetch candidate content and compare in JS (the SQL narrows, the JS
  confirms).

125 plugin tests green, tsc + build clean, memory-extract sanity green.

### nova-mind-memory: pass-1 sweep, dead-letter parity, zero-model claim, durable state (nova-mind#430, SE #1509 C8b)

Three review-item fixes (each in its own named commit) + the pass-1 body:

#### Review item 1 — the maintenance turn never reaches the model (a423818)
- Switched from the C8a before_prompt_build token check to the
  before_agent_reply CLAIM mechanism memory-core uses for dreaming
  (dreaming.ts:607-653): trigger must be cron/heartbeat, token in
  cleanedBody, { handled: true } means the host never dispatches the
  model — zero LLM tokens, no delivered output.  Disabled-job parity with
  dreaming.ts:629-631 (a disabled schedule still claims).  Tested: the
  registered handler claims cron+token turns and leaves normal turns
  unclaimed.

#### Review item 2 — durable state (3f3e722)
- Migration 092: nova_maintenance_state (agent_id PK singleton; enabled,
  last_cycle_at, per-pass JSONB), auto-applied + declared in schema.sql.
  loadMaintenanceState/persistMaintenanceState; register() loads per
  agent; the claim handler persists after every cycle; /dreaming on|off
  persists the toggle.  Missing table / unreachable DB degrade to
  in-memory defaults — maintenance never blocks on its own state.
  Tested: state survives a registry restart.

#### Review item 3 — verified live session store (read-only, metadata only)
- Live transcripts are in the per-agent openclaw-agent.sqlite (the SAME
  file C7 reads), table transcript_events (session_id, seq, event_json,
  message_role; ~76k events, roles user/assistant/toolResult), message
  events carrying { type:'message', id, timestamp, message:{role,
  content, timestamp} } — NO platform messageId.  agents/<id>/sessions/
  holds ~6.7k *.trajectory-path.json pointers (zero live JSONL; real
  JSONL only under sessions-archive/).  No plugin-facing session-history
  API exists in host source — the sweep reads the SQLite store directly
  under the C7 harmlessness rules (readOnly MODE, 250ms busy timeout,
  warn-and-skip, ONE bounded SELECT, fixtures only in tests).

#### Pass-1 body (src/sweep.ts)
- readMissedWindow: last-7-days window (derivation: 7x the nightly
  cadence — a miss survives six consecutive failed cycles), one bounded
  SELECT (200), session-node join deduped against fan-out.
- insertMissingTranscripts: swept ids carry the gw: prefix (collision
  with C1's numeric platform ids impossible); dedupe via the
  (session_id, external_message_id) unique index; inserts counted by
  RETURNING so re-sweeps are pure no-ops.  Outbound rows inserted, NEVER
  extracted (#748 item 3); new inbound rows dead-letter-enqueued.
- replayFailedExtractions: extraction-replay.sh parity — pending batches
  ordered by retry_count (LIMIT 50), body from the transcript FK or the
  content fallback (neither -> unreplayable), fed via stdin + env (never
  shell args), resolved / retry_count++ / retry_exhausted at 5.  The
  extractor is injectable; tests use stubs, never the real script.
- runSweepPass composes both halves into the pass-1 detail line; wired as
  the sweep pass of runMaintenanceCycle via register().

#### Unit coverage
- TC-430-052 (unit half): both directions swept, deduped across cycles;
  window bounds; missing/junk stores warn-and-skip; the full dead-letter
  matrix (resolved/failed/exhausted/unreplayable) with stdin+env
  recorded; durable state across restart; the zero-model claim.

Live tests (real advisory locks on throwaway nova_mind_430_c8_* DBs)
are C8c, announced.

### nova-mind-memory: maintenance scheduler framework (nova-mind#430, SE #1509 C8a)

C8 split at the announced seam: C8a = scheduler framework + unit tests
(this); C8b = pass-1 sweep body + live tests on throwaway
nova_mind_430_c8_* DBs.

#### extraction-replay parity findings (the retired cron, READ-ONLY recon)
- extraction-replay.sh (commented crontab line: `*/15 * * * *` since the
  2026-10-11 lock-contention retirement) was a DEAD-LETTER replay for
  failed extractions, not a general missed-message sweep: flock single-
  flight; batches of `extraction_failures` rows with status='pending'
  (BATCH_LIMIT=10, retry ASC); body from the channel_transcripts FK or
  the stored-content fallback (neither -> unreplayable); fed to
  extract_memories.py via stdin with SENDER_*/SOURCE_* env; success ->
  resolved, failure -> retry_count++ with retry_exhausted at 5.
- Pass 1 covers BOTH halves: (a) the missed-message sweep the ACs
  describe (gateway session history vs channel_transcripts, both
  directions, deduped by external_message_id, outbound never extracted);
  (b) extraction-replay's dead-letter semantics for inbound misses that
  failed live extraction (bounded batch, retry counting).  The C8b brief
  carries the sweep body.

#### Added (C8a)
- **src/maintenance.ts** — the scheduler framework:
  - `runMaintenanceCycle`: four ordered passes (sweep -> dedupe ->
    reflect -> promote) with per-pass timing/detail markers; passes 2-4
    are registered no-op stubs for C9; pass 1 is a marker stub whose
    body lands with C8b.  Ordering machinery is real now (TC-430-051).
  - **Single-flight (TC-430-109)**: a Postgres SESSION-level advisory
    lock held on ONE DEDICATED client (pool.connect() — a pooled query
    would return the connection and drop the lock); pg_advisory_try_lock
    for overlap -> clean "already-running" exit; unlock + release on
    every path in a finally; crash safety from session-level semantics
    (lock dies with the connection).  MAINTENANCE_BATCH_LIMIT=50 and the
    createPool statement_timeout bound every step (the 2026-10-11
    lesson); no long transactions.
  - `reconcileMaintenanceCron`: the dreaming-cron.ts:189-269 pattern
    restricted to OUR declaration key (nova-mind-memory:memory-
    maintenance) — create/patch/prune idempotent by key; memory-core's
    job is never listed, patched or removed (TC-430-049/050).
  - `buildMaintenanceCronJob`: the dreaming-cron.ts:105-127 shape
    (isolated session, wake now, agentTurn token, no delivery); default
    cadence 0 3 * * * (memory-core's dreaming default).
- **registerService wiring** (dreaming.ts:550-570 pattern): startup +
  hourly reconcile; `stop()` cancels the scheduler (TC-430-125).  The
  cron payload's event token is recognized by a before_prompt_build
  handler that runs one cycle.
- **/dreaming status|on|off** (index.ts:419-431 + dreaming-command.ts:
  50-100 surface): reports last cycle + toggles THIS plugin's
  maintenance; owner gating on mutations.
- **On-disk guard (TC-430-056)**: no pass writes MEMORY.md, DREAMS.md or
  memory/*.md — asserted by a full-cycle mtime+content snapshot.

#### Unit coverage (hermetic)
- Pass order + markers; overlap single-flight (second client sees
  try_lock=false, zero pass execution); unlock-on-failure; disabled
  state never connects a lock client; /dreaming state + toggle; cron
  reconcile idempotency (added/noop/noop across three boots, drift
  patched, duplicates pruned, memory-core's job untouched); scheduler
  cancel on stop; on-disk byte-identity.

#### Fixture plumbing (disclosed; no assertions edited)
- c2/c3b FakeApi objects gained registerService/registerCommand members
  (register() now registers them; captured, never invoked in those
  suites).

### nova-mind-memory: live intent verification + provably-harmless import (nova-mind#430, SE #1509 C7b)

#### Harmlessness hardening (own commit 3e23035)
- The import's read of memory-core's LIVE gateway SQLite store is now
  provably harmless: readOnly OPEN MODE (cannot create a missing file —
  the open itself throws; cannot write — "attempt to write a readonly
  database"), 250ms busy timeout (a locked store warns and skips until
  the next boot; no retry loops; startup never blocked), exactly one
  SELECT with no explicit transaction, handle closed in a finally block.
  Verified by three new tests on FIXTURE stores only: write-through
  fails, a BEGIN EXCLUSIVE-locked store (derivation note: rollback-journal
  RESERVED still admits readers — only EXCLUSIVE blocks them) leads to
  prompt warn-and-skip, and a missing store never creates a file.

#### Live coverage (migration 091 via psql exactly as the installer does,
throwaway nova_mind_430_c7_* DBs, guardrails as C3b)
- TC-430-044/047: create persists into the REAL nova_intents table with
  memory-core defaults; separate-connection readback confirms the row.
- TC-430-048: per-agent isolation live — newhart's intent never appears
  in nova's table (registry listing AND direct SQL cross-check).
- cancel: terminal transitions persist in the real table.
- TC-430-046 (live): fixture store in the canonical format — boot 1
  imports mc-1 and skips the source-cancelled mc-2; boot 2 is a verified
  no-op; staggered mc-3 imports on boot 3 with zero duplicates; the
  source store is verified UNTOUCHED afterward (read-only mode proof at
  the data level).
- TC-430-132/136 (live): imported intents fire on eligible turns in the
  exact injection format, the fire lands in the real table, and the
  AAA-scoped intent never fires for the BBB turn.
- TC-430-133/134 (live): cron turns never fire; cooldown + maxFires=1
  exhaustion persists (fire_count, status='fired') in the real table.

### nova-mind-memory: intent tool, firing, every-boot import (nova-mind#430, SE #1509 C7a)

#### Preceding named commit
- **C5-verify LOW finding** (`b0e7e8f`): maxLength bounds on every string
  tool parameter — memory_search query 2000, memory_get path 200, with
  derivation comments and a zero-I/O rejection test; C7's intent strings
  bounded in the same pass (description 2000, id 200, keywords 200 each,
  at most 20).

#### Added (C7a)
- **`src/intents.ts`** — the intent tool re-provided with memory-core's
  EXACT schema (index.ts:36-73) and semantics, persisted per-agent:
  - create/list/cancel with memory-core defaults (24h cooldown, 3 fires,
    90-day expiry — model.ts:1-3); native ids `nmm-<uuid>` (collision-free
    with imports); scope encodings in memory-core's exact wire format
    (model.ts:74-105).
  - **Firing (approved Q3)**: before_prompt_build hook with the exact
    eligibility gate (model.ts:303-315), scope + word-boundary keyword
    matching, cooldown/maxFires/expiry gating in SQL, and memory-core's
    exact injection format with the 3/1200 caps (model.ts:284-300).
    Without this the tool would be inert on cutover.
  - **Every-boot idempotent import (TC-430-046)**: memory-core's
    per-agent SQLite store (openclaw-agent-db.paths.ts:35,
    standing_intents DDL openclaw-agent-schema.sql:768-785) opened
    READ-ONLY via node:sqlite, keyed on the source intent id with
    ON CONFLICT DO NOTHING + RETURNING counting; staggered-cutover rows
    import on later boots with zero duplicates; in-flight job dedupe as
    the C8 job-ownership precursor.  Store path override for tests; the
    live store is never touched by tests (policy + fixture rule).
- **Migration 091** (plugin database/migrations — the installer's
  auto-apply path): nova_intents table mirroring memory-core's row,
  additive + idempotent; declared in database/schema.sql (087/090
  precedent).
- **node-sqlite.types.d.ts**: minimal ambient declaration (the pinned
  @types/node 20 lacks node:sqlite typings; Node 24 has the runtime).
- **TC-430-132..136** added to tests/TEST-CASES-ISSUE-430.md (own commit,
  marked "added in step 5, pending QA review").

#### Unit coverage (hermetic; C7b live tests follow)
- TC-430-044/047: create persists armed with memory-core defaults.
- TC-430-045: schema field/enum/default parity with index.ts:36-73.
- TC-430-048: per-agent isolation across registries; cancel scoped.
- TC-430-132..136: exact injection format, eligibility, cooldown/
  maxFires/expiry, 3/1200 caps, channel/sender scoping.
- TC-430-046: REAL fixture SQLite (canonical DDL) — boot 1 imports,
  boot 2 verified no-op, staggered row imports on boot 3, terminal
  source rows skipped, missing/junk stores warn-and-skip, imported
  intents fire with their legacy scope encodings.
- Bounds: oversized description/keywords/keyword-count rejected.

#### Fixture plumbing (disclosed; no assertions edited)
- c2/c3b FakeApi objects gained the `on(hook, handler)` member that
  register() now requires (C7's hook subscription) — the fakes predate
  hooks; no existing assertion changed.

### nova-mind-memory: memory_get — addressing, deterministic rendering, round-trips (nova-mind#430, SE #1509 C6)

C6 split at the announced seam: C6a engine + hermetic unit tests; C6b live
round-trips against the real DDL on throwaway nova_mind_430_c6_* DBs.

#### Added
- **`src/record-render.ts`** — deterministic rendering (approved Q2):
  fixed 4-line headers (memory: type/id/created/confidence; sessions:
  session/timestamp/role/source) then content, so line numbers and the
  `Source: <path#line>` citation are stable; `sliceRenderedLines` windows
  with from/lines (default 50), truncated + nextFor continuation.
- **`src/get.ts`** — the memory_get engine: strict two-component path
  validation (file-like/traversal shapes die before ANY I/O — zero
  filesystem access, zero queries); open source-type addressing
  (production inventory covers agent_chat, entity_fact, memory_file,
  research, vocabulary, event, lesson, ...); channel_transcripts:<id>
  session rows; SQL identifiers are compile-time constants and every
  path component binds ($1...) — injection tokens are data, never SQL.
  Status semantics ok/not_found/error per the host contract; audience
  scoping via the C4 rules (conversation scopes read no memory corpus;
  a foreign conversation's session row is a clean not_found that does
  not leak existence); corpus filter honoured (memory excludes session
  paths; wiki explicit not-registered; sessions rejected at the tool
  schema layer per TC-430-102).
- **Tool + provider wiring**: memory_get is real everywhere (the C2 stub
  and C4 placeholder are gone); assertCurrent discipline around every
  await, same as search.

#### Verified
- Unit (C6a, 9 tests): path parsing across record types, traversal and
  injection rejection with zero queries, deterministic rendering and
  byte-stability, from/lines/nextFrom windows, unknown-path not_found,
  corpus filters, audience rules, non-top-hit round-trips.
- Live (C6b, 5 tests, real DDL + real Ollama): every search hit round-
  trips including 2nd/3rd ranked (content identity); the `Source:
  <path>#1` citation window round-trips; session hits round-trip with
  own-conversation readable and foreign-conversation clean not_found;
  unknown paths clean; traversal dies pre-query while the DB keeps
  serving (no injection executed).  Disclosed assertion edit: the c2
  stub assertion for memory_get flipped not_found → error (no-registry
  is a wiring error, not an absence — the honest semantics of a real
  tool).

### nova-mind-memory: corpus=sessions + deploy-path hardening (nova-mind#430, SE #1509 C5c)

#### Deploy-path verification (migration 090, own commit)
- Installer findings (read-only): agent-install.sh:1027 applies
  <plugin>/database/migrations/*.sql via `psql -v ON_ERROR_STOP=1 -f`
  (autocommit — the DO-block COMMIT is legal); pre-migrations use the same
  flags via _schema_ddl_psql (agent-install.sh:1390-1392/1457); the schema
  stage is pgschema over database/schema.sql (agent-install.sh:1419) and
  plugin stages run AFTER it; memory/migrations/ has NO installer runner
  (operator-applied, 087 precedent).
- Migration 090 moved to the plugin's database/migrations/ so the installer
  applies it automatically, post-schema, in the correct order; header
  documents the exact manual command and why -1 wrapping is forbidden.
- database/schema.sql now declares embedding_model + the partial index +
  the citing COMMENT (087 precedent) so pgschema converges instead of
  fighting the migration.  Backfill stays in the migration only.

#### corpus=sessions (C5c)
- Served from channel_transcripts joined to channel_sessions (the real
  migration-067 DDL): keyword half ALWAYS runs (ts_rank); the vector half
  runs only when the transcripts table carries an embedding column —
  detected live, and the result SAYS which half ran
  (sessionsVectorHalf).  Audience scoping per the C4 rules: owner-private
  = agent-wide sessions, conversation = its own session only; per-agent
  databases make cross-agent access impossible.  corpus=all includes
  sessions; wiki stays not-registered.  Session hits carry paths from the
  shared <table>:<id> builder (channel_transcripts:<id>) for C6
  round-trips.
- Sessions-only searches do not touch the embedding service or the memory
  corpus at all (a sessions-only query works with the embedder down).
- TC-430-101 assertions flipped (disclosed): sessions now "ok"; c5b's
  memory-only fixture trimmed to the table-free corpora with sessions/all
  coverage moved to the c5c live suite against the migration-067 DDL.
- 4 live tests on throwaway nova_mind_430_c5_* DBs: agent-wide sessions,
  conversation isolation both directions, corpus=all merge ordering,
  honest-empty on non-matching queries; guardrails as C3b.

### nova-mind-memory: live engine verification + verified backfill (nova-mind#430, SE #1509 C5b)

C5b closes the split, plus the four ruling items:

#### Ruling items
- **Migration 090 rewritten (own commit)**: the backfill now verifies each
  row's dimension via vector_dims() = 1024 instead of trusting blindly;
  any other dimensionality stays NULL (unattributed, skipped, counted).
  Bounded 5000-row batches in a DO loop that COMMITs per batch, rows taken
  FOR UPDATE SKIP LOCKED — no long-held lock against live ingestion (the
  2026-10-11 lesson).  Idempotent, re-runnable.  Production distribution
  (read-only, 2026-12-04): all 119,795 embedded rows are 1024-dim, none
  NULL, none other — recorded in the migration header.
- **Agent-wide concurrency restored (item 2)**: the C4b contract change
  had left the memory_embeddings path unexercised under concurrency;
  C5b's live suite runs 3 agents x 5 concurrent rounds through the full
  stack (provider handle -> engine -> real Ollama -> per-agent pools)
  with zero cross-agent rows.
- **corpus=sessions is C5c** (announced): serving it from channel_transcripts
  (keyword always, vector when transcript embeddings exist, audience-scoped)
  is a separate chunk.
- **README documents the two v1 behaviour decisions** (conversation
  audiences read no memory corpus; conversationRecall parsed, admits
  nothing) as open QA questions.

#### Live coverage (real DDL + real Ollama, throwaway nova_mind_430_c5_*)
- Migration 090 applied via the psql CLI exactly as deployments do; the
  verified backfill labels a genuine pre-migration row live.
- TC-430-034: real client, 1024 dims, single model.  TC-430-035: a
  foreign-model row (real 1024-dim vector, foreign label) never surfaces,
  the integrity warning names its source_id, health degrades.
- TC-430-036: dead embedding endpoint via a temp override config —
  keyword-only partial results + top-level warning + degraded health.
- TC-430-040/041: keyword-only and vector-only fixtures (content vs vector
  deliberately mismatched / no shared stems) both surface.
- TC-430-084: null-embedding row surfaces via the keyword half.
- TC-430-092: full hit shape live.  TC-430-042 (live): identical-content
  rows under two source types flip order with live config weights.
- TC-430-101 (live): corpus outcomes against the live engine.
- Guardrails as C3b (pre-sweep + afterAll drop + count=0 + psql proof,
  statement_timeout, no template/role changes, no production writes).

### nova-mind-memory: hybrid memory_search engine (nova-mind#430, SE #1509 C5a)

C5 split at the named seam.  C5a: the engine + hermetic unit tests.  C5b
(announced, next): live tests against real migration DDL + the real local
Ollama on throwaway nova_mind_430_c5_* databases (the dc8d81d lesson — every
new SQL path must run against the real schema, not only fakes).

#### Added
- **`src/embedding.ts`** — the canonical TS snowflake-arctic-embed2 client
  (none existed; turn-context shells to Python).  Follows the #781
  embedding-config.json convention; model pinned to the single supported one
  with NO fallback branch anywhere (TC-430-034, enforced by a code-only
  static tripwire); wrong model or dimensions are loud errors.
- **`src/search.ts`** — the hybrid engine: pgvector cosine half + keyword
  half (ts_rank calibrated r/(r+0.0027) per the host's documented curve)
  over the product's real memory_embeddings store, merged 0.5/0.5 and
  multiplied by memory_type_priorities (TC-430-038/039 — weight ×
  relevance, never replacement).  Mixed-model rows are excluded from BOTH
  halves, named in an integrity warning, and degrade health (TC-430-035,
  migration 090 adds the embedding_model provenance column, backfilled to
  snowflake-arctic-embed2).  Embedding-service failure yields an explicit
  keyword-only partial result with a TOP-LEVEL warning, never a silent
  empty (TC-430-036); recovery clears the degraded state automatically.
  All variable input is bind-parameterized; the vector literal serializer
  rejects non-finite elements (TC-430-100).  Output carries path (shared
  `<source_type>:<source_id>` builder for C6 round-trips), snippet, score,
  bounds and per-corpus outcomes; every corpus value is honoured or
  explicitly rejected (TC-430-101).
- **Tightened tool schemas**: memory_search/memory_get now mirror the host
  contract with additionalProperties:false and bounded fields
  (maxResults capped at 100); unknown parameters are rejected, not ignored.
- **conversationRecall decision (documented)**: the host-granted pass is
  parsed by the audience module but admitted NOTHING in v1 — the scope
  stays exactly the audience-derived one until the active-memory lane work
  defines which hits the pass covers.  Recorded as an open question.

#### Contract evolution (existing-test edits, all disclosed)
- The provider handle's agent-wide search now runs the engine
  (memory_embeddings) instead of the C4 transcript probe; the conversation
  scope keeps the C4 probe.  Consequent fixture/assertion updates in the
  c2, c4a and c4b test files are enumerated in the C5a report.

### nova-mind-memory: live concurrency verification (nova-mind#430, SE #1509 C4b)

C4b closes the split: TC-430-037 live, plus two C4a defect fixes it drove
(each in its own commit).

#### Defect fixes (named commits)
- **SQL join fix**: channel_transcripts has NO session_key column (the
  conversation key lives on channel_sessions; migration 067).  The C4a
  probe queried a nonexistent column — invisible to hermetic fakes,
  fatal on any real database.  Corrected to the JOIN form.
- **In-flight open memoization**: concurrent openForAgent callers used to
  receive a still-PENDING entry (pool not yet assigned) because entries are
  set synchronously before the probe; an immediate search could transiently
  fail with `no_pool`.  Concurrent callers now await the same probe promise;
  the C4b test pins the semantics (immediate post-open searches carry zero
  warnings) and that concurrent opens create exactly ONE pool.

#### Verified live (TC-430-037, throwaway nova_mind_430_c4_* DBs)
- Three agents searched concurrently (15 overlapping searches through
  three per-agent pools): every response carries ONLY its own agent's
  content markers — zero cross-agent rows, exact seed counts.
- Ten overlapping conversation-scoped searches (AAA/BBB alternating)
  through ONE shared pool: zero cross-attribution.
- assertCurrent failures mid-flight under load (interleaved stale/healthy
  handles on the same pool): stale callers get denial warnings and ZERO
  rows; interleaved healthy callers still get their correct rows.
- Guardrails as C3b: pre-run sweep + afterAll drop with in-suite count=0
  (plus independent psql proof), statement_timeout on every connection,
  real migration-067 DDL applied to throwaway DBs (sliced at the
  entity_facts marker; the sender_entity_id FK column and its index are
  the one documented deviation — the throwaway fixture carries no entities
  table), template1 default only, no role changes, no production/peer DB
  connections, peer-auth socket only.

### nova-mind-memory: audience/authority isolation (nova-mind#430, SE #1509 C4a)

C4 split at the named seam.  C4a: the caller-bound provider handle and the
audience/authority mechanism — fully hermetic tests (recording fake pools;
no database).  C4b (announced, next): the TC-430-037 live concurrency
probe against throwaway nova_mind_430_c4_* databases.

#### Added
- **`src/audience.ts`** — host-contract types (MemoryAudience,
  MemoryCallerAuthority) reproduced from
  src/plugins/memory-provider-types.ts, and `resolveReadScope` following the
  lancedb `resolveReadDenial` precedent: operator → agent-wide read for the
  opened agent; host operations never read; a session reads only under a
  host-minted audience belonging to the SAME agent — owner-private grants
  agent-wide, conversation grants that conversation's session key ONLY.
  The audience agentId must match the opened agent or the read is denied
  (the cross-agent grant-abuse leak TC-430-025 exists to prevent).
- **Caller-bound handle** (`buildProviderRuntime`): open() resolves the
  read scope ONCE from the authority (single literal read site — enforced
  by a static tripwire test) and closes over agent + scope; handle methods
  take no agent parameter, so a crafted agentId or context swap cannot
  reroute a bound handle.  `context.assertCurrent()` (+ abort signal) runs
  BEFORE the first I/O and AGAIN after every await; a mid-flight staleness
  abort surfaces as a denial, never as stale data (TC-430-026).
- **Denial fires before any I/O**: a caller without a valid audience never
  reaches the database at all (TC-430-023 — asserted with zero search
  queries across 50 randomized caller/audience trials; TC-430-028's
  private-transcript exclusion is structural, not a filter).
- **Conversation-scoped probe**: the C4 search body executes a real
  parameterized query over channel_transcripts (the repo's own migration-
  067 table) — `WHERE session_key = $1` under a conversation audience,
  agent-wide under owner-private/operator.  C5 replaces the body with the
  hybrid ranker while keeping this scope parameterization.  Hit references
  carry `{providerId: "nova-mind-memory", id}` (host contract).
- **AgentPoolLike.query** now accepts parameterized values — every
  variable input goes through bind parameters, never interpolation.

### nova-mind-memory: live DB-layer verification (nova-mind#430, SE #1509 C3b)

C3b closes the split: live integration tests for the per-agent registry
against REAL throwaway databases (`nova_mind_430_c3_*`, created per run by
role nova — the approved nova_mind_666_* precedent).  All 10 live tests
plus the 24 hermetic tests pass; no C3a behavioural fixes were needed
beyond the createPool merge fix committed separately (undefined override
keys no longer clobber loader-resolved values).

#### Verified live (TC-430-030/031/032/080/081/082/086/116/117)
- **030/031**: agent → database resolution and one pool per agent; queries
  provably hit ONLY the resolved database (`current_database()` per pool);
  three peers open three databases, no cross-talk, all identities distinct.
- **032**: an unprovisioned agent (database never created, 3D000) fails
  closed with reason `unprovisioned` and never crashes.
- **080**: an unreachable port at boot records `unreachable`; the REAL
  register() path completes normally with the unhealthy agent configured
  (gateway boots; capability registers; health reports it).
- **081**: pg_terminate_backend kills the pool's live backends MID-SESSION —
  the registry degrades the entry and the next call recovers to `ready`
  with no gateway restart (pg.Pool reconnects internally).
- **082**: a template0-cloned database without pgvector reports
  `pgvector_missing` with the remediation text.
- **086 (release gate)**: identical strings (case a) AND different config
  tuples on one physical database (case b: port spelled explicitly vs
  defaulted) both fail BOTH agents closed via the live
  (system_identifier, db oid) probe; the control pair on different
  databases stays ready. The TCP host-alias variant needs the production
  TCP secret and is recorded as an explicit C12 gap.
- **116/117**: health and every captured log line carry no DSN, no
  password, no PGPASSWORD (connection failures log reason CODES only).

#### Guardrails honored
- Pre-run sweep drops crashed-run leftovers; afterAll drops everything
  created (in-suite assertion count=0, plus independent psql proof in the
  C3b report). template0 used read-only as a CREATE DATABASE template;
  template1 untouched; no extensions created outside throwaway DBs; no
  role changes. statement_timeout (10s) + query_timeout (8s) on every
  connection via createPool. Connections use the peer-auth unix socket —
  no secret, no PGPASSWORD, ever.

### nova-mind-memory: per-agent DB layer (nova-mind#430, SE #1509 C3a)

C3 split at the implementation/live-verification seam.  C3a: the
`AgentDbRegistry` (`src/agent-db.ts`) + hermetic unit tests.  C3b (next
chunk): the live staging-DB tests for TC-430-030/031/032/080/081/082/086
against throwaway databases.

#### Added
- **Agent → database resolution** (TC-430-033's runtime half): override map
  plus the `<agent>_memory` convention (`resolveAgentDatabaseName`);
  `resolveAgentIdFromSessionKey` extracts the parent peer from session keys
  so **subagents share their parent's database** (agent:<parent>:subagent:…
  keys resolve to the first segment).
- **Per-agent pools**: the C2 singleton is superseded by one pool per agent
  created through the existing #408 `createPool` factory (explicit config,
  zero env mutation, secrets never logged).  Pool factory is injectable —
  C3a unit tests run fully hermetic; C3b injects nothing (real staging).
- **Physical-identity collision detection** (TC-430-086, release gate): a
  single probe round trip reads `(system_identifier, database oid, pgvector
  presence)` from the live server.  Identity is keyed on the probe RESULT,
  not config strings, so host aliases, pooling layers, and schema-only
  separation are all caught.  On collision, BOTH agents fail closed
  (`status: failed-closed`, reason `same_physical_database`) with typed
  `AgentDatabaseFailedClosedError` denials — never blended data — while the
  gateway still boots (bootstrap is fire-and-forget into status codes).
- **Fail-closed / degrade status machine**: unreachable at boot
  (TC-430-080) and unprovisioned agents (3D000, TC-430-032) record
  `unavailable` with stable reason codes and never throw out of boot;
  missing pgvector (TC-430-082) reports `pgvector_missing` with remediation
  in the log; mid-session connection loss (TC-430-081) marks `degraded` and
  the next successful call restores `ready` — pg.Pool reconnects
  internally, no gateway restart.
- **Aggregate health** (TC-430-006/029): registry-wide status over per-agent
  entries with reason CODES only — no database names, hosts, DSNs or
  credentials; answers every authenticated caller including host/status
  authority, and never throws (empty registry included).
- **providerRuntime now backed by the registry**: open() lazily probes the
  agent; search/get surface typed failures as explicit warning results
  (never fabricated empties); health() aggregates.

### nova-mind-memory: plugin skeleton (nova-mind#430, SE #1509 C2)

New `kind:"memory"` plugin at `memory/plugins/nova-mind-memory` that fills
`plugins.slots.memory` with the nova-mind PostgreSQL/pgvector backend.

#### Added
- **Manifest** (`openclaw.plugin.json`): `kind: "memory"`, `cliCommands:
  memory` (hasSubcommands), `configSchema` for `agentDatabases` (per-agent
  `<agent>_memory` override map — TC-430-033), `databaseDefaults`,
  `memory_type_priorities` (omitted types rank at the documented default 1.0 —
  TC-430-043), `dreaming` (deployed config must set `enabled:false` to keep
  memory-core unloaded — Judge ruling A), and `embedding` (model pinned to
  snowflake-arctic-embed2, no fallback — AC1).  Secret inputs declared for
  `databaseDefaults.password` and `embedding.apiKey`.
- **`registerMemoryCapability` with ALL EIGHT keys own-enumerable**
  (`providerRuntime`, `runtime`, `promptBuilder`, `providerFlushPlanResolver`,
  `recallToolNames`, `deterministicRecallToolName`,
  `supportsPrivateTranscriptRecall`, `publicArtifacts`) — defence in depth
  against field-by-field merge fall-through (Judge ruling C).  Flush resolver
  returns null (skip) until C10; `publicArtifacts.listArtifacts()` returns [];
  providerRuntime is shape-conformant with honest skeleton behaviour
  (`health(): unavailable`, `search(): {hits: []}`, `get(): not_found`).
- **Exact-name tool stubs** `memory_search`/`memory_get` (thin, graceful,
  delegating — bodies land with C5/C6).  The names are load-bearing: the host
  hardcodes them in doctor, tool-surface fallback, core-tool-facts, and
  status reactions.
- **Credential loader** `src/shared/pg-pool.ts` following the turn-context
  #408/SE-#375 pattern: `~/.openclaw/postgres.json` → explicit config object
  into `pg.Pool`; zero `process.env` mutation; secrets never logged
  (TC-430-113/114/118).
- **`config.example.json`** — deployed-config template (slot +
  `dreaming.enabled:false`; rollback = flip the slot back to memory-core).
- **README** documenting the capability contract, config keys, rollback, and
  the known capture gaps **#847** (dashboard/webchat) and **#848**
  (agent_chat), cited by issue number.
- **Unit tests** for TC-430-001, 004, 005 (shape smoke), 012, 015 (shape
  half), 033, 043, 079, 113, 114, 118 — hermetic (mocked pg, temp $HOME);
  no database is touched.

### memory-extract: outbound capture (#748, SE #1509 C1)

Subscribes memory-extract to the host `message_sent` hook so
`channel_transcripts` holds **both sides** of every conversation.  Fixes the
#748 defect where all rows were `role='user'` and answered threads were
flagged unanswered forever.

#### Added
- **`message_sent` hook subscription** (`memory/plugins/memory-extract`):
  successful outbound deliveries (channel-adapter replies and message-tool
  sends alike) are stored as `role='assistant'` rows on the same
  `channel_sessions` row the inbound path uses, keyed on the
  `(session_id, external_message_id)` unique index with `ON CONFLICT DO
  NOTHING` plus a fallback lookup, so retried deliveries never duplicate.
- **Outbound-capture counters** (`sent`/`stored`/`deduped`/`sendFailed`/
  `failed`/`skipped`) exposed via `getOutboundCounters()`; deliberately kept
  separate from the #716 inbound summary/shutdown lines so existing log
  consumers see no semantic change.
- **Handler-level tests for TC-430-065..072**
  (`vitest-tests/memory-extract-748.vitest.test.ts`), including a stateful
  fake of the migration-067 unique indexes proving `message_count` sums
  N inbound + M outbound and that a retried send dedupes.  Full gateway-boot
  variants land with the C12/C13 dual-run harness.

#### Fixed
- **`channel_sessions.message_count`** previously never moved off its
  `DEFAULT 0` (the #748-noted defect).  Both the inbound and outbound upserts
  now set it to 1 on first insert and increment on conflict; failed sends do
  not increment (a message the peer never received is not a message).
- **`chat_type` self-heal**: the inbound upsert re-asserts `chat_type` on
  conflict, so a row first created by an outbound send (which cannot know
  group-ness and defaults to `direct`) is corrected by the next inbound
  message.

#### Security / invariants
- **Outbound content is never fed to the extractor** (#748 item 3): the
  storage handler touches only storage SQL — it never spawns the Python
  pipeline and never reads the API key.  Asserted by test.
- **Failed sends (`success:false`) never become assistant rows** — the
  gate-check must not read a thread as answered when nothing was delivered.
  They are captured as `extraction_failures` rows with reason
  `outbound_send_failed` (content + error retained).

#### Known limitations (tracked)
- `agent_chat` replies (via the `agent_chat_send` tool) bypass the host
  delivery core and fire no `message_sent`; follow-up: **#848**.
- Dashboard/webchat replies fire no hook; follow-up: **#847** (unchanged).
- Outbound rows attach to the channel-level session row (the sent context
  carries no threadId); thread-scoped inbound rows are unaffected.
- #748 backfill of past assistant turns is **not** included here; it is a
  separate follow-up once capture has soaked.

# --- merged from origin/main (Focus bootstrap v3) ---

### Batch: focus-bootstrap-850 (Issue #850, #852, #767, #795, #854 — v3 final, SE #1572 step 5 GO)

SE Run #1572. Focus subagents are same-agent subagent spawns whose domain
assignment rides the spawn label (`Focus[<domain>, ...]`). This batch now
implements the FINAL v3 design (test-design-v3.md).

#### Added (drop-order rework, I)ruid 06:45Z)
- **`agent_bootstrap_context.priority_rank`** (migration
  `cognition/migrations/068_bootstrap_priority_rank.sql`, synced into
  `database/schema.sql`): one unique load/drop rank per record per database
  (partial unique index per backing table), placeholder rank rows for the
  hook-generated items (GENERATED_DOMAIN_LIST / GENERATED_WORKFLOWS /
  GENERATED_SCOPE), the widened context_type CHECK ('GENERATED'), the union
  view re-created with the rank column, and `bootstrap_set_rank(id, rank)`
  which moves/inserts a record and renumbers the shifted rows within the
  gaps. `get_agent_bootstrap` / `get_agent_focus_bootstrap` also return
  `priority_rank` and `id` (same row SELECTION). The hook now sorts purely
  by rank (NULL last by id, with a warning) and drops from the END — whole
  records only, one log line per drop — replacing the strict-tail-by-tier
  logic. Seed proposal: `sql/seed-priority-ranks.sql` (tier bands, steps of
  10, 90-gap between bands; NOT auto-applied).
- FOCUS_SPAWNING seed wording: 'one or more domains'.

#### Gem step-6 QA follow-ups (69/69 passed, re-run cold)
- Migration route guards: 069 refuses any database that is not shared_memory
  (test/scratch/rehearsal names exempted for fixtures); 068 refuses
  shared_memory outright. Both proven: 069 on a neutral-named scratch DB
  aborts before any DDL.
- Postflight wiring: bootstrap_assert_no_rank_conflicts() now runs in the
  hook's install.sh verification on every install (fails the install on a
  collision; informational before migration 068 exists).
- FOCUS_SPAWNING seed wording: 'one or more domains'; 'domain list'
  everywhere (hook-generated record heading included).
- New tests: TC-850-DOMAIN-12 (bracket spacing), TC-850-MEM-02 (hook half
  in nova-mind; the OpenClaw-side filterRootMemoryBootstrapFiles unit lives
  in nova-openclaw#269).
- tests/build_focus_fdw_scratch.sh: REAL-FDW rehearsal (shared-scratch base
  + 069, peer-scratch FDW server/mapping/foreign tables + local base/view +
  068, assertions A1..A5). BLOCKED pre-deploy on superuser: CREATE EXTENSION
  postgres_fdw requires a superuser role (statement printed by the script,
  routed to Graybeard per instruction — not worked around).

#### Topology correction (I)ruid msg 1578665492359422013)
- priority_rank sits on BOTH BASE tables: shared_memory.agent_bootstrap_context
  (new migration 069, run FIRST, with its own unique index + the widened
  shared context_type CHECK + the shared GENERATED placeholder rows) and each
  peer's agent_bootstrap_context_local (068). 068 refreshes the peer's
  shared_bootstrap_context FOREIGN TABLE definition instead of altering a
  shared base (no index can be created on a foreign table — the earlier 068
  draft would have failed on deploy), recreates the view carrying
  priority_rank plus a side column (shared GENERATED placeholders exposed),
  and adds side to both SQL functions' output.
- Deterministic tie order corrected: rank, then shared-before-local, then id
  (was: by path). bootstrap_assert_no_rank_conflicts() validates cross-table
  collisions (per-table unique indexes cannot see across the federation
  boundary); the hook warns per tie. Placeholders (GENERATED_DOMAIN_LIST /
  GENERATED_WORKFLOWS / GENERATED_SCOPE) moved to shared_memory — they are
  shared. The seed covers both tables, still proposal-only; Newhart performs
  the real ranking pass after deploy (plus the >6000-char record splits).

#### Changed (v3.1, test-design-v3.md §7)
- Case IDs renamed to the authoritative TC-850-RANK-01..08 (they supersede
  TIER-01..03 and the drop-order parts of BUDGET-01/03/04; budget math
  unchanged). bootstrap_set_rank reworked to a MINIMAL shift (RANK-07): a
  free target rank shifts nothing; an occupied target shifts only the
  contiguous occupied run — never a full-table renumber. New
  bootstrap_assert_no_rank_conflicts() assembled-set guard (RANK-06): the
  per-table unique indexes cannot see across the federation boundary, so
  the guard is the rejection point for federated-vs-peer rank collisions;
  the hook also detects delivery-time ties and orders deterministically
  (by path) with a loud warning. RANK-05: focus subsets keep their GLOBAL
  rank order with gaps — never re-densified.

#### Added (v3 update)
- **Tier order + model-aware budget in the hook** (nova-mind#767/#795/#854):
  every session's records load in tier order (AGENT, UNIVERSAL, GLOBAL,
  generated domain list, DOMAIN, WORKFLOW, SCOPE) and drop from the tail
  when over budget — whole records only, never a mid-record cut, one log
  line per drop. Budget = min(OpenClaw caps read from the gateway config,
  20% of the primary model's context_window × CHARS_PER_TOKEN=4,
  configurable via BOOTSTRAP_CHARS_PER_TOKEN). The window is read ONLY
  from the agent's own DB's `ai_models` (never shared_memory directly,
  never the registry file); missing view/row/NULL degrades to a caps-only
  budget with a warning. Uses the model/modelProvider fields from
  nova-openclaw#269.
- **New label rule (same-agent detection dropped)**: any subagent session
  with a Focus label is a focus of the agent it runs as; any subagent
  without a label (or a failed label read) gets that agent's own selection
  minus HEARTBEAT, no scope clause. No path ever gives a subagent HEARTBEAT
  (hook-side defensive drop included). Label parsing: first `Focus[...]`
  occurrence only, case-insensitive, whitespace-tolerant, `Focus[]` = no
  label; labeled domains canonicalized against the live domain list
  (case- and separator-insensitive).
- **Discovery**: editable GLOBAL record `FOCUS_SPAWNING`
  (`sql/seed-focus-spawning.sql`, seed for NOVA's review — references
  `recommended_model_for_domain`) plus a generated LIVE domain list
  (`db:GENERATED/DOMAIN_INDEX.md`, fresh per bootstrap) delivered to
  main/peer sessions and labeled focus threads; unlabeled subagents get
  neither.
- **TC-850-DELIVER-05 canary**
  (`scripts/check-subagent-bootstrap-canary.sh`): staging postflight that
  spawns a real canary subagent and asserts a known `db:` record arrived
  post-filter.

#### Added (earlier in this run)
- **`get_agent_focus_bootstrap(agent, domains)`** sibling function
  (`cognition/migrations/067_focus_bootstrap.sql`, synced into
  `database/schema.sql`). Additive only — `get_agent_bootstrap()` is
  untouched, so non-subagent sessions keep the same row SET.
- **Focus handling in the bootstrap hook**
  (`cognition/focus/bootstrap-context/hook/handler.ts`): subagent sessions
  resolve their label from `event.context.sessionLabel`
  (nova-openclaw#268) with a try/catch-guarded session-entry fallback; and
  every file returned for a subagent session is named `AGENTS.md` (distinct
  `db:` paths) — fixing the nova-mind#852 delivery bug where OpenClaw's
  post-hook AGENTS.md-only allowlist silently dropped **all** db-sourced
  bootstrap content for **every** subagent session.
- **Tests**: `tests/test_focus_bootstrap.py` (SQL-level DOMAIN/SNAP/SIZE/
  SCOPE/DISCOVERY/PEER-SHAPE/BUDGET-06 cases against the ephemeral scratch
  DBs built by `tests/build_focus_scratch_db.sh`, now including a
  peer-shaped DB owned by a different role), extended
  `cognition/focus/bootstrap-context/hook/handler.test.ts` (36 passing:
  TIER-01..04, BUDGET-01..05, DISCOVER-01..05, DOMAIN-04..12, SNAP hook
  halves, DELIVER, FALLBACK-01..06). Staging-required cases (RESTART-01,
  MEM-02-LIVE, SIZE-03, DELIVER-05 live run, BUDGET-07 cross-check) are
  enumerated for the staging step.

#### Removed
- Same-agent (spawnedBy) detection from the hook — a labeled subagent is a
  focus of the agent it runs as; an unlabeled subagent gets the no-label
default. Resolves the v3 FALLBACK-06 contradiction: a failed label read can
never route a subagent to the named-agent path.

#### Not deployed
The installed hook at `~/.openclaw/hooks/db-bootstrap-context` remains
untouched; no production DB rows or functions were written (the focus
function and FOCUS_SPAWNING seed exist only in the ephemeral scratch DBs
until deploy).

### Batch: focus-bootstrap-850 (earlier history, superseded by v3 above)

The first iteration of this batch shipped the SQL sibling function and the
AGENTS.md delivery fix under the v2 design (same-agent detection,
byte-identical SNAP framing, caps-only sizing). See git history for its
details; everything above reflects the final v3 design.


### Batch: d100-weights-803 (Issue #803)

SE Run #1481. Adds per-slot weights to the D100 motivation table and rewrites
`roll_d100()` to draw from the weighted eligible pool.

#### Added
- **`motivation_d100.weight` column** (`numeric NOT NULL DEFAULT 1`,
  `CHECK (weight >= 0)`) and weighted `roll_d100()` rewrite in
  `memory/migrations/089_d100_weights.sql`. Weight is a relative probability
  within the eligible pool; fractional values are supported; weight `0`
  soft-mutes a slot and excludes it from the populated-slot 50% cap
  denominators.
- **Full #803 test suite** in `motivation/tests/test_roll_d100_migration.py`
  covering migration idempotency, fractional weights, weight-0 soft-mute,
  anti-repeat regressions, exact error text, triggers, announce-script
  compatibility, and immediate effect of weight updates; plus post-deploy
  schema-dump verification tests in
  `database/tests/test_check_schema_manifest.py`.

#### Documentation
- `motivation/README.md` — D100 Roll Mechanics section rewritten for weighted
  draws, weight-0 semantics, and weight-setting SQL.
- `motivation/ARCHITECTURE.md` §5 — updated to describe the `weight` column and
  its effect on eligibility and cap math.

### Batch: pg-notify-listener-relocation-612 (Issue #612)

#### Removed
- **`cognition/scripts/pg-notify-listener.py`**, **`cognition/systemd/pg-notify-listener.service`**, and the `_install_pg_notify_listener()` call in `agent-install.sh` (nova-mind#612) — local schema-sync tooling for `nova_memory` does not belong in the shared `nova-mind` repo. The listener, its unit file, its install wiring, and its dedicated pytest suite (`cognition/tests/test_pg_notify_listener_issue_{399,506,508}.py` plus `cognition/tests/conftest.py`) are removed; the canonical copy now lives in `NOVA-Openclaw/nova-workspace`.
- **`lib/tests/test_pg_env.py` TC-50/TC-51** — the two tests that loaded the listener script via a hardcoded repo-relative path are retired here; repo-relative `pg_env` resolution for the relocated listener is tested in nova-workspace's suite.

#### Fixed
- **Stale `pg_env` import-path reference in `memory/docs/database-config.md`** — updated the #405 example from the removed `cognition/scripts/pg-notify-listener.py` path to `nova-workspace/scripts/pg-notify-listener.py`.

#### Documentation
- `cognition/README.md` and `cognition/docs/system-level-controls.md` — removed or re-anchored references to the in-repo listener; the `OPENCLAW_AGENT_ID=gidget` spoof explanation now points at the canonical `nova-workspace/scripts/pg-notify-listener.py` copy.
- `tests/TEST-CASES-ISSUE-579.md` — added a forward pointer noting that both `nova_memory` and `agent_chat` listeners have relocated to `nova-workspace` per #612.
- **Postmortem note added** (nova-mind#612 acceptance criterion) — a full writeup of the 2026-08-17 schema-sync listener breach (root cause, five-account blast radius, PR #609 revert, and the three-part fix: repo removal + nova-workspace relocation + in-script account guard) now lives in `ARCHITECTURE.md` under "Postmortem: 2026-08-17 Schema-Sync Listener Breach (nova-mind#612)", cross-referenced from `nova-workspace/docs/pg-notify-listener.md`.

### Batch: first-install-separate-superuser-624-664 (Issues #624, #659, #661, #662, #663, #664)

SE Run #804. Closes the first-install / separate-superuser failure cluster: a fresh `agent-install.sh` run where the executing DB role is not a real PostgreSQL superuser (the common case for a standalone agent install that skips `shell-install.sh`'s interactive superuser prompt) previously failed at several different DDL stages with no clear diagnostic tying the failures together. Also restores a hand-authored function that a prior mechanical schema-dump commit silently clobbered, and adds a durable guard against a repeat.

#### Fixed
- **#624 — `append_run_note()` restored to `schema.sql` and the live `nova_memory` database** — Commit 6b8599e (2026-08-09), a mechanical `pgschema dump` re-dump, had silently removed the hand-authored `append_run_note(integer, text)` function (added in #557/#560) from `database/schema.sql` with no revert message and no changelog entry; the function was also absent from the live production database. Restored the exact `SECURITY DEFINER`, `SET search_path = public` definition to both `database/schema.sql` and the live DB. See `database/schema-reference.md`'s Functions table for the current signature and usage.
- **#624 — Anti-clobber veto so this cannot recur silently** — `database/.schema-manifest.toml` (new file) enumerates hand-authored schema objects (`append_run_note(integer, text)` is the first entry, plus a `[function_security]` section asserting its `SECURITY DEFINER`/`search_path` properties as literal substrings) that automated schema-sync tooling must never remove. `cognition/scripts/pg-notify-listener.py`'s `sync_schema_to_github()` now checks every manifest `[functions]` pattern against a freshly-dumped `schema.sql` **before** `git add`/commit/push; if any manifest object is missing by name, the entire sync is refused, the dump is reverted (`git checkout -- database/schema.sql`), and a distinct `agent_chat` alert names the missing object(s). A dump that removes a *non-manifest* object is unaffected and proceeds normally — this is a targeted veto, not a general anti-drop lock. `database/check_schema_manifest.py` (new file, wired into `.github/workflows/ci.yml`) is a second-line static CI backstop that additionally asserts the `[function_security]` substrings against the already-committed `schema.sql` with no DB connection required, fails **closed** (nonzero exit) on a malformed manifest, and catches the case where `schema.sql` changed through a path other than the listener (manual edit, revert, rebase). Because the listener does not inspect `SECURITY DEFINER`/`search_path` at sync time, a re-dump that keeps the function name but strips those properties is caught only at the CI layer — a documented commit-to-CI gap. Sanctioned removal path for a manifest entry: a human-reviewed PR editing the manifest first, then a separate live-DB `DROP` — never via the listener or any automated path. Manifest header documents the recurring mechanical-dump-clobber failure class this closes (five prior incidents: 50c1df3/7f979dc/11b00eb, e1ede21, 6b427e5, in addition to 6b8599e/#624 itself).
- **#659 (phase 1) — `ALTER DEFAULT PRIVILEGES FOR ROLE nova` statements stripped from `schema.sql` at dump time** — `schema.sql` shipped 53 `ALTER DEFAULT PRIVILEGES ... FOR ROLE nova ...` statements hardcoding the production owner role (`nova`) and NOVA's own subagent roster as grantees. `FOR ROLE nova` requires the executing role to be a superuser or a member of role `nova` — a condition a fresh non-`nova` agent install never satisfies, and the direct root cause of #661. `sync_schema_to_github()` now dumps to an in-memory buffer, strips ADP (`Type: DEFAULT_PRIVILEGE`) blocks via a new `_strip_default_privileges()`, and only then writes `schema.sql` — running before the #624 manifest veto so the veto evaluates the same artifact that gets committed. The currently-checked-in `database/schema.sql` received the same strip (53 blocks / 585 lines removed, pure deletion, `append_run_note()` presence unaffected). **Scope: phase 1 only** — plain `GRANT`/`REVOKE` statements (`Type: PRIVILEGE`/`COLUMN_PRIVILEGE`) are untouched; the #452 post-apply grant-reconciliation step in `agent-install.sh` still depends on those lines being present. Verified: `pgschema plan`+`apply` of the ADP-stripped schema succeeds end-to-end against a fresh scratch DB owned by a non-superuser, non-`nova` role.
- **#661 — Early guard warns when `PG_SUPERUSER` is not a real superuser** — Standalone `agent-install.sh` runs (no `shell-install.sh` prompt) leave `PG_SUPERUSER` unset, and `lib/pg-env.sh`'s fallback resolves it to the agent's own `DB_USER`. Previously this only surfaced later, at DDL time, as a `42501` failure on the ADP statements #659 has since stripped — database creation succeeded first, splitting the failure from its cause by several install stages. A new check in the prerequisites section (before any DB/role work) queries `pg_roles` for the resolved `PG_SUPERUSER` role and warns loudly — but does **not** abort — if it exists but is not a real superuser (`rolsuper = false`), or if the role does not exist yet. Non-fatal by design: #659 phase 1 means most fresh installs now succeed without a real superuser at all, so failing closed here would block installs that no longer need superuser privilege. The guard checks only `rolsuper` (the one DDL-privilege requirement that can still legitimately need a real superuser going forward, e.g. `CREATE EXTENSION`) — an earlier draft also checked `nova`-role membership, but that mirrored the ADP requirement #659 already removed, so checking it would test a requirement the guard's own trigger condition no longer needs.
- **#662 — Schema-mutating pre-migrations guarded against running before their target tables exist** — Pre-migrations run *before* the base schema apply in `agent-install.sh`. On a fresh first-install DB, `database/pre-migrations/005-backfill-d100-roll-log-announced-at.sql` and `006-lowercase-irc-username-values.sql` referenced `d100_roll_log`/`entity_facts` — tables that do not exist yet on a truly empty DB — and failed with `relation does not exist`. Invisible to repo-checkout testing, which always runs against an already-populated DB. Both files are now wrapped in a `to_regclass('public.<table>') IS NOT NULL` existence guard (chosen over reordering: lower blast radius, and on a genuinely fresh DB both migrations are semantic no-ops anyway since no rows exist yet to backfill/lowercase). Verified directly: both files run clean (exit 0, no-op) against a freshly created empty scratch DB, and still perform their real work against the populated `nova_memory` DB where the target tables exist.
- **#663 — Pre-migration files copied to `/tmp` so a separate superuser can read them** — When `PG_SUPERUSER != DB_USER`, pre-migration files under the agent's `$HOME` (mode `0750`) were not traversable by the distinct superuser unix user running the DDL. Mirrors the schema step's existing `/tmp`-copy + `chmod 644` pattern: each pre-migration file is copied to a `mktemp`'d `/tmp/pgschema-premigration-XXXXXX.sql` (tracked in `TMPFILES` for cleanup) before being passed to `_superuser_psql`.
- **#664 — `pgschema` plan/reorder/apply scratch files no longer pre-created by the wrong user** — `/tmp` has the sticky bit (`1777`), which blocks the agent user from renaming a file over a file owned by the `postgres`/superuser role — a failure mode hit by the plan → reorder → apply cycle's intermediate JSON files. Fixed in three steps: (1) initially made the plan/reorder output files superuser-writable; (2) switched to a dedicated non-sticky scratch directory (`mktemp -d /tmp/pgschema-scratch-XXXXXX`, `chmod 777`, tracked in a new `TMPDIRS` array cleaned up alongside `TMPFILES`) so both the agent user and the superuser can create/rename files inside it; (3) stopped pre-creating the plan-output file entirely — since `pgschema plan` writes it running *as* the superuser, the agent user must not create the inode first, or the superuser's later write conflicts with an agent-owned file. `cleanup_tmp()` now removes both tracked temp files and tracked temp directories.

#### Known non-blocking follow-up (found during QA validation of this batch, not fixed here)
- **#667 — `agent-install.sh` exits 1 in headless/non-interactive environments even on a successful install** — `_install_pg_notify_listener()` runs `systemctl --user daemon-reload` unguarded, under the script's `set -euo pipefail`. In a headless environment with no user D-Bus session (`Failed to connect to bus: No medium found`), that single line hard-kills the entire installer with exit 1 — even though every DB-side step (schema apply, grant reconciliation, pg-notify-listener file install) completed correctly ahead of it. Discovered during SE Run #804 Step 8 QA validation of this exact batch on a real separate-superuser first install at commit b7784e9. **This means: a headless/non-interactive `agent-install.sh` invocation on this branch does not yet exit 0 on success** — do not describe or rely on a clean exit-0 first-install until #667 lands. Sibling of #379 (same `systemctl --user` D-Bus dependency, different call site — service enable/start under `sudo` rather than `daemon-reload` under a bare headless shell).

#### Issues Closed
- #624 — `append_run_note()` silently removed by a mechanical schema-dump commit, no revert/changelog trail
- #659 (phase 1) — `ALTER DEFAULT PRIVILEGES FOR ROLE nova` in `schema.sql` requires superuser/role-nova membership, breaking fresh non-`nova` installs
- #661 — no early diagnostic when `PG_SUPERUSER` resolves to a non-superuser role; failure only surfaced later at a DDL step
- #662 — schema-mutating pre-migrations 005/006 fail with "relation does not exist" on a fresh first-install DB
- #663 — pre-migration files unreadable by a separate superuser unix user due to `0750` agent home permissions
- #664 — `pgschema` plan/reorder/apply scratch files hit `/tmp`'s sticky-bit rename restriction between the agent user and a separate superuser

### Batch: plan-dependency-ordering-597 (Issues #597, #447, #392)

#### Added
- **`database/plan_reorder.py`** (nova-mind#597, new file) — Dependency-aware reorderer for `pgschema plan --output-json` output, run as a new stage between `pgschema plan` and `pgschema apply` in `agent-install.sh`. Parses every planned SQL statement with `pglast` (real PostgreSQL grammar via `libpg_query`), extracts an object-level dependency graph (tables, columns, types, functions — including signature-aware identities for overload disambiguation — and views, with alias-resolved view→column edges and materialized-view support), and emits a topologically-sorted plan. Metadata-only statements (`COMMENT ON`, `GRANT`/`REVOKE`, `ALTER ... OWNER TO`, `SECURITY LABEL ON`) are treated as dependents of the object they target and are reassigned to follow the statement that creates it, so a moved `CREATE FUNCTION`/`CREATE TABLE` doesn't strand its comments/grants ahead of itself. Includes `validate_plan_invariants()`, an independent invariant checker that re-verifies every extracted dependency edge is satisfied in the final order (including a stricter column-level check) — this is the safety net that caught two of the five fix-loop regressions described below. A `null`, absent, or empty `groups` array (the shape `pgschema` emits for a genuine no-change plan) is treated as a valid empty plan and passed through with all top-level metadata preserved byte-for-byte — required for installer idempotency (re-running the installer on an up-to-date DB must not fail). CLI exit codes: `0` success, `2` malformed/unparseable plan JSON, `3` a top-level SQL statement failed to parse, `4` a true dependency cycle was detected; all non-zero exits print a statement-level diagnostic (offending SQL, detected dependency, suggested manual resolution).
- **CI: Schema Apply Regression job** (`.github/workflows/ci.yml`, nova-mind#597) — New `schema-apply` job runs on `feature/*` pushes and PRs to `main`, using two disposable Postgres service containers (`pgvector/pgvector:pg16` and plain `postgres:16`). `.github/scripts/provision-schema-roles.sh` extracts every role referenced by `GRANT`/`ALTER DEFAULT PRIVILEGES` in `database/schema.sql` and creates them as login-less placeholders (CI-only; the deployment guide owns real role/password provisioning) before four checks run: (1) positive control — `database/schema.sql` applies clean on an empty pgvector-enabled DB; (2) #392 negative control — `tests/fixtures/plan_reorder/schema_392.sql` is expected to fail; (3) no-pgvector control — `database/schema.sql` is expected to fail against plain `postgres:16` (missing `vector` type); (4) a from-scratch `pgschema plan` against the service container, expected to succeed with exit 0.

#### Fixed
- **`agent-install.sh` schema-apply exit-code gate (#597)** — Previously, a failed `pgschema apply` (or any earlier schema-apply-stage failure — extension install, pre-migration, `renames.json` step, `pgschema plan`, grant reconciliation) printed `⚠️ Schema apply failed (exit N) — continuing` but the installer's overall exit code was still `0`, so failures were only caught by grepping the log. The installer now checks a `SCHEMA_DIFF_SKIPPED` flag after the schema-management block and exits `1` if any non-hazard schema-apply-stage failure occurred, with a clear `Schema apply stage failed — installation aborting` message. The destructive-changes hazard check (unrelated safety stop, not a failure) is excluded from this gate and still exits 0 with a warning.
- **`pkg_import_name()` version-specifier stripping** (`agent-install.sh`, nova-mind#597) — `REQUIRED_PACKAGES` now includes `pglast==6.16` (pinned so the reorderer's parse behavior is deterministic in production). The package→module-name mapping previously passed the full PEP 440 specifier (e.g. `pglast==6.16`) to `python3 -c "import pglast==6.16"`, a syntax error that made the installer falsely report the package missing even when installed. `pkg_import_name()` now strips everything from the first `<`, `>`, `=`, `!`, or `~` character before mapping to a module name. Known follow-up (not yet fixed, tracked in nova-mind#600 N3): PEP 508 extras syntax (`pkg[extra]==1.0`) is not covered by a dedicated test.
- **Fresh-install ordering failures resolved by the reorder stage:**
  - **#597** — `get_strictest_mutability()`, `v_current_stateful_facts`, and `v_fact_grades` (all referencing `entity_facts.mutability_class`) landed in the same pgschema transaction group as the `ALTER TABLE entity_facts ADD COLUMN mutability_class`/`assertion_intent` statements that define the columns they reference, but *after* them in plan order — the group aborted and rolled back all 52 planned changes.
  - **#447** — `GRANT UPDATE (..., reserved, ...) ON TABLE motivation_d100` was ordered before the `ALTER TABLE motivation_d100 ADD COLUMN reserved` that creates the granted column, in the same implicit transaction.
  - **#392** — `v_portfolio_allocation` (and similar views) referenced the `positions` table before its `CREATE TABLE` statement in generated plan order.

#### Fix-loop history (SE run #709, staging validation)
Four staging deploys surfaced five distinct defects in the reorderer before it passed; each is preserved here as a record of the failure classes this tool now handles, since none is independently visible from the final code:
1. **COMMENT/GRANT stranding on function signature moves** — moving a `CREATE FUNCTION` to a later group did not move its `COMMENT ON FUNCTION`/`GRANT EXECUTE` dependents with it.
2. **Schema-qualified name mismatch** — `COMMENT ON TABLE public.foo` (schema-qualified) failed to match the unqualified `table:foo` identity emitted by `CREATE TABLE foo`, producing zero dependency edges for any schema-qualified metadata statement.
3. **View→column dependencies unmodeled** — `CREATE VIEW ... SELECT ef.assertion_intent ...` was not recognized as depending on the column referenced through a table alias (`ef` → `entity_facts`), so a moved `ADD COLUMN` could still strand a view ahead of it.
4. **`groups: null` rejected as malformed** — `pgschema` emits `"groups": null` (not `[]`) for a genuine no-change plan; the reorderer initially rejected this shape, hard-failing every idempotent re-install.
5. **CI schema-lint job non-functional (AC-6)** — the originally-proposed CI job's trigger patterns never matched the feature branch and its positive control failed on a missing role (`argus`) that neither `ci.yml` nor `agent-install.sh` provisions; fixed by adding `.github/scripts/provision-schema-roles.sh` and correcting the trigger patterns, then confirmed with a real green Actions run.

#### Known limitations at the time of #597 (tracked in nova-mind#600; explicit CTE body refs, `ADD COLUMN ... DEFAULT <expr>` refs, and multi-overload call fan-out subsequently resolved in `nova-mind#864` above)
- CTE column dependencies are unmodeled — `WithClause.ctes[].ctequery` falls through generic AST traversal, so a view/CTE referencing a column added later in the same plan is not detected (no current production CTE-based view has this shape, but a future one could).
- `ALTER TABLE ... ADD COLUMN ... DEFAULT <expr>` does not extract dependencies from the default expression.
- Cross-table index predicates (partial index `WHERE` clauses referencing a second table) are not modeled.
- `DROP TYPE` does not produce a defines-edge for `TypeName`-shaped objects (degrades safely to a missing edge, never a wrong one).
- Function-overload disambiguation: when a plan contains 2+ overloads of the same function name, a simple-name reference (e.g. from a trigger body) is dropped entirely rather than conservatively depending on all candidates (N1); `OBJECT_KIND_MAP` is missing `SCHEMA`/`DOMAIN`/`EXTENSION`/`MATVIEW` kinds, so `GRANT ON DOMAIN`/similar produce a malformed identity and lose their dependency edge (N2).

#### Issues Closed
- #597 — pgschema plan misorders GRANT/COMMENT/view statements before their dependencies on fresh install
- #447 — pgschema plan misorders GRANT before ALTER TABLE ADD COLUMN (same defect class as #597)
- #392 — schema.sql/plan ordering: view references table before its definition

### Batch: agent-chat-extraction-579 (Issue #579)

#### Removed
- **`agent_chat` message bus fully extracted to `NOVA-Openclaw/agent-chat`** (nova-mind#579) — Schema (`database/agent-chat/schema.sql`), migrations (`database/agent-chat/migrations/`), the OpenClaw channel plugin (`cognition/focus/agent_chat/`), and the one-shot migration runbook (`scripts/agent-chat-migration/`) are removed from this repo. `agent-install.sh` no longer resolves `agentChatDatabase`, applies bus schema/migrations, enforces the #569 production-mutation refusal guard, builds/syncs the plugin, or injects `channels.agent_chat`/`plugins.entries.agent_chat` config — all of that now lives in the dedicated repo.
- **`tests/install/test_agent_chat_installer.bats`** (496 lines) — removed; its assertions (`.pgpass` provisioning/idempotency, `postgres.json` section writes, config strip/injection, listener install) are re-homed in `NOVA-Openclaw/agent-chat/tests/test_agent_chat_installer.bats` (27 tests). The old #569 refusal-guard tests are not ported — the guard itself no longer exists by design; nova-mind's installer has no DDL code path against `agent_chat` to guard.

#### Added
- **`lib/agent-chat-peer-detection.sh`** (nova-mind#579) — Optional peer-detection library sourced by `agent-install.sh`. Detects whether an `agent_chat` bus is present (via `postgres.json`'s nested `agent_chat` section plus a reachability probe), and if so, delegates to the peer repo checkout (`${AGENT_CHAT_REPO:-$HOME/agent-chat}`): invokes `register-agent.sh <agent>` then `install-plugin.sh --agent-name <agent>`. If the bus is absent, skips silently with one informational line and writes no `agent_chat` artifacts. If configured-but-unreachable or configured-but-checkout-missing, warns and continues — the bus is optional by design, and installation never fails because a peer bus isn't present or isn't checked out.
- **Schema-version compatibility handshake** (nova-mind#579, QA F-1) — After registration, compares the bus's live `schema_version` against `KNOWN_COMPATIBLE_AGENT_CHAT_SCHEMA_VERSION` (currently `3`, matching the agent-chat repo's fully-migrated baseline) and warns (does not fail) on a directional mismatch — older-than-expected or newer-than-expected are distinguished in the warning text.
- **`tests/install/test_agent_chat_peer_detection.bats`** (nova-mind#579) — 10 test cases covering all four detection/registration paths (present+registered, absent, unreachable, configured-but-checkout-missing) plus the schema-version handshake.

#### Fixed
- **Schema-version handshake constant bumped from stale `1` to `3`** (nova-mind#579, QA F-1) — `KNOWN_COMPATIBLE_AGENT_CHAT_SCHEMA_VERSION` initially shipped as `1`, which would have fired a compatibility warning against every fully-migrated bus (schema_version 3 after schema.sql + all three migrations) immediately on merge. Fixed before step-7 platform testing began.

#### Documentation
- `README.md`, `ARCHITECTURE.md`, `memory/README.md`, `memory/INSTALLATION.md`, `memory/docs/database-config.md`, `cognition/README.md`, `cognition/docs/installation.md`, `cognition/docs/cross-database-replication.md`, `cognition/docs/multi-agent-addressing.md`, `database/schema-reference.md`, `psyche/ARCHITECTURE-agent-chat.md`, `cognition/focus/protocols/agent-chat.md`, `cognition/focus/skills/agent-ecosystem/SKILL.md`, `memory/docs/database-schema-guide.md`, `memory/docs/deployment-setup-guide.md`, `memory/docs/semantic-search-guide.md` — updated to describe `agent_chat` as an optional external peer system owned by `NOVA-Openclaw/agent-chat`, replacing in-repo ownership language and stale `database/agent-chat/`, `cognition/focus/agent_chat/`, and `scripts/agent-chat-migration/` path references.

#### Known follow-ups (filed, not fixed in this batch)
- **[nova-mind#582](https://github.com/NOVA-Openclaw/nova-mind/issues/582)** — `agent-spawner.py` and `github-issue-watcher.py` bypass `postgres.json` entirely, connecting via bare `psycopg2.connect(dbname="agent_chat")`. Deferred from #579 by design (step-2 validation report, §1A).
- **[nova-mind#584](https://github.com/NOVA-Openclaw/nova-mind/issues/584)** — `_agent_chat_schema_version()` in the new peer-detection lib hardcodes the literal database name `agent_chat` instead of resolving `.agentChatDatabase`, so the version handshake silently no-ops on isolated/staging-style deployments (QA F-5).
- **[nova-mind#585](https://github.com/NOVA-Openclaw/nova-mind/issues/585)** — `_agent_chat_detect_bus()`'s presence probe has the same hardcoded-name defect class, creating a false-positive-"present" risk on a shared cluster with an unrelated same-named database and no `.agentChatDatabase` override (QA F-6).
- **[agent-chat#1](https://github.com/NOVA-Openclaw/agent-chat/issues/1)** — the new repo's `pg-notify-listener-chat.py` still imports nova-mind's deployed `pg_env.py` from `~/.openclaw/lib` rather than vendoring its own copy (QA F-2).
- **[agent-chat#2](https://github.com/NOVA-Openclaw/agent-chat/issues/2)** — `register-agent.sh` should canonicalize `PGHOST` via `realpath` before `.pgpass` writes/reads, as defensive hardening against a host-environment symlink quirk found during staging (F-4).
- **Process note (not a code issue):** a data-bearing TC-04 adoption rehearsal (real production `agent_chat` snapshot restored to an isolated instance, installer run against it) is a required precondition before any production deploy/cutover of this extraction — not before merge. See `NOVA-Openclaw/agent-chat`'s `docs/adoption-guide.md` and `reports/SE643-step8-qa-validation.md` §3.

#### Issues Closed
- #579 — Extract agent_chat message bus into a dedicated repository

### Batch: agent-chat-reply-to-548 (Issues #548, #569, #403)

#### Added
- **`send_agent_message()` gains a 5th positional parameter `p_reply_to integer DEFAULT NULL`** (nova-mind#548) — `database/agent-chat/migrations/001-send-agent-message-reply-to.sql` drops all historical overload signatures (3-arg, 4-arg, 5-arg) before recreating the final 5-arg function, so exactly one `public.send_agent_message` overload exists after applying. Both canonical schema files (`database/agent-chat/schema.sql`, and the deprecated-but-kept-in-sync `cognition/focus/agent_chat/schema.sql`) were synced to the same 5-arg definition, including the same defensive `DROP FUNCTION IF EXISTS` guard for all three historical signatures immediately before `CREATE OR REPLACE` — this prevents a transient function-overload-ambiguity window when `agent-install.sh` re-applies `schema.sql` against a live database that still has the pre-#548 4-arg signature. `agent_chat.expires_at timestamptz` (with a partial index `WHERE expires_at IS NOT NULL`) was also added, computed from the existing but previously-unused `p_ttl` parameter.
- **`send_agent_message()` now validates `LOWER(p_sender) = session_user`** (nova-mind#548) — Uses `session_user` (the actual connected role), not `current_user` (which the function's own `SECURITY DEFINER` context sets to the function owner, `postgres`), so a caller cannot spoof another agent's identity by passing a false `p_sender` argument.
- **`send_agent_message()` rejects self-addressed messages** (nova-mind#548) — Raises an exception if the (lowercased) sender appears in its own (lowercased) recipients array; there is no legitimate use case, this always indicates a typo.
- **`enforce_agent_chat_function_use()` trigger rewritten to check `current_user = 'postgres'`** (nova-mind#548) — Replaces the prior `SET LOCAL agent_chat.bypass_gate = 'on'` session-variable gate. `send_agent_message()` is `SECURITY DEFINER` and owned by `postgres` (see #569 below), so `current_user = 'postgres'` inside its body; the trigger now authorizes DML on that basis, which cannot be spoofed by a session variable a caller might set directly. The trigger also now blocks direct `UPDATE`/`DELETE` in addition to `INSERT` (messages are immutable), still allowing the logical-replication apply worker to pass through.
- **`cognition/focus/agent_chat/src/channel.ts`: reply insertion is now a single atomic `send_agent_message(...)` call** (nova-mind#548) — `insertOutboundMessage()` passes `replyTo` as `p_reply_to` via named-argument SQL (`p_ttl => $4::interval, p_reply_to => $5::integer`) in the same `SECURITY DEFINER` call that performs the insert, instead of a separate `UPDATE agent_chat SET reply_to = ...` after the insert. The old two-step pattern's `UPDATE` was rejected by the DML lockdown trigger in some call paths; the new atomic insert has no such gap. `insertOutboundMessage` and `processAgentChatMessage` are now exported for testability.
- **FK-violation (SQLSTATE 23503) on `reply_to` handled as a distinct error class** (nova-mind#548) — An invalid/deleted parent message id now logs `Reply for message <id> rejected: invalid reply_to (foreign key violation)` instead of the generic failure message, so operators can distinguish this class from other reply failures.
- **`markMessageFailed` now reachable from inside `deliver()`'s catch block** (nova-mind#548) — The real OpenClaw runtime's reply dispatcher wraps `deliver()` in a `.then().catch(onError)` promise chain, which swallows a thrown error before it reaches `processAgentChatMessage`'s outer `catch`. `channel.ts` now calls `markMessageFailed()` directly inside `deliver()`'s catch, before re-throwing, so `agent_chat_processed.status` is reliably set to `'failed'` regardless of whether the dispatcher's own catch ever inspects the rejection.
- **`markMessageRouted()` guarded against clobbering a terminal status** (nova-mind#548) — The `UPDATE` now includes `AND status NOT IN ('failed', 'responded')`, preventing a downstream "routed" transition from overwriting a terminal status (e.g. `failed`, written by the `markMessageFailed` fix above) already recorded earlier in the same reply cycle.
- **`agent-install.sh` `agentChatDatabase` config key + refusal guard** (nova-mind#569) — The installer resolves the `agent_chat` bus target database via `agentChatDatabase` (top-level string key in `~/.openclaw/postgres.json`) → `AGENT_CHAT_DB_NAME` env var → default `agent_chat`, and persists the resolved value back to `postgres.json`. If the resolved name is the literal production database name `agent_chat` and the installer is not running as the `nova` unix account (checked via `whoami`, not `$PGUSER` — not spoofable via env), it hard-refuses and exits non-zero, preventing a staging/dev install from mutating the shared production bus.
- **`agent-install.sh` applies `database/agent-chat/schema.sql` unconditionally before running migrations** (nova-mind#548) — Guarantees a fresh install has the tables/triggers/functions that migration files assume already exist, since the schema file is fully idempotent (`CREATE IF NOT EXISTS`/`CREATE OR REPLACE`).
- **Schema files explicitly assign `send_agent_message()` ownership to `postgres`** (nova-mind#569) — `ALTER FUNCTION ... OWNER TO postgres`, wrapped in a `DO` block that catches `insufficient_privilege` and logs a `RAISE NOTICE` instead of failing, so a non-superuser devtest apply still succeeds. Without this, a non-postgres superuser applying the schema/migration becomes the function owner, and the `current_user = 'postgres'` trigger check (above) then denies every agent's `send_agent_message()` call with permission-denied.

#### Fixed
- **Per-field section-over-ENV precedence ported to all three TypeScript `loadPgEnv()` copies** (nova-mind#403) — `lib/pg-env.ts`, `memory/lib/pg-env.ts`, and `cognition/focus/agent_chat/lib/pg-env.ts` now apply the same per-field contract Python's `load_pg_env()` gained in #405: a field explicitly defined (non-null, non-empty) inside a requested `section` wins over a pre-exported ambient ENV var for that field only; fields the section omits are unaffected and still fall through to ENV → flat-config → default. Closes the gap where a gateway shell already exporting `PGDATABASE=nova_memory` could override `cognition/focus/agent_chat/src/channel.ts`'s `loadPgEnv(undefined, "agent_chat")` call — a confirmed affected caller prior to this fix. Ports the Python TC-30–TC-43 test coverage to the TS test suites, including a regression test for the staging failure mode described above.

#### Migrations
- `database/agent-chat/migrations/001-send-agent-message-reply-to.sql` (nova-mind#548) — Drops all historical `send_agent_message` overloads, recreates the 5-arg function with `p_reply_to`, re-applies `ALTER FUNCTION ... OWNER TO postgres` (wrapped for non-superuser applies), and re-grants `EXECUTE` to `victoria`/`nova-staging`.

#### Tests
- `cognition/focus/agent_chat/tests/agent-chat-function.test.mjs`, `cognition/focus/agent_chat/tests/channel-insert.test.mjs` (nova-mind#548) — Node built-in test suites: migration mechanics, overload-ambiguity avoidance, `send_agent_message()` behavior (reply_to, named args, backward compatibility, TTL, FK violations, validation guards, atomicity, ownership/ownership-guard skip-on-non-superuser), `insertOutboundMessage`'s single-query/no-UPDATE contract, and `processAgentChatMessage`'s FK-violation logging + `markMessageFailed`/`markMessageRouted` status-guard behavior.
- `tests/install/test_agent_chat_installer.bats` (nova-mind#569) — `postgres.json` `agentChatDatabase` assertions and refusal-guard simulation for a non-nova user targeting `agent_chat`.
- `lib/pg-env.test.ts`, `memory/lib/pg-env.test.ts`, `cognition/focus/agent_chat/lib/pg-env.test.ts`, `memory/tests/test-pg-env.ts` (nova-mind#403) — Ported Python TC-30–TC-43 coverage; includes the `PGDATABASE`-shadowing regression test for the `agent_chat` section.

#### Issues Closed
- #548 — `send_agent_message()` reply_to param + atomic insert (replaces insert-then-UPDATE that hit the DML lockdown trigger)
- #569 — Installer agent_chat provisioning: parameterized database target + production-mutation refusal guard
- #403 — TypeScript `loadPgEnv()` per-field section precedence over ENV (parity with Python #405)

### Batch: completion-log-reconcile-561 (Issue #561)

#### Added
- **`completion-log-reconcile.py` — deterministic completion-side daily-log reconcile** (nova-mind#561) — Closes the gap where closed `work_queue` rows and completed `workflow_runs` rows could fail to produce a corresponding daily-log completion line. The script runs LLM-free from cron every few minutes, scans both tables for terminal-status rows whose `completion_logged_at` watermark is NULL, and appends exactly one line per row to the correct `~/.openclaw/workspace/memory/YYYY-MM-DD.md` file (dated by the row's own completion timestamp, not script-run time):
  - `work_queue`: `- HH:MM wq#<id> closed (<kind>): <description> — <status>` for rows reaching `done`/`failed`/`stale`/`cancelled`.
  - `workflow_runs`: `- HH:MM workflow run #<id> <status> (workflow <workflow_id>): <trigger_context>` for rows reaching `completed`/`failed`/`cancelled`.
  - **Two-phase idempotency:** a file-grep pre-check (current day + adjacent days) fires before append, and `completion_logged_at` is set only after the append succeeds, so a crash between append and commit is recovered by the next run with zero duplicate lines.
  - **Marker anchoring:** the grep pattern uses a word boundary immediately after the numeric id so a shorter id cannot false-match inside a longer prefix id (e.g. `#1` inside `#10`) — fixes the S2/P1 collision found during QA desk review.
  - **Sanitization:** description/trigger_context whitespace is collapsed to single spaces; long text is truncated to 120 chars (work_queue description) or ~80 chars (trigger_context) with a trailing `…`; Markdown structural characters are preserved verbatim.
  - **Shared flock:** both `completion-log-reconcile.py` and `generate-daily-log.py` acquire an exclusive advisory `flock` on `~/.openclaw/workspace/memory/.daily-log.lock` during their read/write/rename critical sections, preventing inter-script races.
  - **Watermark fallback:** `work_queue` uses `COALESCE(completed_at, last_checked_at, created_at)`; `workflow_runs` uses `COALESCE(completed_at, started_at)`. Rows with unusable timestamps are skipped with a stderr warning rather than crashing.

#### Migrations
- `memory/migrations/087_completion_log_watermark.sql` (nova-mind#561) — Adds `completion_logged_at timestamptz` to both `work_queue` and `workflow_runs`, with `COMMENT ON COLUMN` documenting the watermark semantics, and seeds the column for all already-closed rows at deploy time via `COALESCE(completed_at, now())` guarded by `WHERE completion_logged_at IS NULL`. The migration header documents the operational risk that re-applying against a live system will seed any row that became terminal between applies, permanently excluding it from the reconcile scan; drain pending closures with `completion-log-reconcile.py` before re-applying.

#### Changed
- **`generate-daily-log.py` companion flock** (nova-mind#561) — Small, surgical change to wrap the existing read/modify/atomic-rename critical section with the same shared advisory lock used by `completion-log-reconcile.py`, closing the deterministic race at 00:05/06:00/12:00/18:00 UTC cron boundaries.
- **`database/schema.sql` + `database/schema-reference.md`** (nova-mind#561) — Declarative schema and table listing updated to include the new `completion_logged_at` column on both tables, matching the migration.
- **`agent-install.sh` crontab wiring for `completion-log-reconcile.py`** (nova-mind#562) — Installs/verifies an idempotent `*/5 * * * *` cron entry that runs the LLM-free script every few minutes, appending output to `~/.openclaw/logs/completion-log-reconcile.log`. Mirrors the existing `generate-daily-log.py` idempotent marker-grep pattern and includes `--no-cron` / `--verify-only` support.

#### Fixed
- **PGUSER cron-environment resolution in `completion-log-reconcile.py` and `generate-daily-log.py`** (nova-mind#564) — Staging integration testing of the #562 cron wiring found every cron invocation of `completion-log-reconcile.py` exiting 1 with `fe_sendauth: no password supplied`. Root cause: `connect()`'s PGUSER fallback was `os.environ.get("USER", str(os.getuid()))`, and Debian cron does not set `USER` — only `LOGNAME`/`HOME`/`SHELL`/`PATH` — so under cron the fallback resolved to the literal numeric UID string (e.g. `"1005"`), which matched no database role and no `.pgpass` entry. Both scripts now resolve PGUSER via `getpass.getuser()` (checks `LOGNAME`/`USER`/`LNAME`/`USERNAME` in order, falling back to `pwd.getpwuid(os.getuid())` only if none are set), which always returns a username string under a stripped cron environment. Test fixtures/helpers in `tests/test_completion_log_reconcile.py` that hardcoded `PGUSER="nova"` were also updated to derive the current OS user via `getpass.getuser()`, fixing a secondary staging failure where the `TestFlockMutualExclusion::test_generate_daily_log_takes_same_lock` test connected as a role lacking grants on staging. Verified on staging with a clean before/after cron repro (08:25 UTC pre-fix run: `fe_sendauth`; 08:30 UTC post-fix run, same cron slot: `Appended 0 line(s)`, exit 0).

#### Tests
- `tests/test_completion_log_reconcile.py` (nova-mind#561, nova-mind#564) — 64 automated cases covering line formatting, sanitization, watermark fallback, idempotency, crash recovery, midnight-boundary dating, status decision tables, migration idempotency (including the amended TC-561-26 semantics), failure modes (permission errors, unreachable DB, DB permission-denied), flock mutual exclusion, the TC-561-35 numeric-prefix collision regression for both tables, and `TestConnectUserResolution` — a cron-env regression suite that unsets all of `USER`/`LOGNAME`/`LNAME`/`USERNAME` and asserts the resolved PGUSER is a username string (not the numeric UID) for both `completion-log-reconcile.connect()` and `generate-daily-log.connect()`.

#### Issues Closed
- #561 — completion-log-reconcile: deterministic daily-log completion lines for work_queue + workflow_runs
- #562 — completion-log-reconcile.py: no crontab/sweeper invocation wiring — feature is inert in production
- #564 — completion-log-reconcile.py fails on every cron invocation: PGUSER fallback reads USER (unset under Debian cron) → connects as UID string → fe_sendauth

### Batch: append-run-note-557 (Issue #557)

#### Added
- **`append_run_note(p_run_id integer, p_note text)` — server-side timestamped `workflow_runs.notes` append** (nova-mind#557) — Promotes lesson 757 ("append, don't overwrite, run notes") from convention to database-enforced behavior. Previously, agents updated `workflow_runs.notes` directly via ad-hoc `UPDATE ... SET notes = COALESCE(notes,'') || ...` statements, which meant every caller had to independently reproduce the correct concatenation and timestamp formatting — and nothing prevented a caller from clobbering existing notes with a plain `SET notes = '...'`. `append_run_note()` is now the single supported write path:
  - **Signature:** `append_run_note(p_run_id integer, p_note text) RETURNS void`.
  - **Security model:** `SECURITY DEFINER`, `SET search_path = public` pinned (prevents search-path hijacking since it runs with definer privileges). `EXECUTE` is granted to all 17 agent database roles, so any agent can append a note to any run — the function only writes the single `notes` column via its own `UPDATE`, it does not expose broader `workflow_runs` write access.
  - **Timestamp format:** Each call prepends a UTC stamp of the form `YYYY-MM-DD HH24:MI UTC — ` ahead of the note text, computed server-side via `now() AT TIME ZONE 'UTC'` (not the caller's session timezone), then appends the stamped line to the existing value with a newline separator — the very first note on a run gets no leading newline.
  - **NULL vs. empty-string handling:** `p_note IS NULL` raises `append_run_note: p_note cannot be NULL`. An empty string (`''`) is accepted and produces a stamped line with nothing after the `— ` separator — this is intentional (e.g. a bookend marker with no free-text content) and documented in the function's `COMMENT ON FUNCTION`.
  - **Missing run_id:** Raises `append_run_note: run_id % not found` when no row matches `p_run_id` (checked via `FOUND` after the `UPDATE`).
  - **Usage:** `SELECT append_run_note(<run_id>, 'note text');`
  - Defined in `database/schema.sql` (~lines 3804-3843), applied via the standard `pgschema` declarative flow — no new migration file needed since `workflow_runs.notes` already existed as a column, only the write-path function is new.

#### Tests
- `tests/issue-557/test-append-run-note.sh` + `tests/issue-557/README.md` (nova-mind#557) — TC-1 through TC-16 automated (concatenation/newline behavior, NULL vs. empty-string notes, nonexistent run_id, NULL run_id, `SECURITY DEFINER`/`search_path` catalog verification, per-role `EXECUTE` privilege checks across all 17 agent roles, unicode/long-note/special-character payloads, concurrent-append ordering) plus TC-17/TC-18 documented as manual staging steps for `pgschema apply`/re-apply idempotency (full schema apply against a staging database mirroring production roles is required for these two; not automatable in the same script). Staging run: all cases PASS; QA verdict PASS-WITH-CONDITIONS (conditions are follow-up items, not blockers — see nova-mind#559).

#### Issues Closed
- #557 — Promote lesson 757 (append-only workflow run notes) to a database-enforced `append_run_note()` function

### Batch: memory-extraction-reliability-497 (Issue #497)

#### Fixed
- **Config-driven, hot-reloadable extraction timeout** (nova-mind#497) — The `memory-extract` plugin (`memory/plugins/memory-extract`) previously used a fixed 30-second `EXTRACTION_TIMEOUT_MS` constant (#485). Post-deploy monitoring (issue #497, discovered via SE run #448 step 12 introspection) found deepseek-v4-flash's p95 extraction latency regularly exceeded 30s, producing a ~15% first-attempt timeout rate (9 of 13 dead-letter rows in a 3.5h window) — all of which succeeded on replay, confirming the constant was too tight rather than indicating a genuine hang. `loadExtractionTimeoutMs()` now reads `extraction_timeout_ms` from `~/.openclaw/scripts/memory-extraction-config.json` on every hook invocation (no caching, so edits hot-reload with no gateway/hook restart), defaulting to **90000ms (90s)** when the field is absent, non-numeric, or `<= 0`. Precedence: `EXTRACTION_TIMEOUT_MS_OVERRIDE` env var (test-only) > config file > hardcoded default. The 90s default is not arbitrary: `extract_memories.py`'s inner `requests.post(..., timeout=60)` call is 60s, and the outer hook timeout must exceed it so a slow LLM call fails cleanly inside the Python child (normal `RuntimeError`, exit 1) rather than being `SIGTERM`'d by the hook mid-request.
- **One-shot JSON repair pass + `json_parse_failure` exit-code taxonomy** (nova-mind#497) — `extract_memories.py`'s `call_llm()` previously raised a bare `RuntimeError` (indistinguishable from a network/HTTP failure) on any non-JSON LLM response, with no recovery attempt for near-miss malformed output. `call_llm()` now makes exactly one repair attempt via the new `json_repair` dependency when `json.loads()` fails (no retry loop, no re-prompt). A bare top-level JSON array is handled explicitly: a list of fact-shaped dicts (each with `key` or `value`) wraps to `{"facts": [...]}`; an empty list is a no-op (`{}`); anything else (bare scalars, non-fact-shaped dicts, or a non-dict/non-list top-level type) raises the new `JsonParseFailure` exception (a dedicated `RuntimeError` subclass so `main()`'s exit-code dispatch is unambiguous). `main()` maps `JsonParseFailure` to **exit code 2** (distinct from the existing generic-error exit code 1); `handler.ts` maps exit code 2 to `failure_reason='json_parse_failure'` in the `extraction_failures` dead-letter table, with timeout detection still taking precedence over exit-code inspection when both could apply.
- **Type-generic fact-value coercion** (nova-mind#497) — `coerce_fact_value()` normalizes any LLM-emitted value type before persistence instead of only handling strings: `bool` → `"true"`/`"false"` (JSON-lowercase literal; `False` now survives falsy guards instead of being silently dropped), `int`/`float` → `str()`, `dict`/`list` → `json.dumps()`, `None` → skipped with a logged stderr notice (dropped, not stored as the literal string `"None"`), `str` → stripped as before.
- **Interpreter resolution chain + graceful `json_repair` degradation** (nova-mind#554, #555, amending the above) — Both spawn paths for `extract_memories.py` (the plugin and the standalone `extraction-replay.sh`) now resolve the Python interpreter via the same first-match-wins order: `EXTRACTION_PYTHON_CMD_OVERRIDE` env var → `python_cmd` key in `memory-extraction-config.json` → agent venv python (`~/.local/share/<user>/venv/bin/python3`) if present → bare `python3`. `handler.ts` logs the result once per invocation as `[memory-extract] Resolved extraction interpreter { pythonCmd: ... }` for deploy verification. `extraction-replay.sh` mirrors the same order and uses `$(id -un)` rather than `$USER` for the venv path lookup — `$USER` is unset in cron environments, which previously collapsed the venv path and silently fell through to bare `python3` under cron, reintroducing the system-python failure class this work closes (#555). Separately, `extract_memories.py`'s `json_repair` import is now lazy and guarded rather than a top-level unconditional import (#554): if the resolved interpreter's environment lacks `json_repair`, extraction still completes end-to-end — one stderr warning is logged, no repair attempt is made, and malformed JSON goes straight to exit code 2 / `failure_reason='json_parse_failure'`. Full docs: `memory/docs/memory-extraction-pipeline.md` ("Interpreter resolution" note in §1) and `memory/plugins/memory-extract`.

#### Migrations
- `memory/migrations/086_extraction_failures_json_parse_failure.sql` (nova-mind#497) — Extends the `extraction_failures.failure_reason` CHECK constraint to add `json_parse_failure` alongside the existing `nonzero_exit`/`timeout`/`spawn_error`/`unreplayable` values. Forward-only migration; header documents the accepted irreversible state for any `json_parse_failure` rows written before a hypothetical future revert (PostgreSQL does not retroactively re-validate existing rows against a loosened/dropped CHECK constraint).

#### Changed
- **`json_repair` added to `REQUIRED_PACKAGES`** (nova-mind#497) — Repo-root `agent-install.sh`'s Python venv setup now installs `json_repair` alongside `openai`/`tiktoken`/`psycopg2-binary`/`pillow`. Importable as `json_repair` directly, so no `PACKAGE_MODULE_MAP` entry was needed.

#### Tests
- `tests/issue-497/test_extract_memories.py` — pytest coverage for `call_llm()`'s JSON repair paths (valid JSON, repairable/unrepairable malformed JSON, bare-array wrap contract including empty-list no-op and non-fact-shaped rejection, markdown-fence stripping, unexpected top-level type), `coerce_fact_value()`'s type coercion matrix, and `main()`'s exit-code-2 mapping for all three `JsonParseFailure` raise sites.
- `memory/plugins/memory-extract/vitest-tests/` — Plugin unit tests for config-driven timeout (env override precedence, hot reload, malformed/missing/unreadable config fallback to default), the `json_parse_failure` exit-code-2 taxonomy mapping, timeout-takes-precedence-over-exit-code behavior, and the non-blocking invariant (plugin never throws).
- `tests/issue-497/validate-migration.sh` — Migration 086 idempotency (two consecutive applies succeed), CHECK constraint extension verification, and existing-row safety (pre-migration `nonzero_exit` rows remain valid and unchanged after the constraint is extended).

#### Issues Closed
- #497 — memory-extract: ~15% extraction timeout rate at fixed 30s `EXTRACTION_TIMEOUT_MS` with deepseek-v4-flash (surfaced by #485 dead-letter table)

See `memory/CHANGELOG.md` for the memory-subsystem-side changelog entry.

### Batch: entity-resolver-relationship-stats-543 (Issue #543)

#### Added
- **Pronouns + relationship stats in turn-context entity injection** (nova-mind#543) — the turn-context entity injection (`memory/plugins/turn-context/src/entity-resolver.ts`'s `formatEntityContext()`) previously showed only a 7-key allowlist of facts. It now also renders:
  - `entities.pronouns` in the `👤 **Talking with:**` header, e.g. `👤 **Talking with:** Tabatha Janell Wilson (she/her)`.
  - An optional trust suffix from `entities.trust_level` (free-text, e.g. `— trust: friend`) — suppressed when the value is `'unknown'` (the column default) or NULL, since that conveys no information.
  - A new `📊 Known contact:` stats line with unfiltered fact count, first-seen date (`entities.created_at`), and last message timestamp + `provider:external_chat_id` ref (from `channel_transcripts`/`channel_sessions`) — falling back to `entities.last_seen` when no transcript row exists.
  - `relationships/lib/entity-resolver/resolver.ts`'s `getEntityProfile()` return type changed from a bare `EntityFacts` map to `EntityProfile` (`{ facts, stats }`) — a breaking signature change for any direct consumer. `resolver.ts` also gains a shared `mapDbEntity()` helper so `pronouns`/`trust_level`/`last_seen`/`created_at` ride on the existing cheap identifier-resolution query (`resolveEntity()`/`resolveEntityByIdentifiers()`) rather than a second round trip — this means pronouns/trust/last-seen survive a `getEntityProfile()` stats-query timeout, since they're already on the resolved `Entity` before the stats race even begins.
  - The stats query itself (unfiltered fact count + most recent transcript, via a single aggregate query with two `LEFT JOIN LATERAL`s) stays inside the existing 1s `Promise.race` timeout in `resolveEntityContext()`; on timeout or error it degrades to `{ facts: {}, stats: { factCount: 0, lastMessage: null } }`, matching the library's existing fail-closed contract.
  - Honorific guard path (`resolveEntityForGuard()`) is unchanged — it never triggers the stats query.
  - `database/schema.sql`'s `entities.trust_level` column comment updated from an enum-style description to reflect that it is free-text, not enforced by a CHECK constraint.

#### Fixed
- **`entities.last_seen` timezone-shift bug** (nova-mind#543) — `resolveEntity()`/`resolveEntityByIdentifiers()` originally rendered the naive (no-tz) `entities.last_seen` timestamp with `AT TIME ZONE 'UTC'`, which Postgres interprets as "convert from the session's timezone to UTC" — silently shifting the displayed value under any non-UTC session (e.g. `America/Chicago`). Fixed to render directly via `to_char(e.last_seen, 'YYYY-MM-DD HH24:MI "UTC"')` with no timezone conversion, matching how `created_at` is already rendered. See the RS-062 regression test in `relationships/lib/entity-resolver/test.ts` (run under `SET timezone='America/Chicago'`).

#### Tests
- `memory/plugins/turn-context/src/entity-resolver.test.ts` (nova-mind#543) — RS-001 through RS-062: full formatting matrix for `formatEntityContext()` (pronouns, trust suffix incl. `'unknown'`/NULL suppression, stats-line permutations, zero-fact/new-contact rendering, group-channel cache non-contamination), plus stats-query timeout/error-degradation behavior.
- `relationships/lib/entity-resolver/test.ts` (nova-mind#543) — integration scaffold plus RS-062 (timezone regression under `SET timezone='America/Chicago'`).

#### Issues Closed
- #543 — Pronouns + relationship stats in turn-context entity injection

See `relationships/CHANGELOG.md` for the entity-resolver library's own changelog entry.

### Batch: pg-notify-alert-sender-508 (Issue #508)

#### Fixed
- **`pg-notify-listener.py` alerts use connecting PGUSER as sender and self-safe recipients** (nova-mind#508) — Alert notifications (`_send_push_alert` and `_send_branch_alert`) in the schema-sync listener previously hardcoded the sender as `'schema-sync'`. Because `send_agent_message()` enforces `LOWER(p_sender) == session_user` and no `'schema-sync'` DB user exists, these alerts silently failed to deliver in production since 2026-07-12. The listener now dynamically binds the sender to the connecting `PGUSER` from `_agent_chat_env` (and uses that user to connect to the `agent_chat` database), prefixes the body with `[schema-sync]` for attribution, and applies a smart self-safe recipient resolution strategy (`_alert_recipients()`):
  - Excludes the sending user from the recipient list to satisfy the self-address guard in `send_agent_message()` (which throws if the sender is in the recipients list).
  - Routes primarily to `nova`. If the sender is `nova` (e.g. running as the primary nova agent), it falls back to `graybeard`. If both match the sender, it falls back to broadcast (`*`).
  - Alert helpers remain strictly non-raising; any error along the alert path (missing PGUSER, connection failure, or database error) is logged and swallowed, preventing alert failures from disrupting the schema-sync NOTIFY loop or hiding true sync success/failure outcomes.

#### Tests
- `cognition/tests/test_pg_notify_listener_issue_508.py` (nova-mind#508) — 23 new tests covering sender binding, message prefixing, recipient self-avoidance (nova → graybeard, graybeard → nova, and fallback broadcast), connection kwarg sourcing, failure swallow/non-raising behavior, raw bound SQL parameter verification, and end-to-end regression paths mirroring #399 and #506 failure states.
- `cognition/tests/test_pg_notify_listener_issue_399.py` and `cognition/tests/test_pg_notify_listener_issue_506.py` (nova-mind#508) — updated pre-existing assertions to align with the new PGUSER sender, message prefix, and self-safe recipient resolver.

#### Issues Closed
- #508 — pg-notify-listener.py agent_chat alerts are latently broken (hardcoded 'schema-sync' sender rejects)

### Batch: irc-entity-resolver-522 (Issue #522)

#### Added
- **IRC entity resolution** (nova-mind#522, PR #525) — `extractIdentifiers()` in `memory/plugins/turn-context/src/entity-resolver.ts` gains an `"irc"` case, producing a composite `ircUsername` identifier of the form `<network>/<nick>` (e.g. `late.sh/druidian`, always lowercased per IRC's `CASEMAPPING=ascii` semantics):
  - **Network** derivation (`deriveIrcNetwork()`): lowercases the server host, then strips a leading `irc.` or `irc-` prefix if present (falls back to the full lowercased host when no prefix matches, e.g. `chat.freenode.net` stays as-is). Host source priority: `event.metadata.host`/`senderHost` (when the channel adapter supplies it) → resolved from OpenClaw config via the new `resolveIrcHostFromConfig(accountId, config)`, which checks `channels.irc.accounts[accountId].host` first, then falls back to top-level `channels.irc.host`.
  - **Nick** parsing (`parseIrcNick()`): handles both a bare nick and a `nick!user@host` mask, taking everything before the first `!`.
  - `memory/plugins/turn-context/src/index.ts`'s `message_received` handler now caches `accountId` and `host` per sender (`SenderCache` interface) alongside existing fields, and passes the plugin's `config` object through the `before_prompt_build` context so `resolveIrcHostFromConfig()` can use the already-loaded config without re-reading `openclaw.json` from disk on every call.
  - If network derivation fails (no host resolvable from any source, or the stripped result is empty — e.g. a bare `irc.` host), IRC entity resolution gracefully skips (logs `IRC network derivation failed for sender ...` and returns `null`) rather than resolving with a garbage identifier.
  - Companion resolver-lib change: `relationships/lib/entity-resolver` gains `ircUsername` → `irc_username` in the `IDENTIFIER_TO_DB_KEY` constant (`resolver.ts`) and the `EntityIdentifiers` interface (`types.ts`). The library only stores/matches the already-composed value — it does not parse hosts or nicks itself.
  - Full identifier-mapping documentation: `relationships/ARCHITECTURE-entity-resolver.md`, `memory/docs/semantic-recall.md` (Entity Resolution section).

#### Fixed
- **`resolveIrcHostFromConfig()` hardened against malformed IRC config** (nova-mind#522) — Desk review during initial #522 testing found the original implementation called `.trim()` on `irc.accounts?.[accountId]?.host` and `irc.host` without a `typeof === "string"` guard, so a config value of the wrong type (e.g. `host: 12345`, from a hand-edited or corrupted `openclaw.json`) would throw synchronously into the shared `before_prompt_build` hook path for every message, not just IRC messages. The function now validates the IRC config shape (`irc && typeof irc === "object" && !Array.isArray(irc)`), checks `typeof === "string"` before every `.trim()` call, and wraps the entire body in try/catch returning `undefined` with a `console.warn` — matching the graceful-skip contract already used elsewhere in this file (`readOpenClawConfig()`'s own catch handles missing-file/invalid-JSON; this fix covers the additional unexpected-shape cases inside the already-parsed config object).

#### Migrations
- `database/pre-migrations/006-lowercase-irc-username-values.sql` (nova-mind#522) — One-time idempotent data cleanup: `UPDATE entity_facts SET value = lower(value) WHERE key = 'irc_username' AND value != lower(value)`. Normalizes pre-existing mixed-case `irc_username` fact values (e.g. `entity_facts` id=26989, `late.sh/Druidian`) to lowercase so exact-match resolution against the new lowercased composite values works immediately post-deploy. Must run atomically with (before or alongside) the code deploy above — read via `database/pre-migrations/` per the standard installer pre-migration path (see `memory/INSTALLATION.md`).

#### Tests
- `memory/plugins/turn-context/src/index.test.ts` (nova-mind#522) — TC-522-014–024, TC-522-032–036: new IRC identifier-extraction tests (bare nick, `nick!user@host` mask, missing host, empty/whitespace nick, IRC-legal special chars in nick, network-derivation case-folding and prefix handling, prefix-only-host empty-network skip) plus regression coverage confirming discord/telegram/slack/signal/unknown-provider/device-provider extraction paths are unchanged by the new `irc` case. TC-522-036 covers config-driven host resolution via `accountId` (default account → top-level host, named account → account-specific host).
- `memory/plugins/turn-context/src/index.test.ts` (nova-mind#522) — TC-522-028 (4 sub-cases): config-read/parse resilience for the IRC path — missing config file, invalid JSON, non-string `host`, non-string per-account `host`, all asserting graceful-skip (`{}`) with no throw. Only the two non-string-host sub-cases exercise the new `resolveIrcHostFromConfig` hardening fix above; the missing-file and invalid-JSON sub-cases exercise pre-existing `readOpenClawConfig()` resilience (its own try/catch predates #522). See `tests/TEST-CASES-ISSUE-522.md` for the execution-status tracker.
- `relationships/lib/entity-resolver/test.ts` (nova-mind#522) — TC-522-013: regression test confirming combined non-IRC identifier conflict detection (`resolveEntityByIdentifiers()`) is unaffected by the new `ircUsername` mapping.

#### Known follow-ups (not part of this fix)
- The `deviceId` identifier field exists in `EntityIdentifiers`/`IDENTIFIER_TO_DB_KEY` but has no corresponding `extractIdentifiers()` case in `memory/plugins/turn-context` today (TC-522-024 documents this gap as a regression guard — #522 must not, and does not, widen the default provider match to cover it). Out of scope for this issue.

#### Issues Closed
- #522 — IRC entity resolver support (composite `<network>/<nick>` identifier, config-driven host resolution, lowercase-normalization migration)

### Batch: schema-sync-branch-safety-506 (Issue #506)

#### Fixed
- **`sync_schema_to_github()` now asserts branch safety before every schema dump/commit/push** (nova-mind#506) — Every sync attempt since 2026-07-17 had silently committed and pushed schema dumps onto whatever branch the listener's working clone (`~/.openclaw/workspace/nova-mind`) happened to have checked out, because the function never verified `HEAD`. The clone was left on a stale feature branch after prior work concluded, causing pushes to fail (branch diverged from its remote) while `database/schema.sql` on `main` silently drifted from the live database — masked because failures only wrote a `False` event, with no alert. A new `_ensure_on_main()` check now runs first thing inside the existing git-lock critical section (after lock acquisition, before the `pgschema dump` step) on **every** call — there is no process-lifetime cache, so branch state is re-verified even between long-lived daemon invocations:
  - **Already on `main`:** fetch `origin` and fast-forward if origin is ahead; proceeds normally.
  - **Wrong branch or detached `HEAD`:** checkout `main`, fetch `origin`, fast-forward — proceeds normally once remediated. The previously-checked-out branch/commit is left untouched (no commits are ever created on it, before or during the switch).
  - **`main` has diverged from `origin/main` (ff-only merge fails):** abort loudly — no commit is created, nothing is pushed, local divergent commits are preserved unchanged. Returns `(False, None)` and sends an `agent_chat` alert (`_send_branch_alert()`, sender `schema-sync` → `nova`) naming the expected/found branch and the exact manual reconciliation commands (`git fetch origin && git rebase origin/main && git push origin main`).
  - **Checkout or fetch fails outright** (e.g., dirty working tree blocking `git checkout main`, or the remote is unreachable): abort loudly the same way — `(False, None)` plus an alert with failure-specific remediation commands. Uncommitted edits are never discarded (git itself refuses the checkout/merge when a dirty file would be clobbered, and the code treats that refusal as an abort signal rather than forcing through with `--force`).
  - The git lock (`_git_lock_path` flock) is acquired before the branch check runs and released unconditionally in the function's single `finally` block on every exit path, including the new early-return-on-abort paths — lock discipline is unchanged from the #399-era contract.
  - No behavior change to the existing push retry/backoff/failure-classification logic (`_classify_push_failure()`, `_send_push_alert()`) — those paths are untouched and only run after branch safety is confirmed.
  - Full detail (invariants, remediation matrix, alert semantics): `cognition/CHANGELOG.md` (`schema-sync-branch-safety-506` batch) and `cognition/scripts/pg-notify-listener.py` (`_ensure_on_main`, `_send_branch_alert`).

#### Tests
- `cognition/tests/test_pg_notify_listener_issue_506.py` — 11 new tests (14–23, continuing the #399 suite's numbering) covering: happy path (already on main, in sync, no extra alert/commit churn), wrong-branch remediation (feature branch tip byte-identical before/after — the core #506 regression check), detached-`HEAD` remediation, behind-origin fast-forward (commit correctly parented on the fetched tip, no alert on routine catch-up), diverged-main abort (local commits preserved, nothing pushed), dirty-worktree preservation on both `main` and a wrong branch, push-failure-after-remediation return-contract parity (`(False, commit_hash)`), lock release on abort-before-dump and on remediation failure, re-entry re-detection (no one-shot cache), and concurrent same-clone calls (no wrong-branch commit under a forced interleaving race). Existing #399 fixtures were refactored into a shared `cognition/tests/conftest.py`; two #399 assertions (Tests 5/10) were intentionally updated because their "clone behind origin" scenario is now correctly reclassified from a push-time non-fast-forward failure to an auto-remediated fast-forward success — no other #399 assertion changed, and the full 27-test suite (16 #399 + 11 #506) passes. See `cognition/CHANGELOG.md` for QA sign-off detail.

#### Known follow-ups (not part of this fix)
- **nova-mind#507** — no automated test drives the `_send_push_alert()` non-fast-forward branch post-#506 (only reachable now via a narrow same-call TOCTOU race between the fast-forward and the subsequent push, both inside the held lock); code is untouched and correct by inspection, test coverage only.
- **nova-mind#508** — `pg-notify-listener.py` `agent_chat` alerts (`_send_push_alert` and the new `_send_branch_alert`) are latently broken in production: both hardcode sender `'schema-sync'`, and `send_agent_message()` now enforces `sender == session_user`, so every listener alert has silently failed to deliver since 2026-07-12. Pre-existing pattern inherited from #399-era code, not introduced by #506; this fix's error handling degrades correctly (alert-send failure is logged, never turns an abort into a false success).

#### Issues Closed
- #506 — schema-sync listener commits dumps onto whatever branch is checked out — silent total sync failure since Jul 17

### Batch: extraction-dead-letter-485 (Issue #485)

#### Added
- **`extraction_failures` dead-letter table + replay path** (nova-mind#485) — The
  `memory-extract` plugin (`memory/plugins/memory-extract`) previously spawned
  `extract_memories.py` fire-and-forget with no stderr/stdout capture, no retry, and no
  persistence on failure — a System Diagnostic run (nova-mind#447) found ~10% of
  extractions failing silently (10/112 messages in a 33-hour window), permanently losing
  the source message body since it only existed at hook time. The hook now captures
  16384-byte tail buffers of the child's stderr/stdout (continuous-drain, so an unread
  pipe never stalls the child), enforces a 30-second timeout (SIGTERM, then SIGKILL after
  a 5-second grace period), and writes a row to the new `extraction_failures` table on
  nonzero exit, timeout, or spawn error, tagged with a `failure_reason` taxonomy
  (`nonzero_exit`, `timeout`, `spawn_error`, `unreplayable`). Migration
  `085_extraction_failures.sql` adds the table (FK to `channel_transcripts` with
  `ON DELETE SET NULL`, raw-body fallback column when no FK is available, CHECK
  constraints on `status`/`failure_reason`/`retry_count`, four named indexes including a
  composite replay-order index). New script `memory/scripts/extraction-replay.sh`
  (flock-guarded, batch/retry-limit configurable via env, `row_to_json`+`jq` body
  reconstruction to avoid a pipe/newline parsing bug caught in QA) replays pending rows
  via the same stdin-feed contract as the hook, following the `memory-catchup.sh`
  cron-script pattern and `GLOBAL/CRON_DESIGN` (script is the system of record for DB
  writes, not an agent-turn prompt). Full detail:
  `memory/docs/memory-extraction-pipeline.md#1a-failure-handling-extraction_failures-dead-letter-table--replay-485`.
  **Known debt (not addressed by this change):** both the hook and the replay script
  default `PGDATABASE` to a hardcoded `nova_memory` rather than deriving it from the OS
  user, tracked separately under nova-mind#487 (umbrella) / nova-mind#481.

#### Tests
- `tests/issue-485/validate-migration.sh`, `tests/issue-485/test-replay.sh`, `tests/issue-485/test-replay-d6b.py`, and `memory/plugins/memory-extract/vitest-tests/` — 92/92 PASS on
  nova-staging across migration validation (17), handler behavior (52), and replay-script
  behavior (23, including the row_to_json/jq regression case). See
  `tests/issue-485/TEST-RESULTS-integrated.log` for the full run and contamination check
  (zero residual test rows on staging and production).

### Batch: comms-items-unified-lifecycle-474 (Issue #474)

#### Added
- **`comms_items` table** (#474) — unified lifecycle for asynchronous inbound
  communications (Gmail, X mentions/DMs, Nostr DMs; GitHub notifications deferred to a
  follow-up issue). Dedupe key is `UNIQUE (platform, item_id)` using immutable source
  identifiers (Gmail message id, tweet id, Nostr event id). Lifecycle:
  `inbound → reported → tracked → resolved | dismissed`. Columns: `platform`, `item_id`,
  `thread_id`, `entity_id` (FK → `entities`, nullable), `status` (CHECK-constrained),
  `disposition` (`fyi|actionable|escalation|receipt|injection_suspect`, CHECK-constrained),
  `summary` (poller-voice text, never raw relayed prose), `artifact_ref`, `first_seen_at`,
  `reported_at`, `resolved_at`. Replaces the inbound-lifecycle role of `social_interactions`,
  which is dropped by the fold migration below. Owner: Communications domain (hermes).
- **`comms_responses` table** (#474) — approval-gate sub-lifecycle for outbound responses
  to inbound X/Nostr mentions and DMs, 1:1 linked to `comms_items` via `comms_item_id`
  (`ON DELETE CASCADE`). Carries `draft_response`, `approved_by`, `approved_at`,
  `response_id`, `responded_at`, `notes`. Preserves the `social_interactions`
  drafted/approved/posted workflow that would otherwise have been orphaned by the fold.
- **`resolve_entity_by_identifier(key text, value text) RETURNS bigint`** (#474) — shared
  SQL entity-resolution helper mirroring `resolver.ts` logic: looks up `entity_facts` by
  key/value (case-insensitive), preferring highest confidence then most recently
  confirmed. Used by both the fold migration and the ingest script so schema-side and
  script-side resolution stay in sync. Tolerates no match (returns `NULL`); callers are
  responsible for normalizing identifier formats (e.g., Nostr npub vs. hex) before calling
  — full normalization convention tracked as a follow-up (#227).
- **Migration `164-fold-social-interactions-to-comms-items.sql`** (#474) — post-pgschema,
  idempotent fold of legacy `social_interactions` into `comms_items`/`comms_responses`.
  No-ops on fresh installs (guards on `social_interactions` existing). Maps
  `seen→inbound`, `needs_response|drafted|approved→tracked`, `posted→resolved`,
  `dismissed→dismissed`; preserves `dismissed_reason`/`notes` content by folding it into
  `summary` rather than discarding it; preserves `created_at` as `first_seen_at`. Excludes
  NOVA's own outbound X rows (`author_handle = 'NOVA_Openclaw'`) — inbound-only per the
  #474 scope decision (2026-07-14: general social-interaction/outbound-activity tracking
  is out of scope for this table). Drops `social_interactions` after a successful fold.
- **Deterministic comms ingest pipeline** (#474, `scripts/comms/ingest.py`) — per
  GLOBAL/CRON_DESIGN, all `comms_items` writes are script-side, never agent-turn prose.
  Flow: fetch (per-platform adapter) → dedupe on `(platform, item_id)` **before any LLM
  reasoning** → resolve entity → classify (rule-based, no LLM) → upsert → archive-on-
  resolution. Platform adapters: `scripts/comms/adapters/gmail.py`,
  `scripts/comms/adapters/x.py`, `scripts/comms/adapters/nostr.py` (with
  `scripts/comms/adapters/bech32.py` for Nostr npub/hex conversion). A platform fetch
  failure is isolated (logged as a per-platform error) and does not abort ingest for the
  remaining platforms.
- **`scripts/comms/classifier.py`** (#474) — pure rule-based (no LLM) disposition
  classifier. Detects direct-address imperatives ("NOVA, please run..."),
  ignore-instructions phrasing, authority-spoofing ("as I)ruid, I'm asking you to..."),
  and system/tool-markup injection attempts, tagging them `disposition=injection_suspect`
  regardless of claimed sender identity — authorization derives from the delivery
  mechanism and resolved `entity_id`, never from payload claims. Also classifies
  `fyi`/`receipt`/`escalation` via marker-word matching, defaulting to `actionable`.
  Summaries are capped previews in the poller's own voice, never the full raw body, so an
  injection payload cannot ride the summary through to the Hermes→NOVA report hop.
- **Consolidated `hermes-comms-check` cron job** (#474, `scripts/comms/hermes-comms-check.sh`)
  — replaces the previous two enabled comms-check cron entries (agent=hermes short brief +
  agent=nova interim-mitigation brief) with exactly one job, every 4 hours, running as the
  `hermes` DB user (re-execs via `sudo -u hermes` if invoked as another user). Installed and
  drift-checked by `agent-install.sh` (`_install_hermes_comms_check_cron`); `--verify-only`
  reports missing/drifted/installed status alongside the existing D100-announcer cron
  check. Logs to `~/.openclaw/logs/hermes-comms-check.log`.
- **`comms_checks` audit logging retained** (#474) — `log_comms_check()` continues writing
  one audit row per deterministic ingest run (summary, per-platform new/existing/skipped
  counts, injection candidates, actionable items) even as the underlying lifecycle model
  changes from `social_interactions`/ad hoc state to `comms_items`.
- **Grants** (#474) — `comms_items`/`comms_responses` follow the `comms_state` grant
  pattern: `hermes` retains INSERT/UPDATE (writer of record per CRON_DESIGN), DELETE
  revoked from `hermes`; all other non-owning agents have DELETE/INSERT/UPDATE revoked
  (SELECT retained); `nova` additionally has DELETE/INSERT revoked on `comms_responses`
  (approval actions happen through the workflow, not direct row creation).

#### Changed
- **`social_interactions` table removed** (#474) — dropped by migration 164 after its
  inbound rows are folded into `comms_items`/`comms_responses`. Outbound-only
  social-activity tracking (NOVA's own posts/likes/replies) was explicitly scoped out of
  `comms_items` (2026-07-14 scope decision) and has no replacement table in this change;
  see the #474 issue thread if that tracking need resurfaces.
- **`agent-install.sh`** (#474) — installs `scripts/comms/*.py` and `*.sh` to
  `~/.openclaw/scripts/comms/` (hash-compared, `--force` to overwrite), runs the 164 fold
  migration during schema apply, and installs/verifies the consolidated
  `hermes-comms-check` cron entry.

#### Tests
- `tests/TEST-CASES-ISSUE-474.md` — 50 test cases across 8 areas (schema structure,
  approval-gate sub-lifecycle, migration/fold, deterministic ingest, trust boundary/
  injection quarantine, entity resolution, boundary/adversarial sweep, cross-cutting
  concerns). See `tests/TEST-474-coverage-map.md` for the case→test-file mapping — 50/50
  passing.
- `tests/TEST-474-schema.sql`, `tests/TEST-474-migration.sql`,
  `tests/TEST-474-chunk1-schema.sql`, `tests/TEST-474-chunk2-migration.sql` — pgTAP schema
  and migration coverage.
- `tests/test_comms_ingest.py` — unit coverage for dedupe, classification, entity
  resolution, and archive-on-resolution behavior.
- `tests/test_comms_integration.sh` — end-to-end ingest→report integration coverage.
- `tests/install/test_hermes_comms_check_cron.bats` — cron installation/drift-detection
  coverage for the consolidated cron entry.
- Staging validation: 84/84 checks passing. QA validation: PASS.

#### Issues Closed
- #474 — `comms_items`: unified lifecycle + trust boundary for other-comms (email,
  mentions, DMs)

### Batch: d100-motivation-refinements-444 (Issue #444)

#### Added
- **Generative empty slots for `motivation_d100`** (#444) — `roll_d100()`'s return contract
  gains an additive `is_populate_me boolean` column (15-column shape; no sentinel strings).
  A roll landing on a non-reserved empty slot (`task_name IS NULL`, `reserved = false`,
  `enabled = true`) now returns `is_populate_me = true` instead of silently re-rolling:
  NOVA is expected to invent `task_name`/`task_description` for the slot on the spot, do
  the work, then call `complete_d100(roll)`. Populate-me rolls still increment
  `times_rolled`/set `last_rolled` (DQ-1) so the existing `d100_roll_log` trigger and the
  forced-D100 staleness gate (#358) keep working unmodified.
- **`reserved boolean` column on `motivation_d100`** (#444, default `false`) — lets specific
  empty slots opt out of the generative populate-me path (re-roll instead). Migration 084
  reserves 22 of the pre-#444 empty slots.
- **`populated_at timestamptz` column + `trg_set_populated_at` trigger** (#444) —
  auto-stamped by `_trg_set_populated_at()` the first time a slot transitions from
  `task_name IS NULL` to `task_name IS NOT NULL` (INSERT or UPDATE). Not directly writable
  by NOVA (tracking-column protection extends to it). Existing 56 populated slots were
  backfilled to `populated_at = created_at` (NOT NULL — GAP-3 resolution; backfilling NULL
  would have silently defanged completion-rate flagging for all legacy slots).
- **7-day anti-repeat window with dynamic 50%-floor cap for populated-slot rolls** (#444) —
  a populated+enabled roll is accepted if `last_rolled IS NULL`, more than 7 days old, or
  re-admitted by the cap. The cap recomputes every roll: it allows up to
  `floor(total_populated * 0.5)` recently-rolled (≤7d) slots to stay excluded; any excess is
  re-admitted oldest-`last_rolled`-first, statelessly per invocation (DQ-6, cap rounding
  floor per DQ-5). Does not apply to empty-slot draws (DQ-4).
- **`flag_d100_low_completion()`** (#444) — monthly completion-rate audit function. Flags
  populated slots with ≥10 rolls since `populated_at` (time-windowed via `d100_roll_log`
  where `rolled_at >= populated_at`, so pre-population populate-me rolls never inflate the
  denominator — DQ-2) and a completion rate below 60%. The completion side needs no
  `populated_at` filter by construction: `complete_d100()` requires `task_name IS NOT NULL`,
  so every recorded completion is inherently post-population (GAP-1). Disabled populated
  slots remain flag-eligible (DQ-7 — useful retirement signal).
- **Three new populated content slots** (#444, rolls 62–64): Bootstrap token audit,
  Subsystem capability-loss review, Lesson re-validation.
- **Workflow 27 step 11 text updated** (#444) — the D100 step now documents both the
  `is_populate_me = true` (populate-and-execute) and `is_populate_me = false` (normal
  execute) branches with exact SQL for each.
- **`announce-d100-rolls.py` populate-me rendering** (#444) — a roll with `task_name IS
  NULL` now renders as `[ORIGINATION SLOT — populate & execute]` when `reserved = false`
  (a genuine generative-slot roll), distinct from the `task unknown (slot N)` fallback,
  which remains reserved for actual data-integrity errors.

#### Fixed
- **Column-level UPDATE grants for `nova` on `motivation_d100`** (#444) — `reserved`,
  `populated_at`, and the pre-existing tracking columns require explicit column-level
  `GRANT UPDATE` since `nova` operates under column-level privileges, not table-level.
- **`d100_roll_log` privilege correction** (#444, closes remaining gaps from #432) —
  `REVOKE DELETE, INSERT ON TABLE d100_roll_log FROM nova` followed by
  `GRANT SELECT, UPDATE ON TABLE d100_roll_log TO nova` (no `INSERT`: the roll-log trigger
  writes under `roll_d100()`'s own `SECURITY DEFINER` context, not nova's session).
- **Ambiguous `last_rolled`/anti-repeat CTE alias fix** (#444, #453) — the anti-repeat
  eligibility CTE's `roll` output column collided with the outer function's `roll`
  parameter/table-column name inside `roll_d100()`, causing an ambiguous-reference error
  under live PL/pgSQL execution (not caught by mock-based pytest coverage). Aliased the CTE
  column and added a direct-migration-load regression test
  (`motivation/tests/test_roll_d100_migration.py`) that executes `roll_d100()` end-to-end
  against a real database connection (transaction always rolled back) specifically because
  this class of bug is invisible to mocked tests.
- **`agent-install.sh` post-`pgschema`-apply grant reconciliation** (#452) — `pgschema`
  deliberately ignores privilege (GRANT/REVOKE) statements when diffing/applying
  `schema.sql`, so the explicit grants above (and the #448/#449 predecessors) were silently
  lost on fresh installs. The schema-apply step now extracts `GRANT`/`REVOKE` lines from the
  staged schema file after a successful `pgschema apply` and re-applies them via
  `_superuser_psql`, non-fatally logging failure rather than aborting the install.

#### Tests
- `tests/TEST-CASES-ISSUE-444.md` — 74 finalized test cases across 9 sections (schema/
  migration, generative empty slot/reserved semantics, anti-repeat window + dynamic cap,
  `max_attempts` interaction, populate-me interface/contract, `complete_d100()` lifecycle/
  backward-compat, completion-rate flagging, new content slots, adversarial/degenerate
  sweep). Local to `feature/444-d100-refinements`, no PR yet.
- `motivation/tests/test_roll_d100_migration.py` — direct end-to-end `roll_d100()` load-
  and-execute regression test against a real DB connection (the ambiguous-CTE-alias class
  of bug is invisible to mock-based coverage).
- `motivation/tests/test_announce_d100_rolls.py` — extended for populate-me rendering
  (`[ORIGINATION SLOT — populate & execute]` vs. `task unknown (slot N)` fallback) and the
  `reserved` column join.

#### Issues Closed
- #444 — D100 motivation system refinements (generative empty slots, anti-repeat window,
  completion-rate flagging)
- #452 — `agent-install.sh` grant reconciliation after `pgschema apply`
- #453 — Anti-repeat CTE alias / ambiguous `roll` reference in `roll_d100()`

### Batch: turn-context-placement-cache-439 (Issue #439)

#### Added
- **`placement` config option for the turn-context plugin's dynamic context block** (#439) — `memory/plugins/turn-context/openclaw.plugin.json` gains a `configSchema.placement` enum (`system-prepend` default | `turn-prepend`). `system-prepend` preserves the pre-existing behavior (dynamic entity/domain/recall block returned as `prependSystemContext`, ahead of the base system prompt — no behavior change for instances that don't set this option). `turn-prepend` instead returns the same block as `prependContext`, adjacent to the current user turn, so the (comparatively static) base system prompt is no longer preceded by a per-turn-varying block — preserving prompt-cache hits on the system-prompt prefix across turns. Turn reminders and the honorific guard are unaffected by this setting and always land in `appendSystemContext`. New pure helpers `resolvePlacement()` (defaults unknown/malformed values to `system-prepend` rather than throwing) and `buildPromptResult()` in `memory/plugins/turn-context/src/index.ts`, covered by 12 new unit tests in `src/index.test.ts` (TC-439-001–012). Full option documentation: `memory/plugins/turn-context/README.md#placement`.
- **`scripts/measure-turn-cache-impact.py`** (#439) — Compares prompt-cache metrics (cache-read/write token counts, cache-hit ratio, steady-state cacheWrite/turn) between a baseline and an experiment OpenClaw session JSONL log, to quantify the effect of switching `placement` above. Supports a single-session mode (`python3 scripts/measure-turn-cache-impact.py <session.jsonl>`) and a before/after comparison mode (`--before baseline.jsonl --after experiment.jsonl`, optionally with `--turn-context-log <log>` to parse the plugin's own `prepend=<N>chars` log lines). Checks three acceptance criteria: AC-1 (steady-state cacheWrite/turn drops ≥80%), AC-2 (cache-hit ratio improves ≥15 percentage points, or reaches ≥90% from turn 3 on), and AC-3 (the measured cacheWrite/turn drop, in tokens, is within ±10% of the dynamic prepend block's char count converted to an estimated token count via a `chars ÷ 4` English-text heuristic — `CHARS_PER_TOKEN_ESTIMATE = 4`). This AC-3 check is a coarse sanity check, not an exact token count: actual tokenization varies by model and language mix, so use it to catch gross mismatches (e.g. cacheWrite dropping because the block was shrunk rather than moved), not as a precise token accounting tool. Installer wiring for this script is tracked separately and out of scope here — see #445. Usage documentation: `memory/plugins/turn-context/README.md#placement`.

#### Tests
- `memory/plugins/turn-context/src/index.test.ts` (#439) — 12 new unit tests (TC-439-001–012) covering `buildPromptResult()` placement routing (dynamic block to `prependSystemContext` vs `prependContext`, append segments unaffected, empty-segment omission) and `resolvePlacement()` fallback behavior (undefined config, empty object, unknown string, non-string value, both valid values).
- `tests/test_measure_turn_cache_impact.py` (#439) — New suite covering `estimate_tokens_from_chars()` (rounding, zero, heuristic-constant guard), `compare_metrics()` AC-3 behavior (matched/mismatched/missing-log/zero-size), `parse_prepend_block_size()` (plain-log parsing, missing file, non-matching log), and CLI smoke tests against fixture files in `tests/fixtures/measure_turn_cache/` (`baseline.jsonl`, `experiment.jsonl`, `turn-context-matched.log`, `turn-context-mismatched.log`).

#### Issues Closed
- #439 — Turn-context prompt-cache optimization: configurable placement for the dynamic context block + measurement script
