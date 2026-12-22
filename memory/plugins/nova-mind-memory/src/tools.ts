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
import { jsonToolResult } from "./tool-result.js";
import type { AgentDbRegistry } from "./agent-db.js";
import type { NormalizedPluginConfig } from "./config.js";
import { resolveAgentIdFromSessionKey } from "./agent-db.js";
import { resolveReadScope, type MemoryCallerAuthority } from "./audience.js";
import { searchMemory, MAX_RESULTS_CAP } from "./search.js";
import { getMemoryRecord } from "./get.js";

/** MemorySearchSchema (host contract) + hard caps (C5-verify LOW finding).
 * maxLength derivations: 2000 chars for a search query is far beyond any
 * legitimate keyword/semantic lookup yet small enough that a caller
 * cannot smuggle a whole document into the embedder or the tsquery;
 * 200 for a get path matches parseMemoryPath's existing bound (the
 * strict two-component shape cannot legitimately be longer). */
const QUERY_MAX_CHARS = 2000;
const PATH_MAX_CHARS = 200;

const MEMORY_SEARCH_PARAMETERS = {
  type: "object",
  properties: {
    query: { type: "string", maxLength: QUERY_MAX_CHARS },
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
    path: { type: "string", maxLength: PATH_MAX_CHARS },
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
  // Oversized input is rejected BEFORE any I/O (no pool, no embed call).
  if (params.query.length > QUERY_MAX_CHARS) {
    throw new Error(
      `memory_search: query exceeds ${QUERY_MAX_CHARS} characters (got ${params.query.length})`
    );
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
  config: Pick<NormalizedPluginConfig, "memoryTypePriorities" | "conversation">;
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
        // #876: TWO ids, two jobs.  The SESSION agent id (ctx.agentId or
        // the session-key parent) stays the audience-match key for
        // resolveReadScope (TC-430-025: the host mints audience.agentId in
        // session terms — "focus-library", "coder" — and the audience
        // must match what the session claims to be, not which database
        // backs it).  The DB-OWNING id routes the registry: unmapped
        // subagent turns and focus-* agents share the host peer's
        // database (nova-mind#876), resolved through the registry's own
        // config so the rule can never drift between caller surfaces.
        const sessionAgentId =
          (typeof ctx.agentId === "string" && ctx.agentId.trim() ? ctx.agentId : undefined) ??
          resolveAgentIdFromSessionKey(
            typeof ctx.sessionKey === "string" ? ctx.sessionKey : undefined
          ) ??
          "main";
        const dbAgentId = params.registry.resolveTurnDbAgentId({
          agentId: ctx.agentId,
          sessionKey: ctx.sessionKey,
        });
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
        const scopeResolution = resolveReadScope(authority, sessionAgentId);
        const outcome = await searchMemory({
          registry: params.registry,
          agentId: dbAgentId,
          ...searchParams,
          ...(scopeResolution.scope ? { scope: scopeResolution.scope } : {}),
          config: params.config,
        });
        // #869: the host contract requires the { content, details }
        // envelope on EVERY branch — happy, degraded and catch alike
        // (jsonToolResult documents the three live consumers).
        return jsonToolResult(outcome);
      } catch (err) {
        // Tools degrade, never crash the turn (TC-430-032's rule).  The
        // degraded payload itself (empty results + actionable warning) is
        // what the caller sees; the envelope wrap keeps activity
        // recording and Code Mode unwrap working on this path too.
        return jsonToolResult({
          results: [],
          corpusOutcomes: {},
          warning: String((err as Error).message),
        });
      }
    },
  };
}

/**
 * Read + validate memory_get params.  Unknown fields are rejected (the
 * schema's additionalProperties:false, enforced in code too); corpus
 * accepts only the host contract's memory/wiki/all — sessions is
 * rejected here as well as by the schema (TC-430-102: the get corpus
 * enum deliberately has no sessions value, and the rejection is loud).
 */
function readGetParams(raw: unknown): {
  path: string;
  from?: number;
  lines?: number;
  corpus?: "memory" | "wiki" | "all";
} {
  const params = (raw ?? {}) as Record<string, unknown>;
  if (typeof params.path !== "string" || params.path.trim().length === 0) {
    throw new Error("memory_get requires a non-empty 'path' string");
  }
  if (params.path.length > PATH_MAX_CHARS) {
    throw new Error(
      `memory_get: path exceeds ${PATH_MAX_CHARS} characters (got ${params.path.length})`
    );
  }
  const allowed = new Set(["path", "from", "lines", "corpus"]);
  for (const key of Object.keys(params)) {
    if (!allowed.has(key)) {
      throw new Error(`memory_get: unknown parameter '${key}'`);
    }
  }
  if (
    params.corpus !== undefined &&
    !["memory", "wiki", "all"].includes(String(params.corpus))
  ) {
    throw new Error(
      `memory_get: unsupported corpus '${String(params.corpus)}' ` +
        `(memory, wiki, all — sessions is not readable via get)`
    );
  }
  if (
    params.from !== undefined &&
    (typeof params.from !== "number" || !Number.isInteger(params.from) || params.from < 1)
  ) {
    throw new Error("memory_get: from must be an integer >= 1");
  }
  if (
    params.lines !== undefined &&
    (typeof params.lines !== "number" || !Number.isInteger(params.lines) || params.lines < 1)
  ) {
    throw new Error("memory_get: lines must be an integer >= 1");
  }
  const from: number | undefined =
    params.from !== undefined ? (params.from as number) : undefined;
  const lines: number | undefined =
    params.lines !== undefined ? (params.lines as number) : undefined;
  const corpus: "memory" | "wiki" | "all" | undefined =
    params.corpus !== undefined
      ? (params.corpus as "memory" | "wiki" | "all")
      : undefined;
  return {
    path: params.path,
    ...(from !== undefined ? { from } : {}),
    ...(lines !== undefined ? { lines } : {}),
    ...(corpus !== undefined ? { corpus } : {}),
  };
}

/**
 * Build the memory_get tool (C6): resolves <source_type>:<source_id> and
 * channel_transcripts:<id> paths against the agent's database with the C4
 * audience rules, deterministic rendering, and from/lines windowing.
 */
export function createMemoryGetTool(params?: {
  registry?: AgentDbRegistry;
  ctx?: Record<string, unknown>;
}): AnyAgentTool {
  return {
    name: "memory_get",
    label: "Memory Get",
    description:
      "Read a specific nova-mind memory record by the path returned from " +
      "memory_search (<source_type>:<source_id> or channel_transcripts:<id>), " +
      "as a deterministically rendered excerpt with continuation info.",
    parameters: MEMORY_GET_PARAMETERS,
    async execute(_toolCallId, rawParams) {
      try {
        const getParams = readGetParams(rawParams);
        if (!params?.registry) {
          // No registry in this throwaway context: degrade, never throw.
          // Wrapped per #869 so every branch is envelope-shaped.
          return jsonToolResult({
            status: "error",
            error: "memory_get is not wired to a registry in this context",
          });
        }
        const ctx = params.ctx ?? {};
        // #876: session agentId for the audience match (TC-430-025),
        // dbAgentId for the pool — same split as createMemorySearchTool.
        const sessionAgentId =
          (typeof ctx.agentId === "string" && ctx.agentId.trim() ? ctx.agentId : undefined) ??
          resolveAgentIdFromSessionKey(
            typeof ctx.sessionKey === "string" ? ctx.sessionKey : undefined
          ) ??
          "main";
        const dbAgentId = params.registry.resolveTurnDbAgentId({
          agentId: ctx.agentId,
          sessionKey: ctx.sessionKey,
        });
        const audience = ctx.memoryAudience as
          | { kind: "owner-private" | "conversation"; agentId: string; sessionKey?: string }
          | undefined;
        const authority: MemoryCallerAuthority = {
          kind: "session",
          sessionKey: typeof ctx.sessionKey === "string" ? ctx.sessionKey : "",
          sandboxed: false,
          ...(audience ? { audience: audience as never } : {}),
        };
        const scopeResolution = resolveReadScope(authority, sessionAgentId);
        const result = await getMemoryRecord({
          registry: params.registry,
          agentId: dbAgentId,
          ...getParams,
          ...(scopeResolution.scope ? { scope: scopeResolution.scope } : {}),
        });
        return jsonToolResult(result);
      } catch (err) {
        return jsonToolResult({ status: "error", error: String((err as Error).message) });
      }
    },
  };
}
