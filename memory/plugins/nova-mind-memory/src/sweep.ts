/**
 * Pass 1: the missed-message sweep (C8b) + extraction-replay dead-letter
 * parity.  Built on the VERIFIED live session store (C8b review item 3,
 * read-only metadata recon on the 11.10 host):
 *   * Live transcripts live in the per-agent SQLite
 *     <stateDir>/agents/<id>/agent/openclaw-agent.sqlite (the SAME file
 *     C7's intent import reads — openclaw-agent-db.paths.ts:35), table
 *     `transcript_events` (76k events on nova): columns session_id, seq,
 *     event_json, message_role ('user'|'assistant'|'toolResult').
 *     Message events' event_json carries { type:'message', id, timestamp,
 *     message: { role, content, timestamp } } — verified keys only; NO
 *     platform messageId exists in the store.
 *   * The ~/.openclaw/agents/<id>/sessions/ dir holds ~6.7k
 *     *.trajectory-path.json pointers (zero live JSONL); real JSONL
 *     transcripts exist only under sessions-archive/ for rotated-out
 *     sessions.  sessions.json maps session keys -> metadata (key names
 *     verified via jq: chatType, sessionId, sessionFile...).
 *   * No plugin-facing session-history API exists in the host source
 *     (sessions_history is a host tool over this same store, not a
 *     plugin-callable service) — so the sweep reads the SQLite store
 *     directly, under EXACTLY the C7 harmlessness rules: node:sqlite
 *     readOnly MODE (cannot create, cannot write), timeout 250ms,
 *     warn-and-skip on busy/error, single bounded SELECT per batch,
 *     fixture stores only in tests.
 *
 * Sweep semantics:
 *   * Window: the last 7 days per cycle (derivation: the nightly cadence
 *     runs every 24h, so a 7-day window gives 7x overlap — a missed
 *     message survives up to six consecutive failed cycles; beyond
 *     that, the C1 live hook (running daily) plus this sweep's own
 *     on-disk rows mean anything older was already captured or lost to
 *     a gap the sweep cannot see.  Bounded reads stay bounded.)
 *   * Dedupe: swept rows use external_message_id = 'gw:' + the store's
 *     event id — the prefix makes collision with C1's platform-message
 *     ids impossible (Discord ids are numeric), and the
 *     (session_id, external_message_id) unique index + ON CONFLICT DO
 *     NOTHING makes re-sweeps no-ops.
 *   * Outbound (assistant) rows are inserted, NEVER extracted (#748
 *     item 3: the agent's own statements are not testimony).
 *   * Inbound (user) rows that are new are fed to extract_memories.py
 *     via the dead-letter path BELOW (extraction-replay parity).
 *
 * Dead-letter parity (the retired extraction-replay.sh semantics,
 * verified read-only on this host):
 *   * Batches of extraction_failures rows with status='pending',
 *     ORDER BY retry_count ASC, LIMIT MAINTENANCE_BATCH_LIMIT.
 *   * Body from the channel_transcripts FK or the stored-content
 *     fallback; neither -> unreplayable.
 *   * Fed via stdin with SENDER_x/SOURCE_x env (never shell args).
 *   * Success -> resolved; failure -> retry_count++, retry_exhausted
 *     at 5 (extraction-replay's MAX_RETRIES).
 */

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import type { AgentDbRegistry, AgentPoolLike } from "./agent-db.js";
import { MAINTENANCE_BATCH_LIMIT } from "./maintenance.js";

/** Dead-letter retry ceiling (extraction-replay's MAX_RETRIES=5). */
export const MAX_EXTRACTION_RETRIES = 5;
/** Sweep window in days (derivation in the module header). */
export const SWEEP_WINDOW_DAYS = 7;
/** Cost bound for one store read pass (single bounded SELECT). */
const SWEEP_STORE_BATCH = 200;

/** Resolve the per-agent session store path (openclaw-agent-db.paths.ts:35). */
export function resolveSessionStorePath(agentId: string): string {
  const override = process.env.NMM_SESSION_STORE_PATH_OVERRIDE;
  if (override) return override;
  return join(homedir(), ".openclaw", "agents", agentId, "agent", "openclaw-agent.sqlite");
}

/** One missed message found in the store. */
export interface MissedMessage {
  eventId: string;
  sessionKey: string | null;
  role: "user" | "assistant";
  content: string;
  timestamp: string;
}

/**
 * Read the window's user/assistant message events from the session
 * store (fixture in tests, live in production) — C7 harmlessness rules:
 * readOnly MODE, 250ms busy timeout, warn-and-skip, ONE bounded SELECT.
 */
export async function readMissedWindow(params: {
  agentId: string;
  storePath?: string;
  windowDays?: number;
  logger?: { warn?: (m: string) => void };
}): Promise<MissedMessage[]> {
  const storePath = params.storePath ?? resolveSessionStorePath(params.agentId);
  if (!existsSync(storePath)) return [];
  const windowMs = (params.windowDays ?? SWEEP_WINDOW_DAYS) * 24 * 3600_000;
  const cutoff = new Date(Date.now() - windowMs).toISOString();
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(storePath, { readOnly: true, timeout: 250 });
    try {
      // ONE bounded SELECT: recent message events joined to their
      // session keys via session_nodes (session_id -> session_key).
      const rows = db
        .prepare(
          `SELECT te.event_json AS event_json, sn.session_key AS session_key ` +
            `FROM transcript_events te ` +
            // One session_key per session_id: session_nodes can carry a
            // session's history (key remaps), and a bare join would FAN
            // OUT events — deduped here so one event yields one row.
            `LEFT JOIN (SELECT current_session_id, MIN(session_key) AS session_key ` +
            `FROM session_nodes GROUP BY current_session_id) sn ` +
            `ON sn.current_session_id = te.session_id ` +
            `WHERE te.message_role IN ('user','assistant') ` +
            `AND te.created_at >= ? ` +
            `ORDER BY te.created_at DESC LIMIT ?`
        )
        .all(cutoff, SWEEP_STORE_BATCH) as Array<{ event_json: string; session_key: string | null }>;
      const missed: MissedMessage[] = [];
      for (const row of rows) {
        try {
          const event = JSON.parse(row.event_json);
          const message = event?.message;
          if (!message || typeof message.content !== "string" || !message.content.trim()) {
            continue;
          }
          missed.push({
            eventId: String(event.id ?? ""),
            sessionKey: row.session_key ? String(row.session_key) : null,
            role: message.role === "assistant" ? "assistant" : "user",
            content: message.content,
            timestamp: String(message.timestamp ?? event.timestamp ?? new Date().toISOString()),
          });
        } catch {
          /* one malformed event never blocks the sweep */
        }
      }
      return missed;
    } finally {
      db.close();
    }
  } catch (err) {
    params.logger?.warn?.(
      `[nova-mind-memory] sweep store read skipped agent=${params.agentId} reason=${String((err as Error).message).slice(0, 120)}`
    );
    return [];
  }
}

/**
 * Insert the missing rows into channel_transcripts, deduped by the
 * (session_id, external_message_id) unique index with ON CONFLICT DO
 * NOTHING.  Swept ids carry the gw: prefix so they can never collide
 * with C1's platform-message ids.  Outbound rows are NEVER extracted;
 * inbound rows that are NEW get a dead-letter extraction_failures row
 * so the parity path below owns their extraction.
 *
 * Returns the inserted counts per direction.
 */
export async function insertMissingTranscripts(params: {
  registry: AgentDbRegistry;
  agentId: string;
  messages: MissedMessage[];
}): Promise<{ inbound: number; outbound: number }> {
  let inbound = 0;
  let outbound = 0;
  for (const message of params.messages) {
    if (!message.eventId || !message.sessionKey) continue;
    const externalId = `gw:${message.eventId}`;
    const insertedRows = await params.registry.withAgent(params.agentId, async (pool: AgentPoolLike) => {
      const result = await pool.query(
        `INSERT INTO channel_transcripts (session_id, external_message_id, timestamp, role, content) ` +
          `SELECT cs.id, $2, $3::timestamptz, $4, $5 ` +
          `FROM channel_sessions cs WHERE cs.session_key = $1 ` +
          `AND NOT EXISTS (SELECT 1 FROM channel_transcripts ct WHERE ct.session_id = cs.id AND ct.external_message_id = $2) ` +
          `RETURNING id`,
        [message.sessionKey, externalId, message.timestamp, message.role, message.content.slice(0, 65535)]
      );
      return (result.rows ?? []).length;
    });
    if (insertedRows === 0) {
      // Already present (this cycle or a previous one): a pure dedupe,
      // never counted and never re-enqueued for extraction.
      continue;
    }
    if (message.role === "user") {
      inbound++;
      // Dead-letter enqueue for the NEW inbound row (extraction-replay
      // parity): the parity pass below picks it up in the same cycle.
      await params.registry.withAgent(params.agentId, async (pool: AgentPoolLike) => {
        await pool.query(
          `INSERT INTO extraction_failures (channel_transcript_id, session_key, sender_name, sender_id, content, status, failure_reason) ` +
            `SELECT ct.id, $1, 'sweep', '', $2, 'pending', 'sweep-enqueued' ` +
            `FROM channel_transcripts ct JOIN channel_sessions cs ON cs.id = ct.session_id ` +
            `WHERE cs.session_key = $1 AND ct.external_message_id = $3 ` +
            `AND NOT EXISTS (SELECT 1 FROM extraction_failures ef WHERE ef.channel_transcript_id = ct.id AND ef.failure_reason = 'sweep-enqueued')`,
          [message.sessionKey, message.content.slice(0, 65535), externalId]
        );
      });
    } else {
      outbound++;
    }
  }
  return { inbound, outbound };
}

/**
 * Dead-letter replay (extraction-replay.sh parity): bounded batches of
 * pending extraction_failures rows, body from the transcript FK or the
 * content fallback, fed to the extractor via stdin + env.  The
 * extractor command is INJECTED (tests pass a stub executable that
 * records stdin/env; production passes the real one — never invoked
 * against production in tests).
 */
export async function replayFailedExtractions(params: {
  registry: AgentDbRegistry;
  agentId: string;
  runExtractor: (body: string, env: Record<string, string>) => Promise<number>;
  batchLimit?: number;
  maxRetries?: number;
}): Promise<{ processed: number; resolved: number; failed: number; unreplayable: number }> {
  const limit = params.batchLimit ?? MAINTENANCE_BATCH_LIMIT;
  const maxRetries = params.maxRetries ?? MAX_EXTRACTION_RETRIES;
  const rows = await params.registry.withAgent(params.agentId, async (pool: AgentPoolLike) => {
    const result = await pool.query(
      `SELECT ef.id, ef.channel_transcript_id, ef.session_key, ef.content, ef.retry_count ` +
        `FROM extraction_failures ef WHERE ef.status = 'pending' ` +
        `ORDER BY ef.retry_count ASC, ef.created_at ASC, ef.id ASC LIMIT $1`,
      [limit]
    );
    return result.rows ?? [];
  });

  let processed = 0;
  let resolved = 0;
  let failed = 0;
  let unreplayable = 0;
  for (const row of rows) {
    processed++;
    const txId = row.channel_transcript_id;
    // Body: transcript FK first, stored-content fallback (extraction-
    // replay.sh:160-168 parity).
    let body = "";
    let sourceSessionId = "";
    if (txId) {
      const txRows = await params.registry.withAgent(params.agentId, async (pool: AgentPoolLike) => {
        const result = await pool.query(
          `SELECT content, session_id FROM channel_transcripts WHERE id = $1 LIMIT 1`,
          [txId]
        );
        return result.rows ?? [];
      });
      if (txRows[0]) {
        body = String(txRows[0].content ?? "");
        sourceSessionId = String(txRows[0].session_id ?? "");
      }
    }
    if (!body && row.content) body = String(row.content);
    if (!body) {
      // No FK body and no fallback: permanently unreplayable.
      await params.registry.withAgent(params.agentId, async (pool: AgentPoolLike) => {
        await pool.query(
          `UPDATE extraction_failures SET status = 'unreplayable', updated_at = NOW() WHERE id = $1`,
          [row.id]
        );
      });
      unreplayable++;
      continue;
    }

    // stdin + env, never shell args (extraction-replay.sh:186-196 parity).
    const exitCode = await params.runExtractor(body, {
      SENDER_NAME: "sweep",
      SENDER_ID: "",
      IS_GROUP: "false",
      SOURCE_SESSION_ID: String(row.session_key ?? ""),
      SOURCE_TIMESTAMP: new Date().toISOString(),
      SOURCE_CHANNEL_TRANSCRIPT_ID: txId ? String(txId) : "",
      SOURCE_CHANNEL_SESSION_ID: sourceSessionId,
    });

    if (exitCode === 0) {
      await params.registry.withAgent(params.agentId, async (pool: AgentPoolLike) => {
        await pool.query(
          `UPDATE extraction_failures SET status = 'resolved', resolved_at = NOW(), updated_at = NOW() WHERE id = $1`,
          [row.id]
        );
      });
      resolved++;
    } else {
      const nextRetry = Number(row.retry_count ?? 0) + 1;
      const status = nextRetry >= maxRetries ? "retry_exhausted" : "pending";
      await params.registry.withAgent(params.agentId, async (pool: AgentPoolLike) => {
        await pool.query(
          `UPDATE extraction_failures SET retry_count = $2, last_attempt_at = NOW(), status = $3, updated_at = NOW() WHERE id = $1`,
          [row.id, nextRetry, status]
        );
      });
      failed++;
    }
  }
  return { processed, resolved, failed, unreplayable };
}

/**
 * The pass-1 body: sweep both directions + dead-letter replay, wired as
 * the 'sweep' pass of runMaintenanceCycle (C8b replaces the marker stub).
 */
export async function runSweepPass(params: {
  registry: AgentDbRegistry;
  agentId: string;
  runExtractor: (body: string, env: Record<string, string>) => Promise<number>;
  storePath?: string;
  logger?: { warn?: (m: string) => void };
}): Promise<string> {
  const messages = await readMissedWindow({
    agentId: params.agentId,
    storePath: params.storePath,
    logger: params.logger,
  });
  const inserted = await insertMissingTranscripts({
    registry: params.registry,
    agentId: params.agentId,
    messages,
  });
  const replayed = await replayFailedExtractions({
    registry: params.registry,
    agentId: params.agentId,
    runExtractor: params.runExtractor,
  });
  return (
    `swept in=${inserted.inbound} out=${inserted.outbound} ` +
    `replayed ok=${replayed.resolved} fail=${replayed.failed} unrep=${replayed.unreplayable}`
  );
}
