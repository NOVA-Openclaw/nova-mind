# Test Cases — nova-mind Issue #430
## PostgreSQL/pgvector memory plugin: OpenClaw memory-slot contract compliance for the memory-core replacement

**SE Run:** #1509, Step 3
**Issue:** nova-mind#430
**Design record:** nova-mind#430 Final Design comment (approved); Step-2 contract inventory (this author); Judge verdict comment (rulings A-D)
**Related:** nova-mind#748 (outbound message capture — prerequisite for Area 9)
**Author:** Gem (QA domain)
**Date:** 2026-12-04

**Pinned artifacts (do not substitute):**
- Implementation worktree: `/home/nova/worktrees/nova-mind-430` @ `bd9f3ef8d9561f2388373a510615ebb9df6f06e9` (branch `feature/issue-430-nova-mind-memory-plugin`, tracks `origin/main`). Do not use `/home/nova/nova-mind` (shared tree, detached HEAD).
- OpenClaw contract source, primary target: `/home/nova/nova-openclaw-production` (v2026.11.10).
- OpenClaw contract source, CI parity target: `/home/nova/.openclaw/workspace/nova-openclaw` @ branch `reapply/v2026.12.2` (read-only mirror — contract checks only, never edited).
- All DB-touching tests run against `nova-staging@localhost` staging Postgres. Production Postgres is never used for testing, including throwaway databases, per standing ops policy.

---

## 1. Scope and what "done" means

This document is the test design for the new `kind:"memory"` nova-mind plugin (location: `memory/plugins/<plugin>/`, package pattern matches the existing `memory-extract`/`turn-context` plugins: TypeScript + vitest) that fills `plugins.slots.memory` and replaces memory-core for NOVA and peer agents. It operationalizes:
- The Step-2 contract inventory (provider-side items A1-A22, consumer-side items B1-B13), delivered as a prior comment on this issue.
- The agreed acceptance criteria (AC1-AC5) from the Step-1 comment.
- The Final Design comment (plugin shape, deployed config, maintenance passes, rollout/rollback).
- The Judge verdict rulings A-D, taken as settled fact and not re-litigated here:
  - **A (TRUE):** with `plugins.entries.<slot-owner>.config.dreaming.enabled: false`, `resolveAuthorizedDreamingSidecar` returns `null` (`src/plugins/loader-shared.ts:136-188`) — memory-core is not loaded at all, and its `memory-core:memory-dreaming-promotion` cron job is removed (`src/gateway/server-cron-memory-dreaming-jobs.ts:19-66`). Evidence: `src/plugins/gateway-startup-plugin-plan.memory-sidecar.test.ts:9-29`.
  - **B (FALSE):** `plugins.entries.memory-core.enabled: true` alone cannot load memory-core next to another slot owner (`src/plugins/config-activation-shared.ts:164-188`, `src/plugins/loader-runtime-candidate.ts:310`); the dreaming-sidecar path is the only exception, and ruling A shows how to close it.
  - **C (field-merge semantics):** the registry merge is `{ ...contributor.capability, ...owner.capability }` (`src/plugins/memory-state.ts:81-150`, ~line 122 for the spread). A capability key present on the slot owner's registration — even set to `undefined`/`null` — shadows memory-core's sidecar value for that key. A key omitted from the slot owner's registration object falls through to the sidecar's value. CLI `memory status/search`, active-memory, and the compaction flush resolver all read the merged/effective registration (`src/plugins/memory-runtime.ts:180,255,308`).
  - **D (TRUE):** the plugin may register its own `intent` tool without conflict, and `openclaw memory ...` CLI commands route through whichever plugin owns the slot (`src/cli/command-catalog.ts` `commandPath:["memory"]` entry, `policy.pluginRegistry.scope:"memory"`, `loadPlugins:"always"` — not hardcoded to memory-core).

**Deployed configuration under test (from Final Design):** `plugins.slots.memory = <nova-mind-plugin-id>` AND `plugins.entries.<nova-mind-plugin-id>.config.dreaming.enabled = false`. Both conditions together are what close the sidecar hole (ruling A). A large fraction of Area 2 exists specifically to prove this, not assume it.

---

## 2. Test execution model

| Layer | Mechanism | Used for |
|---|---|---|
| Unit | vitest inside the new plugin's `vitest-tests/` dir (matches `memory-extract`/`turn-context` convention), mocking the PluginApi surface (`registerMemoryCapability`, `registerTool`, etc.) at the type boundary | Schema/shape checks, pure ranking logic, config validation, hybrid-weight math |
| Integration (real plugin loading) | Boot a real OpenClaw gateway process (or the in-process harness exercised by `src/plugins/memory-provider-runtime.test.ts` / `memory-runtime.test.ts` / `loader.gateway-bindings.test.ts`) against the actual compiled plugin manifest and `openclaw.plugin.json`, with real `plugins.slots.memory`/`plugins.entries.*` config and a real staging Postgres | Areas 1, 2, 10, 12 — anything claiming "the host resolves to our plugin", which hand-built registration objects cannot prove |
| Adversarial | Fault injection: wrong-typed config values, Postgres stopped, pgvector extension absent, unknown slot id, mixed-embedding-model fixture | Areas 4, 11 |
| Parity | Side-by-side: same query/session fixture run through live memory-core (slot flipped to memory-core) and through the new plugin (slot flipped to it), diffing shape and, where specified, content | Areas 10, 12 |
| Staging DB | `nova-staging@localhost` only, throwaway schemas per test run | All Postgres-touching tests |

**CI matrix requirement:** every integration-layer test in this document runs twice in CI — once against `/home/nova/nova-openclaw-production` (v2026.11.10) and once against the `reapply/v2026.12.2` mirror — because the contract surfaces cited here (capability merge, dreaming-sidecar authorization, hardcoded tool-name checks, MemoryProviderHandle shape enforcement) are host-version-specific source, not a published/versioned SDK contract. A test that only runs against 11.10 provides no evidence about 12.2 drift. Unit-layer tests that only exercise the plugin's own code (no host source) run once. This is marked per test case as **CI: dual** vs **CI: single**.

---
## Area 1 — Slot contract (manifest, tool names, provider shape, lane-1 engagement, health)

**Covers:** A1, A2, A3, A4, A5, A7, A8, A14, A17, A18, A19, B1, B4, B5, B6, B7, B10

### TC-430-001: Manifest declares `kind: "memory"` and a valid `cliCommands` entry
**Type:** unit | **CI:** single
Load the compiled `openclaw.plugin.json` and assert `kind` includes `"memory"`, a `cliCommands` entry named `"memory"` with `hasSubcommands: true` exists, and `configSchema` validates against the host's plugin-manifest JSON-schema loader (reuse the loader memory-core/memory-lancedb already pass). Covers A17, A19.
**Pass:** manifest loads without the host logging a manifest-validation warning.

### TC-430-002: `memory_search` tool is registered under that exact name
**Type:** integration (real plugin loading) | **CI:** dual
Boot the gateway with `plugins.slots.memory` = the new plugin. Enumerate registered tools for an authenticated agent session and assert a tool literally named `memory_search` exists (not `memory_recall` or any synonym — this is a deliberate deviation from the memory-lancedb precedent, which registers `memory_recall`/`memory_store`/`memory_forget` instead and as a result never engages `core-tool-facts.ts`, `tool-surface-plan.ts`, `status-reactions.ts`, or `doctor-memory-search.ts`). Covers A1.
**Pass:** tool name is exactly `memory_search`.

### TC-430-003: `memory_get` tool is registered under that exact name
**Type:** integration | **CI:** dual
Same harness as TC-430-002, asserting `memory_get`. Covers A2.

### TC-430-004: `registerMemoryCapability` payload shape matches `MemoryPluginCapability`
**Type:** unit (type-level) + integration (runtime) | **CI:** dual
Compile the plugin against the real `src/plugins/registry-contribution-types.ts` type (`MemoryPluginCapability`, lines ~325-339) so a drifted field name fails `tsc`. At runtime, capture the object passed to `api.registerMemoryCapability` during boot and assert every key the Final Design commits to is present as an own-enumerable key on the object (not merely `undefined` via optional chaining elsewhere): `providerRuntime`, `runtime`, `promptBuilder`, `providerFlushPlanResolver`, `recallToolNames`, `deterministicRecallToolName`, `supportsPrivateTranscriptRecall`, `publicArtifacts`. Covers A4, and is the positive half of the Area 2 "every key present" requirement — listed here because it is a slot-contract-shape test, cross-referenced from TC-430-011.
**Pass:** `Object.keys(capturedCapability)` is a superset of the eight names above.

### TC-430-005: `providerRuntime.open()` returns a conformant `MemoryProviderHandle`
**Type:** integration | **CI:** dual
Call `capability.providerRuntime.open(params)` with a real caller context for an authorized agent. Assert the host's own shape-enforcement path accepts it without throwing (`src/plugins/memory-runtime.ts:260-280` throws if `search`/`get`/`health`/`close` are not functions, or if `capabilities.candidates` disagrees with the presence of a `candidates()` method). Separately, directly assert `typeof provider.search === "function"`, `typeof provider.get === "function"`, `typeof provider.health === "function"`, `typeof provider.close === "function"`, and that `provider.capabilities` is a plain object matching `MemoryProviderCapabilities` (`src/plugins/memory-provider-runtime-types.ts:69-89`). Covers A5.
**Pass:** no host-thrown shape error; all four required methods present and callable.

### TC-430-006: `health()` answers for every authenticated caller purpose, including host authority
**Type:** integration | **CI:** dual
Call `provider.health()` under three caller contexts: (a) a normal agent session authority, (b) host authority with purpose `"status"`, (c) a second agent's authority. Per the contract comment in `src/plugins/memory-provider-runtime-types.ts:59-67`, `health` "must be answerable for every authenticated caller, including host authority with the `status` purpose; `search`/`get` may deny." Covers A18.
**Pass:** (a) and (b) both resolve to a well-formed `MemoryHealth` object without throwing or denying; (c) may differ in content but must not throw.

### TC-430-007: `recallToolNames` + `deterministicRecallToolName` make active-memory lane-1 engage
**Type:** integration | **CI:** dual
With the plugin as slot owner, drive a scripted conversation turn containing a lane-1 trigger phrase. Assert `active-memory` does **not** log `reason=no-recall-tools` (`extensions/active-memory/index.ts:394-440`) and that the deterministic tool actually invoked matches `deterministicRecallToolName` (expected: `"memory_search"`). Covers A7, B1.
**Pass:** lane-1 fires; invoked tool name equals `memory_search`.

### TC-430-008: `supportsPrivateTranscriptRecall: true` enables "Remember across conversations"
**Type:** integration | **CI:** dual
With a session flagged for private-transcript recall, assert `active-memory` does not emit its one-time "Remember across conversations... disabled" warning (`extensions/active-memory/index.ts:521-538`) and that a cross-session recall attempt is actually issued. Covers A8, B1.

### TC-430-009: Doctor's "Remember across conversations" check passes against the exact tool name
**Type:** integration | **CI:** dual
Run `openclaw doctor` (or the targeted check function) with the plugin as slot owner and active-memory recall enabled. Assert the doctor does **not** emit the "...Active Memory does not allow memory_search" misdiagnosis (`src/commands/doctor-memory-search.ts:130-215`, hardcoded string check at line ~140/209). Covers B4.
**Pass:** no false-negative doctor warning.

### TC-430-010: Ollama-tools-mode fallback catalog includes the plugin's memory tools
**Type:** integration | **CI:** dual
Force the agent into the minimal/Ollama-tools tool-surface mode (`src/agents/tool-surface-plan.ts:150`, which hardcodes a literal catalog `["message","web_search","web_fetch","memory_search","memory_get"]`). Assert the resulting tool surface includes the plugin's `memory_search`/`memory_get`. Covers B5.
**Pass:** both names present in the minimal catalog for this mode.

### TC-430-011: Status-reaction emoji mapping fires for the plugin's tools (cosmetic, non-blocking)
**Type:** integration | **CI:** single
Trigger a `memory_search` tool call on a channel that supports status reactions (e.g. Discord). Assert the 🧠 reaction fires per `src/channels/status-reactions.ts:60-61`. Covers B6.
**Pass:** reaction fires; failure here does not block release (SHOULD, cosmetic) but is reported.

### TC-430-012: Core-tool-facts replay classification exists for these exact tool names
**Type:** unit (table lookup) | **CI:** single
Assert `src/agents/core-tool-facts.ts:96-97` already has entries for `"memory_search"` (`pluginBuilt: true`) and `"memory_get"` (`replay: "both", pluginBuilt: true`) — i.e. confirm reuse of memory-core's existing table entries is valid because the names are unchanged, so no host-table update is required for this plugin. Covers B7.
**Pass:** entries exist and apply by name match; flag to I)ruid only if the table is ever keyed by plugin id rather than tool name (not expected from source read).

---
## Area 2 — NO FALL-THROUGH: dreaming-sidecar suppression and capability-merge isolation

**Covers:** A4, A6, A7, A9, A10, A12, A14, A20 (regression-only), B2, B3, B8, B9, B13

This is the area the Step-2 inventory flagged as the headline risk (Finding §0): memory-core's dreaming-sidecar path and the capability-merge fall-through could silently undermine AC2 even with a slot flip. The Judge verdict confirmed the mechanism (rulings A-C) and confirmed the deployed config (slot flip + `dreaming.enabled: false`) closes it — these tests exist to prove that in the *actual built artifact*, not to re-derive the mechanism.

### TC-430-013: memory-core is absent from the resolved startup plugin plan
**Type:** integration (real plugin loading) | **CI:** dual
With the deployed config (`plugins.slots.memory = <nova-mind-plugin-id>`, `plugins.entries.<nova-mind-plugin-id>.config.dreaming.enabled = false`), call the host's startup-plan resolver (the function exercised by `src/plugins/gateway-startup-plugin-plan.memory-sidecar.test.ts`) and assert `"memory-core"` is **not** in the resolved `pluginIds` list. Covers A12, B8.
**Pass:** `pluginIds` excludes `"memory-core"`.

### TC-430-014: `memory-core:memory-dreaming-promotion` cron job is removed, not merely unscheduled
**Type:** integration | **CI:** dual
Seed a stale `memory-core:memory-dreaming-promotion` cron row (simulating a prior memory-core deployment) and run the Gateway's cron reconciliation (`src/gateway/server-cron-memory-dreaming-jobs.ts:19-66`) under the deployed config. Assert the job is deleted (matched by `declarationKey`), not just skipped. Covers A12, B13.
**Pass:** job row absent after reconciliation; `openclaw doctor --fix` run afterward reports no orphaned memory-dreaming job.

### TC-430-015 (POSITIVE, full declaration): every capability key the plugin owns is present on its own registration object
**Type:** integration | **CI:** dual
Duplicate of the assertion in TC-430-004, re-run here specifically with memory-core present-but-would-be-sidecar-eligible in the plugin registry (i.e. memory-core's extension is installed/loadable but excluded by TC-430-013's result) to prove the full-declaration defense is doing real work, not merely absent because memory-core never loaded for unrelated reasons (e.g. not installed at all in this environment). Covers A4, A6, A7, A9, A10.
**Pass:** same as TC-430-004, under a harness where memory-core's package is actually present on disk.

### TC-430-016 (NEGATIVE — proves the guard is meaningful): an *omitted* capability key DOES fall through to memory-core's sidecar value
**Type:** integration (real plugin loading, host source, deliberately degraded fixture) | **CI:** dual
This is the control experiment for TC-430-013/014/015. Build a deliberately **incomplete** test-double registration (a fixture plugin, not the real nova-mind plugin) that calls `api.registerMemoryCapability` with `memorySlotSelected`-equivalent ownership but **omits** the `promptBuilder` key entirely (not set to `undefined` — the key itself absent from the object literal). Boot the gateway with this fixture as slot owner and memory-core present with `dreaming.enabled` left at its default (true) in `plugins.entries.memory-core.config` (i.e. the sidecar-authorized state per ruling A's inverse). Assert:
  (a) memory-core **is** resolved into the startup plugin plan as a dreaming sidecar (contrast with TC-430-013),
  (b) the *effective* merged registration's `promptBuilder` is memory-core's own prompt builder (identity-checked, e.g. by a marker string memory-core's builder emits), not the fixture's (which has none) nor `undefined`.
Covers C's "omitted key falls through" half directly, and is the proof-of-meaningfulness for every "X key is present" assertion elsewhere in this document — without this test, TC-430-004/015 would only prove the key exists, not that its absence would have mattered.
**Pass:** (a) `"memory-core"` present in `pluginIds`; (b) effective `promptBuilder` is identifiably memory-core's, not the fixture's.
**Note:** this test intentionally uses a throwaway fixture plugin, not the shipped nova-mind plugin, because the shipped plugin (by design, per TC-430-004/015) never has an omitted key to observe falling through. Keep this fixture in `tests/fixtures/` and do not let it rot — it is the only test that would catch a future regression where a key is accidentally dropped from the real registration.

### TC-430-017: CLI `openclaw memory status` resolves to the new plugin, not memory-core's legacy runtime
**Type:** integration | **CI:** dual
Run `openclaw memory status` under the deployed config with memory-core's package present on disk (same sidecar-eligible environment as TC-430-015). Assert the reported backend/plugin identity in the status output is the nova-mind plugin, and that `getActiveMemorySearchManagerCore`/`getActiveMemoryProviderCore` (`src/plugins/memory-runtime.ts:255,308`) resolve `providerRuntime`-native, not legacy `runtime`-backed against memory-core's on-disk index. Covers B8.

### TC-430-018: CLI `openclaw memory search <query>` returns results from the pgvector DB, not memory-core's file index
**Type:** integration | **CI:** dual
Seed a fact only in the nova-mind Postgres DB (not in any memory-core on-disk file) and one only in a leftover memory-core on-disk file (simulating a not-yet-cleaned migration artifact). Run the CLI search. Assert the Postgres-only fact is returned and the file-only fact is not. Covers B8, A14.

### TC-430-019: active-memory's recall lane resolves to the new plugin end-to-end under the sidecar-eligible environment
**Type:** integration | **CI:** dual
Repeat TC-430-007/008 but specifically in the sidecar-eligible environment (memory-core package present, deployed config applied). Covers B1 under adversarial-environment conditions, not just a clean-room one.

### TC-430-020: compaction's pre-flush plan resolves to the plugin's `providerFlushPlanResolver`, not memory-core's file-based plan
**Type:** integration | **CI:** dual
Trigger a compaction pre-flush under the sidecar-eligible environment. Assert `resolveMemoryFlushPlanForRun` (`src/auto-reply/reply/memory-flush-plan.ts:68-110`) returns a tools-arm plan pointing at the plugin's own persistence path, and that no workspace file write targets memory-core's legacy flush file path. Covers B3, A10.

### TC-430-021: memory-wiki's corpus bridge resolves to the new plugin as the native provider
**Type:** integration | **CI:** dual
With memory-wiki installed and the deployed config applied (sidecar-eligible environment), issue a `wiki_*` query that should blend in live memory results. Assert `isActiveMemoryProviderNative()`/`getActiveMemoryProvider()` (`extensions/memory-wiki/src/query-memory-provider.ts`) resolve the nova-mind plugin's provider, and that blended results include a Postgres-sourced fact seeded only in the nova-mind DB. Covers B2.

### TC-430-022: `plugins.slots.memory = "none"` leaves the plugin fully unloaded with no partial state
**Type:** integration | **CI:** dual
Set the slot to `"none"` (not the nova-mind plugin id). Assert: `memory_search`/`memory_get` tools are absent from the tool surface; `openclaw memory status` reports "memory plugin unavailable"; active-memory lane-1/private-transcript recall both report absence rather than erroring; the host's `/new`/`/reset` daily-note bootstrap load (host-owned, `src/agents/bootstrap-files.ts`) still works unaffected, since it reads workspace files directly and does not depend on the memory slot. Covers B9, and regression-confirms A20 is genuinely host-owned and not silently dependent on a loaded memory plugin.
**Pass:** no tool surface entries, clean "unavailable" reporting, no crash; daily-note bootstrap still loads `USER.md`/`MEMORY.md`/dated notes.

---
## Area 3 — Audience, authority, and provenance isolation

**Covers:** A21, and is the security-critical complement to A5/A18.

The host does not scope search/get results on the provider's behalf (`src/plugins/memory-audience.ts`, `src/plugins/memory-provider-types.ts:11-29`). Every isolation guarantee below is the plugin's own responsibility; these tests exist because a provider that ignores `authority`/`context.assertCurrent()` can leak cross-session or cross-agent private data with no host-side backstop.

### TC-430-023: `owner-private` audience never returns another conversation's rows
**Type:** integration | **CI:** dual
Seed two private facts under the same agent but two distinct conversation/session ids, one marked owner-private to session A. Call `provider.search()`/`get()` with session B's authority. Assert session A's owner-private fact is never returned to session B.
**Pass:** zero leakage across 50 randomized session-pair trials.

### TC-430-024: `conversation` audience correctly scopes to the requesting conversation only
**Type:** integration | **CI:** dual
Seed facts tagged to two different conversations under `audience.kind === "conversation"`. Assert a caller in conversation X only ever sees conversation X's facts.

### TC-430-025: cross-agent isolation — agent B's authority never resolves agent A's `<agent>_memory` database
**Type:** integration | **CI:** dual
With two per-agent databases live (`nova_memory`, `newhart_memory`), call the provider under newhart's authority and assert zero rows originate from `nova_memory` (verify both by content marker and by asserting the underlying DB connection/pool used matches newhart's resolved DSN). Overlaps with Area 4 but tested here specifically as an authority-leakage check rather than a config-resolution check.

### TC-430-026: `context.assertCurrent()` is re-checked after every `await` boundary inside `search`/`get`
**Type:** unit (instrumented provider) + integration | **CI:** dual
Wrap `context.assertCurrent` with a call-counter in a controlled harness. Issue a `search()` call whose implementation awaits the DB round-trip, and assert `assertCurrent` is invoked both before the first I/O and again after the await resolves (not cached once at entry). Then simulate the authority going stale mid-flight (e.g. the owning session resets) and assert the provider aborts rather than returning results computed under the stale authority.
**Pass:** `assertCurrent` call count ≥ 2 for any `search`/`get` spanning ≥1 await; stale-authority mid-flight case returns a denial, not stale data.

### TC-430-027: raw audience object is never cached/reused across an `await` without re-validation
**Type:** unit (static/code-review-backed check + runtime probe) | **CI:** single
Static check: grep the plugin's provider implementation for any variable holding `context.authority`/`audience` that is read, `await`-ed over, then used again without an intervening `assertCurrent()` call. Runtime probe: rapid-fire two overlapping `search()` calls for different sessions sharing one connection-pool worker and assert no response is attributable to the other call's audience.

### TC-430-028: protected/private transcript content is not surfaced to a non-owning caller even via the deterministic recall tool
**Type:** integration | **CI:** dual
Store a fact derived from a private-transcript source (per AC's private-transcript-recall feature). Issue `memory_search` from a different, non-owning session. Assert the private-sourced fact is excluded, mirroring memory-core's `supportsPrivateTranscriptRecall` behavior for the owning session only.

### TC-430-029: `health()` under a stripped-down/anonymous authority does not leak tenant identity
**Type:** integration | **CI:** dual
Call `health()` with host authority purpose `"status"` and assert the response contains no per-conversation or per-user content, only aggregate/operational fields (counts, connectivity, last-maintenance-run timestamp). Covers the "search/get may deny, health may not" asymmetry from A18 without violating privacy.

---
## Area 4 — Per-agent database resolution and fixed embedding model

**Covers:** AC4 (per-agent DBs), AC1 (snowflake-arctic-embed2, no fallback), A19.

### TC-430-030: NOVA resolves to `nova_memory`
**Type:** integration | **CI:** dual
Boot the plugin under NOVA's agent context. Assert the resolved Postgres DSN/database name is `nova_memory` (or the config-declared equivalent) and that a `memory_search` call only ever queries that database.

### TC-430-031: each peer agent resolves to its own `<agent>_memory` database
**Type:** integration | **CI:** dual
Parametrized over the canary peers named in the Final Design rollout (newhart, graybeard, victoria). For each, assert resolution to `newhart_memory`, `graybeard_memory`, `victoria_memory` respectively, with no cross-talk (reuse TC-430-025's isolation assertion per pair).

### TC-430-032: an agent with no provisioned database fails closed with a clear, non-crashing error
**Type:** adversarial | **CI:** dual
Configure an agent id that has no corresponding `<agent>_memory` database (not yet provisioned). Call `provider.health()` and `memory_search`. Assert: no gateway crash; `health()` reports an unhealthy/unavailable state rather than throwing; `memory_search` returns a graceful tool-error result the agent loop can recover from (matches the host's general expectation that tool calls degrade, not crash the turn).

### TC-430-033: database connection string / agent-to-DB mapping is read from declared config, not inferred/hardcoded
**Type:** unit | **CI:** single
Assert the plugin's config schema (A19) declares the agent-to-database mapping (or a deterministic naming convention plus an override map) as a first-class config key, so operators/doctor can audit it without reading source.

### TC-430-034: embedding model is pinned to snowflake-arctic-embed2 with no runtime fallback path
**Type:** unit | **CI:** single
Static/code check: assert there is no conditional branch in the embedding-client code path that selects a different model on error, missing-config, or any other condition. The only states are "use snowflake-arctic-embed2" or "fail".

### TC-430-035 (adversarial, mixed-model fixture): vectors produced under a different embedding model are rejected, not silently compared
**Type:** adversarial, integration | **CI:** dual
Seed the pgvector table directly (bypassing the plugin) with a row whose embedding vector was produced by a different model/dimensionality than snowflake-arctic-embed2 (a deliberately mixed-model fixture). Run `memory_search`. Assert the plugin either (a) rejects/skips the mismatched-dimension row with a logged integrity warning, or (b) fails the query loudly if dimension mismatch would otherwise corrupt the cosine-distance math — either is acceptable, but **silently returning a nonsense-ranked result that blends incompatible vector spaces is not**.
**Pass:** no silent blending of incompatible embedding spaces; either explicit rejection or explicit loud failure, with a log line identifying the offending row.

### TC-430-036: embedding client failure (model unreachable) fails the search/ingest call rather than falling back to keyword-only silently without signaling degraded mode
**Type:** adversarial | **CI:** dual
Simulate the embedding backend being unreachable. Assert `memory_search` either fails explicitly or clearly flags the result set as keyword-only-degraded (not silently presented as a full hybrid result) — ties to Area 5's hybrid-ranking contract: a caller must be able to tell when the vector half of the hybrid didn't run.

### TC-430-037: per-agent isolation holds under concurrent load (no connection-pool cross-wiring)
**Type:** integration, load | **CI:** dual
Fire concurrent `memory_search` calls for 3 different agents simultaneously against a shared connection-pool implementation. Assert no response for agent X ever contains agent Y's rows (stress variant of TC-430-025).

---
## Area 5 — `memory_search` hybrid ranking with `memory_type_priorities`

**Covers:** AC1 (hybrid pgvector + keyword weighted by `memory_type_priorities`).

### TC-430-038: non-identity `memory_type_priorities` weighting changes result order versus unweighted baseline
**Type:** unit (ranking function, isolated) | **CI:** single
Configure `memory_type_priorities` with deliberately non-identity weights (e.g. `{lesson: 3.0, entity_fact: 1.0, episodic: 0.5}` — not all equal, per explicit instruction). Run the same query against a fixed fixture set spanning all three types with comparable raw relevance scores. Assert the returned order differs from the unweighted (all-1.0) baseline in the direction the weights imply (lesson-type hits rank above episodic-type hits of similar raw score).
**Pass:** ranking order is demonstrably weight-sensitive, not just vector-similarity-sensitive.

### TC-430-039: weighting combines with, not replaces, vector + keyword relevance
**Type:** unit | **CI:** single
Construct a case where a low-priority-type row has much higher raw relevance than a high-priority-type row. Assert the weighting does not blindly force type-priority order regardless of relevance — verify the combination function (e.g. `score = relevance * typeWeight`, or documented equivalent) with a few hand-computed examples.

### TC-430-040: hybrid search returns results when only the keyword path matches (vector miss)
**Type:** integration | **CI:** dual
Seed a fact with an exact keyword match but a semantically distant embedding from the query. Assert it is still surfaced (possibly lower-ranked) — i.e. the hybrid search didn't become vector-only in practice.

### TC-430-041: hybrid search returns results when only the vector path matches (keyword miss)
**Type:** integration | **CI:** dual
Inverse of TC-430-040: semantically close but no shared keyword tokens. Assert surfaced.

### TC-430-042: `memory_type_priorities` is read from the plugin's own config (not hardcoded), confirmed by changing it at runtime/redeploy and observing ranking shift
**Type:** integration | **CI:** dual
Change the configured weights between two otherwise-identical queries against the same fixture and assert the ranking order changes accordingly — proves the weights are live config, not a baked-in constant matching the issue text coincidentally.

### TC-430-043: zero/undeclared weight for a type does not crash and has a defined behavior (documented default, not silent exclusion)
**Type:** adversarial | **CI:** single
Omit one memory type from `memory_type_priorities`. Assert the plugin applies a documented default weight (e.g. 1.0) rather than crashing or silently excluding that type's rows entirely.

---

## Area 6 — `intent` tool parity with memory-core's contract, backed by nova_memory

**Covers:** A3, Judge ruling D.

### TC-430-044: `intent` tool is registered by the new plugin (not silently lost when memory-core is unloaded)
**Type:** integration | **CI:** dual
With the deployed config (memory-core fully unloaded per Area 2), assert an `intent` tool is present in the tool surface. Without this, standing intents would silently disappear for every agent on cutover — not called out in any AC explicitly, which is itself flagged in Open Questions below.

### TC-430-045: `intent` create/list/cancel actions match memory-core's existing contract shape
**Type:** unit (schema diff) | **CI:** single
Diff the new plugin's `intent` tool input/output schema against memory-core's (`extensions/memory-core/index.ts:364-371` and its contract types). Assert no breaking shape change for existing callers (agent loop code that calls `intent` doesn't need to change).

### TC-430-046: intents created pre-cutover (stored by memory-core) remain readable/listable after cutover to the new plugin
**Type:** integration, migration | **CI:** dual
Seed intents via memory-core, flip the slot, assert `intent` `list` from the new plugin still surfaces them (requires either a one-time data migration into `nova_memory` or the new plugin reading memory-core's legacy intent store — whichever the implementation chooses must be explicit; see Open Questions).

### TC-430-047: intent data is persisted in `nova_memory` (or the resolved per-agent DB), not a separate/undeclared store
**Type:** integration | **CI:** dual
Create an intent via the new plugin's tool and assert the row lands in the per-agent Postgres database resolved per Area 4, not in an on-disk file or a separate undeclared database.

### TC-430-048: `intent` tool respects per-agent isolation (agent A cannot list/cancel agent B's intents)
**Type:** integration | **CI:** dual
Cross-agent variant of TC-430-025 applied to the `intent` tool specifically.

---
## Area 7 — Maintenance scheduler: idempotent ownership, four ordered passes, no on-disk writes, slash-command control

**Covers:** AC2, A12, A15, A16 (explicitly marked untestable/N-A below).

### TC-430-049: the plugin's maintenance job is registered under its own idempotent ownership key, distinct from memory-core's
**Type:** integration | **CI:** dual
Assert the scheduled job's declaration key (or equivalent ownership tag) is plugin-specific (e.g. `<plugin-id>:memory-maintenance`), not `memory-core:memory-dreaming-promotion`, so the Gateway's existing cron reconciliation (`server-cron-memory-dreaming-jobs.ts`) never mistakes one for the other in either direction.

### TC-430-050: re-running job registration at every gateway boot does not create duplicate jobs
**Type:** integration | **CI:** dual
Boot the gateway 3 times in a row with the same config. Assert exactly one scheduled job exists after each boot (idempotent upsert by declaration key, not append).

### TC-430-051: the four maintenance passes execute in the documented order: sweep → dedupe/consolidate → theme reflection → promotion
**Type:** integration | **CI:** dual
Instrument the maintenance run with pass-start/pass-end markers. Seed fixture data that would produce an observable effect from each pass (new unswept messages, duplicate near-identical facts, a recurring theme across multiple sessions, a promotable durable fact). Run one maintenance cycle and assert the four passes execute in that exact order every time, and that a later pass can see the previous pass's output within the same run (e.g. promotion sees facts the dedupe pass just consolidated).
**Pass:** ordered marker sequence sweep, dedupe, reflect, promote; cross-pass visibility confirmed for at least one pair.

### TC-430-052: pass 1 (missed-message sweep) covers both directions — inbound and outbound
**Type:** integration | **CI:** dual
Seed both an inbound message never extracted and an outbound (`message_sent`-sourced, see Area 9) message never extracted. Run pass 1. Assert both are swept and extracted, not just inbound (the historical #748 defect direction).

### TC-430-053: pass 2 (dedupe/consolidate) merges near-duplicate facts without data loss
**Type:** integration | **CI:** dual
Seed two near-identical `entity_facts` rows (same entity/key, slightly different value/confidence) produced by repeated extraction. Run pass 2. Assert they are merged/consolidated into one row (or explicitly linked) with provenance preserved (both `source_channel_transcript_id` pointers retained in some form, consistent with the existing `entity_facts` schema's `extraction_count` column), not silently dropped.

### TC-430-054: pass 3 (theme reflection) produces a recorded reflection artifact, scoped correctly
**Type:** integration | **CI:** dual
Seed multiple sessions/messages sharing a recurring theme. Run pass 3. Assert a reflection record is produced and is attributable to the correct agent/audience (ties to Area 3 isolation — a theme reflection must not blend cross-agent content).

### TC-430-055: pass 4 (promotion) writes to `lessons` and/or `entity_facts` with `durability`/`confidence` populated correctly
**Type:** integration | **CI:** dual
Seed a fact pattern that should be promoted (per the plugin's promotion criteria). Run pass 4. Assert a row lands in `lessons` (columns: `lesson`, `context`, `source`, `confidence`, `learned_by`) or `entity_facts` (with `durability` set appropriately, e.g. `'long_term'`) as the content warrants, matching the real schema at `database/schema.sql` (lessons table ~line 6326, entity_facts ~line 1087).

### TC-430-056: no maintenance pass writes to on-disk `MEMORY.md`/`DREAMS.md`/`memory/*.md`
**Type:** integration, filesystem-watch | **CI:** dual
Watch the workspace filesystem (mtime + content hash) for `MEMORY.md`, `DREAMS.md`, and every file under `memory/*.md` across a full 4-pass maintenance run. Assert zero writes. This is the direct regression test for the Step-2 §0 finding and the core of AC2's "nothing writes the on-disk files" requirement.
**Pass:** zero filesystem mutations to those paths across the run.

### TC-430-057: `/dreaming status` reports the plugin's own maintenance state, not memory-core's
**Type:** integration | **CI:** dual
Run `/dreaming status` post-cutover. Assert the reported last-run time/pass summary reflects the new plugin's maintenance job, not a stale memory-core-sourced status.

### TC-430-058: `/dreaming off` then `/dreaming on` actually stops and restarts the plugin's own scheduled job
**Type:** integration | **CI:** dual
Toggle off, assert no maintenance run occurs over a window where one would otherwise be due; toggle on, assert the next scheduled run occurs normally.

### TC-430-059: doctor's `stateMigrations` contract — explicitly marked N/A for this plugin, with rationale
**Type:** N/A (documentation check only) | **CI:** none
No test: the plugin has no legacy on-disk state to migrate (it is a clean new implementation, not an on-disk-format upgrade of memory-core). Assert only that the manifest does **not** declare a `doctorContract.stateMigrations` array that would falsely imply migration support, or if declared for forward-compatibility, that it is an empty array. Covers A16 as explicitly out of scope — see "Untestable / out-of-scope items" below.

---
## Area 8 — `providerFlushPlanResolver` tools-arm: pre-compaction flush persists to the DB

**Covers:** A10, B3.

### TC-430-060: pre-compaction flush trigger invokes the plugin's tools-arm plan, not a workspace-file plan
**Type:** integration | **CI:** dual
Drive a conversation to the compaction threshold. Assert `resolveMemoryFlushPlanForRun`/`resolveMemoryFlushPlan` (`src/auto-reply/reply/memory-flush-plan.ts:68-110`) selects a `MemoryFlushToolsPlan` (tool-call based) sourced from the plugin's `providerFlushPlanResolver`, not a `MemoryFlushFilePlanDraft` targeting a workspace file.

### TC-430-061: retried/partial tools-arm flush does not duplicate flushed content
**Type:** adversarial | **CI:** dual
Simulate a tools-arm flush plan where one constituent tool call succeeds and the retry logic re-attempts the whole plan. Assert the already-persisted content is not duplicated in the DB (dedupe/idempotency at the persistence layer, not just at the tool-invocation layer).

### TC-430-062: content flushed pre-compaction is durably queryable afterward via `memory_search`
**Type:** integration | **CI:** dual
After a flush-triggered compaction, issue a `memory_search` for the flushed content in a fresh session. Assert it is retrievable — proves the tools-arm plan actually persisted to Postgres, not just executed a no-op tool call.

### TC-430-063: flush plan resolution is skipped cleanly when the plugin doesn't currently own the slot (e.g. mid-rollback)
**Type:** integration | **CI:** dual
With `selectedSlotOwner` unset/different, assert `memory-flush-plan.ts`'s existing guard ("logs+skips if `!resolution.selectedSlotOwner`") behaves as today — compaction proceeds without a flush attempt, no error. Confirms no regression to this pre-existing host guard.

### TC-430-064: a flush failure (DB unreachable at flush time) does not block or corrupt compaction itself
**Type:** adversarial | **CI:** dual
Simulate Postgres unreachability exactly at the flush step. Assert compaction still completes (with the turn's content simply not flushed to memory), and the failure is logged, not silently swallowed with no trace.

---
## Area 9 — nova-mind#748 prerequisite: outbound message capture via `message_sent`

**Covers:** #748 (Discord/message-tool/agent_chat outbound capture, success:false handling, dedupe, `channel_sessions.message_count` defect). This is a prerequisite for Area 7's pass-1 "both directions" sweep and is tested independently because it is a distinct, independently-landable fix.

### TC-430-065: outbound Discord replies produce a `channel_transcripts` row with `role = 'assistant'`
**Type:** integration | **CI:** dual
Send a reply via the Discord channel adapter. Assert a new `channel_transcripts` row is written with `role = 'assistant'`, correct `session_id`, and `external_message_id` populated (schema: `memory/migrations/067_channel_sessions_transcripts.sql` — today this column exists but, per the #748 defect, zero assistant rows exist in production; this test is the direct regression guard).

### TC-430-066: replies sent via the `message` tool (not the channel adapter's own send path) are also captured
**Type:** integration | **CI:** dual
Issue a reply through the `message` tool directly (the #748-cited 09:38Z false-resume-wake scenario for #game-design). Assert `message_sent` fires (`src/infra/outbound/message-sent-hook.ts`) and a `channel_transcripts` row is written, exactly as for the native adapter path.

### TC-430-067: `agent_chat` sends are verified to fire — or not — `message_sent`, and handled accordingly
**Type:** integration, exploratory-then-fixed | **CI:** dual
Per the Final Design, `agent_chat` coverage was explicitly "unverified — must verify during implementation." First sub-test: send via `agent_chat_send` and observe whether `message_sent` fires. If it does not, this test case becomes a documented gap (see Open Questions) rather than a pass/fail; if it does, assert the same `channel_transcripts` capture as TC-430-065/066.
**Pass:** either (a) hook fires and row is captured, or (b) hook does not fire and the gap is explicitly filed as a follow-up issue rather than silently left untested — this test case does not close as "done" until one of those two outcomes is recorded.

### TC-430-068: a failed send (`success: false`) is still captured, tagged as failed, and does not falsely mark the thread "answered"
**Type:** integration | **CI:** dual
Force a send failure (e.g. invalid channel/permission error) so `message_sent` fires with `success: false` and an `error` field (`MessageSentEvent` shape, `message-sent-hook.ts`). Assert: (a) the event is still captured in some form (not dropped), (b) it is distinguishable from a successful send (e.g. not inserted as a normal `role='assistant'` row that would satisfy the proactive-gate-check's "answered" condition when nothing was actually delivered), consistent with the Final Design's "success:false handling" requirement.

### TC-430-069: outbound capture dedupes against the corresponding inbound row and does not double-count
**Type:** integration | **CI:** dual
For a request/reply pair in one session, assert exactly one inbound (`role='user'`) and one outbound (`role='assistant'`) row exist, using the existing unique index `(session_id, external_message_id)` (`memory/migrations/067_channel_sessions_transcripts.sql`) as the dedupe key — i.e. a retried/duplicate delivery of the same outbound message must not create a second row.

### TC-430-070: retried outbound delivery (same logical message, redelivered) does not create a duplicate `channel_transcripts` row
**Type:** adversarial | **CI:** dual
Simulate `message_sent` firing twice for the same `messageId` (e.g. a transient retry at the channel-adapter layer). Assert only one row results, enforced by the unique index, with the second insert handled as an upsert/no-op rather than an unhandled constraint-violation error bubbling up.

### TC-430-071: `channel_sessions.message_count` increments correctly for both inbound and outbound messages
**Type:** integration | **CI:** dual
Direct regression test for the #748-noted "`message_count` is 0 on populated sessions" defect. Send a sequence of N inbound and M outbound messages in one session. Assert `channel_sessions.message_count` equals `N + M` after the sequence (not 0, not just inbound-only).

### TC-430-072: proactive-gate-check's `_session_tail_flags` no longer flags an answered thread as `unanswered_user`
**Type:** integration, end-to-end | **CI:** dual
Reproduce the exact #748 scenario: a channel where the last row was previously `role='user'` only because no assistant row was ever written. After this fix, send a reply and assert the tail-flag check (the logic described in #748 as `proactive-gate-check.py` step 2, nova-workspace) sees a trailing `role='assistant'` row and does not flag `unanswered_user`. This test lives in nova-mind's integration suite as a consumer-side regression check even though `proactive-gate-check.py` itself is in `nova-workspace`; coordinate the fixture/schema expectations with that repo's owners if the check script needs a parallel update.

### TC-430-073: dashboard/webchat replies — explicitly documented as an unclosed gap, not silently passing
**Type:** N/A (documentation/follow-up check) | **CI:** none
Per the Final Design, dashboard/webchat replies fire no `message_sent`-equivalent hook today. Assert only that this is explicitly tracked as a follow-up issue reference in the plugin's own README/CHANGELOG, not implied as covered by Area 9's other tests. See "Untestable / out-of-scope items."

---
## Area 10 — Rollback: slot flip back to memory-core restores behavior without data loss

**Covers:** AC5, and the tension flagged in Step-2 §0 between "memory-core available for rollback" and "memory-core fully suppressed as sidecar."

### TC-430-074: flipping `plugins.slots.memory` back to `memory-core` restores memory-core's tools and prompt section
**Type:** integration, parity | **CI:** dual
Starting from the deployed config, flip the slot back to `memory-core` (leaving the nova-mind plugin installed but non-owning). Assert `memory_search`/`memory_get` now resolve to memory-core's own implementation (not the nova-mind plugin's, even though both declare the same tool names — confirm via a memory-core-only marker in the response, e.g. its on-disk-file provenance field), and that memory-core's `promptBuilder`/prompt section reappears.

### TC-430-075: rollback does not require reinstalling or rebuilding memory-core — it activates from its already-present package
**Type:** integration | **CI:** dual
With memory-core's package left installed (not removed during the nova-mind rollout, per the rollout plan's implicit assumption), assert the slot flip alone (config-only change) is sufficient — no plugin (re)installation step is needed for rollback to take effect at next gateway restart/reload.

### TC-430-076: rollback does NOT lose data accumulated by the nova-mind plugin while it owned the slot
**Type:** integration, data-integrity | **CI:** dual
Accumulate facts/lessons/intents via the nova-mind plugin, flip back to memory-core, and assert: (a) the nova-mind Postgres data is untouched (still present, queryable directly against the DB even though memory-core's tools can't see it), (b) the rollback is explicitly understood as "memory-core resumes its own on-disk-backed view," not a data migration — i.e. memory-core after rollback does NOT retroactively see nova-mind's accumulated facts, and this is a known, accepted, and documented limitation of the rollback path, not a silent data loss. Flag clearly in test output which of these two outcomes was observed, since "no data loss" and "no round-trip continuity" are both true simultaneously and must not be conflated.

### TC-430-077: re-flipping forward (memory-core → nova-mind again) after a rollback resumes cleanly, including the dreaming-sidecar suppression
**Type:** integration | **CI:** dual
Flip slot to memory-core, then back to the nova-mind plugin with the deployed config (slot + `dreaming.enabled:false`). Assert memory-core is suppressed again exactly as in Area 2's tests — i.e. flip-flopping the slot doesn't leave memory-core "stuck" loaded due to any boot-order/caching artifact.

### TC-430-078: `dreaming.enabled: true` alone (without a slot flip) is confirmed NOT to be a rollback — it only re-attaches memory-core as a sidecar
**Type:** integration, negative | **CI:** dual
With the slot still set to nova-mind, flip only `plugins.entries.<nova-mind-plugin-id>.config.dreaming.enabled` to `true`. Assert memory-core loads as a dreaming sidecar (per ruling A's inverse) but `memory_search`/`memory_get` tools still resolve to the nova-mind plugin, NOT memory-core — i.e. this config change alone does not restore memory-core's user-facing behavior and must never be documented or used as a rollback procedure. Direct regression test against that specific operator mistake.

---
## Area 11 — Adversarial configuration

**Covers:** A19, B9, general robustness beyond the happy path.

### TC-430-079: wrong-type config values are rejected at load time with a clear error, not a runtime crash later
**Type:** unit + integration | **CI:** dual
Parametrized over each declared config key (e.g. `memory_type_priorities` as a string instead of an object, `dreaming.enabled` as a string `"false"` instead of boolean, DB connection fields as numbers where strings expected). Assert the plugin's config schema validation rejects each at manifest/config-load time with an actionable error, and that the gateway does not proceed to boot the plugin in a half-configured state.

### TC-430-080: Postgres unreachable at plugin boot — plugin fails closed, gateway still starts
**Type:** adversarial, integration | **CI:** dual
Point the plugin at an unreachable DB host. Assert: gateway boot does not hang or crash entirely; the plugin reports unhealthy via `health()`; `memory_search`/`memory_get` return graceful tool errors; other plugins/agents continue functioning.

### TC-430-081: Postgres becomes unreachable mid-session (not just at boot)
**Type:** adversarial | **CI:** dual
Start healthy, then kill connectivity mid-session. Assert in-flight and subsequent calls fail gracefully (timeout + clear error), and that connectivity recovery (DB comes back) is detected without requiring a gateway restart (reconnect/retry logic), or if a restart is genuinely required, that this is explicitly documented as a known limitation.

### TC-430-082: `pgvector` extension missing from the target database
**Type:** adversarial | **CI:** dual
Point the plugin at a Postgres database that lacks the `pgvector` extension (and lacks permission to `CREATE EXTENSION`). Assert a clear, specific startup/health error naming the missing extension, not a generic SQL syntax error surfaced raw to the operator.

### TC-430-083: `plugins.slots.memory` set to an unknown/nonexistent plugin id
**Type:** adversarial | **CI:** dual
Set the slot to a string matching neither `"none"` nor any installed plugin id (e.g. a typo). Assert the host behaves the same as the `"none"` case from TC-430-022 (no matching plugin resolves, graceful "unavailable" reporting), not a crash — this is the general form of B9's "none" check applied to arbitrary unknown ids, since nothing in `resolveMemoryRuntimePluginIds` special-cases `"none"` versus any other non-matching string.

### TC-430-084: malformed/corrupt data already in the DB (e.g. null embedding column on an old row) does not crash search
**Type:** adversarial | **CI:** dual
Seed a row with a null or malformed embedding vector (simulating a partial/interrupted write). Run `memory_search`. Assert the malformed row is skipped with a logged warning, not a query-killing exception.

### TC-430-085: plugin config present but `plugins.slots.memory` entirely absent from config (default/unset)
**Type:** adversarial | **CI:** dual
Remove the `plugins.slots.memory` key entirely rather than setting it to `"none"`. Assert the host's documented default behavior applies consistently (confirm from source what the actual default resolution is, rather than assuming) and does not differ unexpectedly from the explicit `"none"` case.

### TC-430-086: two agents' config simultaneously point at the same physical database by operator error
**Type:** adversarial | **CI:** dual
Misconfigure two agents to resolve to the same `<agent>_memory` database name. Assert the plugin does not silently blend their data without at least a loud startup warning — ideally a hard validation failure, since this would otherwise be a severe, hard-to-detect cross-agent leak contradicting Area 3's isolation guarantees entirely through config rather than code.

---
## Area 12 — Config-to-runtime seam (real gateway loading) and intent-level parity with live memory-core

**Covers:** B10, A4/A5 (re-verified against real loading rather than hand-built objects), and the explicit instruction that hand-built registration objects must not be the only evidence for host-resolution claims.

### TC-430-087: a real, compiled plugin package loads through the actual OpenClaw plugin loader end-to-end
**Type:** integration | **CI:** dual
Using the harness pattern from `src/plugins/loader.gateway-bindings.test.ts`/`loader.runtime-registry.test.ts`, boot a gateway instance against the compiled nova-mind plugin package (built via its own `tsc`/`vitest` pipeline, not a stub), with real `plugins.slots.memory` and `plugins.entries.*` config read from an actual config file (not an in-memory object literal constructed by the test). This is the test that makes TC-430-002 through TC-430-006 trustworthy rather than tautological — most of those *could* pass against a hand-built mock that doesn't reflect what the real loader does with the real manifest.
**Pass:** gateway boots clean; all Area 1/2 assertions hold when re-run against this real-loader harness specifically (cross-reference, do not duplicate full assertions — link back).

### TC-430-088: config file changes trigger correct reload/re-registration behavior without requiring full gateway restart (if the host supports hot-reload for this plugin kind) — or explicitly confirmed otherwise
**Type:** integration | **CI:** dual
Determine from source whether memory-slot plugin config supports the `prepareReload`/`closeMemorySearchManager` hot-reload path (both appear in `MemoryPluginRuntime`/`MemoryProviderRuntime`, A6/A5). If implemented, verify an edited config value (e.g. `memory_type_priorities`) takes effect after a reload signal without a full restart. If not implemented by the plugin, assert a full restart correctly picks up the change and document hot-reload as explicitly unsupported rather than leaving it ambiguous.

### TC-430-089: intent-level parity — identical query against live memory-core vs the new plugin returns comparably-shaped, comparably-relevant results
**Type:** parity, integration | **CI:** dual
Seed logically equivalent content into both memory-core (on-disk/legacy format) and the nova-mind plugin (Postgres), flip the slot between them, and run the same set of representative queries (a mix of exact-keyword, semantic-only, and mixed queries) against each. Assert: (a) both return a well-formed `memory_search` result shape the agent loop can consume identically; (b) the top-ranked result for exact-keyword queries matches in content (not necessarily byte-identical formatting) between the two backends; (c) material differences in semantic-query ranking are expected and documented (different backends, different embedding models) rather than treated as a bug — this test is a parity *smoke check*, not a bit-for-bit regression test.
**Pass:** no shape-level incompatibility; documented, not silent, divergence in ranking for semantic queries.

### TC-430-090: intent-level parity for the `intent` tool specifically
**Type:** parity | **CI:** dual
Same approach as TC-430-089 applied narrowly to `intent` create/list/cancel, since B10/Judge-ruling-D establish this tool can coexist cleanly — confirm behavioral parity, not just schema parity (already covered by TC-430-045).

### TC-430-091: CI matrix sanity — the full integration suite actually executes against both pinned OpenClaw checkouts, not just one with a stale cache
**Type:** CI meta-test | **CI:** dual (by definition)
Assert the CI pipeline configuration explicitly parameterizes the integration-layer test run over `/home/nova/nova-openclaw-production` (11.10) and the `reapply/v2026.12.2` mirror as two distinct job matrix legs with independent checkouts/caches, and that a diff in behavior between the two legs fails the pipeline rather than being silently averaged/ignored (e.g. both legs must independently pass; one passing does not excuse the other).

---
## Traceability matrix — inventory items to test cases

### A. Provider side (A1-A22)

| Item | Summary | Class | Test cases |
|---|---|---|---|
| A1 | `memory_search` tool, exact name | MUST | TC-002, TC-010, TC-018 |
| A2 | `memory_get` tool, exact name | MUST | TC-003, TC-010 |
| A3 | `intent` tool | MUST (final design) | TC-044 through TC-048 |
| A4 | `registerMemoryCapability` entry point | MUST | TC-004, TC-015, TC-087 |
| A5 | `providerRuntime.open()` -> `MemoryProviderHandle` | MUST | TC-005, TC-087 |
| A6 | legacy `runtime` declared explicitly (defense-in-depth) | MAY (declared anyway) | TC-004, TC-015 |
| A7 | `recallToolNames` + `deterministicRecallToolName` | MUST (final design) | TC-007, TC-015, TC-019 |
| A8 | `supportsPrivateTranscriptRecall` | SHOULD/MUST | TC-008, TC-028 |
| A9 | `promptBuilder` | SHOULD/MUST | TC-015, TC-016 (negative) |
| A10 | `providerFlushPlanResolver` (tools arm) | SHOULD/MUST | TC-020, TC-060, TC-062, TC-063, TC-064 |
| A11 | `publicArtifacts.listArtifacts()` | MAY | not directly tested — see Untestable items |
| A12 | dreaming-sidecar cron suppression / own job | MUST (suppression), MAY (own impl detail) | TC-013, TC-014, TC-049 through TC-058 |
| A13 | `registerMemoryCorpusSupplement`/`PromptSupplement` (not used by this plugin) | MAY, N/A | see Untestable items |
| A14 | CLI `status`/`search`/`index` | SHOULD | TC-017, TC-018 |
| A15 | `/dreaming` slash command | MUST (final design) | TC-057, TC-058 |
| A16 | `doctorContract.stateMigrations` | MAY, N/A here | TC-059 (explicitly N/A) |
| A17 | manifest cosmetic fields | MAY | TC-001 |
| A18 | `health()` for every authenticated caller | MUST | TC-006, TC-029, TC-032, TC-080 |
| A19 | config schema | MUST | TC-001, TC-033, TC-042, TC-079 |
| A20 | `/new`/`/reset` daily-note bootstrap (host-owned) | out of plugin scope | TC-022 (regression-confirms host-owned, unaffected) |
| A21 | provenance/audience authority | MUST | TC-023 through TC-029 |
| A22 | `candidates()` capability flag | MAY | not directly tested — see Untestable items |

### B. Consumer side (B1-B13)

| Item | Summary | Class | Test cases |
|---|---|---|---|
| B1 | active-memory lane-1 / private-transcript recall | SHOULD -> effectively MUST | TC-007, TC-008, TC-019 |
| B2 | memory-wiki corpus bridge | SHOULD | TC-021 |
| B3 | compaction pre-flush | SHOULD -> MUST | TC-020, TC-060 through TC-064 |
| B4 | doctor hardcoded `memory_search` string check | MUST | TC-009 |
| B5 | tool-surface-plan hardcoded names (ollama-tools mode) | MUST (narrow) | TC-010 |
| B6 | status-reactions emoji (cosmetic) | SHOULD | TC-011 |
| B7 | core-tool-facts replay-safety classification | MUST | TC-012 |
| B8 | plugin slot resolution / activation + sidecar override | MUST-understand | TC-013, TC-017, TC-018 |
| B9 | `slots.memory = "none"` fallback | MUST-understand | TC-022, TC-083 |
| B10 | plugin-api.types.ts registration surface reference | MUST reference | TC-004, TC-087 |
| B11 | `/learn` memory medium | MAY, not in ACs | see Untestable items |
| B12 | Gateway RPC session-backfill methods | MAY | see Untestable items |
| B13 | doctor `--fix`/cron reconciliation by declarationKey | MUST-understand | TC-014, TC-049 |

---

## Untestable / explicitly out-of-scope inventory items, and why

- **A11 (`publicArtifacts.listArtifacts()`):** Control-UI-only surface with no functional consumer identified in source beyond browsing. Judged low enough value relative to effort that it is not assigned a dedicated test case; if the plugin implements it, a smoke test can be added later, but its absence does not block the acceptance criteria (AC1-AC5 never mention it).
- **A13 (`registerMemoryCorpusSupplement`/`PromptSupplement`/`PromptPreparation`):** these are additive channels any plugin can call; nova-mind doesn't need to call them because it owns the primary tools directly. Not testable as "the nova-mind plugin must do X" because the contract doesn't require it. memory-wiki's continued function is covered instead via its actual consumption path (B2, TC-021).
- **A16 (`doctorContract.stateMigrations`):** explicitly N/A — covered as a negative/documentation check (TC-059) rather than a positive test, because there is no legacy on-disk state for a brand-new plugin to migrate.
- **A22 (`candidates()` capability flag):** optional automatic-recall surfacing. Final Design does not commit to implementing it; no AC requires it. If implemented, it should get its own shape test mirroring TC-005; left unassigned pending an implementation decision — flagged in Open Questions.
- **B11 (`/learn` medium `"memory"`):** not mentioned anywhere in AC1-AC5 or the Final Design. Reserved host vocabulary the plugin *could* opt into but isn't required to. Out of scope for this test design; flagged in Open Questions in case I)ruid wants it included.
- **B12 (Gateway RPC session-backfill methods):** purely a memory-core-specific Control-UI feature (its own session-backfill tooling), not a generic host contract any memory-slot plugin must replicate. No AC requires parity. Out of scope.
- **TC-430-059, TC-430-073 are deliberately "N/A / documentation-check" rather than conventional pass/fail tests** — both represent inventory items judged correctly as *not applicable* to this plugin rather than gaps, and are listed in the matrix to make that judgment auditable rather than silently omitted.

---

## Decisions and reasoning

1. **TC-430-016 (the negative fall-through test) uses a throwaway fixture plugin, not the real nova-mind plugin.** By design (TC-430-004/015), the shipped plugin never has an omitted capability key to observe falling through — so the only way to prove the merge-guard logic is still live and would catch a future regression is to deliberately construct an incomplete registration and show memory-core's value leaks in. This is the single most important test in the document given the Step-2 §0 finding; everything else in Area 2 is only meaningful because of it.
2. **Area 2's tests run in a "sidecar-eligible environment"** (memory-core's package present on disk, not merely absent from the test fixture) rather than an environment where memory-core was never installed. A test suite that only proves correctness when memory-core isn't present at all would not detect the actual production risk, since production will have memory-core's package available for rollback (AC5) the whole time nova-mind is active.
3. **Classified B1/A7-A10 as "SHOULD -> effectively MUST"** rather than leaving them SHOULD, because the Final Design explicitly commits to implementing all of them as defense-in-depth against the capability-merge fall-through — once a team commits to building something, its test coverage should match MUST even if the underlying host contract is technically optional.
4. **Area 9 (#748) is included as a full area despite being a separate, independently-landable fix**, because the Final Design makes it an explicit prerequisite ("Maintenance scheduler pass 1... sweep missed messages in both directions" depends on outbound capture existing at all) and the Step-3 instructions named it as required coverage. Tests here should be understood as blocking Area 7's pass-1 tests, not merely adjacent to them.
5. **TC-430-067 (agent_chat) and TC-430-073 (dashboard/webchat) are written as "exploratory-then-fixed" / "documentation-check" rather than conventional pass/fail**, matching the Final Design's own acknowledgment that agent_chat coverage is unverified and dashboard/webchat is a known, accepted gap. Forcing a binary pass/fail on an explicitly-unknown state would misrepresent the test's purpose; the test instead requires the *outcome* (verified-and-fixed, or explicitly filed as a follow-up) to be recorded.
6. **TC-430-076/078 (rollback) are written to distinguish "no data loss" from "no round-trip continuity"** and to explicitly regression-test the specific operator mistake of toggling `dreaming.enabled` alone, because the Step-2 §0 finding and the Judge's ruling A together imply this exact confusion is easy to make (it's the inverse of the condition that closes the sidecar hole) and costly if made silently in production.
7. **Parity tests (Area 12, TC-430-089/090) are explicitly scoped as smoke checks, not bit-for-bit regression tests**, because the two backends use genuinely different retrieval technology (on-disk/legacy vs pgvector-hybrid) and semantic-ranking differences are expected, not bugs. Treating them as bugs would produce a flaky, unmaintainable parity suite.
8. **CI dual-run (11.10 + 12.2) is applied to every test that touches host source** (capability merge, dreaming-sidecar authorization, hardcoded tool-name checks, provider-shape enforcement, CLI routing, cron reconciliation), and *not* applied to tests that only exercise the plugin's own isolated logic (ranking math, config-schema validation, static code checks) — those pass or fail identically regardless of host version and dual-running them would be pure CI cost with no signal.

---

## Open questions for I)ruid / implementation

1. **Intent-data continuity across cutover (TC-430-046):** does the new plugin need to read/migrate memory-core's existing on-disk intent store, or is a clean break (new intents created in `nova_memory` from cutover forward, old ones left accessible only if the slot is rolled back) acceptable? Neither AC1-AC5 nor the Final Design states this explicitly for `intent` specifically (they focus on memory_search/get and dreaming).
2. **`agent_chat` + `message_sent` (TC-430-067):** per the Final Design this is unverified. Needs a concrete answer before Area 9/Area 7-pass-1 can be marked fully covered rather than conditionally covered.
3. **`candidates()` capability (A22) and `publicArtifacts` (A11):** should either be in scope for v1, or are both explicitly deferred? Affects whether TC-430-005's shape check needs a `candidates`-present variant.
4. **Hot-reload support (TC-430-088):** is `prepareReload`/`closeMemorySearchManager` expected to be implemented, or is a full gateway restart the accepted operational model for config changes? Changes whether TC-430-088 is a pass/fail gate or a documentation check.
5. **Mixed-model fixture rejection mode (TC-430-035):** should the contract be "reject the bad row and continue" or "fail the whole query loudly"? Both are defensible; the Final Design doesn't specify, and the choice affects operator-facing behavior during any future embedding-model migration.
6. **Two-agents-same-database misconfiguration (TC-430-086):** should this be a hard startup failure (recommended) or merely a loud warning? Given the severity of the isolation breach this would represent, recommend treating it as a release gate — confirm with I)ruid before implementation.
7. **Dashboard/webchat outbound capture (TC-430-073):** confirmed out of scope for #430/#748 per Final Design, but should a tracking issue be filed as part of *this* SE run's closure, or left to a future run?
8. **`/learn` medium `"memory"` (B11):** confirm this is genuinely out of scope, since it wasn't mentioned in any AC — if NOVA relies on `/learn` writing to memory today via memory-core, cutover could silently change `/learn`'s behavior for the memory medium with no test coverage here.

---
