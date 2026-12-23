# Memory Installation Guide

This document describes the installation process and recent changes to the nova-mind memory subsystem.

## Prerequisites

Before installing the nova-mind memory subsystem, ensure you have the following:

### Required

- **PostgreSQL** (version 12 or higher)
  - Install: `sudo apt install postgresql postgresql-contrib` (Ubuntu/Debian)
  - Install: `brew install postgresql` (macOS)

- **pgschema** - Declarative schema management tool (replaces manual migrations)
  - **Required for schema apply** — installer will fail with a clear error if missing
  - Install via Go:
    ```bash
    go install github.com/pgplex/pgschema@latest
    ```
  - Verify: `pgschema --version` (or `~/go/bin/pgschema --version`)
  - [pgschema on GitHub](https://github.com/pgplex/pgschema)

- **jq** - JSON processor for config parsing and patching
  - Install: `sudo apt install jq`
  - Required for config file parsing and automatic OpenClaw config patching

- **Ollama with snowflake-arctic-embed2 model** - Local embedding model for semantic recall
  - **Required for semantic recall** - generates embeddings using `snowflake-arctic-embed2` (1024 dimensions)
  - Install Ollama from: [https://ollama.com/](https://ollama.com/)
  - Pull the model: `ollama pull snowflake-arctic-embed2`
  - Ensure Ollama service is running: `ollama serve`

### Recommended

- **An OpenRouter API key for memory extraction** (nova-workspace#309) — used by the
  `memory-extract` plugin's `extraction.apiKey` config (OpenRouter, not Anthropic directly;
  see `memory/plugins/memory-extract/openclaw.plugin.json`'s `configSchema`). `agent-install.sh`
  wires this as a SecretRef pointing at an `exec`-type secret provider (see
  [Exec Secret Provider Requirements](#exec-secret-provider-requirements-passenv--jsononly--trusteddirs-nova-mind830)
  below) — it is **not** set as a plain environment variable and the installer never prompts
  for or writes a raw key into `openclaw.json`.
- **Script-level secrets** (`OPENROUTER_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, etc., used
  by standalone scripts like `extract_memories.py`, `memory-catchup.sh`, and `extraction-replay.sh`, not the plugin; Anthropic removed ecosystem-wide per `#1043989`) are
  resolved via `nova-op`, looked up by item ID in the per-agent item map
  (`~/.openclaw/scripts/nova-op-item-map.json`, seeded from
  `memory/scripts/nova-op-item-map.example.json`; see `memory/lib/env-loader.sh` /
  `memory/lib/env_loader.py`). There is no `.env`/`secrets.env`/`~/.bashrc`/`openclaw.json` plaintext fallback, and an already-set non-empty environment variable always wins without calling `nova-op`:
  - **Python (`memory/lib/env_loader.py`, `#818`):** `load_openclaw_env(config_path=None, keys=None, timeout_s=15)` supports targeted `keys=[...]` resolution, short-circuits before opening the item map or probing `nova-op` when all requested keys are already set, caches resolved values per `(config_path, var)`, locates `nova-op` on `PATH` with a fallback to `$HOME/.local/bin/nova-op`, degrades transient `nova-op` runtime/availability problems (missing binary, timeout, non-zero exit, empty output) to stderr warnings (returning any already-present requested keys), and raises `RuntimeError` on structural map/config authoring errors (missing/unreadable map, invalid JSON, incomplete entry, unreplaced `REPLACE_WITH_*` placeholders). DB-only Python scripts (`proactive-recall.py`, `dedup_helper.py`, `confidence_helper.py`, `memory-maintenance.py`) do not call `load_openclaw_env()` at all; `extract_memories.py` is the sole Python production caller and passes `keys=["OPENROUTER_API_KEY"]`.
  - **Bash (`memory/lib/env-loader.sh`):** `load_openclaw_env` resolves all unset entries in the item map and returns non-zero (`1`) if `nova-op` is missing, the item map is invalid, or any entry fails to resolve.

- **pgvector extension** - For semantic search performance
  - Install: `sudo apt install postgresql-16-pgvector` (Ubuntu/Debian)
  - Install: `brew install pgvector` (macOS)

## Quick Install

```bash
cd ~/.openclaw/workspace/nova-mind
./shell-install.sh    # Interactive: prompts for DB details and API keys, then calls agent-install.sh
```

The installer is **idempotent** — safe to run multiple times. Use `./agent-install.sh` directly if the environment is already configured (e.g., CI or agent-driven installs).

## Recent Changes

### 2026-12-22: `nova-mind-memory` Off-Thread PK-Indexed Sweep, `v47` `event_zstd` Bomb Cap, Epoch-ms Timestamps & `03:15–03:55 UTC` Per-Agent Cron Stagger (#882)

Eliminates multi-second gateway event-loop freezes, cold-cache `03:00:00 UTC` peer stampedes, and numeric `v47` timestamp `RangeError` aborts in `memory/plugins/nova-mind-memory/` (zero new database migrations or config keys required):

- **PK-indexed per-session backward scan, inline filtering & `v47` `event_zstd` 4 MiB decode (`src/sweep.ts`, `src/node-sqlite.types.d.ts`, `D1` + `F-1`):** Replaces `readMissedWindow`'s full-table `LEFT JOIN` + temp B-tree scan with `buildSessionDiscoverySql` (`PRAGMA table_info(session_nodes)` `updated_at >= ?` pruning, `GROUP BY current_session_id`, `MIN(session_key)` dedupe) and `buildTranscriptScanSql` (`PRIMARY KEY (session_id, seq DESC)` `.iterate()` breaking at `created_at < cutoff` or `sessionQualifying >= 200`), running `JSON.parse` + strict inbound/outbound filtering inside the scan loop (`F-1`), decoding `v47` `event_zstd` blobs via `zlib.zstdDecompressSync` with `maxOutputLength: 4_194_304` (4 MiB bomb cap) while skipping both-`NULL` pruned rows, and merging the globally newest `200` qualifying candidates across sessions.
- **Off-main-thread `node:worker_threads` worker with bounded timeout (`src/sweep.ts`, `D2`):** Runs the read-only `DatabaseSync` scan inside a short-lived `Worker` (`eval: true` inline source so `.ts` Vitest and compiled `dist/*.js` behave identically, configurable `workerTimeoutMs` defaulting to `15,000ms`, clean `worker.terminate()`, warn-and-return-`[]` fallback; live staging `/readyz` max latency `19ms` vs `45.1s` main-thread freezes).
- **Epoch-ms & malformed timestamp handling (`src/sweep.ts`, `D3`):** `insertMissingTranscripts` trims and classifies numeric/digit-string epoch-ms (`/^-?\d+(\.\d+)?$/` -> `Number`) vs ISO-8601 (`Date.parse`), guarding `Number.isFinite(new Date(ms).getTime())` (`±8.64e15` ms ceiling safe) with per-row warn-and-skip so numeric or malformed timestamps never throw `RangeError: Invalid time value` or abort Passes 2–5.
- **Deterministic `03:15–03:55 UTC` per-agent default maintenance stagger (`src/maintenance.ts`, `src/index.ts`, `D4`):** `resolveDefaultMaintenanceCron(agentId?)` maps trimmed non-empty agent IDs via `SHA-256` (`15 + (hash % 41)`) to `"<min> 3 * * *"` (`graybeard=19, victoria=34, nova-staging=36, nova=44, newhart=50`, clear of `02:00–02:45 UTC` SQLite backups), while preserving `DEFAULT_MAINTENANCE_CRON = "0 3 * * *"` and explicit `config.dreaming.frequency` overrides verbatim. Verified across **41** `nova-mind-memory` Vitest suites (`324 passed, 1 skipped`).

### 2026-12-22: Focus Foundation — Host-Peer Memory Routing, Channel-Bound `focus-*` Bootstrap, Peer-DB `recommended_model_for_domain()` & Library/Research Write-Guard Removal (#718, #876, #858, #810)

Completes the four foundation items for channel-bound and spawned Focus sessions across `nova-mind-memory`, `db-bootstrap-context`, and `database/schema.sql`:

- **`nova-mind-memory` host-peer `<parent>_memory` routing (`memory/plugins/nova-mind-memory/src/`, `#876`):** `resolveDbAgentId()` / `AgentDbRegistry.resolveTurnDbAgentId()` across all 5 surfaces (`tools.ts`, `intents.ts`, `index.ts`, `flush.ts`, `capability.ts`) redirects unmapped `:subagent:` spawn turns and `^focus-*` route agents to the host peer's `<parent>_memory` pool before registry entry indexing (preventing `3D000` unprovisioned-DB errors and `TC-430-086` physical DB collisions) while preserving `sessionAgentId` for `resolveReadScope` audience isolation (`TC-430-025`) and intent/flush lineage (`nova_flush_notes.agent_id`), deriving missing `ctx.agentId` from `ctx.sessionKey` (`F-1`), and hardening `resolveAgentDatabaseName()` with `Object.hasOwn()`.
- **Channel-bound `^focus-<slug>` bootstrap (`cognition/focus/bootstrap-context/hook/handler.ts`, `#718`):** Dedicated `focus-<slug>` route agents (`focus-library`, `focus-research`, `focus-law`) on non-`:subagent:` channel sessions (`agent:focus-<slug>:discord:channel:<id>`) compose the host peer's `AGENT` rows (minus `HEARTBEAT` on all DB/fallback paths) with domains resolved via `Focus[...] label > agent_domains > canonicalized slug` (fail-closed `NOTICE` + `0` `DOMAIN`/`WORKFLOW` rows on unknown slugs) and native `db:` filenames.
- **Peer-DB `recommended_model_for_domain()` wrapper & FDW grants (`database/schema.sql`, `cognition/migrations/070_*`, `071_*`, `#858`):** Adds standalone-safe `public.recommended_model_for_domain(p_domain text, p_tier text DEFAULT 'primary')` (`LANGUAGE plpgsql STABLE`, `3x` `to_regclass` guards + `RETURN QUERY EXECUTE ... USING`) to `database/schema.sql`, plus out-of-band peer FDW foreign tables (`070`) and `shared_memory` `SELECT` grants including `bootstrap_reader` (`071`).
- **Pre-migration `011-drop-library-research-write-guards.sql` (`database/pre-migrations/`, `database/schema.sql`, `#810`):** Idempotently drops legacy `protect_library_writes()`, `protect_research_writes()`, and all 14 `protect_library_*` / `protect_research_*` triggers before `pgschema plan` so host-peer Focus sessions can write to `library_*` and `research_*` tables as `nova`, while keeping `protect_bootstrap_context_writes_v2()`, `protect_peer_agent_model_changes()`, and `protect_turn_context_writes()` intact.

### 2026-12-20: Targeted `env_loader.py` Secret Resolution & Removal from DB-Only Python Scripts (#818)

Eliminates import-time `nova-op` latency/crashes on DB-only memory scripts (`proactive-recall.py` exceeding `turn-context`'s 5s `SPAWN_TIMEOUT_MS`, and `memory-maintenance.py` failing when `nova-op` was absent from minimal launcher `PATH`s) and hardens `memory/lib/env_loader.py`:

- **Removed `load_openclaw_env()` from DB-only Python scripts (`memory/scripts/proactive-recall.py`, `memory/scripts/dedup_helper.py`, `memory/scripts/confidence_helper.py`, `memory/templates/memory-maintenance.py`):** None of these scripts call external cloud APIs — they rely solely on `pg_env.py`/`~/.pgpass` and local Ollama (`embedding_config.py`), so importing or running them now makes **zero** `nova-op` subprocess calls. `memory/scripts/extract_memories.py` is the sole remaining Python production caller and now invokes `load_openclaw_env(keys=["OPENROUTER_API_KEY"])` (1 targeted lookup instead of scanning all map entries).
- **Targeted resolution, cache, `$HOME/.local/bin` fallback & warning degradation (`memory/lib/env_loader.py`):** `load_openclaw_env(config_path=None, keys=None, timeout_s=15)` resolves only requested `keys` (preserving legacy full-map behavior when `keys=None`), skips already-set non-empty `os.environ` keys before touching the item map or `nova-op`, caches resolved values per `(resolved_config_path, var)`, checks `PATH` then `$HOME/.local/bin/nova-op`, enforces a per-call `timeout_s=15` timeout, degrades transient `nova-op` runtime/availability errors (missing binary, timeout, non-zero exit, empty output) to stderr-only warnings while returning any already-present requested keys (`641ae4b`), and keeps structural item-map authoring errors (`RuntimeError`) loud. Verified by 50 automated checks in `memory/tests/test_env_loader.py` (`memory/tests/TEST-CASES-818.md`) plus live `nova-staging` recall verification.

### 2026-12-20: `nova-mind-memory` `AgentToolResult` Envelope, `<5s` CLI Lifecycle, DB `memory_type_priorities` Ranking & Installer `0600` / Backup Hygiene (#869)

Resolves four Stage 4 live cutover issues surfaced on OpenClaw `2026.12.13` across `memory/plugins/nova-mind-memory/`, `memory/scripts/enable-hooks.sh`, and `agent-install.sh`:

- **`AgentToolResult<TDetails>` `{ content, details }` envelope across all 4 tools (`src/tool-result.ts`, `src/plugin-types.ts`, `src/tools.ts`, `src/index.ts`, `src/flush.ts`):** Wraps all 16 `execute()` return statements (17 logical branches) on `memory_search`, `memory_get`, `intent` (`createIntentTool`), and `memory_flush_save` via `jsonToolResult(payload)` (`Promise<AgentToolResult<unknown>>`), resolving Code Mode `TypeError: w.content is not iterable`, activity-recorder `ZodError` (`details.result.content:invalid_type`), and `wrapPersistenceTool` / `isToolResultError` compaction-flush failure classification.
- **Zero-eager-pool CLI lifecycle, `lifecycle.onDispose` & `closeAll()` in-flight drain (`src/index.ts`, `src/agent-db.ts`, `src/cli.ts`):** Moves `openForAgent`, `loadMaintenanceState`, and `importMemoryCoreIntents` loops from bare `register(api)` into `registerService.start()` (gateway-only), wires `api.lifecycle?.onDispose?.(() => registry.closeAll())`, drains `inflightOpens` in `AgentDbRegistry.closeAll()` before ending pools, and maps `AgentDatabaseUnavailableError` / `AgentDatabaseFailedClosedError` in `classifyCliError()` (`db_unreachable` / `db_failed_closed`), cutting `openclaw memory status|search|index` natural CLI exit from `30–37s` to `<5s`.
- **Per-agent PostgreSQL `memory_type_priorities` loading & config override precedence (`src/agent-db.ts`, `src/search.ts`):** `AgentDbRegistry.typePrioritiesFor(agentId)` queries `SELECT source_type, priority::float8 AS priority FROM memory_type_priorities` per agent with a 60s TTL cache and per-row validation, skipping `corpus: "sessions"`, degrading cleanly to `{}` on `42P01`/`42501` without degrading `health()`, and merging `openclaw.json` `memory_type_priorities` overrides on top (`{ ...dbPriorities, ...config.memoryTypePriorities }`).
- **`0600` `openclaw.json` mode enforcement & `.backup-*` deletion (`memory/scripts/enable-hooks.sh`, `agent-install.sh`):** `enable-hooks.sh` backs up `openclaw.json` with `install -m 600`, validates via `OPENCLAW_CONFIG_PATH="$CONFIG_FILE" openclaw config validate` (restoring byte-for-byte at `0600` on failure), enforces `chmod 600`, and deletes `$BACKUP_FILE` immediately on pass (`UNIVERSAL/CONFIG_SAFETY`). `agent-install.sh` enforces `_enforce_openclaw_config_mode` (`chmod 600`) across every `openclaw.json` write and restore path under `umask 0002`. Verified by **37** `nova-mind-memory` Vitest suites (`281 passed, 1 skipped`) and **`18/18`** installer BATS (`test_nova_mind_memory_install_869.bats` `9/9` + `test_nova_mind_memory_install_430.bats` `9/9`).

### 2026-12-20: Plan Reorderer Same-Table `CREATE TABLE` -> `ALTER TABLE` Edges, Implicit `SERIAL`/`IDENTITY` Sequences & AST Invariant Parity (#866)

Closes both remaining table/sequence ordering gaps in `database/plan_reorder.py` uncovered by Graybeard's full 37-group (`G1..G37`) topological audit on `graybeard_memory`:

- **Same-table `CreateStmt -> AlterTableStmt` hard edges & `object_to_statement` provider priority (`database/plan_reorder.py`, Gap A):** `analyze_statement()` records `creates_table` on `CreateStmt` and `alters_table` on non-`DROP`, non-`AT_ChangeOwner` `AlterTableStmt` (leaving standalone `ALTER TABLE` `defines`/`refs` untouched for `TC-04`, `TC-18a..d`, `TC-56`, `TC-59`). `_build_statement_graph()` excludes `is_drop=True` statements from `object_to_statement`, prioritizes the earliest non-`DROP` `CreateStmt` over any earlier `AlterTableStmt` for `table:<t>` dependents (`COMMENT`, `GRANT`, `CREATE INDEX [CONCURRENTLY]`, and cross-table FK circularity breakers), adds hard non-relaxable `create_idx -> alter_idx` edges across transaction and `CREATE INDEX CONCURRENTLY` barriers, and guards `GrantStmt` `privileges == None` iteration (`REVOKE ALL` / `GRANT ALL PRIVILEGES`).
- **Implicit `SERIAL` / `GENERATED ... AS IDENTITY` sequence `defines` & byte-exact PostgreSQL 16 `makeObjectName` (`database/plan_reorder.py`, Gap B):** `_column_auto_sequence_name()` emits `table:<seq>` defines on `CreateStmt` and `AlterTableStmt` (`AT_AddColumn`) for unqualified or `pg_catalog`-qualified `serial`/`smallserial`/`bigserial`/`serial2`/`serial4`/`serial8` and `CONSTR_IDENTITY` (`GENERATED {ALWAYS | BY DEFAULT} AS IDENTITY`) columns — avoiding `pglast v6.16`'s `ColumnDef.identity == '\x00'` trap — using `_pg_make_object_name(table, col, 'seq')` (exact PostgreSQL 16 `indexcmds.c` `avail = 58` UTF-8 byte-decrement loop + `pg_mbcliplen` boundary clip, verified against a live PG 16 `pg_get_serial_sequence` oracle), ordering all 1,253 sequence `GRANT`/`REVOKE`/`COMMENT`/`ALTER OWNER`/`ALTER SEQUENCE` followers across `database/schema.sql`'s 91 implicit sequences after table/column creation.
- **Strengthened `validate_plan_invariants()` independent AST self-check & 6-file regression gate (`database/plan_reorder.py`, `tests/test_plan_reorder_issue_866.py`, `tests/TEST-CASES-ISSUE-866.md`):** Re-parses flattened steps directly from raw `pglast` ASTs to verify `CreateStmt < AlterTableStmt (OBJECT_TABLE)` and `CreateStmt / AT_AddColumn < OBJECT_SEQUENCE metadata / AlterTableStmt(OBJECT_SEQUENCE) / AlterSeqStmt`. Adds 42 pytest items (20 test cases `TC-866-001`..`044`, including live zero-preexisting-application-table full-`schema.sql` scratch-DB `pgschema` apply and second-plan idempotency in `TC-866-030`/`031`), expanding the Python `tests/test_plan_reorder*.py` regression suite from 5 suites / 147 passing tests to **6 suites / `189 passed, 1 skipped`** (`39 passed, 3 skipped` offline on `#866` with `PGPORT=1`) + **`19/19`** BATS (`tests/install/test_plan_reorder_exit_codes.bats`).

### 2026-12-19: Plan Reorderer SQL/PLpgSQL Function Dependencies, `RETURNS TABLE` Signatures & SCC Soft Cycle-Breaking (#864, #862)

Eliminates function-ordering and `RETURNS TABLE` signature mismatches in `database/plan_reorder.py` surfaced during partial-state peer upgrades (SE #1657 Stage 3 `graybeard_memory`) and makes the `plan_reorder` test suites fully portable across non-`nova` / hyphenated users:

- **Generic `pglast` AST traversal, query-scope isolation & CTE / set-op / lateral extraction (`database/plan_reorder.py`, `#864`):** Replaces the hardcoded 24-attribute walker tuple with generic `pglast.ast.Node` attribute traversal (filtering built-in/extension names on `ColumnDef.typeName` so custom enum/domain columns emit `type:<name>` edges without polluting plain columns); resets `table_stack` per non-setop `SelectStmt` for `SubLink`/`RangeSubselect` scope isolation; traverses `UNION`/`INTERSECT`/`EXCEPT` set operations, `windowClause`, `valuesLists`, and isolated `lockingClause`; registers `WITH`/`WITH RECURSIVE` CTE names in two passes across `SelectStmt` and DML before visiting CTE bodies; pushes `None` sentinels and registers non-table aliases for `RangeFunction` (`FROM get_agent_skills(...)`, `CROSS JOIN LATERAL`), `RangeSubselect`, and CTE `RangeVar`s; and cleanly shadows/unshadows real-table aliases vs non-table bindings.
- **Full `PLpgSQL_expr` body extraction & non-lowercase `LANGUAGE` probe (`database/plan_reorder.py`, `#864`):** Walks every `PLpgSQL_expr` outside `PLpgSQL_stmt_dynexecute` across `parseMode == 0` (`execsql`, `PERFORM`, `RETURN QUERY`, `FOR-in`), `parseMode == 2` (`SELECT <expr>` for `RETURN`/`IF`/`EXIT WHEN`), and `parseMode in (3, 4)` (`SELECT <rhs>` for `:=` assignments), suppressing PL/pgSQL datum `refname`s (`NEW`, `OLD`, `FOUND`, parameters, `DECLARE`d variables) as non-table aliases, and probes a synthetic lowercase `LANGUAGE plpgsql` wrapper when `pglast.parse_plpgsql` returns a contentless tree on uppercase/quoted `LANGUAGE "PLPGSQL"`.
- **Input-only `RETURNS TABLE` / `OUT` signatures, multi-overload fan-out & Tarjan SCC soft cycle-breaking (`database/plan_reorder.py`, `#864`):** Excludes `FUNC_PARAM_OUT` and `FUNC_PARAM_TABLE` from `_function_identity_from_create` so `RETURNS TABLE(...)` functions match PostgreSQL `ObjectWithArgs` in `COMMENT`/`GRANT`/`ALTER OWNER`/`DROP` (retaining custom return-column `type:<name>` dependencies); fans bare `function:<name>` call sites out across all plan overloads (plus bare-name `DROP FUNCTION` reverse-dependency matching); and relaxes **only** SCC-internal `LANGUAGE plpgsql -> function:*` soft edges via iterative Tarjan SCC decomposition when Kahn's sort stalls (keeping `LANGUAGE sql`/view/table/FK cycles fatal with `CycleError` exit `4` and enforcing SCC-scoped parity in `validate_plan_invariants()`).
- **Self-contained `TC-42` fixture (`#862`) & hyphenated-user suite portability (`tests/test_plan_reorder_issue_864.py`, `tests/test_plan_reorder_chunk2.py`, `tests/test_plan_reorder_invariants.py`, `tests/install/test_plan_reorder_exit_codes.bats`):** Added 43 pytest items (`TC-864-001`..`055`), replaced the deleted SE-709 external host path in `TC-42` with an in-test stranded-view reconstruction over checked-in `pgschema-debug-plan-r2.json`, and added double-quoted role escaping (`_sql_ident()`), `PermissionError`-safe path skips, and `TEST_PGUSER="${PGUSER:-$(whoami)}"` (`-w`) BATS portability for `nova-staging`.

### 2026-12-18: Non-Superuser Installer Plan Gate, Peer-Shadowed View Detection & Event-Trigger Exclusions (#838)

Hardens `agent-install.sh`'s `DB_USER`-executed `pgschema` pipeline across `database/plan_check_superuser.py`, `database/detect_peer_shadowed.py`, `database/inject_peer_shadowed_ignores.py`, `database/strip_destructive.py`, `database/.pgschemaignore*`, and `database/schema.sql`:

- **Ownership-gated `SECURITY DEFINER` & literal/comment masking (`database/plan_check_superuser.py`, Defect 1):** Removed the unconditional `SECURITY DEFINER` regex halt. All superuser pattern checks now scan literal/comment-masked SQL (`_mask_sql_literals()`), halting unconditionally on `CREATE EXTENSION`, `CREATE SERVER`, `CREATE USER MAPPING`, `CREATE EVENT TRIGGER`, `RETURNS event_trigger`, untrusted `LANGUAGE c`/`internal`, and non-`sql`/`plpgsql` `SECURITY DEFINER`, while permitting trusted-language (`sql`/`plpgsql`) `SECURITY DEFINER` functions/procedures when `owners == []` (on `CREATE`/`CREATE OR REPLACE`) or all existing overloads are owned by `DB_USER` (failing closed when non-owned or offline).
- **`CREATE OR REPLACE` on missing targets & table-scoped trigger ownership (`database/plan_check_superuser.py`, `database/strip_destructive.py`, Defect 2):** Allows `CREATE OR REPLACE FUNCTION | PROCEDURE | VIEW` when the target does not yet exist; adds `procedure`, `view.comment`, and `function.comment` resolution to both helpers; and ownership-gates every `CREATE [OR REPLACE] TRIGGER` via table-scoped `pg_trigger` `(schema, table, trigger)` and parent relation (`relkind IN ('r','p','v','m','f')`) or earlier same-plan `CREATE TABLE | VIEW | MATERIALIZED VIEW`.
- **Peer-shadowed `schema.sql` `VIEW` detection & dual-section `relkind='f'` ignore injection (`database/detect_peer_shadowed.py`, `database/inject_peer_shadowed_ignores.py`, `agent-install.sh`, Defect 3):** Extracts top-level `CREATE [OR REPLACE] VIEW` alongside `CREATE TABLE` from literal-masked `schema.sql`; matches `schema.sql` `TABLE`s against target `relkind IN ('f','v')` and `schema.sql` `VIEW`s **only** against target `relkind = 'f'` (`FOREIGN TABLE`, e.g. `ai_model_param_issues` on federation peers, leaving normal local `relkind = 'v'` views managed); injects `relkind = 'f'` into **both** `[tables]` and `[views]` in the scratch `.pgschemaignore`; and defaults `PGHOST="${PGHOST:-/var/run/postgresql}"` in `_resolve_peer_shadowed_relations()`.
- **Event-trigger exclusions & `notify_schema_change()` removal (`database/.pgschemaignore`, `database/.pgschemaignore-peer`, `database/schema.sql`, Scope Item 4):** Excluded superuser-only `RETURNS event_trigger` functions `"audit_soul_protect_*"` and `"notify_schema_change"` under `[functions]` in both ignore files and removed `notify_schema_change()` from `database/schema.sql` (`check_schema_manifest.py` 7/7 pass).

### 2026-12-18: `nova-mind-memory` Memory-Slot Plugin, Outbound Transcript Capture & 2026.12.13 Staging Hardening (#430, #748, #860, #841)

Wires the `nova-mind-memory` OpenClaw memory-slot plugin (`kind: "memory"`), bilateral `memory-extract` `message_sent` transcript capture, standalone Focus-v3 pre-migration `010`, and OpenClaw v2026.12.13 config hardening into `agent-install.sh`:

- **`_install_nova_mind_memory_plugin` (`agent-install.sh`, `#430` H1 + `#860` S2):** Builds TypeScript in `memory/plugins/nova-mind-memory`, deploys a clean `dist/` plus runtime-only npm dependencies to `~/.openclaw/extensions/nova-mind-memory`, and runs plugin migrations `090_memory_embeddings_model.sql` through `098_extraction_failures_outbound_send_failed.sql` via **autocommit** `psql -U "$DB_USER" -d "$DB_NAME" -v ON_ERROR_STOP=1 -f` (never `-1`/`--single-transaction`, because `090` commits per 5,000-row batch and `096` builds GIN indexes `CONCURRENTLY`).
- **Canary/rollback-safe `openclaw.json` wiring (`_nova_mind_memory_config_edit`):** Seeds `enabled: true`, `hooks.allowConversationAccess: true` (D3), `config.dreaming.enabled: false` (keeping `memory-core`'s dreaming sidecar unloaded), and `config.agentDatabases[<agent>] = { "database": "<DB_NAME>" }` (D13b); appends `"nova-mind-memory"` to `plugins.allow` only when `plugins.allow` already exists as an array; validates via `OPENCLAW_CONFIG_PATH="$cfg" openclaw config validate`; and resolves `plugins.slots.memory` with precedence `NOVA_MIND_MEMORY_SLOT` env override → preserve existing non-empty slot → `"nova-mind-memory"` on fresh configs. Instant rollback: set `plugins.slots.memory` back to `"memory-core"`.
- **`_commit_staged_config` for `memory-extract` (`#860` D8):** Fixes a fresh-install bug where missing `op_openrouter` or an already-configured `extraction.apiKey` skipped committing the staged `memory-extract` entry. Every staged config edit now backs up (`0600`), moves atomically, validates with `OPENCLAW_CONFIG_PATH="$cfg" openclaw config validate`, restores on failure, and deletes the backup immediately on pass (`UNIVERSAL/CONFIG_SAFETY`).
- **Outbound `message_sent` capture & retry-safe counts (`#748`, `#860` D7/D10):** `memory-extract` (`1.0.0-748`) records delivered assistant replies as `role='assistant'` rows in `channel_transcripts` (never fed to `extract_memories.py`), increments `channel_sessions.message_count` post-dedupe only when a new transcript row is inserted, and logs failed outbound sends in `extraction_failures` with `failure_reason='outbound_send_failed'` and `status='unreplayable'` (migration `098`).
- **Pre-migration `010-ensure-bootstrap-priority-rank.sql` (`#860` D13b):** Idempotently adds `priority_rank` on local regular (`relkind = 'r'`) bootstrap tables in standalone non-FDW staging databases before `pgschema` builds Focus-v3 unique indexes (no-ops on fresh DBs and FDW foreign tables; refuses `shared_memory`).
- **Retired `agents.defaults.heartbeat` writes removed (`#841` / `#860` D1):** `agent-install.sh` no longer writes `.agents.defaults.heartbeat` (retired in OpenClaw 2026.11.5 `#824`, fatal boot error on 2026.12.13) and warns if an existing `openclaw.json` still carries the stale key.

### 2026-09-15: First-Install / Separate-Superuser Fix Cluster (#624, #659, #661–#664)

Fixes a cluster of failures affecting a fresh `agent-install.sh` run where the executing DB role is **not** a real PostgreSQL superuser — the common case for a standalone agent install that skips `shell-install.sh`'s interactive superuser prompt (`PG_SUPERUSER` previously fell back to `DB_USER`, per `memory/lib/pg-env.sh`, consolidated in `#789`). Also restores a hand-authored function (`append_run_note()`) that a prior mechanical schema-dump commit had silently clobbered, and adds a durable guard against a repeat.

**What Changed:**
- **`database/schema.sql`** — `append_run_note(integer, text)` restored (#624; was silently removed by commit 6b8599e with no revert trail). 53 `ALTER DEFAULT PRIVILEGES FOR ROLE nova` statements stripped at dump time (#659 phase 1) — those required the executing role to be a superuser or a member of role `nova`, which a fresh non-`nova` install never is; plain `GRANT`/`REVOKE` statements are untouched.
- **`database/.schema-manifest.toml` + `database/check_schema_manifest.py`** (new files, #624) — enumerate hand-authored schema objects (currently `append_run_note` and `roll_d100()`) that the automated schema-dump sync must never silently remove. `nova-workspace/scripts/pg-notify-listener.py`'s `sync_schema_to_github()` (relocated from `cognition/scripts/pg-notify-listener.py` in `nova-mind#612`) refuses and reverts an entire dump if a manifest object is missing by name; it does **not** check `SECURITY DEFINER`/`search_path` at sync time. `check_schema_manifest.py` is a second-line static CI check (no DB connection) wired into CI that additionally asserts those `[function_security]` properties against the already-committed `schema.sql`, catching the case where `schema.sql` changed via a non-listener path and closing the commit-to-CI gap.
- **`agent-install.sh`** early prerequisites check (#661) — warns (non-fatal) if the resolved `PG_SUPERUSER` role is not an actual PostgreSQL superuser, *before* any DB/role work begins, instead of only surfacing as a DDL failure many stages later.
- **`database/pre-migrations/005-backfill-d100-roll-log-announced-at.sql`, `006-lowercase-irc-username-values.sql`** (#662) — guarded with `to_regclass('public.<table>') IS NOT NULL` so they no-op cleanly on a genuinely fresh DB instead of failing with `relation does not exist` (pre-migrations run *before* the base schema apply, so their target tables don't exist yet on first install).
- **`agent-install.sh`** pre-migration step (#663) — each pre-migration file is now copied to a `mktemp`'d `/tmp` path before being handed to the superuser process, mirroring the schema step's existing pattern; needed because pre-migration files live under the agent's `0750` home directory, which a distinct superuser unix user cannot traverse.
- **`agent-install.sh`** pgschema plan/reorder/apply cycle (#664) — intermediate JSON files now live in a dedicated `mktemp -d` scratch directory (mode 777, tracked in a new `TMPDIRS` cleanup array) instead of directly in `/tmp`, whose sticky bit blocked the agent user from renaming a file over one owned by the superuser role. The plan-output file is also no longer pre-created by the agent user, since `pgschema plan` writes it running as the superuser.

**Historical follow-up (#667 → resolved by #612; superuser DDL superseded by #756):** At the time of that batch, headless installs hit an unguarded `systemctl --user daemon-reload` inside `_install_pg_notify_listener()` (subsequently relocated to `nova-workspace` in `nova-mind#612`), and schema stages still ran under `PG_SUPERUSER` (subsequently moved strictly to `DB_USER` in `nova-mind#756`, with `PG_SUPERUSER` retained only for first-run missing-role/DB bootstrap).

See `CHANGELOG.md`'s `first-install-separate-superuser-624-664` batch entry for full detail and `database/schema-reference.md`'s "Schema Sync Safeguards" section for the manifest/veto mechanism.

### 2026-08-17: Dependency-Aware Schema Plan Reordering (#597, #447, #392)

Fresh installs could fail deterministically when `pgschema`'s own plan ordering placed a `GRANT`, `COMMENT`, or view-referencing-a-column statement before the statement that creates the object/column it depends on — aborting the entire implicit transaction group (52 statements lost in the #597 case). `agent-install.sh` now runs the `pgschema plan` output through a new dependency-aware reorderer before calling `pgschema apply`.

**What Changed:**
- **`database/plan_reorder.py`** (new file) — parses each planned SQL statement with `pglast`, builds an object-level dependency graph (tables, columns, types, functions, views — including alias-resolved view→column edges and materialized views — plus `COMMENT`/`GRANT`/`ALTER OWNER`/`SECURITY LABEL` reassigned to follow the `CREATE` they target), and emits a topologically-sorted plan. `null`/absent/empty `groups` (pgschema's no-op-plan shape) pass through unchanged for installer idempotency. CLI exit codes: `0` ok, `2` malformed plan, `3` unparseable statement, `4` dependency cycle.
- `agent-install.sh` — new stage between `pgschema plan` and `pgschema apply`; a reorder failure aborts the install with a clear stage message and the installer's own exit code is now nonzero on any unrecovered schema-apply-stage failure (previously it warned and exited 0)
- `REQUIRED_PACKAGES` now pins `pglast==6.16` in the installer venv; `pkg_import_name()` strips PEP 440 version specifiers before mapping a package name to its importable module (fixes a false-negative "missing after install" report)
- **CI:** added `.github/scripts/provision-schema-roles.sh` and wired `tests/install/test_plan_reorder_exit_codes.bats` into `.github/workflows/ci.yml` (`shell-tests`, alongside `bash -n`, `shellcheck`, and `database/check_schema_manifest.py`; live zero-table full-`schema.sql` scratch-DB `pgschema` apply is covered by `tests/test_plan_reorder_issue_866.py` `TC-866-030`/`031`)

**Known limitations** (non-blocking, tracked in `nova-mind#600`; **updated by `nova-mind#864`**): `nova-mind#864` subsequently resolved explicit CTE body table/column/function extraction, `ADD COLUMN ... DEFAULT <expr>` dependency extraction (via generic `pglast.ast.Node` traversal), and multi-overload function call fan-out. Remaining `#600` edge cases are star-projected (`SELECT *`) CTE column tracing, `DROP TYPE` `TypeName` defines-edges, and `OBJECT_KIND_MAP` `SCHEMA`/`DOMAIN`/`EXTENSION`/`MATVIEW` kinds.

See `CHANGELOG.md`'s `plan-dependency-ordering-597` entry (repo root) for the full fix-loop history and `ARCHITECTURE.md`'s Declarative Schema section for the architectural rationale.

### 2026-08-11: agent_chat Extraction to Dedicated Repo (#579)

`agent-install.sh` no longer owns the `agent_chat` schema, migrations, plugin,
OpenClaw config injection, or `.pgpass` provisioning for the bus. Those moved to
the dedicated `NOVA-Openclaw/agent-chat` repository. `agent-install.sh` now
performs **optional peer detection**:

- **Present bus:** if `postgres.json` contains an `agent_chat` section and the
  configured database is reachable, the installer invokes
  `${AGENT_CHAT_REPO:-$HOME/agent-chat}/register-agent.sh` followed by
  `install-plugin.sh`.
- **Missing checkout:** if the bus is configured/reachable but the peer repo
  checkout cannot be found, the installer warns and continues.
- **Unreachable bus:** if the bus is configured but the DB is unreachable, the
  installer warns and continues.
- **Absent bus:** if no bus is detected, the installer skips with one
  informational line and writes no `agent_chat` artifacts.

The earlier production-mutation guard (#569) and base-schema application step
(#548) no longer exist in nova-mind because the bus DDL now lives entirely in
`NOVA-Openclaw/agent-chat`. See `memory/docs/database-config.md#optional-agent_chat-bus-peer-integration-nova-mind579`
for detection details and the `agent-chat` repo for the canonical schema,
migrations, and plugin.

### 2026-08-08: Completion Log Reconcile + Cron-Env PGUSER Fix (#561, #562, #564)

Added `memory/scripts/completion-log-reconcile.py`, a deterministic, LLM-free companion to `generate-daily-log.py` that appends completion-side daily-log lines for closed `work_queue` rows and completed `workflow_runs` rows, run from cron every 5 minutes. Full docs: `memory/docs/daily-log-generation.md#completion-log-reconcile-nova-mind561`.

**What Changed:**
- `memory/scripts/completion-log-reconcile.py` — new script (`--database`, `--dry-run` flags); two-phase idempotent append with crash recovery; shares an advisory `flock` with `generate-daily-log.py`
- `memory/scripts/generate-daily-log.py` — surgical companion change to take the same shared `flock` around its read/write/rename critical section
- `memory/migrations/087_completion_log_watermark.sql` — adds `completion_logged_at timestamptz` to `work_queue` and `workflow_runs`, seeded for already-closed rows at deploy time
- `agent-install.sh` — installs the script plus a default-on `*/5 * * * *` cron entry; `--no-cron` and `--verify-only` now cover this script as well as `generate-daily-log.py`
- `database/schema.sql`, `database/schema-reference.md` — updated with the new `completion_logged_at` column on both tables
- `tests/test_completion_log_reconcile.py` (64 tests) — new test coverage, including `TestConnectUserResolution` and `TestFlockMutualExclusion`
- **Fix (#564):** both scripts' `connect()` now resolves PGUSER via `getpass.getuser()` instead of `os.environ.get("USER", str(os.getuid()))` — the old fallback resolved to a literal numeric UID string under Debian cron (which does not set `USER`), causing every cron invocation of `completion-log-reconcile.py` to fail with `fe_sendauth: no password supplied`

### 2026-07-05: Script-Generated Daily Memory Log (#397)

Added `memory/scripts/generate-daily-log.py`, which generates/updates the current day's `memory/YYYY-MM-DD.md` from live database state (agent_chat activity, workflow_runs, lessons, events, tasks) inside a delimited generated block, preserving agent-written narrative outside the markers byte-for-byte. Full docs: `memory/docs/daily-log-generation.md`.

**What Changed:**
- `memory/scripts/generate-daily-log.py` — new script (`--date`, `--dry-run` flags; exit 0/1/2)
- `agent-install.sh` — installs the script plus two default-on cron entries (nightly `5 0 * * *`, intraday `0 6,12,18 * * *`); `--no-cron` opts out; `--verify-only` reports cron status (installed/missing/drifted) without modifying the crontab; drift is detected and warned on, never auto-corrected
- `tests/test_generate_daily_log.py` (32 tests), `tests/install/test_generate_daily_log_cron.bats`, `pytest.ini` — new test coverage

### 2026-05-12: Turn-Context Plugin Replaces Old Hooks (#182)

The old `semantic-recall` and `agent-turn-context` hooks have been removed and consolidated into a single **turn-context plugin** at `memory/plugins/turn-context/`. The plugin uses the OpenClaw Plugin SDK and registers `before_prompt_build` and `message_received` hooks.

**What Changed:**
- `memory/hooks/semantic-recall/` — deleted
- `memory/hooks/agent-turn-context/` — deleted
- `memory/plugins/turn-context/` — new Plugin SDK plugin handling entity resolution, semantic recall, and turn reminders in parallel
- `memory/scripts/enable-hooks.sh` — now only enables `memory-extract` and `session-init`
- `agent-install.sh` — installs the turn-context plugin, removes old hook references from config
- `verify-installation.sh` — updated to only check for `memory-extract` and `session-init` hooks

### 2026-02-28: Step 1.5 — Declarative Renames via `renames.json` (#107, #106)

`agent-install.sh` now has a **Step 1.5** that applies declarative column/table renames before `pgschema plan/apply`.

**What Changed:**
- New file `memory/database/renames.json` declares renames as structured JSON (table, `column.from`, `column.to`, optional `drop`, `pr` for traceability)
- Installer reads this file and runs `ALTER TABLE … RENAME COLUMN` for each entry, skipping if the source column no longer exists (already renamed)
- Drops listed in `renames.json` are whitelisted in the pgschema hazard-count filter so they don't block the apply

**Why:** `pgschema` cannot distinguish a column rename from a drop + add. The `renames.json` mechanism bridges this gap without requiring manual pre-migration SQL files for straightforward renames.

**First use:** `agent_chat` column renames from #106 (`mentions → recipients`, `created_at → "timestamp"`, `channel` drop).

**Impact:** Re-running the installer on a database with old column names will now automatically apply the renames before schema diffing. No manual `ALTER TABLE` needed.

### 2026-02-27: shell-install.sh Reliability Improvements (#134)

`shell-install.sh` was restructured to improve reliability during the database reachability check:

**What Changed:**
- `memory/lib/pg-env.sh` (formerly `lib/pg-env.sh`, consolidated in `#789`) is sourced at the **top of the script** (before any config checks), so `load_pg_env()` is available throughout
- Removed redundant manual `jq` parsing of `postgres.json` fields — `load_pg_env()` handles all env loading
- Reachability check now uses plain `psql` (which picks up `PGPASSWORD` from the env exported by `load_pg_env()`)
- Added **empty password warning** for TCP hosts: if `PGHOST` is not a Unix socket path and `PGPASSWORD` is unset, the installer prints a warning pointing to `postgres.json`
- Added **non-interactive detection**: if stdin is not a TTY and the config is incomplete, the script exits with a clear error rather than hanging

**Impact:**
- Password-protected databases now work correctly during install without requiring manual env var export
- Automated/agent installs that call `shell-install.sh` will fail fast instead of hanging on `read`
- No change to the prompts or config file format

### 2026-02-11: Automatic Hook Configuration

The installer now **automatically enables hooks** in the OpenClaw config:

**What Changed:**
- Added `scripts/enable-hooks.sh` - Safe JSON patching using jq
- `install.sh` now calls `enable-hooks.sh` after copying hook files
- Hooks are enabled in `~/.openclaw/openclaw.json` automatically
- Creates backup before modifying config
- Handles both new and existing hooks sections

**Before:**
```bash
./agent-install.sh
openclaw hooks enable memory-extract
openclaw hooks enable semantic-recall
openclaw hooks enable session-init
openclaw hooks enable agent-turn-context
# (old semantic-recall and agent-turn-context hooks — now replaced by turn-context plugin)
openclaw gateway restart
```

**After (current):**
```bash
./agent-install.sh  # Automatically installs nova-mind-memory, memory-extract & turn-context plugins and enables session-init hook
openclaw gateway restart
```

**Benefits:**
- ✅ No manual configuration needed
- ✅ Idempotent (safe to run multiple times)
- ✅ Preserves existing hook configurations
- ✅ Stages mode-`0600` backup, validates with `openclaw config validate`, enforces `chmod 600`, and deletes the temporary backup once verified (`#869`)
- ✅ Works with or without existing hooks section

**Implementation:**
The `enable-hooks.sh` script uses `jq` to safely patch the OpenClaw JSON config:
- Creates `hooks` section (and generates `hooks.token` via `openssl rand -hex 32` if missing, `#724`)
- Enables `hooks.enabled` and `hooks.internal.enabled`
- Enables `session-init` in `hooks.internal.entries` (`semantic-recall` and `agent-turn-context` moved to `turn-context` plugin in `#182`; `memory-extract` moved to its own plugin in `#726`)
- Preserves any existing hooks in the config
- Creates a mode-`0600` timestamped backup (`install -m 600`), enforces `chmod 600` on `openclaw.json`, runs `OPENCLAW_CONFIG_PATH="$CONFIG_FILE" openclaw config validate` (restoring `0600` byte-for-byte on failure), and deletes `$BACKUP_FILE` immediately on validation pass (`#869`)

### 2026-02-10: Multi-User Support and Portability

### 1. Dynamic Database Naming (enables multi-user setups)

**All scripts now use OS username for database naming:**

**Before:**
```bash
DB_NAME="nova_memory"
DB_USER="${PGUSER:-nova}"
```

**After:**
```bash
# Use current OS user for both DB user and name
DB_USER="${PGUSER:-$(whoami)}"
DB_NAME="${DB_USER//-/_}_memory"  # Replace hyphens with underscores
```

**Why:** PostgreSQL doesn't allow hyphens in identifiers, so usernames like `nova-staging` become `nova_staging_memory`.

**Examples:**
- User `nova` → database `nova_memory`
- User `nova-staging` → database `nova_staging_memory`
- User `graybeard` → database `graybeard_memory`

**Files Updated:**
- `install.sh` - Dynamic DB_NAME generation
- `verify-installation.sh` - Uses dynamic database name
- All scripts in `scripts/` directory (both `.sh` and `.py` files)

**Benefits:**
- Multiple users can run nova-mind memory on the same PostgreSQL instance
- Each user has isolated memory storage
- No hardcoded username assumptions
- Works in staging/development environments

### 2. Hooks Now Use Relative Paths

All hooks have been updated to reference scripts using relative paths instead of hardcoded `~/.openclaw/workspace/scripts/`:

**Before:**
```typescript
const RECALL_SCRIPT = path.join(os.homedir(), ".openclaw/scripts/proactive-recall.py");
```

**After:**
```typescript
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SCRIPTS_DIR = path.join(__dirname, "..", "..", "scripts");
const RECALL_SCRIPT = path.join(SCRIPTS_DIR, "proactive-recall.py");
```

This allows the repo to be installed anywhere, not just at `~/.openclaw/workspace/`.

**Files Updated:**
- `memory/plugins/memory-extract` - plugin that replaces the legacy hook; calls `extract_memories.py` directly
- `hooks/session-init/handler.ts` - now uses relative path for `generate-session-context.sh`
- `hooks/semantic-recall/handler.ts` - now uses relative path for `proactive-recall.py`

### 3. Comprehensive Installer Script

Created `install.sh` - a fully idempotent installer that:

#### Prerequisites Check
- ✅ Verifies PostgreSQL installed and running
- ✅ Checks for `psql` command
- ⚠️ Warns if `ANTHROPIC_API_KEY` not set *(historical 2026-02 snapshot — superseded by OpenRouter `SecretRef` / `nova-op`; Anthropic removed ecosystem-wide per `#1043989`)*
- ✅ Checks for pgvector extension availability

#### Database Setup (Idempotent)
- Creates database named `{username}_memory` (e.g., `nova_memory`, `newhart_memory`, `graybeard_memory`, `victoria_memory`)
- Automatically replaces hyphens with underscores (e.g., `nova-staging` → `nova_staging_memory`)
- Applies schema declaratively via `pgschema` (plan → hazard-check → apply)
- Reports what was created vs what already existed
- Counts total tables in database

#### Hooks Installation
- **Copies** (not symlinks) hooks to workspace hooks directory
- **Copies** scripts directory to workspace (so hooks can find them via relative paths)
- OpenClaw wasn't following symlinks reliably
- Detects workspace from `OPENCLAW_WORKSPACE` env or default
- Installs: `memory-extract`, `session-init` hooks, plus the `turn-context` Plugin SDK plugin (replaces the old `semantic-recall`/`agent-turn-context` hooks, #182)

#### Scripts Setup
- Makes all `.sh` and `.py` files executable
- Verifies Python dependencies (psycopg2, anthropic, openai) *(historical 2026-02 snapshot — current `agent-install.sh` installs `psycopg2-binary`, `requests`, `json_repair`, `pglast==6.16`; Anthropic removed per `#1043989`)*
- Reports missing dependencies with install command
- Installs `generate-daily-log.py` plus two cron entries (nightly + intraday) by default — opt out with `--no-cron`. See [Daily Log Generation](docs/daily-log-generation.md).
- Installs `completion-log-reconcile.py` (nova-mind#561/#562) plus a default-on `*/5 * * * *` cron entry — also covered by `--no-cron` and `--verify-only`. See [Completion Log Reconcile](docs/daily-log-generation.md#completion-log-reconcile-nova-mind561).
- Deploys `memory/scripts/extraction-replay.sh` (nova-mind#485) to `~/.openclaw/scripts/` via the generic scripts-copy step above — no dedicated cron entry is installed for it (unlike `generate-daily-log.py`/`completion-log-reconcile.py`); add one manually if scheduled replay is desired. See [Memory Extraction Pipeline](docs/memory-extraction-pipeline.md#1a-failure-handling-extraction_failures-dead-letter-table--replay-485).

#### Verification
- Tests database connection
- Runs a simple query to verify schema
- Lists installed hooks
- Provides next steps

## What the Installer Does

### Output Example (Representative `agent-install.sh` Run)

```
═══════════════════════════════════════════
  nova-mind installer
═══════════════════════════════════════════

Checking agent credentials...
  ✅ Agent credentials verified for 'nova'
  ✅ Agent role and database exist

Schema management (pgschema)...
  Running pre-migrations (10 files)...
  Processing renames.json (Step 1.5)...
  ℹ️  Peer-shadowed relations detected: agent_bootstrap_context (view) ai_models (foreign table) ai_model_param_issues (foreign table)
  Running pgschema plan (as DB_USER nova)...
  Reordering plan by dependencies...
  ✅ Plan reordered by dependencies
  Stripping destructive and non-owned steps from plan...
  Checking plan for superuser-only steps and object ownership...
  ✅ Schema applied successfully
      Total tables in database: 98
  Reconciling explicit schema grants...
  ✅ DB_USER privilege gate passed
  ✅ Protected-object ownership gate passed
  ✅ All-grantee base-DML privilege gate passed

Plugins & hooks installation...
  ✅ nova-mind-memory plugin built, migrated (090–098), and configured
  ✅ memory-extract plugin built and SecretRef validated
  ✅ turn-context plugin installed
  ✅ session-init & db-bootstrap-context hooks installed

Python virtual environment (~/.local/share/nova/venv)...
  ✅ Verified: psycopg2-binary requests json_repair pglast==6.16

Config verification...
  ✅ Database connection works
  ✅ memory-extract plugin configured
  ✅ nova-mind-memory plugin artifacts present
  ✅ nova-mind-memory plugin configured
  ℹ️  plugins.slots.memory active: nova-mind-memory
  ✅ Hook 'session-init' enabled

═══════════════════════════════════════════
  Installation complete!
═══════════════════════════════════════════
```

## Environment Variables

The installer and hooks use these environment variables:

### Required for Operation
- The memory-extract plugin's OpenRouter API key, resolved via a `secrets.providers` exec
  SecretRef (see [Exec Secret Provider Requirements](#exec-secret-provider-requirements-passenv--jsononly--trusteddirs-nova-mind830)
  below) — not a plain `ANTHROPIC_API_KEY` environment variable.
- **Embeddings**: Uses local Ollama with `snowflake-arctic-embed2` model (no API key required)

### Optional Configuration
- `OPENCLAW_WORKSPACE` - Override default workspace path
- `PGUSER` - PostgreSQL user (default: current OS user)
- `PGHOST` - Database host (default: localhost)
- `PGDATABASE` - Database name (default: `${USER//-/_}_memory`, e.g., `nova_memory`)
- `PGPASSWORD` - Database password (optional); set in `~/.openclaw/postgres.json` for persistence

### Hook-Specific Settings
- `SEMANTIC_RECALL_TOKEN_BUDGET` - Max tokens for recall (default: 1000)
- `SEMANTIC_RECALL_HIGH_CONFIDENCE` - Confidence threshold (default: 0.7)

## Exec Secret Provider Requirements (passEnv / jsonOnly / trustedDirs, nova-mind#830)

`agent-install.sh` wires the `memory-extract` plugin's `extraction.apiKey` as a SecretRef that
points at a `secrets.providers` entry of `"source": "exec"` in `~/.openclaw/openclaw.json`
(see the installer's own printed instructions when no matching provider exists). The gateway
runs that provider's `command` in a **sanitized environment** — it does **not** inherit the
gateway process's own env (including `HOME`) unless the provider config explicitly says so, and
it expects the command's stdout to be **JSON** unless told otherwise. Both expectations broke a
staging install (`SECRET_SURFACE_UNAVAILABLE`, see QA validation for nova-workspace#309 step 8)
because the documented example omitted them. An exec provider config needs:

- **`passEnv`** — an explicit array of environment variable names to forward from the gateway
  process into the spawned command. At minimum this must include `"HOME"` if the command (e.g.
  the `op` CLI) reads anything under `$HOME` (config, session cache); it must also include
  whatever variable carries the 1Password Service Account token for a non-interactive `op`
  invocation (e.g. `"OP_SERVICE_ACCOUNT_TOKEN"`). Without `passEnv`, the command runs with
  **no** `HOME` and no token — it fails every time, not intermittently.
- **`jsonOnly`** — set to `false` when the `command` prints a bare value (e.g. `op item get ...
  --reveal`, which prints the raw secret string with a trailing newline, not a JSON document).
  The gateway's default assumes JSON-formatted provider output; leaving `jsonOnly` unset (or
  `true`) against a bare-string command produces a parse failure, not a clear error about the
  provider itself.
- **`trustedDirs`** — an array of directories the provider's `command` must live in. This is a
  security gate: it prevents a `secrets.providers` entry from pointing at an arbitrary or
  untrusted executable path. Set it to the directory that actually contains `command` (e.g. the
  install directory of the `op` binary or of `nova-op` itself).
- **Owner/mode of `command`** — the executable referenced by `command` should follow the same
  ownership and permission discipline as `nova-op` itself: owned by the agent's own unix user,
  not group- or world-writable, so a different local user cannot swap in a different binary at
  that path and have the gateway execute it with the token `passEnv`'d to it.

### Worked example (placeholder IDs — replace before use, never commit real item/vault IDs)

```json
{
  "secrets": {
    "providers": {
      "op_openrouter": {
        "source": "exec",
        "command": "/home/nova/.local/bin/op",
        "args": [
          "item", "get", "REPLACE_WITH_ITEM_ID",
          "--vault", "REPLACE_WITH_VAULT_ID",
          "--fields", "label=credential",
          "--reveal"
        ],
        "passEnv": ["OP_SERVICE_ACCOUNT_TOKEN", "HOME"],
        "jsonOnly": false,
        "timeoutMs": 15000,
        "trustedDirs": ["/home/nova/.local/bin"]
      }
    }
  }
}
```

With this provider configured, re-run `agent-install.sh` to wire the `extraction.apiKey`
SecretRef automatically. See `memory/scripts/nova-op-item-map.example.json` for the parallel
item-map format used by scripts that call `nova-op` directly rather than through a gateway
exec secret provider.

### Semantic Recall Context Budget Architecture

### Turn-Context Plugin: Semantic Recall Context Budget Architecture

The `turn-context` plugin's recall module (replacing the old `semantic-recall` hook) uses a two-tier injection strategy to stay within context window limits:

1. **Query:** All relevant `source_type`s are queried with vector similarity search, then scored as `vector_similarity × priority_weight` from `memory_type_priorities`.
2. **Threshold gating:** Results above `SEMANTIC_RECALL_HIGH_CONFIDENCE` (default 0.7) get full content injected. Results below the threshold get a summary (just the source_type and a snippet).
3. **Token budget:** Total injected content is limited to `SEMANTIC_RECALL_TOKEN_BUDGET` (default ~1000 tokens). Results are included in priority order until the budget is exhausted.
4. **Priority weighting:** Higher-priority source_types (e.g., workflows at 1.50, lessons at 1.30) surface before lower-priority ones (e.g., daily_logs at 0.90). See `memory_type_priorities` table.

This architecture ensures that high-value context (lessons, critical facts) is always injected in full, while lower-value or voluminous data (chat logs, routine agent messages) consumes minimal context budget.

## Post-Installation

After running `shell-install.sh` or `agent-install.sh`, **the hooks are automatically enabled**. Just restart the gateway:

```bash
openclaw gateway restart
```

Verify plugins, memory slot health, and hooks:

```bash
openclaw plugins list
openclaw memory status
openclaw hooks list
```

If manual enablement is needed:

```bash
openclaw plugins enable memory-extract
openclaw plugins enable nova-mind-memory
openclaw hooks enable session-init
```

> **Note:** The old `semantic-recall` and `agent-turn-context` hooks have been replaced by the `turn-context` plugin, which is installed automatically by `agent-install.sh`. See [#182](https://github.com/NOVA-Openclaw/nova-mind/issues/182).

## Schema Management

Nova-memory uses **declarative schema management** via [`pgschema`](https://github.com/pgplex/pgschema) (pgplex/pgschema). The installer never runs `psql -f schema.sql` directly and, since `#756`, executes the entire schema-management pipeline as **`DB_USER`** (`PG_SUPERUSER` is invoked only by `_bootstrap_role_and_database()` on first run if the agent role or database itself does not yet exist):

1. **Bootstraps role, database & `vector` extension (only when missing, `#756`)** — if `$DB_USER` or `$DB_NAME` does not exist yet, uses `PG_SUPERUSER` once to create them and run `CREATE EXTENSION IF NOT EXISTS "vector"` (or prints out-of-band DBA prep SQL if superuser credentials were not provided).
2. **Runs pre-migrations & Step 1.5 renames (as `DB_USER`)** — executes all `*.sql` files in **`database/pre-migrations/`** (repo root; `memory/pre-migrations/` is empty and unused, and root `pre-migrations/` is historical manual SE #27 cleanup) staged via `/tmp` (`#663`), with `to_regclass('public.<table>') IS NOT NULL` guards for fresh DBs (`#662`), followed by declarative renames from `memory/database/renames.json`.
3. **Detects peer-shadowed relations & injects scratch `.pgschemaignore` (`#1231`, `#838`)** — `_resolve_peer_shadowed_relations()` (`PGHOST="${PGHOST:-/var/run/postgresql}"`) runs `database/detect_peer_shadowed.py` against literal-masked `schema.sql`, matching `schema.sql` `TABLE`s against target `relkind IN ('f','v')` and `schema.sql` `VIEW`s **only** against target `relkind = 'f'` (`FOREIGN TABLE`, e.g. `ai_model_param_issues` on federation peers, leaving normal local `relkind = 'v'` views managed). `database/inject_peer_shadowed_ignores.py` copies `database/.pgschemaignore-peer` (when shadowed relations exist) or `database/.pgschemaignore` into a dedicated non-sticky `mktemp -d` scratch directory (`#664`), injecting `relkind = 'v'` into `[views]` and `relkind = 'f'` into **both** `[tables]` and `[views]`.
4. **Plans changes (as `DB_USER`)** — runs `pgschema plan` from the scratch directory with `--plan-db "$DB_NAME"` for accurate extension type resolution (e.g., `vector` from pgvector).
5. **Reorders the plan (`#597`, `#864`, `#866`)** — runs `database/plan_reorder.py` (`pglast` AST + `PLpgSQL_expr` topological sort covering CTEs, set operations, `RangeFunction`/`LATERAL` calls, input-only `RETURNS TABLE`/`OUT` function signatures, multi-overload call fan-out, same-table `CreateStmt -> AlterTableStmt` hard edges with non-`DROP` `CreateStmt` provider priority, implicit `SERIAL`/`GENERATED ... AS IDENTITY` sequence `defines` via byte-exact PostgreSQL 16 63-byte `makeObjectName`, Tarjan SCC soft cycle-breaking for mutually-recursive `LANGUAGE plpgsql` functions, and independent raw-AST post-sort invariant verification in `validate_plan_invariants()`) so tables, implicit/explicit sequences, SQL/PLpgSQL functions, views, columns, types, and `GRANT`/`REVOKE`/`COMMENT`/`ALTER OWNER`/`ALTER SEQUENCE` followers never land ahead of their dependencies, aborting on malformed plans (exit `2`), unparseable SQL (exit `3`), or hard cycles (exit `4`).
6. **Strips destructive & non-owned steps (`#498`, `#765`, `#838`)** — runs `database/strip_destructive.py` to remove `DROP` steps, ADP `REVOKE`s / foreign-role ADPs, peer-shadowed objects (`--ignore-objects`), and steps targeting existing catalog objects not owned by `DB_USER` (including table-scoped trigger lookups and `procedure` / `view.comment` / `function.comment` categories).
7. **Superuser & ownership plan gate (`#743`, `#838`)** — runs `database/plan_check_superuser.py`, failing closed if any remaining step requires superuser (`CREATE EXTENSION`/`SERVER`/`USER MAPPING`/`EVENT TRIGGER`, `RETURNS event_trigger`, untrusted `LANGUAGE c`/`internal`, or non-`sql`/`plpgsql` `SECURITY DEFINER` on literal/comment-masked SQL) or targets a non-`DB_USER`-owned object. Permits trusted-language (`sql`/`plpgsql`) `SECURITY DEFINER` functions/procedures owned by `DB_USER` (or newly created), `CREATE OR REPLACE FUNCTION | PROCEDURE | VIEW` on missing targets, and `CREATE [OR REPLACE] TRIGGER` on `DB_USER`-owned or same-plan relations.
8. **Applies changes & reconciles grants (as `DB_USER`, `#452`, `#756`, `#1231`)** — calls `pgschema apply`, filters explicit `GRANT`/`REVOKE` statements from `schema.sql` via `database/filter_shadowed_grants.py`, executes remaining grants as `DB_USER`, and verifies pre/post privilege and protected-object snapshots via `database/grant_reconcile_gate.py`.

### Key properties

| Property | Details |
|---|---|
| **Non-superuser `DB_USER` schema execution (`#659`, `#756`, `#838`)** | Once the agent role and database exist, the entire schema pipeline executes strictly as `DB_USER`. `schema.sql` strips `ALTER DEFAULT PRIVILEGES FOR ROLE nova` at dump time (`#659`) and omits superuser-only `notify_schema_change()` (`#838`); `plan_check_superuser.py` allows `DB_USER`-owned `sql`/`plpgsql` `SECURITY DEFINER` functions while failing closed on true superuser DDL or objects owned by another role. `PG_SUPERUSER` is used only if `_bootstrap_role_and_database()` needs to create a missing role, database, or `vector` extension on first install. |
| **`pgschema` itself does not manage privileges** | `pgschema plan`/`pgschema apply` diff and apply structural DDL only — they silently ignore any `GRANT`/`REVOKE` lines present in `schema.sql`. After `pgschema apply`, `agent-install.sh` extracts `GRANT`/`REVOKE` lines from `schema.sql`, filters out peer-shadowed relations/sequences, self/owner `REVOKE`s, and non-`DB_USER`-owned targets via `database/filter_shadowed_grants.py`, applies the remainder as `DB_USER`, and verifies privilege/protected-object invariants via `database/grant_reconcile_gate.py` (`#452`, `#590`, `#666`, `#756`). |
| **No ownership management** | No `ALTER TABLE ... OWNER TO` in `pgschema` plans — non-owned objects are stripped/gated cleanly in multi-role setups (`#765`, `#838`). |
| **Idempotent** | Re-running on an up-to-date DB is a no-op (`pgschema plan` reports no changes) |
| **Schema file format** | Generated by `pgschema dump`, not `pg_dump` — pure DDL with no `\connect`, `SET ROLE`, or privilege directives (plus hand-maintained `GRANT`/`REVOKE` lines reconciled post-apply) |
| **Anti-clobber manifest (nova-mind#624)** | `database/.schema-manifest.toml` protects `append_run_note(integer, text)` and `roll_d100()` (`[functions]` + `[function_security]` `SECURITY DEFINER` / `SET search_path = public`) plus `motivation_d100`'s `weight` column (`[columns]` — 7 checks total), enforced by `nova-workspace/scripts/pg-notify-listener.py` (relocated from `cognition/scripts/` in `nova-mind#612`) and CI `database/check_schema_manifest.py`. See `database/schema-reference.md`'s "Schema Sync Safeguards" section. |
| **Post-schema plugin migrations (`#430`, `#860`)** | After `pgschema apply` and grant reconciliation, `_install_nova_mind_memory_plugin` runs `memory/plugins/nova-mind-memory/database/migrations/090..098.sql` in autocommit `psql -f` mode. |

### Updating the schema

```bash
# 1. Edit the ROOT database/schema.sql to reflect desired state
#    (memory/schema/schema.sql is reference-only, not authoritative)

# 2. Preview the plan (optional)
pgschema plan --host localhost --db nova_memory --user nova \
  --schema public --file database/schema.sql \
  --plan-db nova_memory

# 3. Apply via the installer
./agent-install.sh
```

### Step 1.5: Declarative column/table renames via `renames.json`

Before `pgschema plan/apply`, the installer runs **Step 1.5** which reads `memory/database/renames.json` and applies any declared renames idempotently. This allows schema-breaking renames (e.g., renaming a column that `pgschema` would otherwise treat as a drop + add) to be performed safely in-place.

**File location:** `memory/database/renames.json`

**Format:**
```json
{
  "renames": [
    { "table": "my_table", "column": { "from": "old_name", "to": "new_name" }, "pr": "#123" },
    { "table": "my_table", "drop": "obsolete_col", "pr": "#123", "reason": "No longer needed" }
  ]
}
```

**Behavior:**
- For each `column` rename: checks `information_schema.columns` for the `from` column. If present, runs `ALTER TABLE … RENAME COLUMN`. If absent (already renamed), skips with an info message.
- For each `drop` entry: the column path is added to the pgschema hazard-count whitelist, so `pgschema plan` does not block the apply for this intentional drop.
- Idempotent: safe to run the installer multiple times.

**When to add a new rename:** When a schema change requires renaming or dropping a column that `pgschema` would refuse to apply automatically (because it can't distinguish rename from drop+add), declare it in `renames.json` so the installer can handle it.

### Pre-migrations (for data transformations)

If a schema change requires a data migration to run first (e.g., rename a column and backfill), place a `.sql` file in **`database/pre-migrations/`** (repo root):

```
database/pre-migrations/
└── 001_rename_foo_to_bar.sql   # Runs before pgschema plan
```

Files are executed in filename order. After the pre-migration completes, `pgschema plan` will see the updated DB state.

> **Do not confuse this with the root-level `pre-migrations/` directory** (see its own
> `pre-migrations/README.md`) — that holds a separate, unrelated set of one-off manual data
> migration scripts (SE Run #27 portfolio schema cleanup) that `agent-install.sh` does
> **not** execute. Only `database/pre-migrations/` is read by the installer.

### Ignoring objects (`database/.pgschemaignore` & `database/.pgschemaignore-peer`)

`database/.pgschemaignore` (default installs) and `database/.pgschemaignore-peer` (federation peers with FDW views/foreign tables, `#608` / `#1231` / `#838`) exclude unmanaged tables, views, functions, and triggers from `pgschema` planning:

- **Dynamic peer-shadowed injection (`#1231`, `#838`):** Before planning, `agent-install.sh` copies the selected base file into the scratch directory and runs `database/inject_peer_shadowed_ignores.py`, injecting target `relkind = 'v'` matches into `[views]` and target `relkind = 'f'` (`FOREIGN TABLE`) matches into **both** `[tables]` and `[views]` (covering peer `FOREIGN TABLE`s that shadow either a `schema.sql` `TABLE` like `ai_models` or a `schema.sql` `VIEW` like `ai_model_param_issues`).
- **Superuser event-trigger function exclusions (`#838`):** Both static files exclude `"audit_soul_protect_*"` (DBA-installed out-of-band event-trigger functions) and `"notify_schema_change"` (`nova_memory`-local schema-dumper helper, removed from `database/schema.sql`) under `[functions]` so `pgschema` never plans changes to `RETURNS event_trigger` functions that a non-superuser `DB_USER` cannot create or drop.

```toml
# database/.pgschemaignore (excerpt)
[tables]
patterns = ["temp_*", "*_local"]

[functions]
patterns = ["audit_soul_protect_*", "notify_schema_change"]
```

## Manual Installation (Old Method)

The old `install-hooks.sh` script used symlinks, which caused issues with OpenClaw. 
The new `install.sh` copies hooks instead, which is more reliable.

If you previously used symlinks (old method installed to `~/.openclaw/workspace/hooks/`), remove them first:

```bash
# Clean up old hooks
rm -rf ~/.openclaw/workspace/hooks/memory-extract
rm -rf ~/.openclaw/workspace/hooks/semantic-recall
rm -rf ~/.openclaw/workspace/hooks/session-init
rm -rf ~/.openclaw/hooks/memory-extract
rm -rf ~/.openclaw/hooks/semantic-recall
rm -rf ~/.openclaw/hooks/session-init
rm -rf ~/.openclaw/hooks/agent-turn-context
# The turn-context plugin replaces semantic-recall and agent-turn-context - see #182
```

Then run the new installer:

```bash
./agent-install.sh
```

## Troubleshooting

### PostgreSQL Not Running
```bash
# Ubuntu/Debian
sudo systemctl start postgresql

# macOS
brew services start postgresql
```

### Missing pgvector Extension
```bash
# Ubuntu/Debian (PostgreSQL 16)
sudo apt install postgresql-16-pgvector

# macOS
brew install pgvector
```

### Python Dependencies
```bash
# Managed automatically in ~/.local/share/$USER/venv by agent-install.sh:
pip3 install psycopg2-binary requests json_repair pglast==6.16
```

### Database Connection Issues

Check PostgreSQL is accepting connections:
```bash
psql -c '\conninfo'
```

### Plugin or Hook Not Working

Check plugin, memory-slot, and hook status:
```bash
openclaw plugins list
openclaw memory status
openclaw hooks list
```

Check gateway logs for `[memory-extract]` and `[nova-mind-memory]` diagnostics.

### Ghost Embeddings (Stale Semantic Recall Results)

**Symptoms:** The agent mentions facts or events that seem outdated, contradictory, or reference entities that no longer exist. Semantic recall returns results that don't match current database state.

**Cause:** Deleted or archived source records (entity_facts, lessons, events) leave orphaned vector entries in `memory_embeddings`. The vector is still valid — it surfaces in similarity searches — but the data it references is gone or replaced.

**Detection:**
```sql
-- Find orphaned entity_fact embeddings
SELECT me.id, me.source_type, me.source_id
FROM memory_embeddings me
LEFT JOIN entity_facts ef ON me.source_type = 'entity_fact' AND me.source_id = ef.id
WHERE me.source_type = 'entity_fact' AND ef.id IS NULL;

-- Check total orphans across all source types
SELECT me.source_type, COUNT(*) as orphan_count
FROM memory_embeddings me
LEFT JOIN entity_facts ef ON me.source_type = 'entity_fact' AND me.source_id = ef.id
LEFT JOIN lessons l ON me.source_type = 'lesson' AND me.source_id = l.id
LEFT JOIN events e ON me.source_type = 'event' AND me.source_id = e.id
WHERE (me.source_type = 'entity_fact' AND ef.id IS NULL)
   OR (me.source_type = 'lesson' AND l.id IS NULL)
   OR (me.source_type = 'event' AND e.id IS NULL)
GROUP BY me.source_type;
```

**Fix:** Delete orphaned embedding rows:
```sql
DELETE FROM memory_embeddings me
USING memory_embeddings me2
LEFT JOIN entity_facts ef ON me2.source_type = 'entity_fact' AND me2.source_id = ef.id
WHERE me.id = me2.id
  AND me2.source_type = 'entity_fact' AND ef.id IS NULL;
```

**Prevention:** The `memory-maintenance.py` script handles some cleanup but does not yet detect ghost embeddings automatically. Adding a cascading trigger that deletes embeddings when source records are deleted would prevent this entirely.

## Performance Optimization

### Vector & Full-Text Indexes (`idx_memory_embeddings_vector` + GIN FTS + Empty-Table Canary)

`database/schema.sql` and migrations `095`/`096` declare both `ivfflat` cosine indexes (`idx_memory_embeddings_vector`, `idx_nova_flush_notes_vector`) and GIN full-text expression indexes (`idx_memory_embeddings_content_fts`, `idx_nova_flush_notes_content_fts`) used by `nova-mind-memory`'s KNN-split hybrid search (`SET ivfflat.probes = 10`).

#### Empty-Built IVFFlat Centroid Caveat & Automatic Canary (`TC-430-137`)

An `ivfflat` index created on an **empty** table before bulk embeddings are loaded can draw degenerate k-means centroids and return 0 rows on index scans even after data is inserted:

- **Automatic detection:** `nova-mind-memory` runs a one-time read-only probe per process per database at pool open (`NMM_IVFFLAT_CANARY=off` to opt out). If rows exist and sequential scan returns hits while `enable_seqscan=off` returns zero, `health()` reports `degraded` naming the exact remediation.
- **Remediation after initial bulk embedding load:**
  ```sql
  REINDEX INDEX CONCURRENTLY idx_memory_embeddings_vector;
  ```

#### When to Enable the Index

After you have accumulated **> 1000 embeddings**, you can add the index for better performance:

```sql
-- Connect to your database
psql -U $(whoami) -d $(whoami | tr '-' '_')_memory

-- Add the index
CREATE INDEX idx_memory_embeddings_vector ON memory_embeddings 
  USING ivfflat (embedding vector_cosine_ops) WITH (lists='100');

-- Optional: Add index for archive table if you use it
CREATE INDEX memory_embeddings_archive_embedding_idx ON memory_embeddings_archive 
  USING ivfflat (embedding vector_cosine_ops) WITH (lists='100');
```

#### Check Your Embedding Count

```sql
-- Check how many embeddings you have
SELECT COUNT(*) FROM memory_embeddings;

-- If > 1000, you can safely add the index
```

#### Performance Impact

- **Without index (< 1000 rows):** Queries are fast enough (< 100ms)
- **With index (> 1000 rows):** Significant speedup for semantic search
- **With index (< 100 rows):** Queries break, return wrong results ❌

## Architecture

### Source Repository
```
nova-mind/memory/
├── verify-installation.sh  # Verification script
├── schema/
│   └── schema.sql          # Historical memory reference (root database/schema.sql is authoritative)
├── hooks/                  # OpenClaw hooks (source)
│   └── session-init/       # Initializes session context
├── plugins/                # OpenClaw Plugin SDK plugins
│   ├── nova-mind-memory/   # Memory-slot plugin (kind: "memory", migrations 090-098, #430/#860)
│   ├── memory-extract/     # Inbound extraction + outbound message_sent transcript capture (#726/#748)
│   └── turn-context/       # Consolidates old semantic-recall + agent-turn-context (#182)
└── scripts/                # Shell and Python scripts (source)
    ├── extract_memories.py # Inbound LLM extraction entry point spawned by memory-extract plugin
    ├── extraction-replay.sh # Dead-letter replay for pending extraction_failures rows (#485)
    ├── proactive-recall.py # Semantic recall helper spawned by turn-context
    └── ...                 # Daily-log, reconcile, and maintenance utility scripts
```

> **Note:** The authoritative schema for the unified nova-mind system lives at `nova-mind/database/schema.sql` (paired with `nova-mind/database/.pgschemaignore` and `database/pre-migrations/`).

### After Installation (`~/.openclaw/`)
```
~/.openclaw/extensions/
├── nova-mind-memory/   # Memory-slot plugin (dist/ + runtime deps; plugins.slots.memory)
├── memory-extract/     # Bilateral transcript capture + inbound extraction plugin
└── agent_config_sync/  # Cognition DB→agents.json sync plugin

~/.openclaw/plugins/
├── turn-context/       # Per-turn entity resolution, semantic recall, domain hints, reminders
└── self-awareness/     # Outbound trigger detection (confidence-check disabled per #342)

~/.openclaw/hooks/
├── session-init/       # → Uses scripts/generate-session-context.sh
└── db-bootstrap-context/ # → Cognition agent:bootstrap DB loader
```

All hooks now use **absolute paths** via `os.homedir()/.openclaw/` to locate scripts (#174), replacing the previous `../../scripts/` relative path scheme. This resolves issues when hooks are installed to `~/.openclaw/hooks/` where relative paths from legacy locations break.

The turn-context plugin uses dynamic imports from `~/.openclaw/lib/` for the entity-resolver and pg-pool modules.

### Hook Script Path Resolution

Each hook resolves its script path using `join(os.homedir(), '.openclaw', 'scripts', '<script-name>')`:

| Hook / Plugin | Script / Backend | Path Resolution |
|---------------|------------------|----------------|
| `nova-mind-memory` plugin | PostgreSQL `pg.Pool` + Pass-1 `extract_memories.py` replay | `~/.openclaw/postgres.json` + `~/.openclaw/scripts/extract_memories.py` |
| `memory-extract` plugin | `extract_memories.py` (inbound only) | `os.homedir() + /.openclaw/scripts/extract_memories.py` |
| `session-init` hook | `generate-session-context.sh` | `os.homedir() + /.openclaw/scripts/generate-session-context.sh` |
| `turn-context` plugin | `proactive-recall.py` + `entity-resolver` | `~/.openclaw/scripts/proactive-recall.py` + `~/.openclaw/lib/` |

## Portability

The system is designed to be portable:
- No hardcoded user-specific paths (uses `os.homedir()` at runtime)
- All hooks resolve scripts via `os.homedir()/.openclaw/scripts/`
- Hooks no longer rely on `__dirname`-relative paths that break after installation
- Database connection via environment variables with `~/.openclaw/lib/` loaders

You can clone nova-mind anywhere and install it:

```bash
git clone https://github.com/NOVA-Openclaw/nova-mind.git /opt/nova-mind
cd /opt/nova-mind
./agent-install.sh
```

## Credits

- Original nova-memory system by Nova. Consolidated into nova-mind 2026-02.
- Installation improvements and relative path refactor: 2026-02-10
