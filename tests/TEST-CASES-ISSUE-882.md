# Test Cases — `NOVA-Openclaw/nova-mind#882` (`nova-mind-memory`: Main-Thread Sweep Stalls, `v47` `event_zstd`, Numeric `message.timestamp` `RangeError`, & Per-Agent Cron Stagger)

- **SE Run:** `#1677` (Workflow 4, Step 3 — Quality Assurance: Test Case Design)
- **Issue:** [`NOVA-Openclaw/nova-mind#882`](https://github.com/NOVA-Openclaw/nova-mind/issues/882)
- **Target Component:** `memory/plugins/nova-mind-memory` (`src/sweep.ts`, `src/maintenance.ts`, `src/index.ts`, `src/node-sqlite.types.d.ts`)
- **Pinned Source Artifact:** Worktree `/home/nova/worktrees/nova-mind-882-sweep`, branch `feature/issue-882-sweep-perf-timestamp-stagger`, base commit `c7cea37b7f8e2c8e27ed3afa2a36d70795b82b90` (`git status` clean before design)
- **Runtime / Toolchain Baseline:** Node `v24.24.0` (built-in `node:sqlite`, `node:zlib` `zstdDecompressSync`, `node:worker_threads`), TypeScript `5.9.3`, `@types/node ^20.0.0`, Vitest `5.0.4`, PostgreSQL `16.13`, OpenClaw `2026.12.13` (`v47` SQLite schema)
- **Author:** Focus[Quality Assurance]
- **Date:** 2026-12-22
- **Status:** Step 4 Mutually Agreed (QA + Software Development review; `ADJ-1..4` incorporated)

---

## 0. Forensic Summary, Verified Traps & Hard Safety Gates

### 0.1 Verified Source & Schema Findings (Direct Read, Zero Assumptions)

1. **Canonical `v47` SQLite Schema (`/home/nova/nova-openclaw-production/src/state/openclaw-agent-schema.sql`):**
   - `session_nodes` (line 16) carries `updated_at INTEGER NOT NULL` indexed by `idx_agent_session_nodes_updated_at` (line 85) and `idx_agent_session_nodes_current_session_id` (line 110).
   - `transcript_events` (line 456) carries `PRIMARY KEY (session_id, seq)` (autoindex `sqlite_autoindex_transcript_events_1`) and **no** index on `created_at` or `message_role`.
   - `transcript_events` enforces a **3-branch `CHECK` constraint** (lines 473–488):
     1. `event_json IS NOT NULL AND event_zstd IS NULL` (inline JSON);
     2. `event_json IS NULL AND event_zstd IS NOT NULL AND event_utf8_bytes BETWEEN 1 AND 4194304 AND length(event_zstd) BETWEEN 1 AND 4194304 AND navigation_json IS NOT NULL` (zstd-compressed payload, max **4 MiB** = `4_194_304` bytes);
     3. `event_json IS NULL AND event_zstd IS NULL AND event_utf8_bytes BETWEEN 1 AND 4194304 AND navigation_json IS NOT NULL` (**pruned/navigation-only row** — `readMissedWindow` MUST skip both-NULL rows cleanly).
   - `real-ddl` fixture note: inserting an `event_zstd` or both-NULL row into an `extractSqliteDdl(["session_nodes","session_windows","conversations","transcript_events"])` fixture requires valid `event_utf8_bytes` and a CHECK-compliant `navigation_json` object (lines 490–504: `{"version":1,"report":{"kind":"canonical"},"navigation":{},"reset":{},"model":{},"modelBytes":0,"modelWithoutCheckpointBytes":0,"withoutCustomDataBytes":0}`).
   - Decompression bomb proof (verified on Node `v24.24.0`): `zlib.zstdCompressSync(Buffer.alloc(6 * 1024 * 1024, 0x41))` produces a **211-byte** BLOB (trivially passing SQLite's `length(event_zstd) <= 4194304` CHECK!) that expands to 6 MiB unless bounded via `zlib.zstdDecompressSync(buf, { maxOutputLength: 4 * 1024 * 1024 })` (which throws `ERR_BUFFER_TOO_LARGE`).
2. **Numeric `message.timestamp` Bug & Hidden Out-of-Range `RangeError` Trap (`src/sweep.ts:207, 264, 274, 289`):**
   - Existing `c8b` and `c8c-live` SQLite fixtures constructed `message.timestamp` as `new Date(ts).toISOString()`, masking the live `v47` format where `message.timestamp` is a **JSON number** (epoch-ms, e.g. `1797188798045` = `"2026-12-13T19:06:38.045Z"`).
   - `readMissedWindow` coerces `String(message.timestamp ...)` -> `"1797188798045"`; `insertMissingTranscripts` then runs `new Date("1797188798045").getTime()` -> `NaN` -> `new Date(NaN).toISOString()` -> uncaught `RangeError: Invalid time value`, aborting Passes 1–5.
   - **Subtle BVA trap:** `Number("99999999999999999999")` is `Number.isFinite === true` (`1e20`), yet exceeds ECMAScript's `±8,640,000,000,000,000` ms Date ceiling so `new Date(1e20).getTime()` is `NaN` and `.toISOString()` STILL throws `RangeError`. Guards MUST validate `Number.isFinite(new Date(ms).getTime())` (and/or guard `toISOString()` per row).
3. **Host-Peer Resolution for Cron Stagger in `src/index.ts::registerService.start()`:**
   - `registerService.start(ctx)` receives `ctx: { getCron?, scheduler, stateDir?, config? }` (no `ctx.agentId`).
   - `resolveHostPeerDbAgent(config)` in `src/agent-db.ts:144-164` already resolves the gateway's owning peer ID (`osUser` in `agentDatabases` -> `databaseDefaults.user` -> single-entry `agentDatabases` key -> `osUser`), giving `index.ts` an authoritative, hermetic, prototype-safe `agentId` for `resolveDefaultMaintenanceCron(agentId)` whenever `config.dreaming.frequency` is unset/blank.
4. **TypeScript `@types/node ^20.0.0` vs Node `v24.24.0` Build Trap (`package.json` + `src/node-sqlite.types.d.ts`):**
   - `src/node-sqlite.types.d.ts` currently declares only `DatabaseSyncStatement.all(...)` — it does **not** yet declare `.iterate(...): IterableIterator<Record<string, unknown>>`.
   - `@types/node ^20.0.0` does **not** declare `zlib.zstdDecompressSync` (added in Node 22.15+/24). `tsc --noEmit` and `npm run build` MUST pass with 0 errors without upgrading `@types/node`.

### 0.2 Hard Safety & Secrets Hygiene Rules (MANDATORY)

- **ZERO production database access:** Tests MUST NEVER connect to `nova_memory`, `newhart_memory`, `graybeard_memory`, `victoria_memory`, or `agent_chat`. All live PG tests use isolated throwaway databases prefixed `nova_mind_882_*` (created via Unix socket `/var/run/postgresql`, seeded with `applyRealDdl`, and unconditionally `DROP DATABASE IF EXISTS ... WITH (FORCE)` in `afterAll`/`finally` with a `count(*) = 0` post-drop assertion).
- **ZERO live SQLite store access:** Tests MUST NEVER read or open `~/.openclaw/agents/*/agent/openclaw-agent.sqlite`. All SQLite fixtures live in per-test `mkdtempSync(join(tmpdir(), "nmm-882-"))` directories removed unconditionally in `afterEach`/`finally`. Hermetic suites exercising `register(api)` MUST mock `pg` and override `NMM_SESSION_STORE_PATH_OVERRIDE` / `NMM_INTENTS_STORE_PATH_OVERRIDE` (the `R4-1` pattern).
- **ZERO real extractor spawns:** Every `runSweepPass` / `replayFailedExtractions` test MUST pass a stub `runExtractor`; `extract_memories.py` is never executed.
- **ZERO secret leakage:** No `PGPASSWORD`, DSN credentials, API keys, or raw `openclaw.json` blocks in logs, test output, or warning messages.
- **Staging isolation:** Live staging gates (`TC-STG-882-001..004`) run ONLY against `nova-staging` (`:18820`, `nova_staging_memory`), never production gateways.

---

## 1. Existing-Test Compatibility Audit

Every existing reference to the touched symbols in `memory/plugins/nova-mind-memory/vitest-tests/` was audited line-by-line:

| Existing Test File | Touched Symbols / Lines | Compatibility Requirement | Edits Allowed? |
|---|---|---|---|
| `nova-mind-memory-c8a.vitest.test.ts` | `DEFAULT_MAINTENANCE_CRON`, `buildMaintenanceCronJob`, `reconcileMaintenanceCron` (L49–53, L228–240, L329–348); `registerService.start` (L270, L366) | `DEFAULT_MAINTENANCE_CRON === "0 3 * * *"`; `buildMaintenanceCronJob(cron)` keeps exact signature & fallback; `start()` schedules periodic reconcile and cleans up on `stop()` | **NONE** (0 edits, 0 weakened assertions) |
| `nova-mind-memory-c8b.vitest.test.ts` | `readMissedWindow`, `insertMissingTranscripts`, `runSweepPass` (L57–60, L316–470) | All existing params optional/compatible; `buildFixtureStore` populates `session_nodes.updated_at` & `transcript_events.event_json` via `extractSqliteDdl`; returns identical `MissedMessage[]` and `{ inbound, outbound }` | **NONE** (0 edits, 0 weakened assertions) |
| `nova-mind-memory-c8c-live.vitest.test.ts` | `DEFAULT_MAINTENANCE_CRON` (L46, L421, **L427: `expect(DEFAULT_MAINTENANCE_CRON).toBe("0 3 * * *")`**); `runSweepPass` (L354, L367) | `DEFAULT_MAINTENANCE_CRON` MUST stay `"0 3 * * *"` verbatim; live sweep passes with `in=1 out=1`, `replayed ok=1`, re-sweep `in=0 out=0` | **NONE** (0 edits, 0 weakened assertions) |
| `nova-mind-memory-issue-869-cli-priorities.vitest.test.ts` | `registerService` (L433) | `register()` remains lazy (zero DB connections / zero worker spawns at bare `register()` time) | **NONE** |

**Proposed New Test Suite Files:**
1. `memory/plugins/nova-mind-memory/vitest-tests/nova-mind-memory-issue-882-sweep.vitest.test.ts` — Hermetic unit, `EXPLAIN QUERY PLAN`, `event_zstd`, `node:worker_threads` responsiveness/timeout, timestamp parsing/isolation, cron stagger, and adversarial suite (`TC-882-001`–`006`, `008`–`013`, `015`, `017`–`025`).
2. `memory/plugins/nova-mind-memory/vitest-tests/nova-mind-memory-issue-882-live.vitest.test.ts` — Live throwaway PG (`nova_mind_882_*`) + canonical `real-ddl` SQLite `v47` integration & 5-pass cycle resilience suite (`TC-882-007`, `014`, `016`).

---

## 2. Test Case Specifications (29 Test Cases)

### Section 1 — D1: PK-Indexed Per-Session Backward `.iterate()` & `v47` `event_zstd` Decode (8 TCs)

#### TC-882-001: KILL-CHECK — `EXPLAIN QUERY PLAN` Proves PK-Indexed `transcript_events` Search (Zero `SCAN te`, Zero Temp B-Tree)
- **Technique:** Query-Plan Kill-Check / Structural Verification
- **Requirement:** D1 (eliminate `SCAN te` + `USE TEMP B-TREE FOR ORDER BY`)
- **Preconditions:** Temporary SQLite DB built via `extractSqliteDdl(["session_nodes", "session_windows", "conversations", "transcript_events"])`, seeded with 3 channel sessions and 50 non-channel sessions (100+ rows).
- **Inputs:** Run `EXPLAIN QUERY PLAN` against the exact SQL templates exported/used by `sweep.ts`:
  1. The `session_nodes` discovery query (channel `session_key` filter + `updated_at >= ?` + `GROUP BY current_session_id`);
  2. The per-session `transcript_events` backward query (`SELECT ... FROM transcript_events WHERE session_id = ? ORDER BY seq DESC`).
- **Expected Outcome (Pass Criteria):**
  - For query (2), `EXPLAIN QUERY PLAN` `detail` matches `/SEARCH\s+transcript_events\s+USING\s+(?:INDEX\s+sqlite_autoindex_transcript_events_1|PRIMARY\s+KEY)\s*\(session_id=\?\)/i`.
  - Query (2) `detail` rows contain **ZERO** matches for `/\bSCAN\s+transcript_events\b/i` and **ZERO** matches for `/USE TEMP B-TREE FOR ORDER BY/i`.
  - Query (1) touches ONLY `session_nodes` (e.g. via `idx_agent_session_nodes_current_session_id` or `idx_agent_session_nodes_updated_at` depending on SQLite query-planner stats — specific `session_nodes` index name is non-normative) and **never** references `transcript_events`.
  - **Kill-check guarantee:** Reverting to the pre-#882 single `LEFT JOIN` query immediately fails this test with `SCAN transcript_events` + `USE TEMP B-TREE FOR ORDER BY`.

#### TC-882-002: Backward `.iterate()` Early Termination at `created_at < cutoff` & Window Inclusivity Boundary (BVA)
- **Technique:** Boundary Value Analysis (BVA) + Iteration Termination Proof
- **Requirement:** D1 (per-session backward `.iterate(sessionId)` stopping on `created_at < cutoff`, continuing past non-qualifying recent rows)
- **Preconditions:** Canonical `real-ddl` SQLite fixture with one active channel session `s-hist` (`agent:nova:discord:channel:HIST`, `updated_at = now`) containing:
  - `seq = 0..2499`: 2,500 historical `user` rows with `created_at = now - 30d + seq * 1000` (all strictly `< cutoff` for `windowDays = 7`);
  - `seq = 2500`: `user` row at `created_at = cutoff - 5_000` (strictly outside window — exact stop barrier);
  - `seq = 2501`: `user` row at `created_at = cutoff + 5_000` (inside window, oldest kept);
  - `seq = 2502`: `toolResult` row at `created_at = now - 3600_000` (non-qualifying role, must NOT trigger early stop!);
  - `seq = 2503`: `assistant` row with `stopReason: "toolUse"` at `created_at = now - 1800_000` (non-qualifying stopReason, must NOT trigger early stop!);
  - `seq = 2504`: `user` row with content `"hi"` (`<10` chars) at `created_at = now - 1200_000` (non-qualifying content, must NOT trigger early stop!);
  - `seq = 2505`: `user` row with valid content at `created_at = now - 600_000` (qualifying, newest).
- **Expected Outcome:**
  - `readMissedWindow({ agentId: "nova", storePath, windowDays: 7 })` returns **exact** 2 qualifying events: `seq = 2505` first, then `seq = 2501` (`created_at DESC`).
  - `seq = 2500` and `seq = 0..2499` are excluded.
  - Non-qualifying recent rows (`seq = 2502..2504`) are skipped **without** terminating the session scan early.
  - Wall-clock read time stays well under `500ms` despite 2,500 historical rows.

#### TC-882-003: Cross-Session Global Top-`SWEEP_STORE_BATCH` (`200`) Merge & Ordering (BVA: `199` / `200` / `201` / `350`)
- **Technique:** Boundary Value Analysis (BVA) + Multi-Session Merge Verification
- **Requirement:** D1 (merge globally newest `200` qualifying candidates ordered by `created_at DESC` across all qualifying channel sessions)
- **Preconditions:** Canonical `real-ddl` SQLite fixtures testing 3 boundary sizes:
  - **Case A (`199` total qualifying across 2 sessions):** all `199` returned in `created_at DESC`.
  - **Case B (`200` total qualifying across 2 sessions):** all `200` returned in `created_at DESC`.
  - **Case C (`350` total qualifying across 3 sessions — starvation trap):**
    - Session `s-noisy` (`agent:nova:discord:channel:AAA`, alphabetically first `session_key`): `260` qualifying messages — `150` older rows in `[now - 6d, now - 3d]` plus `110` newer rows interleaved with `s-mid` across `[now - 2d, now - 1d]`;
    - Session `s-mid` (`agent:nova:discord:channel:MMM`): `50` qualifying messages interleaved with `s-noisy`'s newer `110` rows across `[now - 2d, now - 1d]`;
    - Session `s-newest` (`agent:nova:discord:channel:ZZZ`, alphabetically last): `40` qualifying messages spanning `[now - 1h, now - 10s]`.
- **Expected Outcome:**
  - Case A returns `199`; Case B returns `200`; Case C returns **exactly `200`**.
  - In Case C, **all 40** messages from `s-newest`, **all 50** from `s-mid`, and the **110** newest interleaved messages from `s-noisy` are selected (proving a global cross-session merge with interleaved timestamp ordering rather than first-session-takes-200 truncation).
  - Returned array is strictly non-increasing by event timestamp (`ts[i] >= ts[i + 1]` for all `i`).

#### TC-882-004: `session_nodes.updated_at` Pruning, Fan-Out Dedupe & Legacy Schema Degradation (Decision Table)
- **Technique:** Decision Table Testing
- **Requirement:** D1 (`PRAGMA table_info(session_nodes)` check for `updated_at`, `GROUP BY current_session_id`, graceful degradation when `updated_at` omitted)
- **Decision Table:**

| Case | `session_nodes` Schema | Row State | Expected Outcome |
|---|---|---|---|
| **A** | Full `v47` (`updated_at` present) | Channel session `s-stale` has `updated_at = now - 14d` (older than 7d cutoff) | Pruned at `session_nodes` query; its rows are NOT scanned/returned |
| **B** | Full `v47` (`updated_at` present) | Channel session `s-active` has `updated_at = now - 1h` | Included; qualifying recent rows returned |
| **C** | Full `v47` (`updated_at` present) | Two `session_nodes` rows map to the SAME `current_session_id = 's-shared'`: `agent:nova:discord:channel:BBB` (`updated_at = now - 1h`) and `agent:nova:discord:channel:AAA` (`updated_at = now - 2h`) | Fan-out deduplicated by `GROUP BY current_session_id` -> **1** row per event (never 2x), keyed to `MIN(session_key)` (`...:AAA`) |
| **D** | Full `v47` (`updated_at` present) | Shared `current_session_id = 's-mixed'` has one stale key (`updated_at = now - 30d`) and one active key (`updated_at = now - 1h`) | Active row qualifies `s-mixed`; events returned once under active key |
| **E** | Minimal legacy fixture (**no `updated_at` column** on `session_nodes`) | Channel session `s-legacy` with recent qualifying event | `PRAGMA table_info(session_nodes)` detects missing `updated_at`, omits `updated_at >= ?` predicate, and returns the qualifying event with **0** SQLite errors and **0** warnings |

#### TC-882-005: `v47` `event_zstd` Decompression, Mixed Encoding, `NULL/NULL` Pruned Rows & Pre-v47 Schema Degradation
- **Technique:** Equivalence Partitioning + Real-Schema Intent Check
- **Requirement:** D1 (`PRAGMA table_info(transcript_events)` check for `event_zstd`, `zlib.zstdDecompressSync`, mixed `event_json`/`event_zstd` + both-NULL v47 rows)
- **Preconditions:**
  - **Fixture 1 (Canonical `real-ddl` v47 schema with valid `event_utf8_bytes` + CHECK-compliant `navigation_json`):** One active channel session `s-v47` containing 6 rows in `seq = 0..5`:
    - `seq = 0`: `event_json` valid `user` message (UTF-8 ASCII);
    - `seq = 1`: `event_zstd` (`event_json = NULL`) valid `user` message with multi-byte UTF-8 + >64 KB content;
    - `seq = 2`: `event_zstd` (`event_json = NULL`) valid `assistant` message with `stopReason: "stop"`;
    - `seq = 3`: `event_zstd` (`event_json = NULL`) `assistant` message with `stopReason: "toolUse"` (must be filtered out AFTER decompression);
    - `seq = 4`: `event_zstd` (`event_json = NULL`) `assistant` message with `stopReason: "stop"` and `content: "HEARTBEAT_OK"` (must be filtered out AFTER decompression);
    - `seq = 5`: `event_json = NULL, event_zstd = NULL` (v47 3rd CHECK branch — pruned/navigation-only row with `event_utf8_bytes = 128`, valid `navigation_json`).
  - **Fixture 2 (Minimal pre-v47 schema omitting `event_zstd` column):** Contains 1 valid `event_json` user row.
- **Expected Outcome:**
  - Fixture 1 returns **exact 3** messages (`seq = 2`, `seq = 1`, `seq = 0` in `created_at DESC` order): multi-byte UTF-8 and >64 KB content round-trip byte-identically; `seq = 3`, `4`, `5` are cleanly excluded with **0** warnings/errors.
  - Fixture 2 returns the 1 `event_json` message with **0** errors (`no such column: event_zstd` never occurs).

#### TC-882-006: Full Channel `session_key` Filter & Strict Inbound/Outbound Content Filter Parity Across Both Encodings
- **Technique:** Equivalence Partitioning (Regression Parity Matrix)
- **Requirement:** D1 (preserve exact `session_key` inverted+positive filter and strict content filter semantics after refactor)
- **Inputs:** Canonical `real-ddl` v47 SQLite fixture covering:
  - **All 8 kept `session_key` shapes:** `discord:channel:...`, `discord:dm:...`, `discord:direct:...`, `discord:group:...`, `signal:group:...`, `telegram:channel:...`, `slack:channel:...`, `discord:channel:...:thread:...`;
  - **All 10 excluded `session_key` shapes + unmapped:** `heartbeat`, `main`, `cron:...`, `subagent:...`, `agent_chat:...`, `daily-...`, `acp:...`, `boot`, `nova-daily-report`, `hermes-digest`, plus an orphaned `session_id` with no `session_nodes` row;
  - **All strict content exclusions (tested in BOTH `event_json` and `event_zstd`):**
    - Inbound (`user`): `"Continue the ..."`, `"[Subagent ..."`, `"[Inter-sessi..."`, `"[{\"..."`, `9`-char string (BVA `<10` excluded) vs `10`-char string (BVA `==10` kept!), whitespace-only `"          "`, non-string array content `[{type:"text",text:"hello world"}]`;
    - Outbound (`assistant`): `stopReason: "toolUse" | "error" | "aborted" | null | undefined`, `"NO_REPLY"`, `"HEARTBEAT_OK"`, vs `stopReason: "stop"` with real text (kept).
- **Expected Outcome:** Exact parity with pre-#882 semantics: only the 8 kept channel shapes and strictly qualifying user/assistant rows survive across both `event_json` and `event_zstd`.

#### TC-882-007: Live Real-DDL `v47` SQLite + Scratch PG (`nova_mind_882_*`) End-to-End `runSweepPass` Integration
- **Technique:** End-to-End Integration (Real SQLite v47 + Real PG 16)
- **Requirement:** D1 + D2 + D3 combined against real schemas
- **Preconditions:** Throwaway PG DB `nova_mind_882_<rand>` seeded via `applyRealDdl` (`objects: ["channel_sessions", "channel_transcripts", "entities", "extraction_failures"]`, `migrations: ["091_nova_intents.sql", "092_maintenance_state.sql", "094_sweep_extraction_queue.sql"]`). Canonical `real-ddl` SQLite store with:
  - 1 C1-already-captured `user` event (`event_json`, numeric `message.timestamp`);
  - 1 missed `user` event (`event_zstd`, numeric `message.timestamp`);
  - 1 missed `assistant` event (`event_zstd`, `stopReason: "stop"`, numeric `message.timestamp`).
- **Expected Outcome:**
  - First `runSweepPass` (with stub `runExtractor: async () => 0`) returns `swept in=1 out=1 replayed ok=1 fail=0 unrep=0`.
  - Direct SQL against `nova_mind_882_*` confirms: `channel_transcripts` holds the C1 row + 2 new `gw:` rows with accurate `timestamptz` values; `nova_sweep_extraction_queue` holds 1 `resolved` row (never enqueued the C1 duplicate or the assistant row).
  - Second `runSweepPass` returns `swept in=0 out=0 replayed ok=0 fail=0 unrep=0`.
  - `nova_mind_882_*` dropped in `afterAll` with verified `count(*) = 0`.

#### TC-882-008: TypeScript Typecheck & Compiled `dist/*.js` Inline-Worker Parity Gate (`@types/node ^20.0.0`)
- **Technique:** Build & Runtime Artifact Verification
- **Requirement:** D1 + D2 (`tsc --noEmit` + `tsc` under `@types/node ^20.0.0`, compiled `dist/*.js` executing inline worker cleanly without external worker script files)
- **Inputs:**
  1. Run `npm run typecheck` (`tsc --noEmit`) and `npm run build` (`tsc`) in `memory/plugins/nova-mind-memory`.
  2. Dynamically import `../dist/index.js` (compiled ESM artifact) and invoke `readMissedWindow` against a temp canonical `v47` SQLite store containing both `event_json` and `event_zstd` rows (with numeric `message.timestamp`).
- **Expected Outcome:**
  - `tsc --noEmit` and `npm run build` exit `0` with **0** TypeScript errors (`node-sqlite.types.d.ts` declares `.iterate()`, `zstdDecompressSync` properly typed without bumping `@types/node`).
  - Compiled `dist/index.js` executes the inline `node:worker_threads` worker identically to `src/*.ts` and returns the exact expected `MissedMessage[]` (no `ERR_MODULE_NOT_FOUND` or relative `.ts` path failure).

---

### Section 2 — D2: Off-Main-Thread SQLite Execution (`node:worker_threads`) (4 TCs)

#### TC-882-009: KILL-CHECK — Deterministic Main-Thread Non-Blocking Proof (Exclusive SQLite Lock + Main-Thread `setTimeout` Release)
- **Technique:** Concurrency / Kill-Check (Zero-Flake Architectural Proof)
- **Requirement:** D2 (SQLite `DatabaseSync` MUST run off the main event-loop thread inside a `Worker`)
- **Preconditions:** Canonical `real-ddl` SQLite fixture (DELETE journal mode) seeded with 2 qualifying recent messages.
- **Inputs:**
  1. Open a second `DatabaseSync(storePath)` connection on the main thread, assert `expect(lockDb.prepare("PRAGMA journal_mode").get()).toMatchObject({ journal_mode: "delete" })` (so a future WAL pragma cannot silently hollow out the lock kill-check), then execute `BEGIN EXCLUSIVE` and perform a benign write so the file holds an active `EXCLUSIVE` lock.
  2. Start a `10ms` `setInterval` heartbeat counter (`ticks++`) on the main thread.
  3. Schedule `setTimeout(() => { lockDb.exec("COMMIT"); lockDb.close(); }, 120)` on the main thread (120ms < SQLite busy timeout `250ms`).
  4. Immediately `await readMissedWindow({ agentId: "nova", storePath })`.
- **Expected Outcome:**
  - The main-thread `120ms` `COMMIT` timer fires **while** the worker is waiting on SQLite's busy timeout.
  - Main-thread `10ms` interval records `ticks >= 5` during the `readMissedWindow` call (proving the event loop was never stalled).
  - Once `COMMIT` runs at `120ms`, the worker acquires the read lock and `readMissedWindow` resolves with the **2 seeded messages** (NOT `[]`).
  - **Kill-check guarantee:** If SQLite is ever moved back onto the main thread, `DatabaseSync` blocks the event loop for the full 250ms busy timeout, starving the 120ms `COMMIT` timer, yielding `ticks === 0` AND returning `[]` (`SQLITE_BUSY`) — guaranteed deterministic failure!

#### TC-882-010: Main-Thread Event-Loop Responsiveness Under Heavy Multi-Session / Large-Zstd Scan
- **Technique:** Performance / Event-Loop Lag Verification
- **Requirement:** D2 (main-thread `/readyz` & Discord WS heartbeats stay responsive during large SQLite page-ins)
- **Preconditions:** Temp `real-ddl` SQLite fixture with 10 active channel sessions, 5,000 historical rows (`ageDays = 30`), and 40 recent `event_zstd` rows (~64 KB uncompressed JSON each).
- **Inputs:** Enable `perf_hooks.monitorEventLoopDelay({ resolution: 10 })` (plus a 10ms timer max-gap tracker), `await readMissedWindow({ agentId: "nova", storePath })`, then stop and read `histogram.max / 1e6` (ms).
- **Expected Outcome:**
  - `readMissedWindow` returns all 40 qualifying recent messages accurately.
  - Main-thread event-loop timer continues firing throughout the call with bounded max lag (`< 100ms` under test host load; zero synchronous multi-second freeze).

#### TC-882-011: Bounded Worker Timeout & Clean `worker.terminate()` Fallback
- **Technique:** Fault Injection / Resource Lifecycle Verification
- **Requirement:** D2 (bounded worker timeout, clean `worker.terminate()`, warn-and-return-`[]` fallback, zero leaked worker threads)
- **Preconditions:** Temp `real-ddl` SQLite fixture verified in DELETE journal mode (`expect(lockDb.prepare("PRAGMA journal_mode").get()).toMatchObject({ journal_mode: "delete" })`), then held under a persistent `BEGIN EXCLUSIVE` write lock on a separate connection for `600ms`.
- **Inputs:** Call `await readMissedWindow({ agentId: "nova", storePath, workerTimeoutMs: 60, logger })` (where SQLite busy timeout `250ms` > `workerTimeoutMs: 60ms`, so the worker is genuinely blocked in native SQLite wait when the timeout fires!). Release `lockDb` in `finally`.
- **Expected Outcome:**
  - `readMissedWindow` resolves cleanly to `[]` (never rejects/throws).
  - Total elapsed wall-clock time is bounded (`< 1000ms`, well before the 600ms lock release or any test timeout).
  - `logger.warn` is called at least once with a message identifying `agent=nova` and the timeout reason.
  - Worker is cleanly terminated (`worker.terminate()`), leaving zero dangling active handles or unhandled error events after resolution.

#### TC-882-012: Missing, Unreadable, Busy & Corrupt SQLite Store Fallbacks (Zero File Creation)
- **Technique:** Error Guessing / Negative Path Matrix
- **Requirement:** D2 (C7 harmlessness preserved across worker boundary: `readOnly: true`, warn-and-skip, never create missing files)
- **Inputs:** Test 5 negative store states against `readMissedWindow({ agentId: "nova", storePath, logger })`:
  1. **Non-existent file:** `join(dir, "does-not-exist.sqlite")` -> fast-path `[]`, `existsSync(storePath) === false`, **0** warnings (normal skip for uninitialized store);
  2. **Unreadable file (`chmod 0o000`, restored to `0o600` in `finally`):** returns `[]`, `logger.warn` called >= 1;
  3. **Non-SQLite plain text file (`"not a database"`):** returns `[]`, `logger.warn` called >= 1;
  4. **Truncated/corrupt SQLite header (first 64 bytes of a valid SQLite DB with zeroed page 2):** returns `[]`, `logger.warn` called >= 1;
  5. **Persistent `SQLITE_BUSY` exceeding 250ms busy timeout** (with normal `workerTimeoutMs`): returns `[]`, `logger.warn` called >= 1.
- **Expected Outcome:** Every case resolves to `[]`, never throws, never creates a missing file, and never leaks an unclosed DB or worker thread.

---

### Section 3 — D3: Numeric Epoch-ms & Malformed Timestamp Handling (4 TCs)

#### TC-882-013: Numeric, Digit-String Epoch-ms & ISO-8601 Timestamp Equivalence Partitioning (`insertMissingTranscripts`)
- **Technique:** Equivalence Partitioning (Parameterized Matrix)
- **Requirement:** D3 (`const s = String(ts).trim();` before `/^-?\d+(\.\d+)?$/` -> `Number(s)`, else `Date.parse(s)` — trimming first is mandatory because `Date.parse(" 1797188798045 ") === NaN` if untrimmed)
- **Inputs:** Drive `insertMissingTranscripts` (hermetic `sweepPool` capturing the exact `$3` timestamp SQL argument) with one `MissedMessage` per partition (each with distinct non-empty `eventId` and unique content):

| Partition | Input `message.timestamp` | Expected ISO-8601 `$3` Bound to PG |
|---|---|---|
| Positive integer epoch-ms string (live `v47` shape) | `"1797188798045"` | `"2026-12-13T19:06:38.045Z"` |
| Whitespace-padded digit string | `" 1797188798045 "` | `"2026-12-13T19:06:38.045Z"` |
| Fractional epoch-ms string | `"1797188798045.4"` | `"2026-12-13T19:06:38.045Z"` |
| Epoch zero string | `"0"` | `"1970-01-01T00:00:00.000Z"` |
| Negative epoch-ms string (pre-1970) | `"-86400000"` | `"1969-12-31T00:00:00.000Z"` |
| Runtime JS `number` (untyped caller) | `1797188798045 as unknown as string` | `"2026-12-13T19:06:38.045Z"` |
| Standard ISO-8601 UTC string | `"2026-12-21T12:34:56.789Z"` | `"2026-12-21T12:34:56.789Z"` |
| ISO-8601 with non-UTC offset | `"2026-12-21T06:34:56.789-06:00"` | `"2026-12-21T12:34:56.789Z"` |

- **Expected Outcome:** All 8 rows insert cleanly (`inbound: 8, outbound: 0`), **0** warnings, **0** `RangeError`s, and every `$3` parameter matches the expected UTC ISO-8601 string in both the dedupe `SELECT` and the `INSERT INTO channel_transcripts`.

#### TC-882-014: Live Production-Shaped Seam — Numeric `message.timestamp` from SQLite -> `readMissedWindow` -> `insertMissingTranscripts` & `DEDUPE_TIMESTAMP_WINDOW_MS` BVA
- **Technique:** Config/Data->Runtime Seam (`Workflow 4 Step 3`) + Boundary Value Analysis (`24_820 ms` vs `24_821 ms`)
- **Requirement:** D3 (end-to-end live-format numeric `message.timestamp` produced by SQLite store, not hand-constructed ISO strings)
- **Preconditions:** Live throwaway PG DB `nova_mind_882_*` (`applyRealDdl`) + canonical `real-ddl` SQLite store where `transcript_events.event_json` stores `message.timestamp` as a **raw JSON number** (e.g. `1797188798045` / `now - 3600_000`, NOT a string!):
  - Seed 1 C1 row in PG `channel_transcripts` at exact timestamp `T0 = now - 3600_000`, content `"dedupe boundary canary message"`;
  - Seed SQLite event A with numeric `message.timestamp = T0 + 24_820` (exact boundary `== DEDUPE_TIMESTAMP_WINDOW_MS`, same content) -> MUST dedupe (0 inserts);
  - Seed SQLite event B with numeric `message.timestamp = T0 + 24_821` (boundary `+ 1ms`, same content) -> MUST NOT dedupe (inserted as new miss);
  - Seed SQLite event C with `message.timestamp` omitted and `event.timestamp` as numeric epoch-ms -> falls back cleanly to `event.timestamp` and inserts.
- **Expected Outcome:**
  - `readMissedWindow` -> `insertMissingTranscripts` completes with **0** `RangeError`s;
  - Event A deduped; Events B and C inserted with exact millisecond-accurate `timestamptz` in PostgreSQL (`ABS(EXTRACT(EPOCH FROM timestamp) * 1000 - expectedMs) < 1`).

#### TC-882-015: Malformed & Out-of-Range ECMAScript Timestamps — Per-Row Warning + Skip Isolation (BVA)
- **Technique:** Boundary Value Analysis (BVA) + Fault Isolation
- **Requirement:** D3 (`!Number.isFinite(messageTs)` and out-of-range `toISOString()` `RangeError` guarded per row so remaining messages survive)
- **Inputs:** Single `messages` array passed to `insertMissingTranscripts({ registry, agentId: "nova", messages, logger })` containing:
  1. `valid-first` (`timestamp: "1797188798045"`, `role: "user"`);
  2. `bad-nan` (`timestamp: "NaN"`);
  3. `bad-inf` (`timestamp: "Infinity"`);
  4. `bad-neginf` (`timestamp: "-Infinity"`);
  5. `bad-text` (`timestamp: "not-a-date"`);
  6. `bad-empty` (`timestamp: ""`);
  7. `bad-spaces` (`timestamp: "   "`);
  8. `bad-huge` (`timestamp: "99999999999999999999"` — `Number.isFinite === true`, yet `new Date(1e20).getTime()` is `NaN`!);
  9. `bad-max-plus-1` (`timestamp: "8640000000000001"` — ECMAScript Date `max + 1 ms`);
  10. `bad-min-minus-1` (`timestamp: "-8640000000000001"` — ECMAScript Date `min - 1 ms`);
  11. `bad-iso` (`timestamp: "2026-13-45T99:99:99Z"`);
  12. `bad-undef` (`timestamp: undefined as unknown as string`);
  13. `valid-last` (`timestamp: "2026-12-21T10:00:00.000Z"`, `role: "assistant"`).
- **Expected Outcome:**
  - Resolves without throwing `RangeError`; returns `{ inbound: 1, outbound: 1 }` (both `valid-first` AND `valid-last` inserted!).
  - `logger.warn` called **11 times** (once per bad row, referencing `eventId` or skip reason).
  - **0** PG queries executed for any of the 11 bad rows (no `Invalid time value` or PG `22007` syntax error).

#### TC-882-016: KILL-CHECK — Full 5-Pass `runMaintenanceCycle` Survival Through Numeric + Malformed Timestamps
- **Technique:** State-Transition / Multi-Pass End-to-End Kill-Check (Live Scratch PG)
- **Requirement:** D3 (one bad or numeric timestamp in Pass 1 MUST NEVER abort Passes 2–5: `dedupe`, `reflect`, `promote`, `intents`)
- **Preconditions:** Live throwaway PG DB `nova_mind_882_*` (`applyRealDdl`) + canonical `real-ddl` SQLite store containing 1 valid numeric-timestamp `user` event, 1 event with `message.timestamp: "not-a-date"`, and 1 valid numeric-timestamp `assistant` (`stopReason: "stop"`) event.
- **Inputs:** Run `runMaintenanceCycle` wiring Pass 1 to real `runSweepPass` (with stub `runExtractor: async () => 0`) and recording execution order across Passes 2–5 (`dedupe`, `reflect`, `promote`, `intents`), then `persistMaintenanceState`.
- **Expected Outcome:**
  - `result.ran === true`;
  - `result.passes.map((p) => p.pass)` equals `["sweep", "dedupe", "reflect", "promote", "intents"]` (all 5 passes ran in order);
  - `result.passes[0].detail` matches `/swept in=1 out=1.*replayed ok=1/`;
  - `nova_maintenance_state` row persists all 5 passes durably;
  - **Kill-check guarantee:** Pre-#882 code throws `RangeError: Invalid time value` in Pass 1, aborting Passes 2–5 completely.

---

### Section 4 — D4: Deterministic Per-Agent Default Maintenance Cron Stagger (5 TCs)

#### TC-882-017: `resolveDefaultMaintenanceCron` Determinism, `[15, 55]` Bounds, Blank Fallback & Backward Compatibility (BVA)
- **Technique:** Boundary Value Analysis (BVA) + Contract Compatibility
- **Requirement:** D4 (preserve `DEFAULT_MAINTENANCE_CRON` & `buildMaintenanceCronJob`; add `resolveDefaultMaintenanceCron(agentId?)`)
- **Inputs:**
  - Check `DEFAULT_MAINTENANCE_CRON` constant;
  - Check `buildMaintenanceCronJob("")` and `buildMaintenanceCronJob("17 4 * * *")`;
  - Call `resolveDefaultMaintenanceCron` with: `undefined`, `""`, `"   "`, `"nova"` (twice), `" nova "` (padded).
- **Expected Outcome:**
  - `DEFAULT_MAINTENANCE_CRON === "0 3 * * *"` verbatim;
  - `buildMaintenanceCronJob("").schedule.expr === "0 3 * * *"` and `buildMaintenanceCronJob("17 4 * * *").schedule.expr === "17 4 * * *"`;
  - `resolveDefaultMaintenanceCron(undefined)`, `resolveDefaultMaintenanceCron("")`, and `resolveDefaultMaintenanceCron("   ")` all return `"0 3 * * *"`;
  - `resolveDefaultMaintenanceCron("nova")` matches `/^(1[5-9]|[2-4][0-9]|5[0-5]) 3 \* \* \*$/` (minute `m` strictly `15 <= m <= 55`, never `0..14` and never `56..59`);
  - Calling `resolveDefaultMaintenanceCron("nova")` 100 times returns the exact same string every time;
  - `resolveDefaultMaintenanceCron(" nova ") === resolveDefaultMaintenanceCron("nova")`.

#### TC-882-018: 4 Production Peers Distinct Minutes & Multi-Agent Spread Verification
- **Technique:** Non-Identity / Anti-Collision Verification
- **Requirement:** D4 (all 4 production peers staggered clear of `02:00–02:45 UTC` backups and `03:00:00 UTC` stampede, with distinct minutes)
- **Inputs:**
  1. Production peer set: `["nova", "newhart", "victoria", "graybeard"]`;
  2. Extended synthetic set: `["nova-staging", ...Array.from({ length: 24 }, (_, i) => "peer-" + (i + 1))]`.
- **Expected Outcome:**
  - Every production peer resolves to `"<min> 3 * * *"` with `15 <= min <= 55`.
  - `new Set(["nova", "newhart", "victoria", "graybeard"].map(resolveDefaultMaintenanceCron)).size === 4` (**4 distinct minutes — zero collisions across the 4 live gateways!**).
  - All 25 extended IDs match `/^(1[5-9]|[2-4][0-9]|5[0-5]) 3 \* \* \*$/` and produce `>= 10` distinct minutes (proving a genuine hash spread rather than a degenerate constant or low-entropy formula).

#### TC-882-019: `reconcileMaintenanceCron` 3-Boot Idempotency & Legacy `"0 3 * * *"` -> Staggered Upgrade Migration
- **Technique:** State-Transition Testing
- **Requirement:** D4 (staggered schedule remains idempotent across restarts AND cleanly migrates existing `0 3 * * *` jobs on first boot after deploy)
- **Inputs:**
  - **Scenario A (Fresh store):** Seed `fakeCron` with only foreign job `memory-core:memory-dreaming-promotion`. Run `reconcileMaintenanceCron` 3 consecutive times with `desired = buildMaintenanceCronJob(resolveDefaultMaintenanceCron("nova"))`.
  - **Scenario B (Upgrade from pre-#882 production cron):** Seed `fakeCron` with an existing `MAINTENANCE_DECLARATION_KEY` job having `schedule: { kind: "cron", expr: "0 3 * * *" }` plus the foreign `memory-core` job. Run `reconcileMaintenanceCron` twice with `desired = buildMaintenanceCronJob(resolveDefaultMaintenanceCron("nova"))`.
- **Expected Outcome:**
  - Scenario A: statuses are `"added"`, `"noop"`, `"noop"`; exactly 1 `nova-mind-memory` job with the staggered expression; foreign job untouched.
  - Scenario B: boot 1 returns `{ status: "updated", removed: 0 }` and patches `schedule.expr` from `"0 3 * * *"` to `resolveDefaultMaintenanceCron("nova")`; boot 2 returns `{ status: "noop", removed: 0 }`; foreign job untouched.

#### TC-882-020: Config -> Runtime Seam (`index.ts::registerService.start`): Default Stagger vs Explicit `dreaming.frequency` Override (Decision Table)
- **Technique:** Decision Table + Config->Runtime Integration Seam (`Workflow 4 Step 3`)
- **Requirement:** D4 (`index.ts` uses `resolveDefaultMaintenanceCron(hostPeer)` when `dreaming.frequency` is unset/blank, and preserves explicit overrides verbatim)
- **Preconditions:** Hermetic `pg` mock + scratch `NMM_INTENTS_STORE_PATH_OVERRIDE`; drive real `register(api)` capturing the registered `nova-mind-memory-maintenance` service, invoke `await service.start({ getCron: () => cron, scheduler })`, and call `await service.stop()` in `finally`.
- **Decision Table:**

| Case | `pluginConfig` | Expected Registered `schedule.expr` |
|---|---|---|
| **A** | `{ agentDatabases: { newhart: { database: "newhart_memory" } } }` (`dreaming.frequency` omitted) | `resolveDefaultMaintenanceCron("newhart")` (`<min> 3 * * *`, `15 <= min <= 55`) |
| **B** | `{ databaseDefaults: { user: "victoria" } }` (`dreaming.frequency` omitted) | `resolveDefaultMaintenanceCron("victoria")` (`<min> 3 * * *`, `15 <= min <= 55`) |
| **C** | `{ agentDatabases: { newhart: { database: "newhart_memory" } }, dreaming: { enabled: false, frequency: "22 4 * * *" } }` (non-identity explicit override) | `"22 4 * * *"` verbatim (NOT staggered) |
| **D** | `{ agentDatabases: { newhart: { database: "newhart_memory" } }, dreaming: { enabled: false, frequency: "0 3 * * *" } }` (explicit operator pin to `03:00`) | `"0 3 * * *"` verbatim (operator override respected!) |
| **E** | `{ agentDatabases: { graybeard: { database: "graybeard_memory" } }, dreaming: { enabled: false, frequency: "   " } }` (blank frequency) | `resolveDefaultMaintenanceCron("graybeard")` |

#### TC-882-021: Independent Multi-Peer Service Boot Produces Distinct Staggered Schedules
- **Technique:** End-to-End Service Isolation Verification
- **Requirement:** D4 (peer gateways booting independently land on distinct minutes without shared state)
- **Inputs:** Boot 3 independent `register(api)` + `service.start()` instances with single-entry `agentDatabases` configs for `newhart`, `victoria`, and `graybeard` (each with its own `fakeCron`).
- **Expected Outcome:** Each peer's `fakeCron` contains exactly 1 `MAINTENANCE_DECLARATION_KEY` job, all 3 schedules fall in `03:15–03:55 UTC`, and all 3 `schedule.expr` values are pairwise distinct.

---

### Section 5 — Adversarial, Malformed & Security Inputs (`Workflow 4 Step 3` Mandatory Gate) (4 TCs)

#### TC-882-022: Adversarial `event_zstd` Payloads — Corrupt Blobs, Truncated Frames, Garbage UTF-8 & Decompression Bomb (>4 MiB Cap Guard)
- **Technique:** Security / Adversarial Fuzzing (DoS & Memory-Safety Gate)
- **Requirement:** Adversarial Gate (corrupt `event_zstd`, >4 MiB decompression bomb cap)
- **Preconditions:** Temp `real-ddl` SQLite fixture (valid `navigation_json` + `event_utf8_bytes`) with 1 active channel session containing 6 sequential rows (`seq = 0..5`, all within 7d window):
  - `seq = 0`: valid `event_json` `user` row (`"valid row before adversarial blobs"`);
  - `seq = 1`: corrupt `event_zstd` BLOB (`Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x00, 0x01])`, invalid zstd magic);
  - `seq = 2`: truncated zstd frame (first 12 bytes of a valid `zstdCompressSync` buffer);
  - `seq = 3`: **Zstd decompression bomb** — `zlib.zstdCompressSync(Buffer.alloc(6 * 1024 * 1024, 0x41))` (~211 bytes compressed, `event_utf8_bytes = 256` forged metadata so it passes SQLite's `CHECK` constraint, expanding to **6 MiB** > **4 MiB** `maxOutputLength: 4_194_304` guard!);
  - `seq = 4`: valid zstd blob whose decompressed bytes are malformed JSON (`"{not valid json"`);
  - `seq = 5`: valid `event_zstd` `user` row (`"valid row after adversarial blobs"`).
- **Expected Outcome:**
  - `readMissedWindow` completes rapidly without crashing, without OOM, and without hanging the worker.
  - Rows `seq = 1..4` are skipped safely (bomb rejected via `ERR_BUFFER_TOO_LARGE` cap).
  - Returns **both** valid rows: `seq = 5` and `seq = 0`.

#### TC-882-023: Malformed `event_json`, Prototype-Pollution Payloads & Non-String Content Shapes
- **Technique:** Adversarial Input / Security Testing
- **Requirement:** Adversarial Gate (malformed `event_json`, prototype safety)
- **Inputs:** Temp SQLite fixture with 1 active channel session containing 7 recent rows:
  1. Valid `user` row (`"clean baseline message"`);
  2. Malformed JSON string (`"{truncated"`);
  3. Prototype-pollution JSON: `{"__proto__":{"polluted882":true},"constructor":{"prototype":{"polluted882":true}},"id":"ev-proto","message":{"role":"user","content":"payload testing prototype safety"}}`;
  4. `{"type":"message","id":"ev-null-msg","message":null}`;
  5. `{"type":"message","id":"ev-arr","message":{"role":"user","content":[{"type":"text","text":"structured block"}]}}`;
  6. `{"type":"message","id":"ev-num","message":{"role":"user","content":12345}}`;
  7. `{"type":"message","message":{"role":"user","content":"missing event id should be skipped at insert"}}` (missing `id`).
- **Expected Outcome:**
  - `readMissedWindow` never throws; skips malformed/null/non-string rows cleanly; returns valid string-content rows.
  - `({} as Record<string, unknown>).polluted882 === undefined` (global `Object.prototype` unpolluted).
  - Passing the returned messages into `insertMissingTranscripts` skips row 7 (empty `eventId`) cleanly and inserts row 1 without error.

#### TC-882-024: SQL Injection & Injection Strings in `session_key`, `agentId`, and `eventId`
- **Technique:** Security / Injection Testing
- **Requirement:** Adversarial Gate (SQL injection in `session_key`/`agentId`, cron-syntax safety)
- **Inputs:**
  1. `session_key = "agent:nova:discord:channel:123'; DROP TABLE transcript_events; --"` in a temp SQLite store + matching `channel_sessions` row in hermetic/scratch PG;
  2. `eventId = "ev-1'; DROP TABLE channel_transcripts; --"` passed to `insertMissingTranscripts`;
  3. Adversarial `agentId` values passed to `resolveDefaultMaintenanceCron`:
     - `"nova'; DROP TABLE agents; --"`
     - `"* * * * * rm -rf /"`
     - `"__proto__"`, `"constructor"`, `"toString"`
     - `"agent\x00null\nnewline"`
     - `"a".repeat(10_000)`
     - `123 as unknown as string`, `null as unknown as string`, `{} as unknown as string`.
- **Expected Outcome:**
  - Parameterized SQLite and Postgres queries execute with **0** SQL syntax errors (`42601`) and **0** dropped tables (`transcript_events` and `channel_transcripts` intact).
  - `resolveDefaultMaintenanceCron` NEVER throws and NEVER echoes raw `agentId` text into the cron string: non-strings/blank return `"0 3 * * *"`; all non-empty strings strictly match `/^(1[5-9]|[2-4][0-9]|5[0-5]) 3 \* \* \*$/`.

#### TC-882-025: Zero Secret Leakage & Strict Test Hermeticity Verification
- **Technique:** Security / Secrets Hygiene Audit
- **Requirement:** Adversarial Gate (zero secret leakage in warnings/logs; zero live store/DB access)
- **Inputs:** Temporarily set synthetic sentinel env vars `PGPASSWORD = "sentinel-pg-secret-882"` and `OPENAI_API_KEY = "sk-sentinel-882"` (restored in `finally`), then trigger warning/error paths across:
  - `readMissedWindow` (corrupt DB, worker timeout, unreadable file);
  - `insertMissingTranscripts` (malformed timestamp warning).
- **Expected Outcome:**
  - Concatenated `logger.warn` / `logger.info` output contains **0** occurrences of `"sentinel-pg-secret-882"` or `"sk-sentinel-882"`.
  - No test in `nova-mind-memory-issue-882*.vitest.test.ts` opens `~/.openclaw/agents/*/agent/openclaw-agent.sqlite` or connects to `nova_memory` / peer production DBs.

---

### Section 6 — Mandatory Live `nova-staging` (`:18820`) Acceptance Gates (4 TCs)

All staging gates execute **exclusively** on `ssh nova-staging@localhost` (OpenClaw `2026.12.13`, gateway `:18820`, DB `nova_staging_memory`). Production gateways remain untouched until staging gates pass 100%.

#### TC-STG-882-001: Staging Build, Deploy & Gateway `:18820` Healthy Boot
- **Technique:** Staging Deployment & Smoke Gate
- **Steps:**
  1. Deploy branch `feature/issue-882-sweep-perf-timestamp-stagger` to `nova-staging` and run `npm run typecheck && npm run build` in `memory/plugins/nova-mind-memory`.
  2. Run `openclaw config validate` (exit `0`).
  3. Record `START_TS="$(date -u '+%Y-%m-%d %H:%M:%S UTC')"` and restart `openclaw-gateway.service` on `nova-staging`.
  4. Probe `http://127.0.0.1:18820/readyz` (or gateway health endpoint) until healthy.
- **Pass Criteria:**
  - Build exits `0` with 0 TypeScript errors; `dist/index.js`, `dist/sweep.js`, `dist/maintenance.js` freshly updated;
  - Gateway reaches ready state cleanly;
  - `journalctl --user -u openclaw-gateway.service --since "$START_TS"` shows **0** plugin registration errors, **0** unhandled rejections, and **0** `worker_threads` / `node:sqlite` load failures.

#### TC-STG-882-002: Staging Maintenance Cron Stagger & Multi-Boot Idempotency
- **Technique:** Staging Scheduler Reconciliation Gate
- **Preconditions:** `nova-staging` `openclaw.json` does **not** pin `plugins.entries.nova-mind-memory.config.dreaming.frequency` (using default schedule).
- **Steps:**
  1. Inspect managed cron jobs via `openclaw cron list --json` after the first restart.
  2. Restart `openclaw-gateway.service` a second time and re-run `openclaw cron list --json`.
- **Pass Criteria:**
  - Exactly **1** job with `declarationKey === "nova-mind-memory:memory-maintenance"` exists after restart 1 and after restart 2 (zero duplicates).
  - Its `schedule.expr` matches `resolveDefaultMaintenanceCron("nova-staging")` (`"<min> 3 * * *"` with `15 <= min <= 55`, strictly `!== "0 3 * * *"`).
  - No `memory-core:memory-dreaming-promotion` or unrelated cron jobs are modified.

#### TC-STG-882-003: Staging Live Sweep & Full 5-Pass Maintenance Cycle (Zero `RangeError`, Non-Blocking `:18820`)
- **Technique:** Live End-to-End Staging Acceptance Gate
- **Steps:**
  1. Record `RUN_TS="$(date -u '+%Y-%m-%d %H:%M:%S UTC')"` and capture `nova-staging`'s `nova_maintenance_state` baseline.
  2. Start a background probe loop curling `http://127.0.0.1:18820/readyz` every `250ms` with `--max-time 1` and recording per-probe HTTP status + latency in ms.
  3. Trigger the `nova-mind-memory` maintenance cron job on `nova-staging` (e.g. `openclaw cron run <jobId>`), wait for completion, then stop the probe loop.
  4. Inspect `journalctl --user -u openclaw-gateway.service --since "$RUN_TS"` and query `nova_staging_memory.nova_maintenance_state`.
- **Pass Criteria:**
  - **100%** of concurrent `:18820/readyz` probes return HTTP `200` with max latency `< 500ms` (zero main-thread freeze during SQLite scan!).
  - Journal logs `nova-mind-memory: maintenance cycle agent=nova-staging ran=true passes=sweep>dedupe>reflect>promote>intents`.
  - `grep -c 'RangeError: Invalid time value'` in journal since `$RUN_TS` === **`0`**.
  - `nova_staging_memory.nova_maintenance_state` updates `last_cycle_at` and records all 5 passes cleanly.

#### TC-STG-882-004: Intent-Level `EXPLAIN QUERY PLAN` Verification Against Live `nova-staging` `v47` `openclaw-agent.sqlite`
- **Technique:** Live Source-System Intent Check (`Workflow 4 Step 3`)
- **Steps:** On `nova-staging`, execute read-only `sqlite3 -readonly ~/.openclaw/agents/*/agent/openclaw-agent.sqlite` `EXPLAIN QUERY PLAN` for the exact `session_nodes` and `transcript_events` SQL statements shipped in `src/sweep.ts`.
- **Pass Criteria:**
  - `transcript_events` query plan outputs `SEARCH transcript_events USING INDEX sqlite_autoindex_transcript_events_1 (session_id=?)`;
  - **0** occurrences of `SCAN transcript_events` and **0** occurrences of `USE TEMP B-TREE FOR ORDER BY`;
  - `session_nodes` query plan touches ONLY `session_nodes` (specific `session_nodes` index name — e.g. `idx_agent_session_nodes_current_session_id` or `idx_agent_session_nodes_updated_at` — is non-normative) and never references `transcript_events`.

---

## 3. Definition of Done & Quality Gate Checklist

| Gate | Criterion | Target |
|---|---|---|
| **G1 — Typecheck & Build** | `npm run typecheck` (`tsc --noEmit`) & `npm run build` (`tsc`) under `@types/node ^20.0.0` | 0 errors |
| **G2 — Existing Suites (Zero Regressions)** | All existing `memory/plugins/nova-mind-memory/vitest-tests/` suites (`c8a`, `c8b`, `c8c-live`, `issue-869*`, `issue-876*`, etc.) pass **unmodified** | 100% pass, 0 weakened assertions |
| **G3 — New Issue #882 Suites** | `nova-mind-memory-issue-882-sweep.vitest.test.ts` & `nova-mind-memory-issue-882-live.vitest.test.ts` (`TC-882-001`..`025`) | 25/25 pass, 0 leftover `nova_mind_882_*` DBs |
| **G4 — Kill-Checks Verified** | `TC-882-001` (`EXPLAIN QUERY PLAN`), `TC-882-009` (exclusive-lock non-blocking proof), `TC-882-016` (5-pass survival), `TC-882-022` (6 MiB zstd bomb capped at 4 MiB) | 4/4 pass |
| **G5 — Live `nova-staging` Gates** | `TC-STG-882-001`..`004` on `nova-staging` (`:18820`) | 4/4 pass |
| **G6 — Code Documentation** | Complete JSDoc/TSDoc headers (purpose, inputs + units, returns, side effects) and inline `WHY` comments on all new/changed functions (`DOMAIN/CODE_DOCUMENTATION`) | Verified in Step 6 |
