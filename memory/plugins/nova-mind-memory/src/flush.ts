/**
 * Pre-compaction memory flush — the tools arm (C10, nova-mind#430).
 *
 * The host contract (cited from the production tree,
 * /home/nova/nova-openclaw-production):
 * - `MemoryFlushToolsPlan` — src/plugins/registry-contribution-types.ts:207-218:
 *   `{ prompt, systemPrompt, relativePath?: never (absent on every tools
 *   plan), persistenceToolNames, lookupToolNames? }` + optional timing
 *   (`Partial<MemoryFlushPlanTiming>`: softThresholdTokens,
 *   forceFlushTranscriptBytes, reserveTokensFloor — the host fills the
 *   omitted ones, memory-flush-plan.ts:96-102).
 * - Slot-owner guard — src/auto-reply/reply/memory-flush-plan.ts:83-86:
 *   a tools-arm plan from a plugin that is NOT the selected memory slot
 *   owner is logged + skipped (`selectedSlotOwner`).  Our deployed config
 *   (config.example.json) sets `slots.memory = "nova-mind-memory"` with
 *   memory-core absent from `plugins.entries` entirely — unloaded, so
 *   memory-core's file flush never registers, and ours is the honoured
 *   plan (proved by the c10a unit tests).
 * - The flush run — src/auto-reply/reply/memory-flush-prepare.ts:60-110:
 *   the host builds a DETACHED maintenance session, projects ONLY this
 *   plugin's persistence + lookup tools (agent-tools.memory-flush.ts:105-124
 *   projectMemoryFlushTools filters by ownerPluginId), and hands the run
 *   a `MemoryFlushToolRunContext` whose `flushId` is derived per
 *   (sourceSessionId, lifecycleRevision, compactionCount) —
 *   src/agents/agent-tools.memory-flush.types.ts:2-8 +
 *   memory-flush-session.ts deriveMemoryFlushId.
 * - The plugin tool ctx — src/plugins/tool-types.ts:138:
 *   `memoryFlush?: { flushId: string }` — the flush-save tool reads the
 *   flush id from there.
 *
 * Storage: nova_flush_notes (migration 095, declared in schema.sql).
 * Audience: the write is owner-scoped to the agent + session that
 * compacted — per-agent DB isolation (C3) + session_key lineage; the
 * read side serves flush notes through the memory corpus (owner-private
 * and operator scopes only, the C4/C5 corpus rule).
 * Dedupe: flush_id UNIQUE — a retried flush (same derived flushId)
 * inserts nothing (TC-430-061).
 * Failure: a flush NEVER blocks compaction (TC-430-064) — persistFlushNote
 * resolves to a clean failure the caller surfaces as a tool error result;
 * the host logs it and compaction proceeds.  A single-row INSERT is atomic:
 * a rollback mid-flush leaves no partial rows.
 */

import type { AgentDbRegistry, AgentPoolLike } from "./agent-db.js";
import { SUPPORTED_EMBEDDING_MODEL } from "./config.js";
import { embedQuery } from "./embedding.js";

/** The persistence tool's registered name (exact, host-listed). */
export const FLUSH_SAVE_TOOL_NAME = "memory_flush_save";

/** Bounded note payload (additionalProperties:false is set on the tool). */
export const FLUSH_NOTES_MAX_CHARS = 60_000;

/**
 * The flush prompt (registry-contribution-types.ts:210 `prompt`): the
 * instruction the host issues to the detached flush run.  Named plain —
 * the tool-call result is the persistence evidence the host records
 * (wrapPersistenceTool, agent-tools.memory-flush.ts:90-100).
 */
export const FLUSH_PROMPT =
  "Before this session compacts, save the pre-compaction context that " +
  "must survive the transcript reset — decisions, open threads, and the " +
  "state a fresh session needs. Use the memory_flush_save tool with a " +
  "complete note; do not split it. Use memory_search first if you need " +
  "to check what is already stored.";

/**
 * The flush systemPrompt (registry-contribution-types.ts:211
 * `systemPrompt`): joined by the host onto the run's extra system prompt
 * (memory-flush-prepare.ts:165-167).
 */
export const FLUSH_SYSTEM_PROMPT = [
  "You are running a pre-compaction memory flush.",
  "Capture the durable essence of the compacting session: decisions and their reasons, open TODOs, and the state a fresh session needs to continue.",
  "One complete note via memory_flush_save beats several fragmentary ones.",
  "The flush is best-effort: if the tool reports the database is unreachable, say so and finish — compaction must not be blocked.",
].join("\n");

/**
 * Persistence tool parameter schema (bounded, closed):
 * maxLength on every string + additionalProperties:false (the b0e7e8f
 * LOW-fix convention).
 */
export const FLUSH_SAVE_TOOL_PARAMETERS = {
  type: "object",
  properties: {
    notes: {
      type: "string",
      maxLength: FLUSH_NOTES_MAX_CHARS,
      description:
        "The pre-compaction note to persist — a complete summary of what " +
        "must survive the compaction.",
    },
  },
  required: ["notes"],
  additionalProperties: false,
} as const;

/** One flush-note persistence attempt's outcome. */
export type FlushPersistResult =
  | { status: "saved"; flushId: string; deduped: boolean }
  | { status: "skipped"; flushId: string; reason: string }
  | { status: "unavailable"; flushId: string; reason: string };

/**
 * Persist one flush note (owner-scoped, deduped on flushId).
 *
 * @param deps.embedFn  injectable embedder (unit tests fake it; production
 *                     is src/embedding.ts embedQuery — the snowflake client).
 *
 * WHY keyword-only degradation: if the embedding service is unreachable at
 * flush time the note is STILL persisted with a NULL embedding — keyword
 * (tsvector) coverage only, clearly stated, never a blocked flush — the
 * migration's embedding column is nullable exactly for this.
 */
export async function persistFlushNote(params: {
  registry: AgentDbRegistry;
  agentId: string;
  /**
   * #876: the DB-OWNING agent id (host peer for subagent/focus turns).
   * Optional — omitted, the pool routes on agentId (the pre-#876
   * behavior, preserved for direct callers). The INSERT's agent_id
   * column ALWAYS records params.agentId (the session identity — the
   * flush lineage: WHO compacted), never the routing id.
   */
  dbAgentId?: string;
  sessionKey: string;
  flushId: string;
  notes: string;
  deps?: { embedFn?: (text: string) => Promise<number[]> };
}): Promise<FlushPersistResult> {
  const notes = typeof params.notes === "string" ? params.notes : "";
  if (!params.flushId) {
    return { status: "skipped", flushId: "", reason: "no flush id in the run context" };
  }
  if (!notes.trim()) {
    return { status: "skipped", flushId: params.flushId, reason: "empty note" };
  }

  // Embed BEST-EFFORT before any write: the snowflake client is a
  // read-only compute service; its failure degrades to keyword-only.
  let embedding: number[] | null = null;
  const embedFn = params.deps?.embedFn ?? embedQuery;
  try {
    embedding = await embedFn(notes);
  } catch {
    embedding = null; // keyword-only coverage, stated above
  }

  try {
    // #876: pool routing on the DB owner; row lineage on the session agent.
    const poolAgentId = params.dbAgentId ?? params.agentId;
    const inserted = await params.registry.withAgent(
      poolAgentId,
      async (pool: AgentPoolLike) => {
        // Dedupe on flushId (TC-430-061): the UNIQUE constraint is the
        // guarantee; the ON CONFLICT makes the retry a verified no-op.
        const result = await pool.query(
          `INSERT INTO nova_flush_notes
             (agent_id, session_key, flush_id, content, embedding, embedding_model)
           VALUES ($1, $2, $3, $4, $5::vector, $6)
           ON CONFLICT (flush_id) DO NOTHING
           RETURNING id`,
          [
            params.agentId,
            params.sessionKey,
            params.flushId,
            notes.slice(0, FLUSH_NOTES_MAX_CHARS),
            embedding ? JSON.stringify(embedding) : null,
            embedding ? SUPPORTED_EMBEDDING_MODEL : null,
          ]
        );
        return (result.rows ?? []).length;
      }
    );
    if (inserted === 0) {
      // Same derived flushId as an earlier attempt: the retry persists
      // nothing — the guarantee the host's flush retry logic leans on.
      return { status: "skipped", flushId: params.flushId, reason: "duplicate flush id" };
    }
    return { status: "saved", flushId: params.flushId, deduped: false };
  } catch (err) {
    // TC-430-064: DB unreachable (or any failure) is a CLEAN failure —
    // never a throw past the tool boundary, never a blocked compaction.
    return {
      status: "unavailable",
      flushId: params.flushId,
      reason: String((err as Error)?.message ?? err).slice(0, 200),
    };
  }
}

/**
 * The tools-arm flush plan itself (registry-contribution-types.ts:207-218).
 * Timing stays omitted: the host fills softThresholdTokens /
 * forceFlushTranscriptBytes / reserveTokensFloor (memory-flush-plan.ts:96-102);
 * `relativePath` stays absent — a tools plan never names a workspace file
 * (registry-contribution-types.ts:213).
 */
export function buildFlushToolsPlan(): {
  prompt: string;
  systemPrompt: string;
  persistenceToolNames: readonly string[];
  lookupToolNames: readonly string[];
} {
  return {
    prompt: FLUSH_PROMPT,
    systemPrompt: FLUSH_SYSTEM_PROMPT,
    persistenceToolNames: [FLUSH_SAVE_TOOL_NAME],
    // Read-only helpers the flush run may use to inspect existing memory
    // (registry-contribution-types.ts:216 lookupToolNames).
    lookupToolNames: ["memory_search", "memory_get"],
  };
}
/* ── The persistence tool (the plan's persistenceToolNames[0]) ── */

import type { AnyAgentTool } from "./plugin-types.js";
import { jsonToolResult } from "./tool-result.js";
import { resolveAgentIdFromSessionKey } from "./agent-db.js";

/**
 * The flush-save tool: the ONLY write surface of the tools-arm flush.
 * Registered exactly like the recall tools (the host builds it per
 * session through the factory ctx).  During a flush run the ctx carries
 * `memoryFlush: { flushId }` (src/plugins/tool-types.ts:138); outside a
 * flush run the tool degrades to an explicit error result — it exists for
 * the flush arm only.
 *
 * The tool NEVER throws (TC-430-064): every failure — DB unreachable,
 * empty note, missing flush id — resolves to a clean error result the
 * host logs and skips; compaction proceeds.
 *
 * #869: every branch resolves through `jsonToolResult` so the payload
 * rides the host's `{ content, details }` envelope.  This is load-bearing
 * BEYOND activity recording / Code Mode: the host's flush persistence
 * wrapper (`agent-tools.memory-flush.ts:74-86`) classifies a failed save
 * through `result.details.status` / `result.details.error`
 * (`tool-result-error.ts:49-82`); the pre-#869 raw `{ status: "error" }`
 * returns had NO `details` member, so `isToolResultError(result)` was
 * `false` and a FAILED flush save was recorded as a persistence SUCCESS.
 */
export function createMemoryFlushSaveTool(params: {
  registry: import("./agent-db.js").AgentDbRegistry;
  ctx: Record<string, unknown>;
  /**
   * #869 CP-1 testability seam (mirrors persistFlushNote's own
   * `deps.embedFn` pattern): production calls the real persistFlushNote;
   * tests may inject a stub to drive the otherwise-unreachable generic
   * `skipped` (non-duplicate) branch — the tool pre-guards empty notes
   * and missing flush ids, and the only remaining skipped reason
   * ("duplicate flush id") is mapped to the ok/deduped result, so the
   * generic error mapping cannot be exercised through a real pool.
   */
  deps?: { persistFn?: typeof persistFlushNote };
}): AnyAgentTool {
  const ctx = params.ctx ?? {};
  // #876: the SESSION agent id (ctx.agentId or the session-key parent —
  // via resolveAgentIdFromSessionKey now, replacing the raw
  // split(":")[1] that mis-parsed agentless and malformed keys) is the
  // flush LINEAGE recorded in nova_flush_notes.agent_id; the DB-OWNING
  // id routes the pool, so a subagent or focus-* flush lands in the host
  // peer's database instead of 3D000-failing on <subagent>_memory.
  const sessionAgentId =
    (typeof ctx.agentId === "string" && ctx.agentId.trim() ? ctx.agentId : undefined) ??
    resolveAgentIdFromSessionKey(typeof ctx.sessionKey === "string" ? ctx.sessionKey : undefined) ??
    "main";
  const dbAgentId = params.registry.resolveTurnDbAgentId({
    agentId: ctx.agentId,
    sessionKey: ctx.sessionKey,
  });
  const sessionKey = typeof ctx.sessionKey === "string" ? ctx.sessionKey : "";
  return {
    name: FLUSH_SAVE_TOOL_NAME,
    label: "Memory Flush Save",
    description:
      "Persist the pre-compaction note for this session into the agent's " +
      "nova-mind memory database. Intended for the pre-compaction memory " +
      "flush run; the note is deduplicated on the flush id, so a retried " +
      "flush never duplicates content.",
    parameters: FLUSH_SAVE_TOOL_PARAMETERS,
    async execute(_toolCallId, raw) {
      const input = (raw ?? {}) as { notes?: unknown };
      const flushId =
        typeof ctx.memoryFlush === "object" &&
        ctx.memoryFlush !== null &&
        typeof (ctx.memoryFlush as { flushId?: unknown }).flushId === "string"
          ? (ctx.memoryFlush as { flushId: string }).flushId
          : "";
      const notes = typeof input.notes === "string" ? input.notes : "";
      if (!notes.trim()) {
        return jsonToolResult({
          status: "error",
          error: "memory_flush_save: notes must be a non-empty string",
        });
      }
      if (!flushId) {
        // Not a flush run (or the host context is absent): refuse — this
        // tool exists for the flush arm, and a flush-less write would
        // have no dedupe key.
        return jsonToolResult({
          status: "error",
          error: "memory_flush_save: no flush id in this run's context — save skipped",
        });
      }
      // CP-1 seam: the real persist path in production, a stub in tests.
      const persistFn = params.deps?.persistFn ?? persistFlushNote;
      const result = await persistFn({
        registry: params.registry,
        agentId: sessionAgentId,
        dbAgentId,
        sessionKey,
        flushId,
        notes,
      });
      if (result.status === "saved") {
        return jsonToolResult({ status: "ok", saved: true, flushId: result.flushId });
      }
      if (result.status === "skipped") {
        // A duplicate flush id is a VERIFIED no-op, not an error: the
        // retried flush's note is already persisted.
        if (result.reason === "duplicate flush id") {
          return jsonToolResult({
            status: "ok",
            saved: false,
            deduped: true,
            flushId: result.flushId,
          });
        }
        return jsonToolResult({
          status: "error",
          error: `memory_flush_save: ${result.reason}`,
        });
      }
      // TC-430-064: a clean failure the host logs — compaction proceeds.
      // Wrapped so `details.status`/`details.error` classify it as a
      // persistence FAILURE (see the function header's #869 note).
      return jsonToolResult({
        status: "error",
        error: `memory_flush_save: database unavailable at flush time — ${result.reason}`,
      });
    },
  };
}
