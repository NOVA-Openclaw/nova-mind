/**
 * Capability assembly for nova-mind-memory (C2): the single
 * registerMemoryCapability payload with ALL EIGHT keys own-enumerable.
 *
 * WHY every key is written explicitly, even the undefined ones: the host
 * merges the slot owner's registration field-by-field with the dreaming
 * sidecar's ({ ...contributor.capability, ...owner.capability },
 * src/plugins/memory-state.ts:81-150).  A key present on OUR object — even
 * undefined/null — shadows memory-core's value; a key omitted falls through
 * to it (Judge ruling C).  With memory-core fully unloaded (ruling A) this
 * is defence in depth: it also guarantees no future loader change can
 * silently resurrect memory-core's behaviour under our slot.
 */

import type {
  MemoryFlushToolsPlan,
  MemoryPluginCapability,
  MemoryPromptSectionParams,
  MemoryProviderHandle,
  MemoryProviderRuntime,
} from "./plugin-types.js";

/** Placeholder text every skeleton surface returns until its chunk lands. */
export const SKELETON_REASON =
  "nova-mind-memory skeleton: the DB-backed implementation lands with C3-C6 (SE #1509)";

/**
 * Build the provider-neutral runtime (the surface every host consumer
 * prefers: gateway memory.search v2, doctor, active-memory, memory-wiki).
 *
 * C2's handle is shape-conformant but honest: health() answers every
 * authenticated caller with status "unavailable" until C3/C4 wire the real
 * DB layer; search returns zero hits; get returns an explicit not-found.
 * The host's shape enforcement (memory-runtime.ts:260-280) accepts this
 * combination: capabilities.candidates is an empty array with no
 * candidates() method — the deliberately supported "not implemented yet"
 * state (TC-430-005's deferred-candidates ruling).
 */
export function buildProviderRuntime(loggerReason?: (message: string) => void): MemoryProviderRuntime {
  return {
    async open({ agentId, context }) {
      /**
       * Caller-bound handle.  Each method re-asserts caller currency around
       * awaits (Area 3's discipline; the real awaits arrive with C4 — the
       * calls are already in place so C4 fills bodies, not structure).
       */
      const provider: MemoryProviderHandle = {
        capabilities: {
          // Only the memory corpus is served; "sessions" search lands with
          // the C5 corpus work if wired, never silently claimed.
          sources: ["memory"],
          pagination: false,
          candidates: [],
          projectFilter: false,
        },
        async search(request) {
          context.assertCurrent?.();
          // Honest skeleton: zero hits, no fabricated content.  A corpus
          // warning is deliberately NOT set — an empty result must not be
          // presented as partial coverage (that convention starts with the
          // real implementation in C5).
          loggerReason?.(`search requested for agent=${agentId}: ${SKELETON_REASON}`);
          return { hits: [] };
        },
        async get(request) {
          context.assertCurrent?.();
          // Explicit not_found: denial and failure must never become empty
          // success (contract comment, memory-provider-runtime-types.ts).
          loggerReason?.(`get requested for agent=${agentId}: ${SKELETON_REASON}`);
          return { status: "not_found" };
        },
        async health() {
          // Contract: health must answer for EVERY authenticated caller,
          // including host authority with purpose "status".  The skeleton
          // answers honestly: unavailable until C3/C4 land.
          return { status: "unavailable", details: { reason: SKELETON_REASON } };
        },
        async close() {
          // Nothing is opened yet; C4 turns this into lease cleanup.
        },
      };
      return { provider };
    },
  };
}

/**
 * promptBuilder: the "Memory Recall" prompt section (host consumer:
 * buildMemoryPromptSection).  Content fidelity tests (TC-430-128..130) land
 * with C11, but the structural contract starts here:
 *   * absent when neither memory tool is available for the session;
 *   * names exactly the tools this plugin registers;
 *   * no memory-core file/line phrasing (no MEMORY.md/USER.md wording) —
 *     this plugin addresses database records, not workspace markdown.
 */
export function buildPromptSection(params: MemoryPromptSectionParams): string[] {
  const hasSearch = params.availableTools.has("memory_search");
  const hasGet = params.availableTools.has("memory_get");
  if (!hasSearch && !hasGet) {
    // Mirrors memory-core's early-exit: no tools, no section.
    return [];
  }
  const lines: string[] = ["## Memory Recall"];
  if (hasSearch) {
    lines.push(
      "Use memory_search to retrieve remembered facts, lessons, and past " +
        "conversation content from the nova-mind memory database when the " +
        "answer depends on prior context."
    );
  }
  if (hasGet) {
    lines.push(
      "Use memory_get to read a specific record by the path memory_search " +
        "returned.  Unavailable or unknown paths are reported as errors, " +
        "never guessed."
    );
  }
  lines.push(
    "Partial, stale, or unavailable recall still requires disclosure."
  );
  return lines;
}

/**
 * providerFlushPlanResolver — the pre-compaction memory flush (Area 8).
 *
 * C2 returns null, which the host treats as "provider-specific skip":
 * compaction proceeds without a flush attempt and the skip is logged by the
 * host (memory-flush-plan.ts guard).  C10 replaces the body with the
 * tools-arm plan persisting to the per-agent DB.  The KEY is registered now
 * so the defence-in-depth argument (ruling C) holds from the first boot.
 */
export async function resolveFlushPlan(): Promise<MemoryFlushToolsPlan | null> {
  // Deliberate null: see header. Returning a half-working plan here would be
  // worse than skipping — a flush that persisted nowhere would silently lose
  // the pre-compaction context it claims to save.
  return null;
}

/**
 * Assemble the full eight-key capability payload.
 *
 * `runtime` is written explicitly as undefined: the provider-neutral
 * providerRuntime above is the active surface; declaring the legacy key
 * (undefined) still shadows any sidecar value per ruling C, without shipping
 * a half-working legacy runtime the host would never use.
 */
export function buildMemoryCapability(params: {
  loggerDebug?: (message: string) => void;
}): MemoryPluginCapability {
  return {
    providerRuntime: buildProviderRuntime(params.loggerDebug),
    runtime: undefined,
    promptBuilder: buildPromptSection,
    providerFlushPlanResolver: resolveFlushPlan,
    // Active-memory lane-1 engagement (TC-430-007): without these the
    // recall lane is silently skipped.  Exact names per the Final Design.
    recallToolNames: ["memory_search", "memory_get"],
    deterministicRecallToolName: "memory_search",
    supportsPrivateTranscriptRecall: true,
    publicArtifacts: {
      // TC-430-004: declared explicitly, empty in v1 — no public-artifact
      // browsing implemented yet; the host's listing path must tolerate [].
      async listArtifacts(_params: unknown): Promise<unknown[]> {
        return [];
      },
    },
  };
}
