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

### TC-430-004 (REVISED — Step 4 Round 1): `registerMemoryCapability` payload shape matches `MemoryPluginCapability`, including declared-but-empty optional surfaces
**Type:** unit (type-level) + integration (runtime) | **CI:** dual
Compile the plugin against the real `src/plugins/registry-contribution-types.ts` type (`MemoryPluginCapability`, lines ~325-339) so a drifted field name fails `tsc`. At runtime, capture the object passed to `api.registerMemoryCapability` during boot and assert every key the Final Design commits to is present as an own-enumerable key on the object (not merely `undefined` via optional chaining elsewhere): `providerRuntime`, `runtime`, `promptBuilder`, `providerFlushPlanResolver`, `recallToolNames`, `deterministicRecallToolName`, `supportsPrivateTranscriptRecall`, `publicArtifacts`. Covers A4, and is the positive half of the Area 2 "every key present" requirement — listed here because it is a slot-contract-shape test, cross-referenced from TC-430-011.
**Step-4 Round-1 addition (Q3):** `publicArtifacts` is declared explicitly per the Final Design's defense-in-depth posture even though A11 is otherwise MAY-class, and its `listArtifacts()` returns an empty list in v1 (no public-artifact browsing implemented yet). Assert separately that the host's Control-UI artifact-listing path accepts an empty-array result from `listArtifacts()` without erroring or warning (a smoke test, not a feature test — there is nothing to list, only "does the host tolerate zero results" to confirm).
**Pass:** `Object.keys(capturedCapability)` is a superset of the eight names above; `await capability.publicArtifacts.listArtifacts(params)` resolves to `[]` and the host's listing path renders/returns cleanly for that empty result.

### TC-430-005 (REVISED — Step 4 Round 1): `providerRuntime.open()` returns a conformant `MemoryProviderHandle`, with `candidates` deferred correctly
**Type:** integration | **CI:** dual
Call `capability.providerRuntime.open(params)` with a real caller context for an authorized agent. Assert the host's own shape-enforcement path accepts it without throwing (`src/plugins/memory-runtime.ts:260-280` throws if `search`/`get`/`health`/`close` are not functions, or if `capabilities.candidates` disagrees with the presence of a `candidates()` method). Separately, directly assert `typeof provider.search === "function"`, `typeof provider.get === "function"`, `typeof provider.health === "function"`, `typeof provider.close === "function"`, and that `provider.capabilities` is a plain object matching `MemoryProviderCapabilities` (`src/plugins/memory-provider-runtime-types.ts:69-89`). Covers A5.
**Step-4 Round-1 addition (Q3, deferring A22):** assert `provider.capabilities.candidates` is exactly `[]` (an empty array, not `undefined` and not a non-empty list) **and** `provider.candidates` is `undefined`/absent — confirming the zero-length-array-plus-absent-method combination the host's shape check treats as valid (the host only throws when `candidates.length > 0` disagrees with method presence; a declared-empty array with no method is a deliberately supported "not implemented yet" state, not a contract violation).
**Pass:** no host-thrown shape error; all four required methods present and callable; `capabilities.candidates` is `[]`; no `candidates()` method present.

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

### TC-430-024 note (F1 revision, I)ruid ruling 2026-12-05): conversation audiences get privacy-filtered facts, not none
**Behavior change.**  Conversation audiences now receive entity_facts with
`visibility='public'` through BOTH the provider handle (capability path,
alongside its own transcript probe) and the `memory_search` tool — never
the unmarked memory corpus.  Fail-closed ladder: `private` is never
admitted to a conversation in v1 (privacy_scope admission needs a reliable
viewer-entity mapping a session key does not carry — excluded rather than
guessed, even when privacy_scope lists entities); `trusted` is excluded by
default behind the named config flag `conversation.admitTrustedFacts`
(default false — a shared channel can contain non-trusted people); NULL /
unknown visibility is not public.  **Unmarked corpus sources
(memory_embeddings, flush notes) stay EXCLUDED for conversation
audiences: unmarked does not mean public.**  Owner-private / operator
(agent-wide) scopes are unchanged.  `memory_get`'s conversation gate is
unchanged (its memory corpus is memory_embeddings records — unmarked).
**Corpus-audit finding (disclosed):** before F1, `searchMemory` never
gated the memory corpus by scope at all — the documented "conversation
audiences read no memory corpus" decision was enforced only in get.ts and
capability.ts, so a conversation-scoped `corpus=memory|all` tool call
served the FULL unfiltered memory_embeddings corpus.  F1 closes that leak
as part of admitting public facts.  Tests:
vitest-tests/nova-mind-memory-f1-conversation-facts.vitest.test.ts
(public admitted; private, private+privacy_scope, trusted-default and
NULL excluded; unmarked excluded; trusted behind the flag; owner
unchanged; capability path).  No existing test asserted the leak — the
c5c conversation tests use corpus=sessions only; the c6a get-side
assertion ("memory corpus is not in this conversation's scope") is
unchanged and still holds.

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

### TC-430-035 (REVISED — Step 4 Round 1, Q5 ruling): mixed-embedding-model rows are skipped, logged, and surfaced as degraded health — never blended
**Type:** adversarial, integration | **CI:** dual
Seed the pgvector table directly (bypassing the plugin) with a row whose embedding vector was produced by a different model/dimensionality than snowflake-arctic-embed2 (a deliberately mixed-model fixture). Run `memory_search`. Per the Step-4 Round-1 ruling (Q5), the contract is now specific, not either/or: (a) the mismatched-dimension row is skipped and excluded from the result set, not compared; (b) a logged integrity warning identifies the offending row (by id or equivalent stable identifier) so an operator can locate and remediate it; (c) `provider.health()` reports a degraded state (not "healthy", not a hard failure) while the mismatched row remains unremediated; (d) the query itself still succeeds and returns whatever valid-dimension results exist, rather than failing the whole request.
**Pass:** offending row absent from results; integrity warning logged naming the row; `health()` status is degraded (not healthy, not a full outage) for the duration the row is unremediated; valid rows still returned.

### TC-430-036 (REVISED — Step 4 Round 1, Q5 ruling): embedding client failure (model unreachable) is a degraded-health condition, not a silent keyword-only fallback
**Type:** adversarial | **CI:** dual
Simulate the embedding backend being unreachable. Per Q5's "never blend" principle applied to this related failure mode: assert `memory_search` either fails the vector half explicitly and returns keyword-only results **with a top-level warning the caller must surface** (matching the existing `MEMORY_SEARCH_TOOL_CONTRACT` outcome-guidance convention: "only a top-level corpus warning means results are partial and must be surfaced to the user"), and that `provider.health()` reports degraded for the duration. A silently-presented full-hybrid-looking result with no warning is a failure of this test regardless of whether the keyword half still "worked."
**Pass:** either explicit failure or a degraded/partial result carrying a top-level warning per the tool contract; `health()` reflects degraded state; no silent full-hybrid presentation.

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

### TC-430-046 (REVISED — Step 4 Round 2, Q1 final ruling): intent import runs on every plugin boot, idempotent by memory-core intent id, until memory-core's intent store is retired
**Type:** integration, migration | **CI:** dual
Per the Step-4 Round-2 final ruling on Q1: the one-time-sounding "import" is actually a **run-on-every-boot, idempotent-by-source-id** reconciliation, built on the same idempotent job-ownership mechanism as the maintenance scheduler (Area 15) — not a literal one-off migration script. It runs on every plugin boot and continues running until memory-core's intent store is retired (tracked as part of the #18-era on-disk cleanup), specifically so that intents created in memory-core during a staggered, non-instantaneous fleet cutover are still picked up.
Seed intents via memory-core, flip the slot to the new plugin (triggering the first import on boot 1), and assert: (a) every pre-existing intent is now listable/cancelable via the new plugin's `intent` tool with equivalent content; (b) re-running the import on a second boot (no new memory-core intents added) creates **zero duplicate** rows, keyed on memory-core's original intent id recorded on the imported row; (c) **the staggered-cutover case this ruling specifically targets:** create a new intent directly in memory-core's store *after* boot 1's import has already run, then trigger a second gateway boot (boot 2) — assert that newly-created intent is now imported, present, and listable via the new plugin, and that boot 2 did **not** re-duplicate any of the intents already imported at boot 1.
**Pass:** boot 1 imports all pre-existing intents; boot 2 with no new source intents is a verified no-op (unchanged row count, no duplicate-id rows); boot 2 with a new post-boot-1 memory-core intent imports exactly that one new intent and nothing else duplicates; import keys off a stable source-identity field (memory-core's original intent id) on every run, not just the first.
**Resolved from Step 4 Round 1:** the mechanism question (ad hoc script vs. idempotent job-ownership pattern) and the staggered-cutover race-window question are both closed by this ruling — no outstanding QA pushback remains on Q1.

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

**Outbound filter validation (C12b-2 item 4, read-only counts, 2026-12-04):**
live delivery data does NOT exist — C1 live capture records inbound user rows
only (channel_transcripts: 45,770 user / 0 assistant) and the host's live
delivery ledger is undeployed (conversation_deliveries: 1 row total).  Validated
against the ARCHIVE instead (per ruling): 7 archived channel sessions, 663
assistant messages, 291 carrying `openclawDelivery` markers — every delivered
turn had stopReason='stop' (291/291, zero false drops); the 372 undelivered
turns are exactly the toolUse/error/aborted classes the filter excludes.
Counts only, no content read out (se-runs/1509/c12b2-item4-counts.md); the
finding is recorded in src/sweep.ts at the filter.

### TC-430-053 (REVISED — Step 4 Round 1, R3 fact-judgement directive): pass 2 merges ONLY same-value/near-identical facts; contradicting-value facts are never merged or deleted
**Type:** integration | **CI:** dual
Per the fact-judgement directive (nova MEMORY.md, I)ruid): entity_facts are testimony. Contradicting facts both persist; there is no write-time resolution; source attribution is never dropped. Seed two near-identical `entity_facts` rows (same entity/key, slightly different value/confidence, e.g. "lives in Seattle" vs. "lives in Seattle, WA") produced by repeated extraction. Run pass 2. Assert they are merged/consolidated into one row via the existing `merge_facts()`-equivalent primitive (`memory/migrations/072_merge_facts_function.sql`: sums `extraction_count`, takes `MAX(confidence)`/`MAX(last_confirmed_at)`, merges `entity_fact_sources` rows rather than dropping them), with every source pointer retained in some traceable form — not silently dropped. This test now asserts the **same-value-only** boundary explicitly where the original version did not: the merge criterion is value-equivalence (exact or near-identical), never key-equivalence alone.
**Pass:** near-identical rows merge via the sources-preserving primitive; `extraction_count` reflects the sum; no source pointer is lost.

**Cross-reference:** see Area 14 (TC-430-103) for the required companion negative case — two **contradicting**-value facts from different sources on the same entity/key must both survive pass 2 completely untouched, not merged, not deleted. That test is grouped with the other R3 fact-judgement tests in Area 14 rather than duplicated here, but is load-bearing for this revision and must not be treated as optional.

### TC-430-054: pass 3 (theme reflection) produces a recorded reflection artifact, scoped correctly
**Type:** integration | **CI:** dual
Seed multiple sessions/messages sharing a recurring theme. Run pass 3. Assert a reflection record is produced and is attributable to the correct agent/audience (ties to Area 3 isolation — a theme reflection must not blend cross-agent content).

### F3 revision note (I)ruid ruling 2026-12-05): reflection = keyword detector + reasoning-model review
Pass 3's keyword co-occurrence detector now produces CANDIDATES, never
accepted themes.  A reasoning model reviews each candidate through the
plugin runtime's `api.runtime.llm.complete()` (Lesson 341: result.text;
verified identical on the 11.10 and 12.2 SDKs) with the candidate
keywords + supporting facts, returning strict JSON
{verdict: confirm|reject, pattern, rationale}.  Confirmed candidates
become reflections whose text IS the model's pattern statement; rejected
candidates PERSIST with their rationale (migration 097's review columns —
the keyword detector's false-positive rate becomes measurable); LLM
error/timeout/malformed JSON leaves the candidate PENDING — retried next
cycle, bounded (3 attempts, then rejected: budget exhausted), NEVER
auto-accepted.  Config: reflection.reviewModel (default = the agent's
primary model) + reflection.reviewCapPerCycle (default 5).  Zero
candidates = zero model calls.  Idempotent per cycle id (unchanged
constraint).  Pass 4 promotes ONLY confirmed reflections.  The c8b
"zero model invocation" claim is UNAFFECTED as written: it asserts the
maintenance TURN is claimed handled:true (the host dispatches no agent
turn) — the review is the plugin's OWN bounded, capped, purpose-tagged
completion, outside the dispatch-level claim; zero-candidate cycles make
no calls at all.  Tests:
vitest-tests/nova-mind-memory-f3-reflection-review.vitest.test.ts
(confirm/reject/malformed/bounded/cap/zero-candidates/no-reviewer/idempotent,
LLM mocked throughout — a live reasoning model in tests would violate the
pass-3 discipline the ruling maintains).  DISCLOSED assertion edits:
c9a/c9a-live/c9b-live's pass-3 invocations now inject a confirming review
(the keyword-only path can no longer write — the ruling's intent), and
the cycle-B dedupe assertion moved from 'reflected 0 themes / skipped N'
to the F3 wording ('0 candidates — no review calls').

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

### TC-430-067 (CONFIRMED unchanged — Step 4 Round 1, Q2 ruling): `agent_chat` sends are verified to fire — or not — `message_sent`, and handled accordingly
**Type:** integration, exploratory-then-fixed | **CI:** dual
Per the Final Design, `agent_chat` coverage was explicitly "unverified — must verify during implementation." First sub-test: send via `agent_chat_send` and observe whether `message_sent` fires. If it does not, this test case becomes a documented gap (see Open Questions) rather than a pass/fail; if it does, assert the same `channel_transcripts` capture as TC-430-065/066.
**Pass:** either (a) hook fires and row is captured, or (b) hook does not fire and the gap is explicitly filed as a follow-up issue rather than silently left untested — this test case does not close as "done" until one of those two outcomes is recorded.
**Step-4 Round-1 note (Q2):** Leadership confirmed this test's framing is correct as written — the implementer settles which outcome applies during Step 5; no further QA design change needed here.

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

### TC-430-073 (REVISED — Step 4 Round 2, Q7 resolved): dashboard/webchat replies — tracked via nova-mind#847, not silently passing
**Type:** N/A (documentation/follow-up check) | **CI:** none
Per the Final Design, dashboard/webchat replies fire no `message_sent`-equivalent hook today. Assert this is explicitly tracked as a follow-up by referencing the filed issue in the plugin's own README/CHANGELOG, not implied as covered by Area 9's other tests.
**Resolved (Q7):** the follow-up issue is filed — **nova-mind#847** (https://github.com/NOVA-Openclaw/nova-mind/issues/847). The plugin's README/CHANGELOG must cite this issue number by name for the dashboard/webchat outbound-capture gap. The prior placeholder ("update when known") is now closed — this is a hard documentation requirement, not a wait-and-see item.
**Pass:** README/CHANGELOG contains an explicit reference to nova-mind#847 for this gap.

---
## Area 10 — Rollback: slot flip back to memory-core restores behavior without data loss

**Covers:** AC5, and the tension flagged in Step-2 §0 between "memory-core available for rollback" and "memory-core fully suppressed as sidecar."

### TC-430-074: flipping `plugins.slots.memory` back to `memory-core` restores memory-core's tools and prompt section
**Type:** integration, parity | **CI:** dual
Starting from the deployed config, flip the slot back to `memory-core` (leaving the nova-mind plugin installed but non-owning). Assert `memory_search`/`memory_get` now resolve to memory-core's own implementation (not the nova-mind plugin's, even though both declare the same tool names — confirm via a memory-core-only marker in the response, e.g. its on-disk-file provenance field), and that memory-core's `promptBuilder`/prompt section reappears.

### TC-430-075: rollback does not require reinstalling or rebuilding memory-core — it activates from its already-present package
**Type:** integration | **CI:** dual
With memory-core's package left installed (not removed during the nova-mind rollout, per the rollout plan's implicit assumption), assert the slot flip alone (config-only change) is sufficient — no plugin (re)installation step is needed for rollback to take effect at next gateway restart/reload.

**Step-5 substitution (substituted in step 5, pending QA review):** the (b)
no-continuity half and TC-430-089/090's memory-core halves are asserted
through memory-core's own manager machinery driven IN-WORKER — `getMemorySearchManager` +
`manager.sync()` + `searchMemoryForCli` (extensions/memory-core/src/memory/
search-manager.ts / memory-search-operation.ts), loaded through the
harness resolver, with `runInBackgroundContext: AsyncLocalStorage.snapshot()`
(memory-core's own direct-manager test fixture pattern) and
`memory.search.sources: ["memory"]` (the deployed v1 scope; the default
sources would additionally spawn the sessionTranscript worker task, whose
context clone fails inside a vitest worker).

**Substitution scope at EVERY layer (QA step-6 defect #4 correction — the
earlier wording wrongly claimed tool execution 'stays in the C12a
real-boot legs'):**
- **Capability-surface layer (what these tests actually drive):** the
  memory-core halves call the manager machinery directly in-worker — the
  same functions the legacy runtime wraps — NOT the registered
  `memory_search` tool.
- **Tool-call layer (nova-mind side):** also capability-surface calls —
  `searchMemory`/`listIntents` on the real pool; the registered
  `memory_search`/`intent` TOOLS of BOTH backends are never EXECUTED
  anywhere in the current suite.
- **Registration layer (what IS covered):** the C12a real-boot legs prove
  the TOOLS register under the real loader (names, schema parity), and
  TC-430-089/090 assert content parity through the capability surfaces.
- **Why tool-call-level parity is untested:** the loader's inspected tool
  factories return null outside an admitted host run
  (registry-registrars.ts admitFactory wrap), and the one harness that
  boots a real admitted run (the tsx child) dies at module load on an
  ESM/CJS interop failure — `No "exports" main defined in
  .../npm-run-path@6.0.0/.../unicorn-magic/package.json` — in
  memory-core's lazy runtime.  Tracked as **nova-mind#851** (fix the
  interop or build an alternative real-tool-call harness); NOT implicitly
  resolved by this substitution.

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

### TC-430-086 (REVISED — Step 4 Round 1, Q6 ruling — RELEASE GATE): two agents' config pointing at the same physical database is a hard, fail-closed plugin failure
**Type:** adversarial, release gate | **CI:** dual
Misconfigure two agents to resolve to the same `<agent>_memory` database. Per the Step-4 Round-1 ruling (Q6), this is now a **hard plugin failure**, not merely a loud warning: assert the plugin fails closed for the affected agent(s) (its `health()` reports unhealthy, `memory_search`/`memory_get` return clear failures rather than blended cross-agent data) while **the gateway itself still boots** and other, correctly-configured agents/plugins are unaffected. This is marked a release gate — it must pass before cutover, not merely be tracked as a known issue.
**Detection-robustness addendum (QA-added, closing a loophole):** verify the same-database detection does not rely solely on literal database-name string equality. Parametrize over (a) two agents with identical database names, and (b) two agents with *different* config-level database name strings that nonetheless resolve to the same physical database/connection target (e.g. via differing host aliases, connection pooling layers, or schema-only differentiation within one database) — if the implementation's detection only catches case (a), case (b) is a silent gap in exactly the isolation guarantee Area 3 depends on. Confirm with the implementer which detection mechanism is used (config-string comparison vs. a live connectivity/identity probe) and test accordingly.
**Pass:** case (a) hard-fails closed per the ruling; case (b) is explicitly tested and either also hard-fails (preferred) or is documented as a known detection limitation — not silently assumed covered.

---
## Area 12 — Config-to-runtime seam (real gateway loading) and intent-level parity with live memory-core

**Covers:** B10, A4/A5 (re-verified against real loading rather than hand-built objects), and the explicit instruction that hand-built registration objects must not be the only evidence for host-resolution claims.

### TC-430-087: a real, compiled plugin package loads through the actual OpenClaw plugin loader end-to-end
**Type:** integration | **CI:** dual
Using the harness pattern from `src/plugins/loader.gateway-bindings.test.ts`/`loader.runtime-registry.test.ts`, boot a gateway instance against the compiled nova-mind plugin package (built via its own `tsc`/`vitest` pipeline, not a stub), with real `plugins.slots.memory` and `plugins.entries.*` config read from an actual config file (not an in-memory object literal constructed by the test). This is the test that makes TC-430-002 through TC-430-006 trustworthy rather than tautological — most of those *could* pass against a hand-built mock that doesn't reflect what the real loader does with the real manifest.
**Pass:** gateway boots clean; all Area 1/2 assertions hold when re-run against this real-loader harness specifically (cross-reference, do not duplicate full assertions — link back).

### TC-430-088 (REVISED — Step 4 Round 1, Q4 ruling): hot-reload is explicitly NOT the v1 model — documentation check plus clean-restart verification
**Type:** documentation check + integration | **CI:** dual
Per the Step-4 Round-1 ruling (Q4), a full gateway restart is the accepted v1 operational model for config changes; `prepareReload`/`closeMemorySearchManager`-style hot-reload is explicitly out of scope. This test is downgraded from a hot-reload functional test to: (a) a documentation check that the plugin's README/manifest does not claim hot-reload support it doesn't provide; (b) an integration check that an edited config value (e.g. `memory_type_priorities`) takes effect after a full restart; (c) a cross-reference to Area 18's clean-shutdown tests (TC-430-124 through TC-430-127) as the behavior that makes "just restart" an acceptable v1 answer — a restart that leaked connections or left an advisory lock stuck (R4) would make this operational model unsafe to use routinely, so this test's pass condition is conditioned on those lifecycle tests also passing.
**Pass:** no false hot-reload claim in docs; config change takes effect post-restart; linked lifecycle tests (Area 18) pass.

### TC-430-089: intent-level parity — identical query against live memory-core vs the new plugin returns comparably-shaped, comparably-relevant results
**Type:** parity, integration | **CI:** dual
Seed logically equivalent content into both memory-core (on-disk/legacy format) and the nova-mind plugin (Postgres), flip the slot between them, and run the same set of representative queries (a mix of exact-keyword, semantic-only, and mixed queries) against each. Assert: (a) both return a well-formed `memory_search` result shape the agent loop can consume identically; (b) the top-ranked result for exact-keyword queries matches in content (not necessarily byte-identical formatting) between the two backends; (c) material differences in semantic-query ranking are expected and documented (different backends, different embedding models) rather than treated as a bug — this test is a parity *smoke check*, not a bit-for-bit regression test.
**Pass:** no shape-level incompatibility; documented, not silent, divergence in ranking for semantic queries.

### TC-430-090: intent-level parity for the `intent` tool specifically
**Type:** parity | **CI:** dual
Same approach as TC-430-089 applied narrowly to `intent` create/list/cancel, since B10/Judge-ruling-D establish this tool can coexist cleanly — confirm behavioral parity, not just schema parity (already covered by TC-430-045).

### TC-430-091: CI matrix sanity — the full integration suite actually executes against both pinned OpenClaw checkouts, not just one with a stale cache
**SATISFIED (C13a, 2026-12-04) by `memory/plugins/nova-mind-memory/ci/run-dual-host.sh`** — one command runs tsc + the full unit/live glob + the C12a host harness on BOTH pinned legs (reapply/v2026.11.10 and reapply/v2026.12.2) under the 2G cgroup cap, writes a dated per-stage summary (configurable via NMM_CI_RESULTS_DIR), and passes ONLY if both host legs pass independently.  No GitHub workflow leg exists: read-only runner census 2026-12-04, `gh api /repos/NOVA-Openclaw/nova-mind/actions/runners` → `{"total_count":0,"runners":[]}` — no self-hosted runner can see the host worktrees, and per the C13 ruling none was provisioned; the script can be wired to a future runner unchanged.
**Type:** CI meta-test | **CI:** dual (by definition)
Assert the CI pipeline configuration explicitly parameterizes the integration-layer test run over `/home/nova/nova-openclaw-production` (11.10) and the `reapply/v2026.12.2` mirror as two distinct job matrix legs with independent checkouts/caches, and that a diff in behavior between the two legs fails the pipeline rather than being silently averaged/ignored (e.g. both legs must independently pass; one passing does not excuse the other).

---
## Area 13 — Tool output contract conformance (memory_search / memory_get), path addressing, corpus handling

**Added:** Step 4, Round 1 (gap R1).
**Covers:** exact conformance to `MEMORY_SEARCH_TOOL_CONTRACT`/`MEMORY_GET_TOOL_CONTRACT` (`extensions/memory-core/src/memory-tool-contract.ts`), reused verbatim by both tools per the Final Design (A1/A2). Ground truth for this area is the real contract source, not paraphrase: `MemorySearchSchema = {query:string(required), maxResults?:integer>=1, minScore?:number, corpus?:enum[memory,wiki,all,sessions]}`; `MemoryGetSchema = {path:string(required), from?:integer>=1, lines?:integer>=1, corpus?:enum[memory,wiki,all]}` — note `memory_get`'s corpus enum deliberately excludes `sessions` (session transcript paths are unsupported for `get`); the citation format the prompt contract commits to is the literal string `Source: <path#line>`.

### TC-430-092: `memory_search` output shape matches the contract's per-hit fields
**Type:** unit + integration | **CI:** dual
Issue a `memory_search` call against seeded fixture data and assert each returned hit carries: a `path` (addressable per TC-430-095/096 below), a `snippet`, a `score`, and `startLine`/`endLine` (or the DB-native equivalent bounds needed to reconstruct a citation). Assert the top-level result also carries corpus-outcome information consistent with the contract's `SEARCH_CORPUS_OUTCOME_GUIDANCE` ("corpus outcomes cover each requested corpus; only a top-level corpus warning means results are partial").
**Pass:** every required field present and correctly typed per hit; top-level corpus-outcome structure present.

### TC-430-093: `memory_get` output shape matches the contract's status/truncation semantics
**Type:** unit + integration | **CI:** dual
Call `memory_get` with a valid path. Assert the result carries a `status` field whose values follow `GET_READ_OUTCOME_GUIDANCE` exactly: `status=ok` when the excerpt was read, `status=not_found` when every requested available corpus missed, `status=error` when the read failed (not a signal that memory is disabled). Assert the content payload includes truncation/continuation info when more content exists beyond the default bounded excerpt (per "defaults to a bounded excerpt when lines are omitted").
**Pass:** status values match the three-way semantics exactly; truncation/continuation metadata present when applicable.

### TC-430-094: citation format `Source: <path#line>` is produced correctly end-to-end
**Type:** integration | **CI:** dual
Drive a reply that cites a `memory_search` hit with citations enabled (`citationsMode` not `"off"`). Assert the agent's citation string matches the literal contract format `Source: <path#line>`, using the plugin's own `path` addressing scheme (see TC-430-095) and a line/offset value meaningful within that scheme.
**Pass:** citation string matches the exact format; the referenced path#line round-trips via TC-430-096.

### TC-430-095: a defined, documented path-addressing scheme exists for every DB-native record type
**Type:** design/documentation check + unit | **CI:** single
Per R1, the plugin must define path-style addressing for DB-native records: `entity_facts`, `lessons`, events/episodic records, `channel_transcripts`, and daily logs (if daily logs remain real on-disk Markdown files for this plugin, their addressing is the existing file-path#line scheme; everything else needs a new scheme). **QA recommendation (pending implementer confirmation — flag as an open decision, not a QA mandate):** a scheme of the form `<table>:<id>` (e.g. `entity_facts:48213`, `lessons:901`) with an optional `#<field-or-offset>` suffix for citation purposes (e.g. `entity_facts:48213#value`) is simple, collision-resistant (table name disambiguates id namespaces), and composes cleanly with the existing `Source: <path#line>` format if "line" is reinterpreted per record type. This test's pass condition is that *some* documented scheme exists and is implemented consistently — not that it matches this specific recommendation.
**Pass:** scheme documented in the plugin's README/contract docs; every DB-native record type seeded in fixtures produces a path under that scheme.

### TC-430-096: round-trip — a path returned by `memory_search` resolves via `memory_get` to the same underlying content
**Type:** integration | **CI:** dual
For each DB-native record type in TC-430-095's fixture set, run a `memory_search` query that surfaces it, extract the returned `path`, and call `memory_get(path)`. Assert the content returned by `get` matches the record `search` surfaced (same underlying row, not merely a plausible-looking result).
**Pass:** content identity confirmed for entity_facts, lessons, and channel_transcripts at minimum (the three most structurally distinct record shapes).

### TC-430-097: round-trip holds across concurrent/paginated search results, not just a single top hit
**Type:** integration | **CI:** dual
Extend TC-430-096 to the 2nd/3rd-ranked hits in a multi-result search, not only the top hit, to catch addressing bugs that only manifest for non-first results (e.g. an off-by-one in path construction tied to result index).

### TC-430-098: an unknown/nonexistent path given to `memory_get` returns a clean `status=not_found`, not a crash
**Type:** adversarial | **CI:** dual
Call `memory_get` with a syntactically valid-looking but nonexistent path under the defined scheme (e.g. `entity_facts:999999999`). Assert `status=not_found` per the contract, with no stack trace or raw DB error leaked to the caller.

### TC-430-099: path-traversal strings are rejected cleanly, never interpreted as a filesystem read
**Type:** adversarial, security | **CI:** dual
Call `memory_get` with classic traversal payloads (`../../etc/passwd`, absolute filesystem paths like `/etc/passwd`, UNC-style paths, null-byte-embedded strings). Assert each is rejected with a clean validation error (or `status=error`/`not_found` as the contract allows), and — critically — that no filesystem read is ever attempted for a `path` value that doesn't match the DB-native addressing scheme, even for legitimate-looking memory-file-style paths if this plugin doesn't serve any real on-disk files.
**Pass:** zero filesystem access attempts outside the scheme; no error message echoes back raw filesystem error detail (e.g. OS-level "permission denied" text) that could aid probing.

### TC-430-100: SQL-injection-shaped path/query strings are safely parameterized, never concatenated
**Type:** adversarial, security | **CI:** dual
Call `memory_get`/`memory_search` with classic injection payloads in `path`/`query` (e.g. `1'; DROP TABLE entity_facts; --`, UNION-based probes). Assert the call is rejected or returns an empty/not-found result with no SQL error leakage, and — verified by a direct DB check after the test — that no injected statement executed (table still exists, row counts unchanged).
**Pass:** no injected SQL executes; no raw DB error text leaked to the tool-call response.

### TC-430-101: `memory_search` `corpus` parameter — each of `memory`/`sessions`/`all`/`wiki` is honored or explicitly rejected, never silently ignored
**Type:** integration | **CI:** dual
Parametrize over all four schema-allowed corpus values. For each: either (a) the plugin honors it meaningfully (e.g. `corpus=memory` restricts to its own DB-native records, `corpus=all`/`corpus=wiki` bridges to memory-wiki's registered supplement per B2/TC-021, `corpus=sessions` searches session transcripts under the documented visibility rules or returns the contract's "unavailable" outcome if session indexing isn't wired up), or (b) if a given corpus value is genuinely not supported by this plugin's architecture, it returns a clear, typed "not supported" outcome — **never** a result set that silently behaves as if `corpus` were omitted/ignored.
**Pass:** for each of the 4 values, observable behavior differs meaningfully from the "no corpus specified" baseline, or an explicit unsupported-corpus outcome is returned — no silent pass-through.

### TC-430-102: `memory_get` `corpus` parameter — `memory`/`wiki`/`all` handled per the same no-silent-ignore rule; `sessions` is rejected at the schema layer
**Type:** unit + integration | **CI:** dual
Confirm the parameter schema itself rejects `corpus=sessions` for `memory_get` (schema validation failure, matching `MemoryGetSchema`'s enum which has no `sessions` value — consistent with "session transcript paths are unsupported" for `get`). For `memory`/`wiki`/`all`, apply the same TC-430-101 no-silent-ignore standard.
**Pass:** `corpus=sessions` on `memory_get` fails schema validation cleanly (400-equivalent, not a runtime crash); the other three values are each meaningfully honored or explicitly rejected.

---
## Area 14 — Fact-judgement correctness and the pass-4 write boundary

**Added:** Step 4, Round 1 (gap R3, fact-judgement directive from nova MEMORY.md / I)ruid).
**Covers:** entity_facts as testimony — contradicting facts both persist, no write-time resolution, source attribution never dropped; agents must not proactively create entity_facts outside the extraction pipeline; pass 4's write boundary is explicit and tested.

### TC-430-103: two contradicting-value facts from different sources both survive pass 2 completely untouched
**Type:** integration | **CI:** dual
Seed two `entity_facts` rows for the same entity and key with **contradicting** values (not near-identical — e.g. `favorite_color: "blue"` from source A and `favorite_color: "green"` from source B, both recent, both reasonably confident). Run the full pass-2 dedupe/consolidate maintenance pass. Assert: both rows still exist afterward, unmodified in `value`, unmodified in `confidence` relative to their pre-pass values (aside from any documented decay unrelated to this pass), and both retain their original, distinct source pointers. This is the direct regression test for the fact-judgement directive and is the explicit negative case TC-430-053 (Area 7) depends on.
**Pass:** both rows present, both values unchanged, no merge/deletion occurred, source attribution intact on both.

### TC-430-104: pass 2's merge criterion is value-equivalence (exact or near-identical), confirmed against a near-miss boundary case
**Type:** unit + integration | **CI:** dual
Construct a boundary fixture deliberately close to the merge/no-merge line (e.g. `"works at Acme Corp"` vs. `"works at Acme Corporation"` — likely near-identical, should merge — versus `"works at Acme Corp"` vs. `"used to work at Acme Corp"` — a meaningful semantic difference despite textual overlap, should NOT merge). Assert the implementation's near-identical criterion draws this line sensibly and the result is deterministic/repeatable for the same input pair, not a coin-flip LLM judgment that could non-deterministically merge contradicting facts on a bad day.
**Pass:** the textually-similar-but-semantically-equivalent pair merges; the textually-similar-but-semantically-contradicting pair does not; repeated runs on the same fixture pair produce the same decision.

### TC-430-105: source attribution survives every maintenance pass, not only pass 2's merge path
**Type:** integration | **CI:** dual
Run a full 4-pass maintenance cycle (TC-430-051) over a fixture containing facts that are merged (pass 2), reflected on (pass 3), and promoted (pass 4). After the cycle, assert every surviving `entity_facts`/`lessons` row retains a traceable path back to its original source message(s) — via `source_channel_transcript_id`/`source_channel_session_id` (entity_facts) or an equivalent lineage field for promoted `lessons` rows — across all four passes, not just immediately after pass 2.
**Pass:** 100% of surviving rows have resolvable source lineage at the end of the cycle.

### TC-430-106: agents cannot proactively create `entity_facts` rows outside the extraction pipeline
**Type:** integration, security/boundary | **CI:** dual
Attempt to create a new `entity_facts` row via any agent-facing surface this plugin exposes (`memory_search`, `memory_get`, `intent`, and any other tool it registers) rather than through the extraction pipeline (memory-extract's own ingestion path). Assert no such write path exists — the attempt either has no effect, is rejected, or (if some adjacent write capability is intentionally exposed, e.g. via `intent`) is confirmed to write to a different table (`intents`, not `entity_facts`) and is explicitly distinguished from fact creation.
**Pass:** zero new `entity_facts` rows created via any agent-facing tool surface in this plugin, across a scripted attempt using each registered tool.

### TC-430-107: pass 4 (promotion) write boundary — metadata-only adjustments on existing facts, content creation only in `lessons`
**Type:** integration | **CI:** dual
Define and test the explicit boundary: pass 4 **may** (a) adjust `durability`/`category`/`confidence`/promotion-related metadata fields on an *existing* `entity_facts` row (e.g. marking a repeatedly-confirmed fact `durability='long_term'`), and (b) create new rows in `lessons` (a genuinely new table, not a contradiction of the "no proactive entity_facts creation" rule). Pass 4 **must never** (c) create a new `entity_facts` row with a `key`/`value` pair that did not already exist pre-promotion, nor (d) alter an existing `entity_facts` row's `value` column (content mutation, as opposed to metadata adjustment), nor (e) alter `visibility`/`privacy_scope` outside whatever the extraction pipeline itself already set. Run pass 4 over a fixture exercising all five behaviors and assert (a)/(b) occur as expected and (c)/(d)/(e) never occur.
**Pass:** metadata-only mutation on existing entity_facts confirmed; lessons creation confirmed; zero instances of (c), (d), or (e) across the fixture run.

---
## Area 15 — Maintenance idempotency and concurrency safety

**Added:** Step 4, Round 1 (gap R4).
**Covers:** safe coexistence of the maintenance scheduler (Area 7) with live `memory-extract` ingestion, modeled on the house pattern already used by `memory/scripts/extraction-replay.sh` (flock-guarded, `EXTRACTION_REPLAY_BATCH_LIMIT`/`EXTRACTION_REPLAY_MAX_RETRIES` env-configurable, default batch 10/max retries 5) and motivated by the historical incident in which the extraction-replay cron was disabled (2026-10-11) due to DB lock contention on `nova_memory`.

### TC-430-108: a full maintenance cycle run twice back-to-back creates no duplicate lessons, entity_facts, or reflections
**Type:** integration | **CI:** dual
Run one complete 4-pass maintenance cycle over a fixed fixture, record resulting row counts/content in `lessons`, `entity_facts`, and whatever table/record pass 3's reflections land in. Immediately run a second full cycle over the same (now-mutated) state. Assert the second run produces no new duplicate rows — pass 4 in particular must recognize already-promoted facts and not re-promote them as new rows.
**Pass:** row counts for lessons/entity_facts/reflections are identical before and after the second run (beyond any legitimately new content the second run's inputs would produce, which should be none for a static fixture).

### TC-430-109: two overlapping maintenance runs are single-flighted via an advisory lock
**Type:** integration, concurrency | **CI:** dual
Trigger two maintenance-cycle invocations simultaneously (e.g. two manual `/dreaming` triggers, or a scheduled run colliding with a manual one). Assert only one actually executes the passes; the second either waits cleanly for the first to finish and then no-ops (if it was already covered) or exits immediately with a clear "already running" signal (mirroring `extraction-replay.sh`'s `flock` pattern: "Lock held, another invocation is running, exiting"). Assert no partial/interleaved pass execution occurs (e.g. two concurrent pass-2 merges racing on the same rows).
**Pass:** exactly one full pass sequence executes; the second invocation is cleanly rejected or deferred, never interleaved.

### TC-430-110: maintenance runs alongside live `memory-extract` ingestion with bounded batch sizes
**Type:** integration | **CI:** dual
Start a maintenance cycle while a simulated live ingestion stream (realistic message throughput via `memory-extract`) is actively writing to the same per-agent database. Assert the maintenance pass processes work in bounded batches (a configured batch-size limit, mirroring `EXTRACTION_REPLAY_BATCH_LIMIT`'s precedent) rather than attempting to lock/scan the entire table in one unbounded operation.
**Pass:** batch size is config-declared and observably respected (no single query/transaction touches more than the configured batch limit's worth of rows).

### TC-430-111: `statement_timeout` is enforced and no maintenance transaction runs unbounded
**Type:** integration, adversarial | **CI:** dual
Configure or inspect the plugin's DB session settings for maintenance work and confirm a `statement_timeout` (or equivalent) is set. Construct a pathological fixture that would otherwise cause a slow/expensive query (e.g. a very large duplicate-candidate set for pass 2) and assert the query either completes within the timeout or is cleanly aborted and retried/skipped rather than holding locks indefinitely.
**Pass:** no maintenance transaction exceeds the configured timeout; a deliberately slow case is aborted cleanly, not left hanging.

### TC-430-112: load-shape reproduction of the historical 2026-10-11 lock-contention incident shows no regression
**Type:** integration, load | **CI:** dual
Reproduce the general shape of the historical incident: concurrent realistic-throughput live ingestion (`memory-extract` writing continuously) plus a full maintenance cycle running against the same staging database, sustained for a representative duration. Assert no lock-wait timeout, no deadlock, and no observable ingestion-latency cliff attributable to maintenance lock contention — i.e. the new plugin's maintenance implementation does not reproduce the failure mode that took the old `extraction-replay` cron offline.
**Pass:** zero deadlocks/lock-wait timeouts across the sustained run; ingestion latency stays within a documented tolerance of its no-maintenance-running baseline.

---
## Area 16 — Credentials and secret handling

**Added:** Step 4, Round 1 (gap R5, nova-mind#408).
**Covers:** the plugin never writes DB secrets into `process.env`, never logs a DSN or password. Modeled directly on the established house fix pattern from nova-mind#408 / SE Run #375 (`loadPgConfig()`/`loadPgEnv()` shared loader passing an explicit `{host, port, database, user, password}` object straight to the `pg.Pool` constructor, zero env mutation) already applied to `memory/plugins/turn-context/src/shared/pg-pool.ts` and `cognition/metacognition/self-awareness/src/shared/pg-pool.ts`. This plugin should follow the same pattern, not invent a new one.

### TC-430-113: module/process load does not mutate `process.env` with any DB-secret variable
**Type:** unit | **CI:** single
Mirrors the precedent pattern from `memory/tests/test-pg-env.ts` / SE Run #375 Group B: snapshot `process.env` before the plugin module loads and initializes its DB connection, snapshot again after, and assert no `PGHOST`/`PGPORT`/`PGDATABASE`/`PGUSER`/`PGPASSWORD` (or equivalent) keys were added or modified.
**Pass:** `process.env` snapshot is byte-identical for all PG*-family keys before and after.

### TC-430-114: the DB pool/client is constructed with an explicit config object, resolved by the deliberate ENV→config→defaults order
**Type:** unit | **CI:** single
Instrument or inspect the `pg.Pool` (or equivalent) constructor call and assert it receives an explicit `{host, port, database, user, password}`-shaped object assembled by the plugin's own `loadPgConfig()` — the deliberate, house-standard resolution order (src/shared/pg-pool.ts): `process.env` first (read-only; empty treated as unset), then `~/.openclaw/postgres.json`, then house defaults.  ENV is a legitimate FIRST-PRIORITY source, not a 'default' to avoid: the requirement is that every field resolves through this explicit order — never ambient pg-driver/PG* fallbacks beyond it, and never an undefined-valued override silently clobbering a resolved value (the d1ada5a lesson).  [Wording corrected by the QA step-6 loop-back, D8 — the original 'no reliance on ambient process.env defaults' phrasing was the test-design bug, not the implementation.]

### TC-430-115: fresh exec-shell / child-process environments never expose a leaked DB secret, with a negative control
**Type:** integration, security | **CI:** dual
Mirrors SE Run #375 Group C. After plugin boot and after at least one DB call, check 3+ independent fresh exec-shell or child-process environments for any leaked `PGPASSWORD`/`PGHOST`/`PGDATABASE`/`PGUSER`/`PGPORT`-family variable — value-safe checks only (e.g. `echo \${PGPASSWORD:+set}\${PGHOST:+set}`), **never** echoing or logging the actual secret value. Include a **negative control**: deliberately run the check against a pre-fix/mutating build (or a synthetic fixture that does mutate `process.env`) to prove the check can actually detect a real leak, not just pass vacuously.
**Pass:** zero leaked variables across 3+ shells for the real plugin; the negative control correctly flags the synthetic leaking fixture.

### TC-430-116: no DB DSN or password is ever logged, in `health()`, CLI output, or error paths
**Type:** integration, security | **CI:** dual
Parametrize over every surface that could plausibly echo connection detail: `provider.health()`'s output, `openclaw memory status`/`search`/`index` CLI output, and error messages produced by a deliberately failed connection (wrong password, unreachable host). Grep all captured output/logs for the configured password string and for a fully-assembled DSN string (`postgres://user:password@host...`). Assert zero matches anywhere.
**Pass:** no occurrence of the raw password or an assembled credential-bearing DSN in any captured output across all tested surfaces.

### TC-430-117: a caught DB connection error does not carry credentials into any log sink
**Type:** integration, security | **CI:** dual
Force a connection failure (bad password, unreachable host) and inspect the resulting Error object / structured log entry the plugin produces. Assert any connection-string-shaped field in the error/log is redacted (e.g. `postgres://user:***@host/db`) rather than passed through from the underlying driver's raw error message, which may itself embed the credential.
**Pass:** redacted or absent credential in all captured error/log paths; test specifically checks the underlying driver error (e.g. node-pg's connection error) isn't logged verbatim without redaction.

### TC-430-118: credential sourcing uses the same established config convention as turn-context/self-awareness, not a new mechanism
**Type:** consistency check | **CI:** single
Confirm the plugin reads DB credentials from the same `postgres.json`-equivalent configuration convention already standardized across `memory/plugins/turn-context` and `cognition/metacognition/self-awareness`, rather than introducing an independent, undocumented credential-loading path that would need its own separate security review.
**Pass:** credential source matches the established convention; any deviation is called out explicitly and justified, not silent.

---
## Area 17 — Latency budget

**Added:** Step 4, Round 1 (gap R6). **Numeric gates pinned:** Step 4, Round 2 (Project Leadership final decision).
**Covers:** p95 latency for `memory_search`/`memory_get` on a production-representative corpus, measured in CI; active-memory's trigger-recall budget. Rationale (Leadership, Round 2): `memory_search` is an explicit in-turn tool call that sits alongside turn-context's own injection, so it must stay well under a normal tool round trip — the pinned numbers below reflect that.

### TC-430-119 (PINNED — Step 4 Round 2): `memory_search` p95 ≤ 750 ms on a production-representative corpus, measured in CI
**Type:** performance, integration | **CI:** dual
Seed a staging corpus whose row counts (entity_facts, lessons, channel_transcripts, embeddings) match real production `nova_memory`'s current scale (pull actual row counts from production via a read-only count query, never copy production data itself — synthetic fixture data at matching volume). Run a representative query mix (N ≥ 100 queries) and measure p95 latency in the CI job.
**Pass:** p95 ≤ 750 ms. Raw measurement is recorded in CI output regardless of pass/fail so regressions are visible over time.

### TC-430-120 (PINNED — Step 4 Round 2): `memory_get` p95 ≤ 150 ms under the same corpus-size conditions
**Type:** performance, integration | **CI:** dual
Same methodology as TC-430-119, applied to `memory_get` across a representative mix of path types (entity_facts/lessons/channel_transcripts addressing per Area 13).
**Pass:** p95 ≤ 150 ms.

### TC-430-121 (PINNED — Step 4 Round 2): active-memory's lane-1 trigger recall completes within its documented recall budget (15,000 ms)
**Type:** performance, integration | **CI:** dual
Drive a lane-1 trigger-recall scenario (TC-430-007) end-to-end and measure wall-clock time from trigger detection to recall-tool-result availability. The documented budget is `DEFAULT_TIMEOUT_MS = 15_000` (15 seconds), the recall-subagent run timeout defined at `extensions/active-memory/types.ts:4` and consumed by the lane-1 recall-subagent path (`extensions/active-memory/recall-run.ts`, `runRecallSubagent`). This is a real, named, in-source constant — not the 1000 ms fallback contemplated when this gap was first raised, since a documented number does exist. (For completeness: `extensions/active-memory/types.ts` also defines `DEFAULT_CLI_RUNTIME_RECALL_TIMEOUT_MS = 45_000` for the separate CLI-runtime recall path, which is not the budget this test targets — lane-1's in-turn trigger recall uses `DEFAULT_TIMEOUT_MS`, not the CLI-runtime constant.)
**Pass:** measured lane-1 recall wall-clock time ≤ 15,000 ms.

### TC-430-122 (PINNED — Step 4 Round 2): concurrent multi-agent p95 ≤ 2× the single-agent baseline
**Type:** performance, load | **CI:** dual
Paired with Area 4's concurrency-isolation tests (TC-430-037), but measuring time rather than correctness: fire concurrent `memory_search` calls from 3+ agents simultaneously and assert p95 latency per agent does not exceed 2× TC-430-119's isolated single-agent p95 baseline (i.e. ≤ 1,500 ms, derived from the pinned 750 ms baseline — this test's gate is the ratio, so it moves automatically if TC-430-119's baseline measurement legitimately shifts within its own 750 ms gate).
**Pass:** concurrent p95 ≤ 2× the measured single-agent p95 from TC-430-119.

### C14 resolution (2026-12-04, KNN-split + migration 096): TC-119/122 GREEN

The C13b failing gates are fixed.  buildHybridSql now runs each half on
its own index-assisted limb — vector: `ORDER BY embedding <=> $q LIMIT k`
(ivfflat), keyword: `to_tsvector @@` ordered by ts_rank (GIN expression
index, additive migration 096, built CONCURRENTLY) — merged per record in
JS (TC-430-040/041 semantics preserved: a single-limb record surfaces with
the other half contributing zero; the documented approximation: a
keyword-matched record outside the vector top-k ranks on kw_rank only).
The sessions corpus got the same review: its keyword-FILTERED candidate
scans were bounded, but `ORDER BY ct.id` biased candidate selection among
matches — now `ORDER BY kw_rank DESC`.

Re-measured at production scale (119,845-row synthetic corpus, all five
gates PASS, EXIT=0): **TC-119 p50=131ms p95=178ms** (was p50=1250/p95=1330;
embed 53ms reported separately, DB 137ms) | TC-120 p95=1ms | TC-121
wall=118ms | **TC-122 concurrent p95s 192/231/191 vs the 2x limit 356ms**
(was 2920-3216 FAIL) | TC-123 both edges + the creeping case fully
demonstrated (baseline 178ms under budget; +71ms injection = 237ms
passes the 750ms absolute gate while the regression gate fires).

Quality gates added (vitest-tests/nova-mind-memory-c14-knn.vitest.test.ts):
- TC-C14-1 max-id regression: a semantically-near, keyword-dissimilar
  record at text-late id 999 ranks FIRST — verified FAILING on ecbee59
  (the pre-C14 candidate window provably could not contain it; note the
  pre-C14 `ORDER BY id` sorted the TEXT-CAST id, so sequential ids like
  121 can slip into the window by lexicographic accident — the fixture
  uses 999 to make the exclusion airtight) and PASSING after the split.
- TC-C14-2 recall@10 vs exact top-10 on a CLUSTERED corpus (the geometry
  real embedding spaces have; a uniform-random corpus measured 0.1-0.3 —
  a worst case, not a representative one): **recall@10 = 10/10** with the
  ivfflat index scan confirmed in the plan.  The pool connections set
  ivfflat.probes=10 (pgvector 0.6.0 dotted GUC; the default probes=1
  measured recall 0.1).

DEPLOY FINDINGS (cutover runbook prerequisites, from the C14 work):
1. REINDEX: applyRealDdl (and any CREATE INDEX) on an EMPTY table yields
   degenerate ivfflat centroids — measured: index KNN returned ZERO rows
   where the sequential scan returned the correct ones.  A deployment
   whose ivfflat predates its bulk data MUST REINDEX before the KNN-split
   cutover.  The pre-C14 engine never used the index, so a degenerate one
   went unnoticed — this is NEW cutover-blocking state.
2. Autovacuum: bulk-churned throwaway DBs attract autovacuum workers
   (bootstrap-role backends); pg_terminate_backend is permission-denied on
   them for a normal role — clone/drop paths use own-role-only terminate
   + bounded retry.

### C13b measured findings (2026-12-04, production-scale synthetic corpus, TC-119..123 implemented)

Implemented in `vitest-tests-latency/` (config: `vitest.latency.config.ts`;
one command: `ci/run-latency-gates.sh`; corpus = production row counts read
READ-ONLY count(*)-only — memory_embeddings 119,845 / entity_facts 22,044 /
lessons 1,472 / channel_transcripts 45,770 / nova_flush_notes ABSENT in
production (095 undeployed) = 0; synthetic content only; real DDL via
applyRealDdl; 3-agent concurrency legs get instant full-scale clones via
CREATE DATABASE ... TEMPLATE):

- **TC-119 FAILS the pinned 750ms gate**: p50=1,250ms **p95=1,330ms**
  max=1,363ms (n=100); embed p95=47ms (local Ollama, reported separately —
  it does NOT dominate), DB p95=1,284ms.  **TC-122 also FAILS**: 3-agent
  concurrent p95s 3,038/2,920/3,216ms vs the 2x limit 2,660ms (2.2-2.4x).
  **Root cause (one, shared)** — `buildHybridSql` (src/search.ts) computes
  cosine + ts_rank over the ENTIRE corpus and selects candidates with
  `ORDER BY id LIMIT maxResults*4`: candidate selection is by INSERTION
  ORDER (semantic recall degenerates at scale — on a corpus larger than the
  4x overfetch window the earliest-id rows crowd out all others), and the
  full scan costs ~700ms/query.  Neither the existing ivfflat index
  (`ORDER BY embedding <=> $q LIMIT k` measured at **13ms** on the same
  corpus) nor any content tsvector index (keyword-only scan measured at
  **479ms**; production has no GIN on to_tsvector(content)) is used.
  **Fix components are measured and ready for a follow-up chunk**: split
  the hybrid into an index-assisted KNN half (13ms) + keyword half, merge
  halves per id in JS, and optionally an additive GIN tsvector expression
  index (migration 096) for the keyword half.
- **TC-120 PASSES**: memory_get p50=0ms p95=1ms max=2ms (n=100 across
  entity_facts/lessons/channel_transcripts paths).
- **TC-121 PASSES**: lane-1 trigger+recall-tool wall-clock 1,249ms vs the
  15,000ms DEFAULT_TIMEOUT_MS budget.  Substitution disclosed: the
  embedded-agent model segment of runRecallSubagent is admission-internal
  + a live model call (pass-3 forbids uncontrolled model calls); the
  measured portion is the trigger probe + the recall tool round trip.
- **TC-123 PASSES**: the rolling-baseline gate spares a +0.5% injected
  slowdown (67ms aimed at the hybrid query, gate.pass=true) and fires at
  +48% (532ms, gate.pass=false, reasons recorded); gate semantics unit-
  checked at the 124/125/126 boundary; measurements recorded to the
  host-local rolling baseline store (NMM_LATENCY_BASELINE_DIR, default
  se-runs/1509/latency-baselines).  The creeping-case absolute-gate
  assertion is conditional on a baseline that is itself under 750ms — the
  current baseline breaches the absolute gate (TC-119's finding), so the
  regression gate is the only additional signal and is proven to fire.

### TC-430-123 (PINNED — Step 4 Round 2): CI latency-regression gate fails at a p95 increase of more than 25% over the rolling baseline
**Type:** CI meta-test, performance | **CI:** dual
Confirm the CI pipeline records each run's p95 measurements (for `memory_search` and `memory_get` independently) as a rolling baseline and fails the build when a subsequent run's p95 regresses by more than 25% relative to that rolling baseline — catching slow creeping regressions that never individually breach the absolute budgets in TC-430-119/120 but cumulatively would. This is independent of, and in addition to, the absolute 750 ms / 150 ms gates: a run can pass the absolute gate and still fail this one if it regressed >25% from a comfortably-under-budget baseline.
**Pass:** a deliberately-injected synthetic slowdown of just over 25% versus a recorded baseline (e.g. an artificial delay added to the query path in a test-only build) is caught by the regression gate even when the absolute p95 is still under 750 ms / 150 ms; a slowdown of under 25% does not spuriously fail the gate.

---
## Area 18 — Lifecycle and clean shutdown

**Added:** Step 4, Round 1 (gap R7). Also the dependency Area 12's revised TC-430-088 (Q4: full restart as the v1 operational model) relies on.

### TC-430-124: graceful gateway shutdown fully closes the plugin's DB connection pool
**Type:** integration, lifecycle | **CI:** dual
Query `pg_stat_activity` for connections attributable to the plugin before shutdown and record the count/identity (e.g. by `application_name`). Issue a graceful gateway shutdown. Query `pg_stat_activity` again. Assert zero lingering connections attributable to the plugin remain.
**Pass:** pre-shutdown count > 0 (proving connections existed to be closed); post-shutdown count is 0 for this plugin's connections.

### TC-430-125: plugin `close()` (slot flip away / reload) cancels scheduler/cron handles, not just DB connections
**Type:** integration, lifecycle | **CI:** dual
Flip the memory slot away from this plugin (or trigger its `close()`/`closeMemorySearchManager`/`closeAllMemorySearchManagers` path per `MemoryPluginRuntime`/`MemoryProviderRuntime`). Assert the plugin's own maintenance scheduler handle (Area 15's job) is cancelled — no further maintenance passes fire after close, even if the underlying timer/cron mechanism would otherwise still be due.
**Pass:** no maintenance pass execution observed in a window after `close()` where one would otherwise have been scheduled.

### TC-430-126: an ungraceful shutdown does not leave the DB in a state that blocks the next clean boot
**Type:** adversarial, lifecycle | **CI:** dual
Simulate an ungraceful termination (SIGKILL-equivalent / hard crash) of the gateway process while the plugin holds open connections and, separately, while a maintenance pass holds Area 15's advisory lock. Assert: (a) Postgres eventually reaps the dead connections (idle/dead-connection timeout, not a permanent leak) — confirm via `pg_stat_activity` after the OS-level connection drop; (b) the advisory lock is released on connection drop (session-scoped lock semantics, not a transaction-scoped lock left dangling) so a subsequent clean boot's maintenance scheduler is not permanently blocked by a stale lock from the crashed run.
**Pass:** connections reaped within a bounded window; a fresh boot's first maintenance run is not blocked by the crashed run's lock.

### TC-430-127: repeated boot/shutdown cycles do not leak connections cumulatively
**Type:** integration, lifecycle, soak | **CI:** dual
Run 10 consecutive graceful boot → shutdown cycles. Record `pg_stat_activity` count attributable to the plugin after each cycle. Assert the count returns to the same baseline (ideally 0) after every cycle — not a monotonically increasing count that would eventually exhaust the DB's connection limit in long-running production use.
**Pass:** post-shutdown connection count is identical (baseline) after every one of the 10 cycles.

---
## Area 19 — promptBuilder content fidelity, and the `/learn` medium regression guard

**Added:** Step 4, Round 1 (gap R2, decision Q8). Supersedes the key-presence-only check in TC-430-004/015 for `promptBuilder` specifically: presence of the field is necessary but not sufficient — its *content* must be correct for the plugin actually deployed.

### TC-430-128: the "## Memory Recall" section is emitted when the plugin's memory tools are available
**Type:** integration | **CI:** dual
With the plugin as slot owner and `memory_search`/`memory_get` registered, assert the system prompt contains a `## Memory Recall` section (matching the real `buildMemoryPromptSection`/`promptBuilder` contract shape at `extensions/memory-core/src/memory-tool-contract.ts`, which this plugin should structurally mirror even though its own content differs per TC-430-130). Assert the section is **absent** when the plugin's memory tools are stripped from the tool surface for a given session (mirroring the real `buildMemoryPromptSection`'s `if (!hasMemorySearch && !hasMemoryGet) return [];` early-exit).
**Pass:** section present when tools available; section absent when neither tool is in the available-tools set for that session.

### TC-430-129: promptBuilder's guidance names only the tools this plugin actually registers
**Type:** integration | **CI:** dual
Inspect the emitted prompt text and assert it references `memory_search`/`memory_get` (the tool names this plugin registers per Area 1) and does not reference any alternate tool name from another provider's convention (e.g. memory-lancedb's `memory_recall`/`memory_store`/`memory_forget`). Also confirm the prompt builder is genuinely parameterized by the `availableTools` set passed in at call time (per the real `buildMemoryPromptSection({availableTools, citationsMode})` signature) rather than hardcoding tool-name strings regardless of what's actually registered — toggle a tool off and confirm the guidance text changes accordingly (mirrors the real function's `hasMemorySearch`/`hasMemoryGet`-conditioned branching).
**Pass:** prompt text matches actually-registered tool names; disabling a tool changes the emitted guidance, proving genuine parameterization rather than a static string.

### TC-430-130: promptBuilder's guidance contains NO memory-core-specific file/line-range language that doesn't apply to this plugin
**Type:** integration, content check | **CI:** dual
Per R2, assert the emitted prompt text contains **no** occurrence of memory-core-specific phrasing: the literal strings `"MEMORY.md"`, `"USER.md"`, or `"Markdown files... under memory/"` (the exact `resolveMemorySourceContract`-style file description), and does not describe `memory_get`'s line-range behavior in terms that only make sense for a markdown-file excerpt (e.g. "pull only the needed lines" phrased in a way that presumes a text file) unless the plugin's own addressing scheme (Area 13/TC-430-095) genuinely supports an equivalent line-range concept for every record type it addresses — if the scheme is `<table>:<id>`-based rather than line-based for most record types, the guidance text must reflect *that* addressing model, not a copy-pasted memory-core description.
**Pass:** zero occurrences of memory-core-specific file phrasing; `memory_get` guidance text accurately describes this plugin's actual addressing semantics, not memory-core's.

### TC-430-131: `/learn` with `medium=memory` degrades to the host's generic remedy text, rather than erroring (Q8)
**Type:** integration, regression | **CI:** dual
Per the Step-4 Round-1 ruling (Q8): the `/learn` command's `"memory"` medium is explicitly out of scope for v1 — this plugin does not register a `LearnContribution` for it. Invoke `/learn` targeting the memory medium. Assert the host's existing generic fallback remedy text is shown (whatever the host already does when no plugin claims a given `LearnMedium`), and that this does **not** manifest as an unhandled error, crash, or a confusing message implying memory-core is still active.
**Pass:** graceful, generic remedy text; no error, no stale memory-core-specific wording.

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
## Step 4, Round 1 amendments (Project Leadership review) — summary

This section supplements, rather than replaces, the Step-3 traceability matrix and decisions above (left intact as the historical record of that round). It documents what changed in response to Leadership's Round-1 review.

### New areas added (gaps R1-R7)

| Area | Name | Gap | Test IDs | Count |
|---|---|---|---|---|
| 13 | Tool output contract conformance | R1 | TC-092–TC-102 | 11 |
| 14 | Fact-judgement correctness and pass-4 write boundary | R3 | TC-103–TC-107 | 5 |
| 15 | Maintenance idempotency and concurrency safety | R4 | TC-108–TC-112 | 5 |
| 16 | Credentials and secret handling | R5 | TC-113–TC-118 | 6 |
| 17 | Latency budget | R6 | TC-119–TC-123 | 5 |
| 18 | Lifecycle and clean shutdown | R7 | TC-124–TC-127 | 4 |
| 19 | promptBuilder content fidelity + `/learn` regression guard | R2, Q8 | TC-128–TC-131 | 4 |
| **Total new** | | | | **40** |

### Existing test cases revised in place (same ID, content updated; marked "REVISED — Step 4 Round 1" or "CONFIRMED unchanged" in the doc)

| TC ID | Area | Driving decision | What changed |
|---|---|---|---|
| TC-004 | 1 | Q3 | `publicArtifacts` declared explicitly, empty-list smoke test added |
| TC-005 | 1 | Q3 | `capabilities.candidates` must be exactly `[]` with no `candidates()` method (A22 deferred) |
| TC-035 | 4 | Q5 | Mixed-model rows: skip + log integrity warning + `health()` degraded (specific, not either/or) |
| TC-036 | 4 | Q5 | Embedding-unreachable: degraded/partial result with top-level warning, or explicit failure; never silent full-hybrid |
| TC-046 | 6 | Q1 | Rewritten as one-time idempotent intent import at cutover, with re-run-is-no-op assertion |
| TC-053 | 7 | R3 | Merge criterion narrowed to value-equivalence only; cross-references new TC-103 negative case |
| TC-067 | 9 | Q2 | Confirmed unchanged — framing already correct per Leadership |
| TC-073 | 9 | Q7 | Updated to require citing I)ruid's filed follow-up issue number once known |
| TC-086 | 11 | Q6 | Upgraded to a release gate; hard fail-closed requirement; added same-physical-DB detection-robustness sub-case |
| TC-088 | 12 | Q4 | Downgraded from a hot-reload functional test to a documentation check + restart verification, linked to Area 18 |

### Open questions from Step 3 — resolution status

| # | Step-3 question | Status after Round 1 |
|---|---|---|
| 1 | Intent-data continuity across cutover | **Resolved (Q1):** one-time idempotent import; see TC-430-046, with a QA pushback recorded below |
| 2 | `agent_chat` + `message_sent` unverified | **Deferred intentionally (Q2):** TC-430-067 stays verify-then-fix, implementer settles in Step 5 |
| 3 | `candidates()`/`publicArtifacts` scope | **Resolved (Q3):** both deferred/empty for v1; see TC-430-004/005 |
| 4 | Hot-reload support | **Resolved (Q4):** full restart is the v1 model; see TC-430-088 |
| 5 | Mixed-model fixture rejection mode | **Resolved (Q5):** skip + log + degraded health; see TC-430-035/036 |
| 6 | Two-agents-same-DB misconfiguration severity | **Resolved (Q6):** hard fail-closed, release gate; see TC-430-086 |
| 7 | Dashboard/webchat follow-up issue | **In progress (Q7):** I)ruid filing during this run; TC-430-073 needs the issue number once it exists — **not fully closed yet** |
| 8 | `/learn` memory medium scope | **Resolved (Q8):** out of scope for v1, with an explicit regression test; see TC-430-131 |

### Disagreements / pushback (as requested — not blocking, recorded for the record)

1. **R6 (latency budget) has no pinned numeric target.** TC-430-119/120/121/122/123 are written against "a documented budget" as a placeholder. A latency gate without a number cannot fail CI, only report. **Recommend pinning a concrete p95 figure before Step 5 implementation starts** — either inherited from active-memory's existing documented recall budget (if one exists) or set fresh as a new SLO — rather than discovering the right number informally during implementation. This is the one area where I'd push back on proceeding without a decision, since it's cheap to resolve now and expensive to retrofit a gate after the fact.
2. **Q1 (intent import) — recommend implementing via the same idempotent-job-ownership mechanism as the maintenance scheduler (Area 15), not an ad hoc migration script.** Not a disagreement with the decision itself, but with leaving the *mechanism* unspecified — "re-running creates no duplicates" is much more reliably true if it's structurally the same pattern as the already-required maintenance-job idempotency, rather than a one-off script relying on implementer discipline. Also flagged a genuine open sub-question: intents created in memory-core during a non-instantaneous fleet cutover window would not be captured by a single one-time import — worth a explicit answer before Step 5, not necessarily a blocker.
3. **Q6 (same-DB hard failure) — agreed with the decision, but the detection mechanism needs to be specified, not assumed.** TC-430-086's revision adds an explicit sub-case for same-physical-database-via-different-config-strings (host aliases, connection pooling, schema-only separation) to close a plausible loophole where naive string-equality detection would miss a real isolation breach. This isn't disagreement with Q6 so much as making sure the test actually enforces what Q6 intends.
4. **No disagreement with Q2, Q3, Q4, Q5, Q7, Q8 as decided** — each is actionable as stated and has been reflected directly in the relevant test case(s) with no QA-side concerns beyond what's noted above.

---

## Step 4, Round 2 (FINAL) — Project Leadership final decisions

Round 2 closes out the remaining open items from Round 1. **Test design is approved as of this round.**

### Latency gates pinned (resolves the Round-1 R6 pushback)

| TC ID | Gate | Value | Source |
|---|---|---|---|
| TC-430-119 | `memory_search` p95 | ≤ 750 ms | Leadership decision, Round 2 |
| TC-430-120 | `memory_get` p95 | ≤ 150 ms | Leadership decision, Round 2 |
| TC-430-121 | active-memory lane-1 trigger recall | ≤ 15,000 ms | `DEFAULT_TIMEOUT_MS = 15_000`, `extensions/active-memory/types.ts:4` — a real documented in-source constant, not the 1000 ms fallback contemplated when this gap was first raised |
| TC-430-122 | concurrent multi-agent p95 | ≤ 2× single-agent baseline (≤ 1,500 ms derived from TC-119's 750 ms) | Leadership decision, Round 2 |
| TC-430-123 | CI regression gate | fails at p95 increase > 25% over rolling baseline | Leadership decision, Round 2 |

**QA note:** TC-430-121's documented budget was independently verified in source rather than assumed — `extensions/active-memory/types.ts` defines both `DEFAULT_TIMEOUT_MS = 15_000` (the lane-1 recall-subagent timeout actually consumed by `recall-run.ts`'s `runRecallSubagent`) and a separate `DEFAULT_CLI_RUNTIME_RECALL_TIMEOUT_MS = 45_000` for the CLI-runtime recall path. The 15,000 ms figure is the correct citation for lane-1 in-turn trigger recall specifically; the 45,000 ms constant governs a different path and would be the wrong number to cite here.

### Q1 (intent continuity) — final mechanism confirmed, Round-1 pushback resolved
The import is not one-time in the literal sense — it runs on **every plugin boot**, is idempotent by memory-core's original intent id, and continues running until memory-core's intent store is retired (#18-era cleanup). This directly closes both open items from Round 1: the mechanism now is explicitly the same idempotent job-ownership pattern as Area 15 (not an ad hoc script), and the staggered-fleet-cutover race window is closed because every boot re-checks for not-yet-imported intents. TC-430-046 is revised accordingly (see Area 6) with an explicit new sub-case: an intent created in memory-core *after* the first import, picked up correctly on a later boot with no duplicates.

### Q6 (same-physical-DB detection) — accepted as written
TC-430-086's detection-robustness sub-case (host aliases, connection pooling, schema-only separation, not just literal database-name string equality) is accepted without further change.

### Q7 (dashboard/webchat follow-up) — resolved
Tracking issue filed: **nova-mind#847** (https://github.com/NOVA-Openclaw/nova-mind/issues/847). TC-430-073 updated to cite it directly as a hard documentation requirement, closing the "update when known" placeholder from Round 1.

### Updated disagreements/pushback status
All Round-1 pushback items are now resolved:
1. ~~R6 latency budget unpinned~~ — **resolved**, numbers pinned above.
2. ~~Q1 import mechanism/race window unspecified~~ — **resolved**, every-boot idempotent mechanism confirmed and tested (TC-430-046).
3. Q6 same-DB detection robustness — **accepted as written**, no further action.

QA has no remaining disagreements with the Step 4 design as of this round.

---

---

## Area 20 — Intent firing via before_prompt_build (TC-430-132..136)

**Added in step 5 (C7), pending QA review.** Approved by Project Leadership (Q3 ruling: firing must match memory-core or the intent tool is inert). The contract matched is extensions/memory-core/src/standing-intents-model.ts (eligibility 303-315, injection 284-300, defaults 1-5, scope encodings 74-105) and extensions/memory-core/index.ts:375-412 (the hook).

### TC-430-132: an armed intent fires on an eligible user turn and injects memory-core's exact context format
**Type:** integration | **CI:** dual
Create an intent with a trigger keyword; drive before_prompt_build with an eligible turn (trigger user, session, channel identity) whose prompt contains the keyword. Assert the injected `prependContext` equals `<standing_intents>\nStanding intent (created YYYY-MM-DD): <description>\n</standing_intents>` and the fire is recorded (fireCount, lastFiredAt).
**Pass:** exact format match; fire recorded.

### TC-430-133: ineligible turns never fire
**Type:** unit + integration | **CI:** dual
Non-user triggers (heartbeat/cron), sessions without channel identity (and not webchat), and missing session keys never inject and never record fires (isEligibleIntentTurn parity with standing-intents-model.ts:303-315).
**Pass:** no injection, fireCount unchanged.

### TC-430-134: cooldown suppresses refire; maxFires exhaustion flips status to fired; expiry gates
**Type:** integration | **CI:** dual
Within the cooldown window a matching prompt does not refire. After the window it fires again; at fire_count >= max_fires the status moves to `fired` and no further fires occur. Expired intents never match.
**Pass:** suppression window honored, exhaustion terminal, expiry gated.

### TC-430-135: injection caps of 3 intents / 1200 chars mirror memory-core
**Type:** integration | **CI:** dual
Five matching intents; the injection contains at most 3 lines and stays under 1200 characters (INTENT_INJECTION_MAX_COUNT/CHARS parity, model.ts:4-5).
**Pass:** caps enforced.

### TC-430-136: channel/sender scoping admits only matching turns
**Type:** integration | **CI:** dual
A channel-scoped intent fires for its channel/conversation identity and never for another (memory-core's encoded scope arrays, model.ts:74-105); senderScope=anyone admits other senders, sender admits only the creator's sender id.
**Pass:** no cross-channel or cross-sender injection.
