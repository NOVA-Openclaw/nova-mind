/**
 * Agent-facing tools for nova-mind-memory.
 *
 * C5: memory_search executes the REAL hybrid engine (src/search.ts) with
 * tightened parameter schemas — additionalProperties: false, typed and
 * bounded fields, exactly mirroring the host contract
 * (extensions/memory-core/src/memory-tool-contract.ts MemorySearchSchema /
 * MemoryGetSchema), with one documented addition: maxResults is capped at
 * 100 so a caller cannot request an unbounded scan.
 *
 * The host hardcodes the tool names "memory_search" and "memory_get" in
 * doctor, the tool-surface fallback, core-tool-facts and status reactions —
 * so the exact names are load-bearing (TC-430-002/003/010/012).
 *
 * memory_get keeps its honest not_found stub until C6 lands the
 * <table>:<id> addressing (the path builder is already shared so the
 * round-trip contract cannot drift).
 */

import type { AnyAgentTool } from "./plugin-types.js";
import type { AgentDbRegistry } from "./agent-db.js";
import type { NormalizedPluginConfig } from "./config.js";
import { resolveAgentIdFromSessionKey } from "./agent-db.js";
import { resolveReadScope, type MemoryCallerAuthority } from "./audience.js";
import { searchMemory, MAX_RESULTS_CAP } from "./search.js";
import { SKELETON_REASON } from "./capability.js";

/** MemorySearchSchema (host contract) + hard maxResults cap. */
const MEMORY_SEARCH_PARAMETERS = {
  type: "object",
  properties: {
    query: { type: "string" },
    maxResults: { type: "integer", minimum: 1, maximum: MAX_RESULTS_CAP },
    minScore: { type: "number" },
    corpus: { type: "string", enum: ["memory", "wiki", "all", "sessions"] },
  },
  required: ["query"],
  additionalProperties: false,
} as const;

/** MemoryGetSchema (host contract): corpus enum deliberately excludes sessions. */
const MEMORY_GET_PARAMETERS = {
  type: "object",
  properties: {
    path: { type: "string" },
    from: { type: "integer", minimum: 1 },
    lines: { type: "integer", minimum: 1 },
    corpus: { type: "string", enum: ["memory", "wiki", "all"] },
  },
  required: ["path"],
  additionalProperties: false,
} as const;

/** Coerce + bound one tool call's params; throws on unknown fields. */
function readSearchParams(raw: unknown): {
  query: string;
  maxResults?: number;
  minScore?: number;
  corpus?: "memory" | "wiki" | "all" | "sessions";
} {
  const params = (raw ?? {}) as Record<string, unknown>;
  if (typeof params.query !== "string" || params.query.trim().length === 0) {
    throw new Error("memory_search requires a non-empty 'query' string");
  }
  // Unknown fields are rejected, not ignored: additionalProperties false is
  // enforced here as well as declared in the schema (defence in depth).
  const allowed = new Set(["query", "maxResults", "minScore", "corpus"]);
  for (const key of Object.keys(params)) {
    if (!allowed.has(key)) {
      throw new Error(`memory_search: unknown parameter '${key}'`);
    }
  }
  if (
    params.maxResults !== undefined &&
    (typeof params.maxResults !== "number" ||
      !Number.isInteger(params.maxResults) ||
      params.maxResults < 1 ||
      params.maxResults > MAX_RESULTS_CAP)
  ) {
    throw new Error(`memory_search: maxResults must be an integer 1..${MAX_RESULTS_CAP}`);
  }
  if (params.minScore !== undefined && typeof params.minScore !== "number") {
    throw new Error("memory_search: minScore must be a number");
  }
  if (
    params.corpus !== undefined &&
    !["memory", "wiki", "all", "sessions"].includes(String(params.corpus))
  ) {
    throw new Error(
      `memory_search: unsupported corpus '${String(params.corpus)}' (memory, wiki, all, sessions)`
    );
  }
  // Typed locals so the conditional spreads keep their narrowed types.
  const maxResults: number | undefined =
    params.maxResults !== undefined ? (params.maxResults as number) : undefined;
  const minScore: number | undefined =
    params.minScore !== undefined ? (params.minScore as number) : undefined;
  const corpus: "memory" | "wiki" | "all" | "sessions" | undefined =
    params.corpus !== undefined
      ? (params.corpus as "memory" | "wiki" | "all" | "sessions")
      : undefined;
  return {
    query: params.query,
    ...(maxResults !== undefined ? { maxResults } : {}),
    ...(minScore !== undefined ? { minScore } : {}),
    ...(corpus !== undefined ? { corpus } : {}),
  };
}

/**
 * Build the memory_search tool wired to the registry + engine.
 *
 * The host's per-session factory ctx carries the per-turn facts (agentId,
 * sessionKey, and — when granted — the memoryAudience).  Identity is read
 * from the CTX, never from caller-supplied params: agentId if present, else
 * the parent agent parsed from the session key (subagents share the
 * parent's database), else the gateway default.
 */
export function createMemorySearchTool(params: {
  registry: AgentDbRegistry;
  config: Pick<NormalizedPluginConfig, "memoryTypePriorities">;
  ctx?: Record<string, unknown>;
}): AnyAgentTool {
  return {
    name: "memory_search",
    label: "Memory Search",
    description:
      "Hybrid semantic + keyword search over the agent's nova-mind memory " +
      "database (facts, lessons, memory records), ranked with per-type " +
      "priority weights. Partial results carry a top-level warning that " +
      "must be surfaced to the user.",
    parameters: MEMORY_SEARCH_PARAMETERS,
    async execute(_toolCallId, rawParams) {
      try {
        const searchParams = readSearchParams(rawParams);
        const ctx = params.ctx ?? {};
        const agentId =
          (typeof ctx.agentId === "string" && ctx.agentId.trim() ? ctx.agentId : undefined) ??
          resolveAgentIdFromSessionKey(
            typeof ctx.sessionKey === "string" ? ctx.sessionKey : undefined
          ) ??
          "main";
        // Audience scoping for the sessions corpus: the host grants plugin
        // tools a memoryAudience on the ctx (owner-private or
        // conversation); resolve it with the same C4 rules the provider
        // handle uses.  No audience => no sessions scope => sessions reads
        // are denied by resolveReadScope, surfaced as an explicit warning.
        const audience = (ctx as Record<string, unknown>).memoryAudience as
          | { kind: "owner-private" | "conversation"; agentId: string; sessionKey?: string }
          | undefined;
        const authority: MemoryCallerAuthority = {
          kind: "session",
          sessionKey: typeof ctx.sessionKey === "string" ? ctx.sessionKey : "",
          sandboxed: false,
          ...(audience ? { audience: audience as never } : {}),
        };
        const scopeResolution = resolveReadScope(authority, agentId);
        const outcome = await searchMemory({
          registry: params.registry,
          agentId,
          ...searchParams,
          ...(scopeResolution.scope ? { scope: scopeResolution.scope } : {}),
          config: params.config,
        });
        return outcome;
      } catch (err) {
        // Tools degrade, never crash the turn (TC-430-032's rule).
        return { results: [], corpusOutcomes: {}, warning: String((err as Error).message) };
      }
    },
  };
}

/**
 * Build the memory_get tool.  C6 lands the real path addressing; until
 * then an explicit not_found keeps the contract honest (never fabricated
 * content, never a silent success).
 */
export function createMemoryGetTool(): AnyAgentTool {
  return {
    name: "memory_get",
    label: "Memory Get",
    description:
      "Read a specific nova-mind memory record by the path returned from " +
      "memory_search (<source_type>:<source_id>).",
    parameters: MEMORY_GET_PARAMETERS,
    async execute(_toolCallId, rawParams) {
      const params = (rawParams ?? {}) as Record<string, unknown>;
      if (typeof params.path !== "string" || params.path.trim().length === 0) {
        return { status: "error", error: "memory_get requires a non-empty 'path' string" };
      }
      return { status: "not_found", error: SKELETON_REASON };
    },
  };
}
