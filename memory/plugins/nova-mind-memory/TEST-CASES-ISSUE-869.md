# Test Cases — `NOVA-Openclaw/nova-mind#869` (`nova-mind-memory` Live Cutover Fixes)

**SE Run #1668 — Step 3: Quality Assurance (Test Case Design)**
**Author:** Gem (QA Lead)
**Date:** 2026-12-20
**Parent Issue:** `nova-mind#430` (surfaced during SE #1509 Stage 4 live cutover on OpenClaw `2026.12.13` `2ef9c6f38`)
**Target Worktree / Branch:** `/home/nova/worktrees/nova-mind-869` (`feature/issue-869-nova-mind-memory-tool-result-envelope`, base `cb6e8a20a4359bac2c88a0f5f259dcc2534c63a4`)
**Step 4 Status:** Mutual Agreement Reached (Gem + Coder, 2026-12-20)

---

## Revision Log

- **Rev 1 (2026-12-20, Step 4 Mutual Agreement — Gem + Coder):**
  - **CP-1 (`TC-869-006` Case 5):** Added optional `deps?: { persistFn?: typeof persistFlushNote }` passthrough seam on `createMemoryFlushSaveTool` (mirroring `persistFlushNote`'s existing `deps.embedFn`) so Case 5 (generic `status: "skipped"` with non-`"duplicate flush id"` reason -> `{ status: "error", error: ... }`) is genuinely drivable through `execute()` across all 6 branches.
  - **CP-2 (`TC-869-009` Step 2):** Added explicit async microtask + timer drain (`await new Promise((r) => setImmediate(r))` twice + short timer tick) after each `register(api)` call before asserting `createdPools.length === 0`, preventing a vacuous synchronous pass against unfixed `void registry.openForAgent(...)` (whose `createPool` dynamically awaits `import("pg")`).
  - **CP-3 (`src/plugin-types.ts` prerequisite):** Documented Step 5 type-contract additions in `src/plugin-types.ts` — optional `lifecycle?: { onDispose?: (dispose: () => void | Promise<void>) => () => void }` on `PluginApi` (captured on `TC-869-009`'s 3 fake `PluginApi`s) plus `AgentToolResult<TDetails>` (`Promise<AgentToolResult<unknown>>` return type on `AnyAgentTool.execute` and `createIntentTool`).
- **Rev 2 (2026-12-20, Steps 5–9 Implementation & QA Verification Record — Coder, Gem, Scribe):**
  - **All 19 test cases (`TC-869-001`..`019`) implemented and verified PASS** (`e2362f9037e9dcfdb8b6de6f0455e9bfa20cf90d`; 6/6 Step 6 mutants killed; live `nova-staging` `:18820` OpenClaw `2026.12.13` Code Mode turn verified with `0` journal errors).
  - **Suite file layout:** Vitest cases live in `vitest-tests/nova-mind-memory-issue-869-{envelope,cli-priorities,live}.vitest.test.ts` plus the 5 migrated existing suites (`c2`, `c6a`, `c9b-live`, `c10a`, `c10a-live`), bringing `vitest-tests/` to **37 passed suites (`281 passed, 1 skipped`)**. Installer BATS cases `TC-869-016A/B` and `TC-869-017` (including a static tripwire scanning every inline `mv` site in `agent-install.sh`) live in dedicated companion file `tests/install/test_nova_mind_memory_install_869.bats` (`9/9`) alongside `tests/install/test_nova_mind_memory_install_430.bats` (`9/9`, `18/18` combined).
  - **`TC-869-005` Branch 5 clarification:** Because `cancelIntent` (`src/intents.ts`) is idempotent on an already-cancelled row owned by the same agent (returning the `NovaIntent` with `status: "cancelled"`), `nova-mind-memory-issue-869-envelope.vitest.test.ts` exercises **both** second-cancel idempotency and unknown-ID `{ error: "intent not found or already terminal" }`.

---

## 1. Scope, Root-Cause Forensics & QA Design Decisions

### 1.1 Verified Root Causes & Subtle Traps Uncovered During QA Audit

1. **P0 Blocker — Raw object returns from all 4 `api.registerTool` `execute()` handlers (`tools.ts`, `index.ts`, `flush.ts`):**
   - OpenClaw `2026.12.13` (`/home/nova/nova-openclaw-production/src/agents/tools/tool-results.ts::textResult` / `jsonResult`) requires every `AgentTool.execute()` to return an `AgentToolResult<T>`:
     ```ts
     {
       content: [{ type: "text", text: JSON.stringify(payload) }],
       details: payload,
     }
     ```
   - All 4 tools (`memory_search`, `memory_get`, `intent`, `memory_flush_save`) currently return raw plain objects across **16 distinct return statements** (happy, degraded, validation-error, and `catch` branches).
   - **Live failures caused:**
     - `embedded-agent-subscribe.tool-lifecycle.ts:96` logs `tool_recording_failed: phase=activity tool=memory_search ... error=ZodError issues=details.result.content:invalid_type`.
     - Code Mode bridge crashes on tool unwrap with `TypeError: w.content is not iterable` because it iterates `result.content`.
     - **Secondary bug uncovered in `memory_flush_save`:** OpenClaw's `wrapPersistenceTool` (`src/agents/agent-tools.memory-flush.ts:74-86`) calls `isToolResultError(result)` (`src/agents/tool-result-error.ts:49-82`), which inspects `result.details.status` and `result.details.error`. Because `memory_flush_save` returned raw `{ status: "error", error: "..." }` with no `details` wrapper, `readToolResultDetails(result)` returned `undefined` and `isToolResultError(result)` returned `false` — falsely recording failed flush saves as persistence successes! Wrapping every return in `{ content, details }` fixes both Code Mode / activity recording **and** flush persistence-evidence classification.

2. **CLI `openclaw memory status|search|index` ~30s exit hang (`cli.ts`, `index.ts`, `agent-db.ts`):**
   - **Critical Forensic Finding:** `src/cli.ts` *already* wraps `status`, `search`, and `index` actions in `try { ... } finally { await registry.closeAll(); }` (from D13a), yet the real `openclaw memory status|search|index` process on OpenClaw `2026.12.13` **still hangs ~30–37s** until `pg.Pool`'s `idleTimeoutMillis: 30000` expires!
   - **Why `cli.ts`'s `finally` alone was insufficient (two coupled leaks):**
     - **Leak 2A — Multi-load eager pool creation in `register(api)` (`src/index.ts:118-122, 494-509`):** During a single `openclaw memory <subcmd>` CLI run, OpenClaw `2026.12.13` invokes `register(api)` across multiple plugin-registry passes: (1) `resolvePluginMachineOutput` -> `loadPluginCliMetadataRegistryWithContext` (`registrationMode: "cli-metadata"`, `activate: false`), (2) `registerSubCliCommands` -> `loadPluginCliCommandRegistryWithContext` (`activate: false`, which owns the `cli.ts` action), and (3) pre-action `command-catalog.ts:665` (`loadPlugins: "always", pluginRegistry: { scope: "memory" }` -> `ensureCliPluginRegistryLoaded`). Because `register(api)` unconditionally fires `void registry.openForAgent(agentId)`, `void loadMaintenanceState(...)`, and `void importMemoryCoreIntents(...)` at registration time (rather than inside `registerService({ start() { ... } })` like bundled `memory-core/index.ts:251-308`) **and** never registers `api.lifecycle?.onDispose?.(() => registry.closeAll())`, registries #1 and #3 open `pg.Pool` connections whose `service.stop()` never runs in CLI mode!
     - **Leak 2B — `AgentDbRegistry.closeAll()` in-flight race & post-close re-open (`src/agent-db.ts:536-547`):** `closeAll()` does not await `this.inflightOpens.values()` before calling `entry.pool?.end()`. An in-flight `probe()` (paused in `await this.poolFactory(...)`) or a background `importMemoryCoreIntents` / `loadMaintenanceState` loop calling `registry.withAgent(...)` *after* `closeAll()` clears `this.entries` silently mints a brand-new `pg.Pool` (`idleTimeoutMillis: 30000`) after `cli.ts`'s `finally` has already returned!
   - **Design Requirement Tested:** Keep `cli.ts` `finally { await registry.closeAll(); }` on all 3 subcommands, move eager background DB warmup / `loadMaintenanceState` / `importMemoryCoreIntents` out of bare `register(api)` into `service.start()` (before `if (!ctx.getCron) return;`, or gate out non-service / CLI loads), wire `api.lifecycle?.onDispose?.(() => registry.closeAll())`, and make `AgentDbRegistry.closeAll()` drain `inflightOpens` and prevent orphaned pools from in-flight probes.

3. **PostgreSQL `memory_type_priorities` table ignored (`search.ts`, `agent-db.ts`, `config.ts`):**
   - `database/schema.sql:2223-2230` defines `memory_type_priorities (source_type text PRIMARY KEY, priority numeric(3,2) DEFAULT 1.00 NOT NULL, ...)`.
   - `searchMemory` currently passes `params.config.memoryTypePriorities` (`{}` when omitted from `openclaw.json`), ignoring live DB weights (e.g., `journal_entry = 7.00`, `workflow = 1.50`, `lesson = 1.30`, `daily_log = 0.90`).
   - **Hermetic-Fixture & Driver Trap:**
     - `node-pg` returns `numeric(3,2)` columns as strings unless cast (`priority::float8`) or coerced via `Number(row.priority)`.
     - Existing hermetic fake pools (notably `recordingPool` in `vitest-tests/nova-mind-memory-c4a.vitest.test.ts:74-103`) return unrelated catch-all fixture rows (`{ id, session_key, content }`) for unrecognized `SELECT` queries with no `values`. Therefore, the DB loader **must** validate each returned row (`typeof row.source_type === "string" && row.source_type.trim().length > 0` and `row.priority !== null && row.priority !== undefined && Number.isFinite(Number(row.priority)) && Number(row.priority) >= 0`), ignoring malformed rows rather than poisoning priorities with `NaN`.
     - `corpus: "sessions"`-only searches do not query the memory corpus (`wantsMemory === false`) and must not issue unnecessary `memory_type_priorities` queries.

4. **Installer `openclaw.json` `0600` mode & `.backup-*` cleanup (`agent-install.sh` & `memory/scripts/enable-hooks.sh`):**
   - **Two distinct culprits found in the installer pipeline:**
     1. `agent-install.sh:3525` invokes `memory/scripts/enable-hooks.sh "$OPENCLAW_CONFIG"`, which at line 48–50 runs `BACKUP_FILE="${CONFIG_FILE}.backup-$(date +%Y%m%d-%H%M%S)"` + bare `cp "$CONFIG_FILE" "$BACKUP_FILE"` (creating a `0664` secret-bearing backup under `umask 0002`!) and **never deletes `$BACKUP_FILE`** after updating/validating `$CONFIG_FILE`.
     2. Subsequent `jq ... >"$OPENCLAW_CONFIG.tmp" && mv "$OPENCLAW_CONFIG.tmp" "$OPENCLAW_CONFIG"` blocks in `agent-install.sh` (lines 320, 758, 781, 1207, 1270, 3753, 3761, 3781, 3997) create `.tmp` under the ambient umask (`0664` under `umask 0002`) and `mv` it over `openclaw.json`, clobbering `openclaw.json` permissions to `0664`! Furthermore, `_nova_mind_memory_config_edit` line 446 uses `cp "$cfg_proposed" "$cfg"`, which preserves `0664` if `$cfg` already had `0664`.

---

## 2. Safety & Environment Rules (HARD GATES)

- **Staging-Only Execution:** All live PostgreSQL, installer, CLI, and OpenClaw gateway tests MUST run on `nova-staging@localhost` (throwaway DBs `nova_mind_869_*` or `nova_staging_memory` on staging; gateway port `:18820`).
- **Zero Production Contact:** NEVER touch `nova_memory`, peer `*_memory` DBs, `shared_memory`, `agent_chat`, `/home/nova/nova-openclaw-production` (read-only reference only), or live `~/.openclaw`.
- **Secrets Hygiene:** Never `cat`, `diff`, or echo `openclaw.json`, `postgres.json`, `.pgpass`, or `.env`. Assert config keys via targeted `jq` boolean/path expressions and file modes via `stat -c '%a'`.

---

## 3. Existing-Test Impact Audit (`tool.execute()` Envelope Migration)

Across all 36 Vitest files in `vitest-tests/`, `vitest-tests-c12a/`, and `vitest-tests-latency/`, **exactly 5 test files** invoke `.execute(...)` on registered tools and assert top-level fields on the raw return value. Every one must be updated to assert the `AgentToolResult` envelope **without weakening any domain assertion**:

### Mandatory Helper Pattern for Updated & New Tool Tests
```ts
function expectAgentToolResult<T extends Record<string, unknown>>(res: unknown): T {
  expect(res).toBeTruthy();
  expect(typeof res).toBe("object");
  const envelope = res as { content?: unknown; details?: unknown };
  expect(Object.keys(envelope).sort()).toEqual(["content", "details"]);
  expect(Array.isArray(envelope.content)).toBe(true);
  // Code Mode unwrap contract: content MUST be iterable and non-empty text blocks
  const blocks = [...(envelope.content as Array<{ type: unknown; text: unknown }>)];
  expect(blocks.length).toBeGreaterThanOrEqual(1);
  expect(blocks[0].type).toBe("text");
  expect(typeof blocks[0].text).toBe("string");
  const parsed = JSON.parse(blocks[0].text as string);
  expect(parsed).toEqual(envelope.details);
  return envelope.details as T;
}
```

### Exact File & Line Audit Table

| # | Test File | Lines | Tool(s) Invoked | Current Raw Assertion | Required Envelope Update |
|---|-----------|-------|-----------------|-----------------------|--------------------------|
| 1 | `vitest-tests/nova-mind-memory-c2.vitest.test.ts` | 369–377 | `memory_search`, `memory_get` | `resolves.toMatchObject({ results: [] })` and `resolves.toMatchObject({ status: "error" })` | Unwrap via `expectAgentToolResult`; assert `details` matches `{ results: [], corpusOutcomes: {}, warning: expect.any(String) }` and `{ status: "error", error: expect.stringMatching(/not wired/) }`. |
| 2 | `vitest-tests/nova-mind-memory-c6a.vitest.test.ts` | 360–368 | `memory_search`, `memory_get` | `searchResult.warning` and `getResult.status` / `getResult.error` | Unwrap both via `expectAgentToolResult`; assert `String(searchDetails.warning)` matches `/exceeds 2000 characters/`, `getDetails.status === "error"`, `String(getDetails.error)` matches `/exceeds 200 characters\|does not address/`, and `queries.length === 0`. |
| 3 | `vitest-tests/nova-mind-memory-c9b-live.vitest.test.ts` | 373–392 | `memory_search`, `memory_get`, `intent` (`create`, `list`), `memory_flush_save` | `(flushResult as { status: string }).status === "error"` (other 3 tools awaited without inspecting return) | Assert `expectAgentToolResult` on **all 5** `tool.execute(...)` calls in the loop; assert `flushDetails.status === "error"` and `factSnapshot` unchanged. |
| 4 | `vitest-tests/nova-mind-memory-c10a.vitest.test.ts` | 148–154, 188–191 | `memory_flush_save` | `(result as { status: string }).status === "error"` + `JSON.stringify(result)` regex | Unwrap both via `expectAgentToolResult`; assert `details.status === "error"`, `details.error` matches `/unreachable\|unavailable\|ECONNREFUSED/` (line 153) and `/no flush id/` (line 190), plus `inserted === false`. |
| 5 | `vitest-tests/nova-mind-memory-c10a-live.vitest.test.ts` | 355–361 | `memory_flush_save` | `(result as { status: string }).status === "error"` + `JSON.stringify(result)` regex | Unwrap via `expectAgentToolResult`; assert `details.status === "error"` and `details.error` matches `/database unavailable at flush time/`. |

*(Note: `vitest-tests-c12a/helpers/mcboot.child.mts:174-178` forwards `executeResult` opaquely in JSON and currently has zero callers setting `request.execute`; no assertion breakage occurs there.)*

---

## 4. Test Case Specifications (19 Test Cases)

### Area 1 — `AgentToolResult` `{ content, details }` Envelope Across All 4 Tools

#### TC-869-001: `memory_search` Happy-Path `AgentToolResult` Envelope (`memory`, `sessions`, `all`)
- **Technique:** Equivalence Partitioning (valid corpora) + Structural Contract Verification
- **Target:** `createMemorySearchTool` (`src/tools.ts`)
- **Preconditions:** Hermetic `AgentDbRegistry` with seeded `memory_embeddings` row (`lesson:L-1`) and `channel_transcripts` row (`901`), stubbed 1024-d/2-d embedder, owner-private `ctx.memoryAudience`.
- **Inputs:**
  1. `{ query: "calibration", corpus: "memory", maxResults: 5 }`
  2. `{ query: "calibration", corpus: "sessions" }`
  3. `{ query: "calibration", corpus: "all" }`
- **Expected Outcome:**
  - Every call resolves to `{ content: [{ type: "text", text }], details }` with `Object.keys(res).sort() === ["content", "details"]`.
  - `Array.isArray(res.content) === true`, `res.content.length === 1`, `res.content[0].type === "text"`.
  - `JSON.parse(res.content[0].text)` deep-equals `res.details`.
  - `res.details.results` contains expected shaped hits (`path`, `snippet`, `score`, `startLine`, `endLine`, `corpus`) and `res.details.corpusOutcomes` matches the requested corpus.

#### TC-869-002: `memory_search` Degraded, Partial, Validation-Error & Catch-Path Envelopes (BVA)
- **Technique:** Boundary Value Analysis (`query` length `1`, `2000`, `2001`; `maxResults` `0`, `1`, `100`, `101`) + Error Guessing
- **Target:** `createMemorySearchTool` (`src/tools.ts`)
- **Inputs:**
  1. Embedding outage (`embedFn` throws `EmbeddingUnavailableError`) -> degraded keyword-only partial;
  2. Unregistered corpus `{ query: "q", corpus: "wiki" }`;
  3. Boundary valid: `query` of length `2000`, `maxResults: 1`, `maxResults: 100`;
  4. Boundary/validation invalid: `{ query: "" }`, `{ query: "   " }`, `{ query: "x".repeat(2001) }`, `{ query: "q", maxResults: 0 }`, `{ query: "q", maxResults: 101 }`, `{ query: "q", maxResults: 1.5 }`, `{ query: "q", minScore: "0.5" }`, `{ query: "q", corpus: "bogus" }`, `{ query: "q", extraField: true }`;
  5. Registry DB failure (`AgentDatabaseUnavailableError` / `AgentDatabaseFailedClosedError`).
- **Expected Outcome:**
  - **Zero** calls reject/throw; **every** branch returns a valid `AgentToolResult` `{ content: [{ type: "text", text }], details }` where `JSON.parse(res.content[0].text)` deep-equals `res.details`.
  - Boundary valid cases (`2000` chars, `maxResults: 1`, `maxResults: 100`) execute normally without validation warnings.
  - Invalid/unavailable cases populate `res.details = { results: [], corpusOutcomes: {}, warning: <actionable message> }` and issue **0** DB queries on parameter validation failures.

#### TC-869-003: `memory_get` Happy & Three-Way Status Envelopes (`ok`, `not_found`, `flush_note`, `sessions`)
- **Technique:** Equivalence Partitioning (record kinds & outcomes)
- **Target:** `createMemoryGetTool` (`src/tools.ts`)
- **Preconditions:** Registry seeded with `lesson:L-1`, `nova_flush_notes` (`flush_id = 'f-1'`), and `channel_transcripts` (`id = 42`).
- **Inputs:**
  1. `{ path: "lesson:L-1", from: 1, lines: 10 }` -> `details.status === "ok"`, `details.corpus === "memory"`;
  2. `{ path: "flush_note:f-1" }` -> `details.status === "ok"`;
  3. `{ path: "channel_transcripts:42" }` -> `details.status === "ok"`, `details.corpus === "sessions"`;
  4. `{ path: "lesson:does-not-exist" }` -> `details.status === "not_found"`;
  5. `{ path: "lesson:L-1", corpus: "wiki" }` -> `details.status === "not_found"` with `details.warnings`.
- **Expected Outcome:**
  - Every branch returns a valid `AgentToolResult<MemoryGetResult>` where `Array.isArray(res.content) === true` and `JSON.parse(res.content[0].text)` deep-equals `res.details`.

#### TC-869-004: `memory_get` Unwired-Registry, Validation-Error & DB-Failure Envelopes (BVA)
- **Technique:** BVA (`path` length `200` vs `201`; `from`/`lines` `0` vs `1`) + Fault Injection
- **Target:** `createMemoryGetTool` (`src/tools.ts`)
- **Inputs:**
  1. Unwired registry: `createMemoryGetTool().execute("t", { path: "entity_facts:1" })`;
  2. Boundary valid length: `path` of total length `200` matching `PATH_PATTERN` (e.g. `lesson:` + `128` chars = `135` chars, and `a_...:` up to `<= 200` chars); `from: 1, lines: 1`;
  3. Validation errors: `{ path: "" }`, `{ path: "lesson:" + "y".repeat(200) }` (`207` chars > `200`), `{ path: "../etc/passwd" }`, `{ path: "lesson:1", corpus: "sessions" }`, `{ path: "lesson:1", from: 0 }`, `{ path: "lesson:1", lines: 0 }`, `{ path: "lesson:1", unknown: 1 }`;
  4. DB query throws `ECONNRESET` inside `getMemoryRecord`.
- **Expected Outcome:**
  - Every call resolves (never throws) to `AgentToolResult` `{ content: [{ type: "text", text }], details }` with `details.status === "error"`, non-empty `details.error`, and `JSON.parse(res.content[0].text)` deep-equal to `res.details`.

#### TC-869-005: `intent` All 7 Execution Branches Return `AgentToolResult` (`create`, `list`, `cancel`, Errors)
- **Technique:** Path Coverage (every `return` statement in `createIntentTool`, `src/index.ts:545-570`)
- **Target:** `createIntentTool` (via `api.registerTool` capture and exported factory)
- **Inputs:**
  1. `{ action: "create", description: "Remind on deploy", triggerKeywords: ["deploy"], scope: "channel" }` -> `details.id` starts with `"nmm-"`, `details.status === "armed"`;
  2. `{ action: "create", description: "", triggerKeywords: ["deploy"] }` -> `details: { error: "intent create requires a description" }`;
  3. `{ action: "list" }` and `{ action: "list", status: "armed" }` -> `details: { intents: [...] }`;
  4. `{ action: "cancel", id: <createdId> }` -> `details.id === <createdId>`, `details.status === "cancelled"`;
  5. `{ action: "cancel", id: <createdId> }` (second time / already terminal) -> `details: { error: "intent not found or already terminal" }`;
  6. `{ action: "bogus" }` / `{}` -> `details: { error: "intent: unknown action ..." }`;
  7. Pool throws `AgentDatabaseUnavailableError` during `list` -> caught, returns `details: { error: ... }`.
- **Expected Outcome:**
  - All 7 branches return valid `AgentToolResult` `{ content: [{ type: "text", text }], details }` with `JSON.parse(res.content[0].text)` deep-equal to `res.details`.

#### TC-869-006: `memory_flush_save` All 6 Branches + Host `wrapPersistenceTool` / `isToolResultError` Compatibility
- **Technique:** Path Coverage + Host Contract Verification (`src/agents/agent-tools.memory-flush.ts:74-86` & `src/agents/tool-result-error.ts:49-82`)
- **Target:** `createMemoryFlushSaveTool` (`src/flush.ts:230-291`), extended with optional `deps?: { persistFn?: typeof persistFlushNote }` passthrough seam (CP-1, mirroring `persistFlushNote`'s `deps.embedFn`)
- **Inputs:**
  1. Empty note `{ notes: "   " }` -> `details: { status: "error", error: "memory_flush_save: notes must be a non-empty string" }`;
  2. Missing `ctx.memoryFlush.flushId` -> `details: { status: "error", error: "memory_flush_save: no flush id in this run's context — save skipped" }`;
  3. First save (`flushId: "flush-869-1"`) -> `details: { status: "ok", saved: true, flushId: "flush-869-1" }`;
  4. Retry with duplicate `flushId: "flush-869-1"` -> `details: { status: "ok", saved: false, deduped: true, flushId: "flush-869-1" }`;
  5. Non-duplicate `skipped` outcome driven through `execute()` via `deps.persistFn` returning `{ status: "skipped", flushId: "flush-869-skip", reason: "policy skipped" }` -> `details: { status: "error", error: "memory_flush_save: policy skipped" }`;
  6. Unreachable DB (`makeDeadPool()`) -> `details: { status: "error", error: "memory_flush_save: database unavailable at flush time — ..." }`.
- **Expected Outcome:**
  - All 6 branches return valid `AgentToolResult` `{ content: [{ type: "text", text }], details }` and never throw (`TC-430-064`).
  - Passing each result through OpenClaw's `isToolResultError(result)` classifies branches (3) and (4) as **non-error** (`recordPersistenceToolSuccess` fires) and branches (1), (2), (5), and (6) as **error** (`recordPersistenceToolSuccess` does **not** fire!).

#### TC-869-007: Host Activity-Recording Zod Schema & Code Mode Bridge Unwrap Matrix Across All 4 Tools
- **Technique:** Cross-Cutting Host Contract Simulation (reproducing & preventing the exact two production crashes from `nova-mind#869`)
- **Target:** All 4 tools captured from `register(api)` via `api.registerTool`
- **Simulation Harness:**
  1. **OpenClaw Activity Recorder Zod Validator** (`embedded-agent-subscribe.tool-lifecycle.ts:91-97`):
     ```ts
     const HostToolResultSchema = z.object({
       content: z.array(z.object({ type: z.literal("text"), text: z.string() })).min(1),
       details: z.unknown(),
     });
     ```
  2. **OpenClaw Code Mode Bridge Unwrapper**:
     ```ts
     function simulateCodeModeUnwrap(w: unknown): unknown {
       const blocks: string[] = [];
       for (const block of (w as { content: Iterable<{ type: string; text: string }> }).content) {
         if (block.type === "text") blocks.push(block.text);
       }
       return JSON.parse(blocks.join(""));
     }
     ```
- **Inputs:** Happy path + error/degraded path for each of `memory_search`, `memory_get`, `intent`, and `memory_flush_save` (8+ calls total).
- **Expected Outcome:**
  - `HostToolResultSchema.safeParse(res).success === true` for every call (0 `details.result.content:invalid_type` Zod errors).
  - `simulateCodeModeUnwrap(res)` never throws `TypeError: w.content is not iterable` and returns an object deep-equal to `res.details`.

---

### Area 2 — CLI `openclaw memory status|search|index` Pool Teardown & Sub-Second Exit

#### TC-869-008: `cli.ts` `finally` Pool Teardown Across `status`, `search`, and `index` (Success & Error Paths)
- **Technique:** Path Coverage + Spy Verification
- **Target:** `registerMemoryCli` (`src/cli.ts`)
- **Cases:**
  1. `status` (default text, `--json`, `--agent nova`, and unreachable DB);
  2. `search` (valid query text, `--json`, missing query throwing `Missing search query`, 0 configured agents throwing `No agent configured`, and `searchMemory` throwing an unexpected error);
  3. `index` (valid re-embed batch, `reembedPendingFlushNotes` throwing `ECONNREFUSED` -> classified `reason=db_unreachable`, and 0 configured agents).
- **Expected Outcome:**
  - `registry.closeAll()` is awaited exactly once per CLI action invocation across **all** 12 sub-cases, including every thrown error path.

#### TC-869-009: `register(api)` CLI-Load Hygiene & `api.lifecycle.onDispose` Pool Teardown (`src/index.ts`)
- **Technique:** Lifecycle State Transition Testing
- **Target:** `register(api)` (`src/index.ts`) & `PluginApi.lifecycle.onDispose` (`src/plugin-types.ts`, CP-3)
- **Preconditions:** Hermetic `pg` Pool mock tracking `createdPools[]` and `endedPools[]`; 3 fake `PluginApi` instances each providing a capturing `lifecycle: { onDispose: (fn) => { disposers.push(fn); return () => {}; } }`.
- **Steps:**
  1. Call `register(api)` 3 times with `agentDatabases: { nova: { database: "nova_memory" }, newhart: { database: "newhart_memory" } }` — simulating OpenClaw's 3 CLI plugin loads (`registrationMode: "cli-metadata"`, CLI registrar load without `service.start()`, and pre-action `scope: "memory"` load without `service.start()`), capturing `api.lifecycle.onDispose` on each.
  2. Drain async microtasks + timer ticks after each `register(api)` call (`await new Promise((r) => setImmediate(r))` twice + short timer tick, CP-2 — ensuring dynamic `await import("pg")` inside `createPool` cannot hide behind a synchronous check), then assert **0** `pg.Pool` instances were eagerly created when `service.start()` has not run!
  3. Execute `status.action({ agent: "nova", json: true })` on load #2's CLI program, then invoke the captured `onDispose()` callbacks on all 3 loads.
  4. Separately, invoke `service.start(mockServiceCtx)` + `service.stop()` (Gateway lifecycle).
- **Expected Outcome:**
  - Step 2: `createdPools.length === 0` before any CLI action or `service.start()` runs (eliminating orphaned pools from `cli-metadata` and `scope: "memory"` loads).
  - Step 3: Only `nova`'s pool is opened for `status --agent nova` (not `newhart`'s), and after action completion + `onDispose()`, `endedPools.length === createdPools.length` (**0** unclosed pools).
  - Step 4: `service.start()` triggers background agent warmup / `loadMaintenanceState` / `importMemoryCoreIntents` (even when `ctx.getCron` is absent) without throwing on unreachable DBs (`TC-430-080`), and `service.stop()` closes all pools.

#### TC-869-010: `AgentDbRegistry.closeAll()` Drains In-Flight Opens & Prevents Post-Close Orphaned Pools
- **Technique:** Concurrency / Race Condition Injection
- **Target:** `AgentDbRegistry.openForAgent` & `AgentDbRegistry.closeAll` (`src/agent-db.ts`)
- **Steps:**
  1. Configure `AgentDbRegistry` with a `poolFactory` gated on a deferred promise `gate`.
  2. Start `const opening = registry.openForAgent("nova")` (in-flight inside `poolFactory` / `probe`).
  3. Call `const closing = registry.closeAll()` **before** resolving `gate`, then resolve `gate`.
  4. Await `Promise.allSettled([opening, closing])`.
- **Expected Outcome:**
  - `pool.end()` **is called** on the pool created by the in-flight `openForAgent("nova")` call; **0** open pools remain in `this.entries` or orphaned outside `this.entries` after `closeAll()` resolves.

#### TC-869-011: Live Subprocess Natural-Exit Latency Gate (`< 5s` Without `process.exit()`, Real `pg.Pool`)
- **Technique:** Real-Process Integration / Event-Loop Drain Verification
- **Target:** Built `dist/index.js` + real `pg.Pool` (`idleTimeoutMillis: 30_000`) against throwaway staging DB `nova_mind_869_cli_*`
- **Steps:**
  1. Create throwaway DB `nova_mind_869_cli_<pid>` with real DDL (`entity_facts`, `lessons`, `memory_embeddings`, `nova_flush_notes`, `nova_intents`).
  2. Spawn a child `node` script (NO `process.exit()` call!) that runs `register(api)` twice (simulating multi-load CLI discovery + execution), runs `memory status --json` (and in separate runs `memory search "probe" --json` and `memory index`), and invokes `onDispose`.
  3. Measure wall-clock time until the child process exits naturally.
- **Expected Outcome:**
  - Each child process exits with code `0` in **`< 5,000 ms`** (proving the 30,000 ms `idleTimeoutMillis` socket hang is completely eliminated).
  - `pg_stat_activity` shows `0` remaining connections on `nova_mind_869_cli_<pid>`.

---

### Area 3 — PostgreSQL `memory_type_priorities` Table Loading, Caching & Override Precedence

#### TC-869-012: Live & Hermetic DB `memory_type_priorities` Multiplicative Ranking at Equal Similarity
- **Technique:** Domain Truth Verification (Real DDL `numeric(3,2)` + Hermetic Unit)
- **Target:** `searchMemory` (`src/search.ts`)
- **Preconditions:**
  - Real DDL throwaway DB `nova_mind_869_prio_<pid>` with `memory_embeddings` + `memory_type_priorities` extracted from `database/schema.sql`.
  - Seed `memory_type_priorities`:
    - `('journal_entry', 7.00)`
    - `('workflow', 1.50)`
    - `('lesson', 1.30)`
    - `('daily_log', 0.90)`
    - (`'entity_fact'` deliberately omitted -> default `1.00`).
  - Seed 5 `memory_embeddings` rows (one for each `source_type` above) with **identical** 1024-d unit vector and identical keyword match text `"quantum gyroscope alignment"`.
  - `config = normalizePluginConfig({})` (`config.memoryTypePriorities` is `{}`).
- **Expected Outcome:**
  - `searchMemory` returns all 5 rows in exact descending order:
    1. `journal_entry` (score = `7.0 * baseRelevance`)
    2. `workflow` (score = `1.5 * baseRelevance`)
    3. `lesson` (score = `1.3 * baseRelevance`)
    4. `entity_fact` (score = `1.0 * baseRelevance`)
    5. `daily_log` (score = `0.9 * baseRelevance`)
  - `hit[0].score / hit[3].score` is `7.0` (`±0.001`), proving `numeric(3,2)` strings from PostgreSQL are parsed cleanly as finite numbers.

#### TC-869-013: Decision Table — `config.memoryTypePriorities` Override Precedence Over DB Table
- **Technique:** Decision Table Testing + BVA (`0.0` zero-weight override)
- **Target:** Priority merge logic `effectivePriorities = { ...dbPriorities, ...config.memoryTypePriorities }`
- **Decision Table:**

| Case | `source_type` | DB `memory_type_priorities` | `config.memoryTypePriorities` | Effective Weight | Expected Behavior |
|------|----------------|-------------------------------|---------------------------------|------------------|-------------------|
| D1 | `journal_entry` | `7.00` | *(omitted)* | `7.0` | Uses DB weight |
| D2 | `flush_note` | *(omitted)* | `2.5` | `2.5` | Uses config weight |
| D3 | `lesson` | `1.30` | `3.0` | `3.0` | **Config overrides DB** |
| D4 | `daily_log` | `0.90` | `0.0` | `0.0` | **Config `0` overrides DB `0.90`** (filtered out by `score > 0`) |
| D5 | `entity_fact` | *(omitted)* | *(omitted)* | `1.0` | Uses `DEFAULT_TYPE_WEIGHT` (`1.0`) |

- **Expected Outcome:** All 5 rows score at `baseRelevance * EffectiveWeight`; `daily_log` with config override `0.0` scores `0` and is excluded by `entry.score > 0`, while `entity_fact` ranks at `1.0`.

#### TC-869-014: Per-Agent Priority Cache (`~0ms` Overhead, TTL Refresh, Cross-Agent Isolation & `sessions` Skip)
- **Technique:** State Transition & Cache Isolation Testing
- **Target:** Per-agent `memory_type_priorities` cache in `AgentDbRegistry` / `searchMemory`
- **Steps:**
  1. Run 5 consecutive `searchMemory` calls for `agentId: "nova"` within the cache TTL window.
  2. Count `SELECT ... FROM memory_type_priorities` queries issued to `nova`'s pool.
  3. Run `searchMemory` for `agentId: "newhart"` (whose DB has `lesson = 4.50` vs `nova`'s `lesson = 1.30`).
  4. Advance time past cache TTL (via injectable `now` / `vi.useFakeTimers()` or `registry.closeAll()`), update `nova`'s DB row `lesson` to `2.20`, and run `searchMemory` for `nova`.
  5. Run `searchMemory` with `corpus: "sessions"` on a fresh agent entry.
- **Expected Outcome:**
  - Step 2: Exactly **1** `memory_type_priorities` SQL query across all 5 searches (~0ms per-search overhead).
  - Step 3: `newhart` uses `4.50` while `nova` retains `1.30` (strict per-agent isolation).
  - Step 4: After TTL expiry (or `closeAll()`), `nova` reloads and uses `2.20`.
  - Step 5: `corpus: "sessions"` does not require or fail on `memory_type_priorities`.

#### TC-869-015: Graceful Degradation on Missing Table, Permission Denied, or Malformed Rows
- **Technique:** Fault Injection & Negative Testing
- **Target:** `memory_type_priorities` loader in `searchMemory` / `AgentDbRegistry`
- **Fault Scenarios:**
  1. `42P01` (`relation "memory_type_priorities" does not exist` — minimal pre-schema DB);
  2. `42501` (`permission denied for table memory_type_priorities`);
  3. Malformed rows returned by DB / catch-all fake pool: `[{ id: "101", session_key: "s", content: "c" }, { source_type: "", priority: 2 }, { source_type: "lesson", priority: "not-a-number" }, { source_type: "event", priority: -5 }, { source_type: "valid_type", priority: "2.50" }]`.
- **Expected Outcome:**
  - Scenarios (1) & (2): Degrade cleanly to `{}` (plus `config.memoryTypePriorities`); search hits still return at weight `1.0`; **no exception thrown**; `registry.health().status` remains `"ready"` (not degraded!).
  - Scenario (3): Invalid rows are ignored, `valid_type` retains `2.5`, zero `NaN` scores produced.

---

### Area 4 — Installer `openclaw.json` `0600` Permissions & `.backup-*` Cleanup

#### TC-869-016: `enable-hooks.sh` & `agent-install.sh` Backup Cleanup on Validation Pass vs Restore on Validation Failure
- **Technique:** State Transition Testing (Stage -> Validate Pass -> Delete Backup vs Stage -> Validate Fail -> Restore Backup)
- **Target:** `memory/scripts/enable-hooks.sh`, `_nova_mind_memory_config_edit`, and `_commit_staged_config` (`agent-install.sh`)
- **Sub-case A (Validation Passes):**
  - Under `umask 0002` in a scratch `$OPENCLAW_DIR`, seed a valid `openclaw.json` (`0600`) and a stub `openclaw` binary whose `config validate` exits `0` (asserting `OPENCLAW_CONFIG_PATH` points to the target file).
  - Run `memory/scripts/enable-hooks.sh "$OPENCLAW_DIR/openclaw.json"`, `_nova_mind_memory_config_edit`, and `_commit_staged_config`.
  - **Assert:** Exit code `0`; expected JSON keys are present; `find "$OPENCLAW_DIR" -maxdepth 1 \( -name '*.backup-*' -o -name '*.bak*' -o -name '*.tmp*' \)` returns **empty** (0 leftover backup files!).
- **Sub-case B (Validation Fails -> Atomic Rollback):**
  - Provide a stub `openclaw` binary whose `config validate` exits `1`.
  - Record `SHA_BEFORE=$(sha256sum "$cfg")` and run each helper (`_nova_mind_memory_config_edit`, `_commit_staged_config`, `enable-hooks.sh`).
  - **Assert:** Helper exits non-zero; `sha256sum "$cfg"` equals `$SHA_BEFORE` (exact rollback from backup!); `stat -c '%a' "$cfg"` is `600`; temporary backup file is removed after restore; and during backup creation `install -m 600` / `chmod 600` ensures no backup file ever exists on disk with `0664` mode.

#### TC-869-017: `0600` Mode Enforced Across All `agent-install.sh` & `enable-hooks.sh` Config Mutations Under `umask 0002`
- **Technique:** Security Boundary / Permission Drift Testing
- **Target:** Every `openclaw.json` write path in `agent-install.sh` and `memory/scripts/enable-hooks.sh`
- **Setup:** Run in a subshell with `umask 0002`. Test **both** initial states of `$OPENCLAW_DIR/openclaw.json`:
  - State 1: pre-existing mode `0600` (must not widen to `0664` via `.tmp` + `mv`);
  - State 2: pre-existing drifted mode `0664` (must tighten/remediate to `0600` via `cp`/`mv` + `chmod 600`).
- **Exercised Write Paths:**
  1. `memory/scripts/enable-hooks.sh`
  2. `_nova_mind_memory_config_edit`
  3. `_commit_staged_config` & `_install_memory_extract_plugin` (including legacy `.hooks.internal.entries["memory-extract"]` removal)
  4. `_install_turn_context_plugin`
  5. `install_metacognition_plugin` (`self-awareness`)
  6. `_configure_agents_entries_include` & `_configure_gateway_reload_mode`
  7. `agent_config_sync` & `hooks.token` config-patching blocks
- **Expected Outcome:**
  - After **every single step** (and from both initial modes `0600` and `0664`), `stat -c '%a' "$OPENCLAW_CONFIG"` is strictly `600`.
  - `find "$OPENCLAW_DIR" -maxdepth 1 -name 'openclaw.json*'` lists **only** `openclaw.json`.

---

### Area 5 — Adversarial Inputs & Live `nova-staging` End-to-End In-Turn Gate (`:18820`)

#### TC-869-018: Adversarial, Malformed & Prototype-Pollution Inputs Across All 4 Tools
- **Technique:** Fuzz / Security / Equivalence Partitioning of Hostile Inputs
- **Target:** `memory_search`, `memory_get`, `intent`, `memory_flush_save`
- **Inputs Tested Against All 4 `execute()` Handlers:**
  1. Non-object raw params: `null`, `undefined`, `"raw-string"`, `12345`, `[]`;
  2. SQL injection & pgvector cast payloads: `{ query: "'; DROP TABLE memory_embeddings; -- $1::vector" }`, `{ path: "lesson:1' OR '1'='1" }`, `{ action: "cancel", id: "' OR 1=1 --" }`, `{ notes: "'); DELETE FROM nova_flush_notes; --" }`;
  3. Special JSON / Unicode characters in snippets & error messages: lone UTF-16 surrogates / emoji, embedded `"quotes"`, `\\backslashes\\`, `\n\r\t`, NUL byte `\u0000`;
  4. Prototype-pollution payload: `JSON.parse('{"query":"ok","__proto__":{"polluted":true}}')` and `{"query":"ok","constructor":{"prototype":{"polluted":true}}}`;
  5. Non-finite numerics: `{ query: "ok", minScore: Number.NaN }`, `{ query: "ok", minScore: Number.POSITIVE_INFINITY }`, `{ action: "create", description: "d", triggerKeywords: ["k"], maxFires: Number.NaN }`.
- **Expected Outcome:**
  - Every call resolves (never throws) to a valid `AgentToolResult` `{ content: [{ type: "text", text }], details }`.
  - `JSON.parse(res.content[0].text)` succeeds and deep-equals `res.details`.
  - `({} as Record<string, unknown>).polluted === undefined` (prototype unpolluted; unknown keys `__proto__` / `constructor` rejected where `additionalProperties: false` is enforced).
  - Zero DSNs, passwords, or raw unparameterized SQL syntax errors (`42601`) occur; seeded tables remain intact.

#### TC-869-019: MANDATORY Live `nova-staging` End-to-End Gate (Installer + CLI `<5s` + DB Priorities + Live `:18820` Agent Turn / Code Mode Bridge)
- **Technique:** End-to-End Staging Acceptance Gate
- **Environment:** `ssh nova-staging@localhost` ONLY (OpenClaw `2026.12.13`, gateway `:18820`, DB `nova_staging_memory`)
- **Preconditions:** Worktree changes synced/checked out in staging test clone on `nova-staging`; production host untouched.
- **Execution Steps & Pass/Fail Criteria:**
  1. **Step 1 — Installer Permission & Backup Gate under `umask 0002`:**
     - Remove any pre-existing stale `~/.openclaw/openclaw.json.backup-*` on `nova-staging` before the run (recording count), set `chmod 664 ~/.openclaw/openclaw.json` to verify remediation, and run `(umask 0002 && NOVA_MIND_MEMORY_SLOT=nova-mind-memory ./agent-install.sh)`.
     - **Pass Criteria:**
       - Installer exits `0` with `0` verification errors;
       - `stat -c '%a' ~/.openclaw/openclaw.json` outputs `600`;
       - `find ~/.openclaw -maxdepth 1 \( -name 'openclaw.json.backup-*' -o -name 'openclaw.json.bak*' -o -name 'openclaw.json.tmp*' \) | wc -l` outputs `0`;
       - `openclaw config validate` exits `0`.
  2. **Step 2 — Live CLI Exit-Latency & JSON Gate (No `timeout` Wrapper):**
     - Run each command with wall-clock timing on `nova-staging`:
       - `openclaw memory status --json | jq -e '.plugin == "nova-mind-memory"'`
       - `openclaw memory search "staging" --json | jq -e '.plugin == "nova-mind-memory"'`
       - `openclaw memory index`
     - **Pass Criteria:** Every command exits `0` naturally in **`< 5.0s`** wall-clock (confirming 0 lingering `pg.Pool` sockets).
  3. **Step 3 — Live `nova_staging_memory.memory_type_priorities` Ranking Gate:**
     - Verify `memory_type_priorities` exists in `nova_staging_memory` with `journal_entry = 7.00` and `daily_log = 0.90` (seeding/restoring in a cleanup trap if absent) while `openclaw.json` has **no** `memory_type_priorities` override.
     - Insert two temporary test rows in `nova_staging_memory.memory_embeddings` (`source_type='journal_entry', source_id='tc869-je'` and `source_type='daily_log', source_id='tc869-dl'`) with the exact same `snowflake-arctic-embed2` 1024-d vector and unique token `"tc869_priority_canary_token"`.
     - Run `openclaw memory search "tc869_priority_canary_token" --json` (and in-turn `memory_search`).
     - **Pass Criteria:** `journal_entry:tc869-je` ranks **above** `daily_log:tc869-dl` with score ratio `~7.78x` (`7.0 / 0.9`). Delete both temporary rows afterward.
  4. **Step 4 — Live OpenClaw `2026.12.13` Gateway `:18820` In-Turn & Code Mode Bridge Gate:**
     - Restart `openclaw-gateway.service` on `nova-staging` (`systemctl --user restart openclaw-gateway.service`), wait for `:18820` health ready, and record `START_TS="$(date -u '+%Y-%m-%d %H:%M:%S UTC')"`.
     - Trigger a real live agent turn against the `:18820` gateway (exercising the Code Mode bridge `exec` tool calling `await memory_search({ query: "..." })`, `await memory_get({ path: <hit.path> })`, and `await intent({ action: "list" })` — or direct tool + Code Mode calls).
     - Inspect `journalctl --user -u openclaw-gateway.service --since "$START_TS" --no-pager`.
     - **Pass Criteria:**
       - Live turn completes successfully and returns real structured data from `memory_search` and `memory_get`;
       - `grep -c 'tool_recording_failed'` in journal since `$START_TS` === **`0`**;
       - `grep -c 'details.result.content:invalid_type'` in journal since `$START_TS` === **`0`**;
       - `grep -c 'is not iterable'` in journal since `$START_TS` === **`0`**.

---

## 5. Quality Gate Exit Criteria Summary

| Gate | Requirement | Target |
|------|-------------|--------|
| **G1 — Compile & Types** | `tsc --noEmit` in `memory/plugins/nova-mind-memory` (`src/plugin-types.ts` declares `AgentToolResult<TDetails>`, `AnyAgentTool.execute` & `createIntentTool` typed as `Promise<AgentToolResult<unknown>>`, and optional `PluginApi.lifecycle?: { onDispose?: (dispose: () => void \| Promise<void>) => () => void }` — CP-3) | 0 errors |
| **G2 — Existing + New Vitest Suites** | All existing plugin suites (with the 5 audited files updated to `AgentToolResult`) + new `nova-mind-memory-issue-869*.vitest.test.ts` suites (`TC-869-001`..`015`, `018`) | 100% pass |
| **G3 — ShellCheck & Installer BATS** | `shellcheck agent-install.sh memory/scripts/enable-hooks.sh` + `bats tests/install/test_nova_mind_memory_install_869.bats tests/install/test_nova_mind_memory_install_430.bats` (`TC-869-016`..`017`, `18/18` tests) | 0 warnings, 100% pass |
| **G4 — Live `nova-staging` `:18820` Gate** | `TC-869-019` (installer `0600` + 0 `.backup-*`, CLI `<5s`, DB `memory_type_priorities` ranking, live in-turn Code Mode `memory_search`/`memory_get`/`intent` with 0 journal errors) | 100% pass |
| **G5 — Code Documentation** | TSDoc/JSDoc headers & inline `WHY` comments on all new/modified functions (`DOMAIN/CODE_DOCUMENTATION`) | Verified in Step 6 |
