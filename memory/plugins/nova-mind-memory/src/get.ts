/**
 * memory_get engine (C6): resolve one `<table>:<id>` path to its record.
 *
 * Addressing (the shared scheme, TC-430-095):
 *   * `<source_type>:<source_id>` — memory_embeddings records (lesson,
 *     entity_fact, event, research, ... any of the store's source types;
 *     production inventory includes agent_chat, entity_fact, memory_file,
 *     research, research_finding, vocabulary, event, lesson, workflow_run,
 *     entity — an open set, so well-formed unknown types resolve to a
 *     clean not_found rather than a validation guess).
 *   * `channel_transcripts:<id>` — session transcript rows (C5c hits).
 *
 * Security invariants (TC-430-098/099/100):
 *   * ZERO filesystem access — the path is never used as a file path;
 *     file-like/traversal forms are rejected up front with a clean error.
 *   * SQL identifiers are compile-time constants; path components reach
 *     the database ONLY as bind parameters ($1...).  There is no
 *     interpolation anywhere, so injection payloads are data, not SQL.
 *   * Audience scoping uses the C4 rules: memory records require an
 *     agent-wide scope (owner-private/operator — the documented v1
 *     decision); session records under a conversation scope resolve only
 *     for the audience's own conversation, and a row from another
 *     conversation is a clean not_found (existence is never leaked).
 */

import type { AgentDbRegistry } from "./agent-db.js";
import type { ReadScope } from "./audience.js";
import {
  renderMemoryRecord,
  renderSessionRecord,
  sliceRenderedLines,
} from "./record-render.js";

/** Result of one memory_get call (TC-430-093's three-way status). */
export interface MemoryGetResult {
  status: "ok" | "not_found" | "error";
  path?: string;
  text?: string;
  from?: number;
  lines?: number;
  truncated?: boolean;
  nextFrom?: number;
  corpus?: "memory" | "sessions";
  /** Present only when the read was denied or partial — never silent. */
  warnings?: string[];
  error?: string;
}

/**
 * Strict two-component path validator.  WHY a regex instead of string
 * surgery: every file-like or traversal shape (slashes, backslashes,
 * dot-dot, drive letters, null bytes, absolute prefixes) fails the
 * character class BEFORE any database or filesystem consideration, and
 * the message never echoes raw input beyond a bounded, quoted prefix.
 */
const PATH_PATTERN = /^[a-z_][a-z0-9_]{0,62}:[A-Za-z0-9_.-]{1,128}$/;

/**
 * Parse and validate one get path.  Returns the components or a clean
 * error string; never throws, never touches the filesystem.
 */
export function parseMemoryPath(path: string): { kind: "memory" | "sessions" | "flush_note"; key: string; id?: number } | { error: string } {
  if (typeof path !== "string" || path.length === 0 || path.length > 200) {
    return { error: "path must be a non-empty string under 200 characters" };
  }
  if (!PATH_PATTERN.test(path)) {
    return {
      // File-like/traversal/unknown-table shapes all die HERE, before any
      // I/O — including absolute paths, .. segments, and SQL metacharacters.
      error:
        "path does not address a database record (expected <source_type>:<source_id> or channel_transcripts:<id>)",
    };
  }
  const separator = path.indexOf(":");
  const table = path.slice(0, separator);
  const key = path.slice(separator + 1);
  if (table === "channel_transcripts") {
    // Session ids are BIGSERIAL integers; a non-numeric id is a clean
    // not_found-shaped input error, resolved without a query.
    if (!/^\d+$/.test(key)) {
      return { error: "channel_transcripts ids are numeric" };
    }
    return { kind: "sessions", key, id: Number(key) };
  }
  // D9 (nova-mind#860, TC-430-062/096): flush notes serve through the
  // memory corpus via nova_flush_notes (migration 095) — memory_search
  // returns paths of this shape, so memory_get must round-trip them.
  if (table === "flush_note") {
    return { kind: "flush_note", key };
  }
  return { kind: "memory", key };
}

/**
 * Resolve one path to its record and render a bounded, continuation-aware
 * excerpt (TC-430-093/096).  All denials and absences surface as
 * not_found with a warning when relevant — never as silent success and
 * never leaking whether a record exists for an unauthorized caller.
 */
export async function getMemoryRecord(params: {
  registry: AgentDbRegistry;
  agentId: string;
  path: string;
  from?: number;
  lines?: number;
  /** corpus filter (TC-430-102): memory|wiki|all; sessions is rejected at
   * the TOOL SCHEMA layer (the host contract's enum has no sessions). */
  corpus?: "memory" | "wiki" | "all";
  scope?: ReadScope;
  deps?: { assertCurrent?: () => void };
}): Promise<MemoryGetResult> {
  const { registry, agentId } = params;
  const assertCurrent = () => params.deps?.assertCurrent?.();
  const warnings: string[] = [];

  const parsed = parseMemoryPath(params.path);
  if ("error" in parsed) {
    return { status: "error", error: parsed.error };
  }

  // ── Corpus filter (never silently ignored) ──
  if (params.corpus === "wiki") {
    return {
      status: "not_found",
      warnings: ["wiki corpus is not registered in nova-mind-memory"],
    };
  }
  if (params.corpus === "memory" && parsed.kind === "sessions") {
    return {
      status: "not_found",
      warnings: ["corpus=memory excludes session transcript records"],
    };
  }

  try {
    // ── Audience scoping (C4 rules) ──
    // Memory records require an agent-wide scope (the documented v1
    // decision: conversation audiences read no memory corpus).
    if (parsed.kind === "memory" && params.scope?.kind === "conversation") {
      return {
        status: "not_found",
        warnings: ["memory corpus is not in this conversation's scope"],
      };
    }

    // D9: flush notes are NOT marked with an audience scope (095 predates
    // the F1 corpus marking), so a conversation audience NEVER reads one
    // — a clean not_found, no existence leak (the C4/F1 rule).
    if (parsed.kind === "flush_note" && params.scope?.kind === "conversation") {
      return {
        status: "not_found",
        warnings: ["flush notes are not in this conversation's scope"],
      };
    }

    if (parsed.kind === "memory") {
      const rows = await registry.withAgent(agentId, async (pool) => {
        // source_type/source_id are BOUND parameters; the table name is a
        // SQL constant.  The unique index (source_type, source_id) makes
        // this lookup exact.
        const result = await pool.query(
          `SELECT source_type, source_id, created_at, confidence, content ` +
            `FROM memory_embeddings ` +
            `WHERE source_type = $1 AND source_id = $2 LIMIT 1`,
          [params.path.slice(0, params.path.indexOf(":")), parsed.key]
        );
        return result.rows ?? [];
      });
      assertCurrent();
      const row = rows[0];
      if (!row) {
        return { status: "not_found" };
      }
      return renderResult("memory", params.path, renderMemoryRecord(row as never), params);
    }

    // ── D9: flush notes (nova_flush_notes, migration 095) ──
    // owner-private/operator scope only (denied to conversations above).
    // flush_id is the host-derived dedupe key, so (agent_id, flush_id) is
    // a unique lookup — same shape as the memory record fetch.
    if (parsed.kind === "flush_note") {
      const rows = await registry.withAgent(agentId, async (pool) => {
        const result = await pool.query(
          `SELECT flush_id, session_key, created_at, content ` +
            `FROM nova_flush_notes ` +
            `WHERE agent_id = $1 AND flush_id = $2 LIMIT 1`,
          [agentId, parsed.key]
        );
        return result.rows ?? [];
      });
      assertCurrent();
      const row = (rows[0] ?? undefined) as
        | { flush_id?: unknown; session_key?: unknown; created_at?: unknown; content?: unknown }
        | undefined;
      if (!row) {
        return { status: "not_found" };
      }
      // Deterministic 4-line header (the record-render convention) +
      // content, windowed by the shared sliceRenderedLines tail.
      const rendered = [
        `[type]: flush_note`,
        `[id]: ${String(row.flush_id ?? "")}`,
        `[created]: ${String(row.created_at ?? "")}`,
        `[session]: ${String(row.session_key ?? "")}`,
        ...String(row.content ?? "").split("\n"),
      ];
      return renderResult("memory", params.path, rendered, params);
    }

    // ── Session records: conversation scope may read ONLY its own rows ──
    const rows = await registry.withAgent(agentId, async (pool) => {
      const result = await pool.query(
        `SELECT ct.id::text AS id, cs.session_key, ct.timestamp, ct.role, ct.content ` +
          `FROM channel_transcripts ct ` +
          `JOIN channel_sessions cs ON cs.id = ct.session_id ` +
          `WHERE ct.id = $1::bigint LIMIT 1`,
        [parsed.id]
      );
      return result.rows ?? [];
    });
    assertCurrent();
    const row = rows[0];
    if (!row) {
      return { status: "not_found" };
    }
    if (
      params.scope?.kind === "conversation" &&
      String(row.session_key) !== params.scope.sessionKey
    ) {
      // Another conversation's row: a clean not_found — existence is not
      // leaked to a scoped caller (TC-430-024's get-side twin).
      return { status: "not_found" };
    }
    return renderResult("sessions", params.path, renderSessionRecord(row as never), params);
  } catch (err) {
    if (warnings.length > 0) {
      return { status: "error", error: String((err as Error).message), warnings };
    }
    return { status: "error", error: String((err as Error).message) };
  }
}

/** Shared tail: window the rendered block and attach the outcome fields. */
function renderResult(
  corpus: "memory" | "sessions",
  path: string,
  rendered: string[],
  params: { from?: number; lines?: number }
): MemoryGetResult {
  const windowed = sliceRenderedLines(rendered, params.from, params.lines);
  return {
    status: "ok",
    path,
    corpus,
    ...windowed,
  };
}
