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
import type { AgentDbRegistry } from "./agent-db.js";

/** Placeholder text every non-C3 surface returns until its chunk lands. */
export const SKELETON_REASON =
  "nova-mind-memory skeleton: the DB-backed implementation lands with C4-C6 (SE #1509)";

/**
 * Build the provider-neutral runtime (the surface every host consumer
 * prefers: gateway memory.search v2, doctor, active-memory, memory-wiki).
 *
 * C3: the handle is backed by the AgentDbRegistry.  health() aggregates over
 * the registry and answers every authenticated caller; search/get respect
 * the fail-closed status machine — a failed-closed or unavailable agent
 * yields an explicit warning result, never fabricated or blended content.
 * The real query bodies land with C5 (search) and C6 (get); C4 adds the
 * audience scoping inside them.
 */
export function buildProviderRuntime(params: {
  registry: AgentDbRegistry;
  loggerDebug?: (message: string) => void;
}): MemoryProviderRuntime {
  const { registry, loggerDebug } = params;
  return {
    async open({ agentId, context }) {
      /**
       * Caller-bound handle.  open() itself never throws on database
       * status — the handle's methods surface it, and health must answer
       * even for unhealthy agents.  assertCurrent() is called around the
       * awaits (Area 3 discipline; C4 extends it inside the query bodies).
       */
      await registry.openForAgent(agentId);
      context.assertCurrent?.();
      const provider: MemoryProviderHandle = {
        capabilities: {
          // Only the memory corpus is served; "sessions" search would be
          // declared here only when C5 wires it — never silently claimed.
          sources: ["memory"],
          pagination: false,
          candidates: [],
          projectFilter: false,
        },
        async search(request) {
          context.assertCurrent?.();
          try {
            // Fail-closed/unavailable agents throw from ensureUsable; the
            // warning result makes the denial caller-visible without
            // fabricating an empty-looking success.
            await registry.ensureUsable(agentId);
            loggerDebug?.(`search agent=${agentId}: ${SKELETON_REASON}`);
            return { hits: [] };
          } catch (err) {
            return { hits: [], warnings: [String((err as Error).message)] };
          }
        },
        async get(request) {
          context.assertCurrent?.();
          try {
            await registry.ensureUsable(agentId);
            loggerDebug?.(`get agent=${agentId}: ${SKELETON_REASON}`);
            return { status: "not_found" };
          } catch (err) {
            // Denial surfaces as not_found WITH the warning: never silent.
            return { status: "not_found", warnings: [String((err as Error).message)] };
          }
        },
        async health() {
          // Aggregate, operational-fields-only health; answers every
          // authenticated caller including host/status purpose.
          return registry.health();
        },
        async close() {
          // Per-caller lease cleanup is a no-op until C4 owns leases; the
          // registry's own pools close via closeAll() on plugin close.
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
  registry: AgentDbRegistry;
  loggerDebug?: (message: string) => void;
}): MemoryPluginCapability {
  return {
    providerRuntime: buildProviderRuntime(params),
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
