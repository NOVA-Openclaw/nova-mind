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

/** Resolve the per-agent session store path (openclaw-agent-db.paths.ts:35).
 * D6 parity twin of intents.ts resolveMemoryCoreStorePath: the state root is
 * OPENCLAW_STATE_DIR when the host pins one (resolveEffectiveAgentDir
 * honors it), else ~/.openclaw — both resolvers MUST agree on the layout,
 * <state>/agents/<agentId>/agent/openclaw-agent.sqlite, or the C7b import
 * and the C8 sweep would read different stores. */
export function resolveSessionStorePath(agentId: string): string {
  const override = process.env.NMM_SESSION_STORE_PATH_OVERRIDE;
  if (override) return override;
  const stateDir = process.env.OPENCLAW_STATE_DIR || join(homedir(), ".openclaw");
  return join(stateDir, "agents", agentId, "agent", "openclaw-agent.sqlite");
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
  const cutoff = Date.now() - windowMs;
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(storePath, { readOnly: true, timeout: 250 });
    try {
      // ONE bounded SELECT: recent message events in CHANNEL sessions only.
      // created_at is epoch MILLISECONDS (verified on the live store).
      //
      // KEY HISTORY (C12b-2 item 5, read-only investigation 2026-12-04):
      // the join is on session_nodes.current_session_id — a session key's
      // id CHANGES across rotations, so in principle old-generation events
      // would stop joining.  Measured on the live store: this CANNOT miss
      // channel events, because the host's rotation path ARCHIVES the old
      // generation AND removes its live rows (483 archived sessions, 0 of
      // them still hold transcript_events; 0 channel-conversation events
      // orphaned by rotation; 37/37 live channel sessions join).  Channel
      // keys rotate at most once per archive record (0 channel keys with
      // >1 archived generation; only 5 agent_chat/main-shaped keys have
      // multi-generation archives).  DEPENDENCY: if the host ever changes
      // rotation to KEEP old-generation rows live, this join would
      // silently drop them — the counts are recorded in
      // se-runs/1509/c12b2-item4-counts.md (item 5 section).
      const rows = db
        .prepare(
          `SELECT te.event_json AS event_json, sn.session_key AS session_key ` +
            `FROM transcript_events te ` +
            // One session_key per session_id (fan-out dedupe, C8b lesson).
            `LEFT JOIN (SELECT current_session_id, MIN(session_key) AS session_key ` +
            `FROM session_nodes GROUP BY current_session_id) sn ` +
            `ON sn.current_session_id = te.session_id ` +
            `WHERE te.message_role IN ('user','assistant') ` +
            `AND te.created_at >= ? ` +
            // NOTE (C8c review item: DM gap investigation, 2026-12-04):
            // dmScope defaults to "main" (session-key.ts:193), so I)ruid's
            // DMs route into agent:nova:main.  The transcript store CANNOT
            // reliably distinguish DM turns from system traffic there:
            //   * senderIsOwner=true marks owner DMs, but only 4 such
            //     events exist in the 7d window (sparse), 165 more have
            //     no senderIsOwner value at all, and NO transport/channel
            //     metadata is present to identify which DM conversation
            //     a main-session event belongs to.
            //   * modelPromptProjection exists on BOTH DM and cron events.
            //   * Mapping a main-session event to the correct
            //     channel_sessions row is impossible without channel
            //     identity — the dedupe would break.
            //   * null/unmapped events (1966/7d) are orphaned session_ids
            //     with no session_nodes entry at all.
            // CONCLUSION: DM sweeping from the transcript store requires
            // either (a) setting dmScope to per-peer/per-channel-peer in
            // the config (so DMs get their own session keys), or (b) a
            // C12 harness investigation with live delivery data.  The
            // filter as-is correctly excludes main and null sessions.
            //
            // CHANNEL CONVERSATIONS ONLY — INVERTED FILTER (C8c review
            // item 1): exclude the KNOWN non-conversation kinds, then
            // require a positive peer-kind match so unknown automation
            // names (nova-daily-report, hermes-digest, ...) don't slip
            // through.  The peer-kind grammar is derived from host
            // source: src/routing/session-key.ts:234 constructs all
            // channel session keys as
            //   agent:<agentId>:<channel>:<peerKind>:<peerId>
            // with peerKind IN ('channel','direct','dm','group') — the
            // ParsedSessionDeliveryRoute type
            // (src/sessions/session-key-utils.ts:60-66).  Exclusion list
            // from src/sessions/session-key-utils.ts: isCronSessionKey
            // (:90-93), isSubagentSessionKey (:112-114), and the
            // observed kinds in the live store (heartbeat, main,
            // agent_chat:*, daily-*, acp:*, boot, null/unmapped).
            `AND sn.session_key IS NOT NULL ` +
            `AND sn.session_key NOT LIKE 'agent:%:heartbeat%' ` +
            `AND sn.session_key NOT LIKE 'agent:%:main%' ` +
            `AND sn.session_key NOT LIKE 'agent:%:cron:%' ` +
            `AND sn.session_key NOT LIKE 'agent:%:subagent:%' ` +
            `AND sn.session_key NOT LIKE 'agent:%:agent_chat%' ` +
            `AND sn.session_key NOT LIKE 'agent:%:daily-%' ` +
            `AND sn.session_key NOT LIKE 'agent:%:acp%' ` +
            `AND sn.session_key NOT LIKE 'agent:%:boot%' ` +
            // Positive shape: <provider>:<channel|direct|dm|group>:<id>
            // (session-key.ts:234, peerKind set from the host source).
            `AND (sn.session_key LIKE 'agent:%:channel:%' ` +
            `OR sn.session_key LIKE 'agent:%:direct:%' ` +
            `OR sn.session_key LIKE 'agent:%:dm:%' ` +
            `OR sn.session_key LIKE 'agent:%:group:%') ` +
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
          const content = message.content;
          const role = message.role === "assistant" ? "assistant" : "user";
          // ── STRICT FILTERING (C8b review item 3) ──
          if (role === "user") {
            // Inbound: only genuine channel-sender messages.  Exclude:
            //  - "Continue the" (compaction continuation prompts)
            //  - "[Subagent Com..." (subagent completion reports)
            //  - "[Inter-sessi..." (inter-session injected prompts)
            //  - "[{" (tool-result JSON payloads)
            //  - null/empty content
            if (content.startsWith("Continue the") ||
                content.startsWith("[Subagent") ||
                content.startsWith("[Inter-sessi") ||
                content.startsWith("[{\"") ||
                content.length < 10) {
              continue;
            }
          } else {
            // Outbound: only clearly final assistant text.  The store
            // does not mark delivery (verified: stopReason carries
            // toolUse/stop/null/error/aborted but no delivered flag), so
            // outbound is LIMITED to stopReason='stop' with non-empty,
            // non-silent content.  toolUse turns, errors, aborts, and
            // silent markers (NO_REPLY, HEARTBEAT_OK) are excluded.
            // VALIDATED (C12b-2 item 4, 2026-12-04) against the archive's
            // openclawDelivery markers — the live delivery ledger is NOT
            // deployed (conversation_deliveries: 1 row total; C1 live
            // capture records inbound user rows only: 45,770 user, 0
            // assistant in channel_transcripts).  Over 7 archived channel
            // sessions (663 assistant messages, 291 delivered): every
            // delivered turn had stopReason='stop' (291/291, zero false
            // drops); the 372 undelivered turns are exactly the toolUse/
            // error/aborted classes this filter excludes.  Counts recorded
            // in se-runs/1509/c12b2-item4-counts.md; no content read out.
            if (message.stopReason !== "stop") continue;
            if (content.includes("NO_REPLY") || content.includes("HEARTBEAT_OK")) continue;
          }
          missed.push({
            eventId: String(event.id ?? ""),
            sessionKey: row.session_key ? String(row.session_key) : null,
            role,
            content,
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
 * The timestamp tolerance window for content-hash dedupe.  MEASURED,
 * not asserted (C8c review item 2): over the 7-day live window, 62
 * matched pairs (transcript_events timestamp vs channel_transcripts
 * timestamp, matched by session+role+normalized content) showed
 * median=479ms, p95=2482ms, max=3874ms — a tight unimodal
 * distribution with no outliers.  The window is set to max(10 x p95,
 * 5s floor) = 24,820ms (~25 seconds), which gives 10x headroom over
 * the p95 while staying far below the inter-message gap (minutes) that
 * would cause false cross-message matches.  The old 300_000ms (5 min)
 * was an unmeasured assertion; the measured value is 12x tighter.
 */
export const DEDUPE_TIMESTAMP_WINDOW_MS = 24_820;

/**
 * Insert the missing rows into channel_transcripts, deduped by
 * content-hash WITHIN the timestamp window — NOT by external_message_id
 * alone.  A C1 row for the same message (platform id) and a sweep row
 * (gw: id) share the same normalized content and near-identical
 * timestamps, so the content hash catches what the id prefix cannot.
 *
 * Only rows that pass the content dedupe (true misses) are inserted;
 * only truly-new inbound rows are enqueued (review item 2: a row C1
 * already captured was already extracted by the live path —
 * re-enqueuing would extract it twice and duplicate facts).
 *
 * NOTE (flint): the within-loop dedupe (fetch candidates + JS compare)
 * is NOT transaction-isolated.  Two concurrent sweeps could race.  The
 * single-flight advisory lock (runMaintenanceCycle) is the guard — it
 * ensures only one sweep runs at a time.  This dependency is
 * structural: without the lock, the dedupe would be advisory only.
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
    
    const messageTs = new Date(message.timestamp).getTime();

    // Content-hash dedupe (review item 1): fetch the candidates within
    // the timestamp window (same session, same role), then compare
    // NORMALIZED CONTENT in JS — the SQL narrows by role+time, and the
    // JS comparison on the normalized content prevents false matches
    // between different messages in the same window.
    const candidates = await params.registry.withAgent(params.agentId, async (pool: AgentPoolLike) => {
      const result = await pool.query(
        `SELECT ct.content FROM channel_transcripts ct ` +
          `JOIN channel_sessions cs ON cs.id = ct.session_id ` +
          `WHERE cs.session_key = $1 ` +
          `AND ct.role = $2 ` +
          `AND ABS(EXTRACT(EPOCH FROM (ct.timestamp - $3::timestamptz)) * 1000) <= $4 ` +
          `LIMIT 5`,
        [message.sessionKey, message.role, new Date(messageTs).toISOString(), DEDUPE_TIMESTAMP_WINDOW_MS]
      );
      return (result.rows ?? []).map((r) => String(r.content ?? ""));
    });
    const normalizedNeedle = message.content.replace(/\s+/g, " ").trim().toLowerCase();
    if (candidates.some((c) => c.replace(/\s+/g, " ").trim().toLowerCase() === normalizedNeedle)) {
      // The same message is already present (C1 captured it live, or a
      // prior sweep inserted it): a pure dedupe — never counted, never
      // re-enqueued (review items 1 and 2).
      continue;
    }

    // True miss: insert with the gw: id.
    const insertedRows = await params.registry.withAgent(params.agentId, async (pool: AgentPoolLike) => {
      const result = await pool.query(
        `INSERT INTO channel_transcripts (session_id, external_message_id, timestamp, role, content) ` +
          `SELECT cs.id, $2, $3::timestamptz, $4, $5 ` +
          `FROM channel_sessions cs WHERE cs.session_key = $1 ` +
          `AND NOT EXISTS (SELECT 1 FROM channel_transcripts ct WHERE ct.session_id = cs.id AND ct.external_message_id = $2) ` +
          `RETURNING id`,
        [message.sessionKey, externalId, new Date(messageTs).toISOString(), message.role, message.content.slice(0, 65535)]
      );
      return (result.rows ?? []).length;
    });
    if (insertedRows === 0) {
      // The gw: id already exists (prior sweep of this event): no-op.
      continue;
    }
    if (message.role === "user") {
      inbound++;
      // Enqueue into the DEDICATED sweep queue (C8 fix loop, HIGH):
      // the extraction_failures CHECK constraint forbids new reasons,
      // so the sweep uses nova_sweep_extraction_queue (migration 094)
      // instead.  A row C1 already captured was already extracted live —
      // only true misses land here (review item 2).
      await params.registry.withAgent(params.agentId, async (pool: AgentPoolLike) => {
        await pool.query(
          `INSERT INTO nova_sweep_extraction_queue (channel_transcript_id, session_key, content, status) ` +
          `SELECT ct.id, $1, $2, 'pending' ` +
          `FROM channel_transcripts ct JOIN channel_sessions cs ON cs.id = ct.session_id ` +
          `WHERE cs.session_key = $1 AND ct.external_message_id = $3 ` +
          `AND NOT EXISTS (SELECT 1 FROM nova_sweep_extraction_queue q WHERE q.channel_transcript_id = ct.id)`,
          [message.sessionKey, message.content.slice(0, 65535), externalId]
        );
      });
    } else {
      outbound++;
    }
  }
  return { inbound, outbound };
}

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
  // Drain the sweep queue too (same extraction-replay semantics, but
  // keyed on nova_sweep_extraction_queue — the dedicated queue that
  // avoids the extraction_failures CHECK constraint).
  const sweepQueueRows = await params.registry.withAgent(params.agentId, async (pool: AgentPoolLike) => {
    const result = await pool.query(
      `SELECT q.id, q.channel_transcript_id, q.session_key, q.content, q.retry_count ` +
        `FROM nova_sweep_extraction_queue q WHERE q.status = 'pending' ` +
        `ORDER BY q.retry_count ASC, q.created_at ASC, q.id ASC LIMIT $1`,
      [limit]
    );
    return result.rows ?? [];
  });
  for (const row of sweepQueueRows) {
    processed++;
    const body = String(row.content ?? "");
    if (!body) {
      await params.registry.withAgent(params.agentId, async (pool: AgentPoolLike) => {
        await pool.query(
          `UPDATE nova_sweep_extraction_queue SET status = 'unreplayable', updated_at = NOW() WHERE id = $1`,
          [row.id]
        );
      });
      unreplayable++;
      continue;
    }
    const exitCode = await params.runExtractor(body, {
      SENDER_NAME: "sweep",
      SENDER_ID: "",
      IS_GROUP: "false",
      SOURCE_SESSION_ID: String(row.session_key ?? ""),
      SOURCE_TIMESTAMP: new Date().toISOString(),
      SOURCE_CHANNEL_TRANSCRIPT_ID: String(row.channel_transcript_id ?? ""),
      SOURCE_CHANNEL_SESSION_ID: "",
    });
    if (exitCode === 0) {
      await params.registry.withAgent(params.agentId, async (pool: AgentPoolLike) => {
        await pool.query(
          `UPDATE nova_sweep_extraction_queue SET status = 'resolved', updated_at = NOW() WHERE id = $1`,
          [row.id]
        );
      });
      resolved++;
    } else {
      const nextRetry = Number(row.retry_count ?? 0) + 1;
      const status = nextRetry >= maxRetries ? "failed" : "pending";
      await params.registry.withAgent(params.agentId, async (pool: AgentPoolLike) => {
        await pool.query(
          `UPDATE nova_sweep_extraction_queue SET retry_count = $2, last_attempt_at = NOW(), status = $3, updated_at = NOW() WHERE id = $1`,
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
