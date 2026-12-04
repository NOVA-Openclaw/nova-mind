/**
 * Tool stubs for nova-mind-memory (C2).
 *
 * The host hardcodes the tool names "memory_search" and "memory_get" in
 * doctor (doctor-memory-search.ts:140), the tool-surface fallback
 * (tool-surface-plan.ts:150), core replay facts (core-tool-facts.ts:96-97)
 * and status reactions — so the plugin registers EXACTLY those names, unlike
 * memory-lancedb's memory_recall precedent (TC-430-002/003/010/012).
 *
 * C2 registers thin, honest delegating stubs: each call returns a graceful
 * structured unavailability the agent loop can recover from (tools degrade,
 * never crash the turn).  C5 (search: hybrid ranking) and C6 (get: path
 * addressing) replace the execute bodies.
 */

import type { AnyAgentTool } from "./plugin-types.js";
import { SKELETON_REASON } from "./capability.js";

/** Shared JSON-schema parameter shape for the skeleton tools. */
const SKELETON_PARAMETERS = {
  type: "object",
  properties: {},
  additionalProperties: true,
} as const;

/**
 * Build the memory_search tool.  The C5 schema will be
 * { query: string (required), maxResults?, minScore?, corpus? } per
 * MEMORY_SEARCH_TOOL_CONTRACT; the skeleton accepts and echoes its input so
 * the registration surface is exercisable end-to-end from C2.
 */
export function createMemorySearchTool(): AnyAgentTool {
  return {
    name: "memory_search",
    label: "Memory Search",
    description:
      "Search the agent's nova-mind memory database (facts, lessons, " +
      "conversation history) using hybrid semantic + keyword ranking.",
    parameters: SKELETON_PARAMETERS,
    async execute(_toolCallId, params) {
      // Graceful degradation: the agent loop must be able to continue the
      // turn when the memory backend is not implemented yet.
      return {
        unavailable: true,
        error: SKELETON_REASON,
        echo: params,
      };
    },
  };
}

/**
 * Build the memory_get tool.  The C6 schema will be
 * { path: string (required), from?, lines?, corpus? } with the DB-native
 * <table>:<id> addressing scheme; corpus enum deliberately excludes
 * "sessions" (TC-430-102).
 */
export function createMemoryGetTool(): AnyAgentTool {
  return {
    name: "memory_get",
    label: "Memory Get",
    description:
      "Read a specific nova-mind memory record by the path returned from " +
      "memory_search.",
    parameters: SKELETON_PARAMETERS,
    async execute(_toolCallId, params) {
      return {
        unavailable: true,
        error: SKELETON_REASON,
        echo: params,
      };
    },
  };
}
