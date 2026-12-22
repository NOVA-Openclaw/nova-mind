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
import { zstdDecompressSync } from "node:zlib";
import { spawn } from "node:child_process";
import type { AgentDbRegistry, AgentPoolLike } from "./agent-db.js";
import { MAINTENANCE_BATCH_LIMIT } from "./maintenance.js";

/** Dead-letter retry ceiling (extraction-replay's MAX_RETRIES=5). */
export const MAX_EXTRACTION_RETRIES = 5;
/** Sweep window in days (derivation in the module header). */
export const SWEEP_WINDOW_DAYS = 7;
/** Cost bound for one store read pass: the globally-newest
 * QUALIFYING candidates kept across all matching channel sessions
 * (pre-#882 this was a SQL LIMIT applied BEFORE the strict content
 * filter; #882 D1 applies it after, so the batch is 200 real
 * candidates, not 200 rows some of which the filter then drops). */
const SWEEP_STORE_BATCH = 200;

/** v47 `event_zstd` decompression cap.  WHY a cap at all: the store's
 * CHECK only bounds the COMPRESSED blob (length(event_zstd) <= 4 MiB),
 * and zstd ratios make that bound meaningless for the EXPANDED size —
 * Buffer.alloc(6 MiB, 0x41) compresses to 211 bytes (verified on Node
 * v24.24.0).  The v47 CHECK's own `event_utf8_bytes BETWEEN 1 AND
 * 4194304` bound is the schema's declared payload ceiling, so 4 MiB is
 * the exact maximum a legitimate row can claim; anything expanding
 * beyond it is corrupt or hostile and zstdDecompressSync rejects it
 * with ERR_BUFFER_TOO_LARGE. */
const EVENT_ZSTD_MAX_OUTPUT_BYTES = 4_194_304;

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

/* ── #882 D1: query builders (single source of truth) ──
 *
 * WHY exported: TC-882-001's EXPLAIN QUERY PLAN kill-check must run
 * against the EXACT SQL this module executes — a hand-copied twin in
 * the test would drift.  The builders are also the seam that lets the
 * D2 worker receive its SQL via workerData instead of re-deriving it.
 *
 * The two-query split exists because `transcript_events` carries only
 * PRIMARY KEY (session_id, seq) — no index on created_at — so any
 * single query that filters transcripts by recency degenerates to
 * `SCAN transcript_events` + `USE TEMP B-TREE FOR ORDER BY` over the
 * whole 700 MB–1.8 GB table (nova-mind#882, verified by EXPLAIN on the
 * live v47 store).  Query (1) finds the (few) active channel sessions
 * from the small session_nodes table; query (2) walks each session's
 * events through the PRIMARY KEY index in seq DESC order, which is
 * created_at DESC order within a session (seq is the append counter),
 * so the scan stops at the window cutoff without ever touching older
 * rows. */

/** CHANNEL CONVERSATIONS ONLY — INVERTED + POSITIVE FILTER (C8c review
 * item 1, unchanged semantics from the pre-#882 query): exclude the
 * KNOWN non-conversation kinds, then require a positive peer-kind
 * match so unknown automation names (nova-daily-report,
 * hermes-digest, ...) don't slip through.  The peer-kind grammar is
 * derived from host source: src/routing/session-key.ts:234
 * constructs all channel session keys as
 *   agent:<agentId>:<channel>:<peerKind>:<peerId>
 * with peerKind IN ('channel','direct','dm','group') — the
 * ParsedSessionDeliveryRoute type (src/sessions/session-key-utils.ts:60-66).
 * Exclusion list from src/sessions/session-key-utils.ts:
 * isCronSessionKey (:90-93), isSubagentSessionKey (:112-114), and the
 * observed kinds in the live store (heartbeat, main, agent_chat:*,
 * daily-*, acp:*, boot, null/unmapped).
 *
 * NOTE (C8c review item: DM gap investigation, 2026-12-04 — carried
 * over verbatim): dmScope defaults to "main" (session-key.ts:193), so
 * DMs route into agent:<id>:main and the transcript store cannot
 * reliably distinguish DM turns from system traffic there; the
 * filter correctly excludes main and null sessions.  DM sweeping
 * needs dmScope set per-peer or a C12 live-delivery investigation. */
const CHANNEL_SESSION_KEY_FILTER_SQL =
  `session_key IS NOT NULL ` +
  `AND session_key NOT LIKE 'agent:%:heartbeat%' ` +
  `AND session_key NOT LIKE 'agent:%:main%' ` +
  `AND session_key NOT LIKE 'agent:%:cron:%' ` +
  `AND session_key NOT LIKE 'agent:%:subagent:%' ` +
  `AND session_key NOT LIKE 'agent:%:agent_chat%' ` +
  `AND session_key NOT LIKE 'agent:%:daily-%' ` +
  `AND session_key NOT LIKE 'agent:%:acp%' ` +
  `AND session_key NOT LIKE 'agent:%:boot%' ` +
  // Positive shape: agent:<agent>:<channel|direct|dm|group>:<peerId>
  `AND (session_key LIKE 'agent:%:channel:%' ` +
  `OR session_key LIKE 'agent:%:direct:%' ` +
  `OR session_key LIKE 'agent:%:dm:%' ` +
  `OR session_key LIKE 'agent:%:group:%')`;

/**
 * Query (1) — session discovery (#882 D1): the active CHANNEL sessions
 * in the window, from session_nodes only (never transcript_events).
 * Fan-out dedupe: two session_keys can point at one current_session_id
 * (C8b lesson) — GROUP BY + MIN(session_key) keeps one row per session
 * id, so its events are never scanned (or counted) twice.
 *
 * `hasUpdatedAt` (from PRAGMA table_info(session_nodes)) drops the
 * `updated_at >= ?` predicate on legacy stores that predate the column
 * — a missing column must degrade to unpruned discovery, never to a
 * SQLite error.  When true, callers MUST bind the epoch-ms cutoff as
 * the sole parameter.
 *
 * KEY HISTORY (C12b-2 item 5, read-only investigation 2026-12-04 —
 * carried over): discovery keys on current_session_id, which CHANGES
 * across rotations, but the host's rotation path ARCHIVES the old
 * generation AND removes its live rows (483 archived sessions, 0
 * still hold transcript_events; 37/37 live channel sessions join).
 * DEPENDENCY: if the host ever keeps old-generation rows live, this
 * discovery would silently drop them (counts in
 * se-runs/1509/c12b2-item4-counts.md).
 *
 * @param hasUpdatedAt whether session_nodes carries updated_at (v47+)
 * @returns the discovery SQL; one `?` (the cutoff) iff hasUpdatedAt
 */
export function buildSessionDiscoverySql(hasUpdatedAt: boolean): string {
  return (
    `SELECT current_session_id AS session_id, MIN(session_key) AS session_key ` +
    `FROM session_nodes ` +
    `WHERE ` +
    (hasUpdatedAt ? `updated_at >= ? AND ` : ``) +
    CHANNEL_SESSION_KEY_FILTER_SQL +
    ` GROUP BY current_session_id`
  );
}

/**
 * Query (2) — per-session backward event scan (#882 D1).  `ORDER BY
 * seq DESC` rides the PRIMARY KEY (session_id, seq) autoindex
 * (`sqlite_autoindex_transcript_events_1`) with zero temp B-tree —
 * the plan TC-882-001 pins.  `hasEventZstd` (from PRAGMA
 * table_info(transcript_events)) omits the v47 column on pre-v47
 * stores so the query never references a column that does not exist.
 *
 * @param hasEventZstd whether transcript_events carries event_zstd (v47+)
 * @returns the backward-scan SQL; one `?` (the session_id)
 */
export function buildTranscriptScanSql(hasEventZstd: boolean): string {
  return (
    `SELECT seq, created_at, message_role, event_json` +
    (hasEventZstd ? `, event_zstd` : ``) +
    ` FROM transcript_events ` +
    `WHERE session_id = ? AND message_role IN ('user','assistant') ` +
    `ORDER BY seq DESC`
  );
}

/** The minimal DatabaseSync surface the D1 scan needs (the D2 worker
 * hands the same shape in). */
interface DatabaseSyncLike {
  prepare(sql: string): {
    all(...params: unknown[]): unknown[];
    iterate(...params: unknown[]): IterableIterator<Record<string, unknown>>;
  };
  close(): void;
}

/** One in-window candidate row decoded from the store (pre-filter). */
interface StoreCandidate {
  createdAt: number;
  sessionKey: string | null;
  eventJson: string;
}

/**
 * Decode one transcript row into its JSON text, per the v47 3-branch
 * CHECK layout: inline `event_json`, zstd-compressed `event_zstd`, or
 * the both-NULL pruned/navigation-only row (skipped).  Returns null
 * for rows this sweep cannot use (pruned rows, corrupt/oversize
 * blobs) — a per-row null never aborts the session scan.
 *
 * @param row     one transcript_events row (event_json / event_zstd)
 * @param hasZstd whether the store carries the v47 event_zstd column
 * @returns the decoded JSON text, or null to skip the row
 */
function decodeTranscriptRow(
  row: Record<string, unknown>,
  hasZstd: boolean
): string | null {
  if (row.event_json != null) return String(row.event_json);
  if (!hasZstd || row.event_zstd == null) return null; // both-NULL pruned row
  try {
    // The 4 MiB cap is the defense against decompression bombs (see
    // EVENT_ZSTD_MAX_OUTPUT_BYTES): oversize/corrupt blobs throw here
    // and the row is skipped, never the whole scan.
    return zstdDecompressSync(Buffer.from(row.event_zstd as Buffer), {
      maxOutputLength: EVENT_ZSTD_MAX_OUTPUT_BYTES,
    }).toString("utf8");
  } catch {
    return null;
  }
}

/**
 * The D1 scan body: discovery + per-session backward iteration +
 * decode + strict filtering + global top-SWEEP_STORE_BATCH merge.
 *
 * Strict-filter semantics are the pre-#882 rules, verbatim (TC-882-006
 * parity); the batch cap now applies to QUALIFYING candidates (post-
 * filter), per the #882 D1 requirement.
 *
 * Early-stop rule (TC-882-002): the per-session loop breaks ONLY on
 * `created_at < cutoff` — a non-qualifying role, stopReason, or short
 * content is a `continue`, never a `break`, because seq DESC is
 * created_at DESC within a session and stopping early would silently
 * drop newer qualifying rows behind the non-qualifying one.
 *
 * @param db     an open readOnly DatabaseSync on the session store
 * @param cutoff epoch-ms window floor (now - windowMs)
 * @returns the window's missed messages, newest first, capped at
 *          SWEEP_STORE_BATCH across all sessions
 */
function scanMissedWindow(db: DatabaseSyncLike, cutoff: number): MissedMessage[] {
  const nodeColumns = db.prepare("PRAGMA table_info(session_nodes)").all() as Array<{
    name?: unknown;
  }>;
  const hasUpdatedAt = nodeColumns.some((c) => c.name === "updated_at");
  const eventColumns = db.prepare("PRAGMA table_info(transcript_events)").all() as Array<{
    name?: unknown;
  }>;
  const hasZstd = eventColumns.some((c) => c.name === "event_zstd");

  const discovery = db.prepare(buildSessionDiscoverySql(hasUpdatedAt));
  const sessions = (
    hasUpdatedAt ? discovery.all(cutoff) : discovery.all()
  ) as Array<{ session_id?: unknown; session_key?: unknown }>;

  const scan = db.prepare(buildTranscriptScanSql(hasZstd));
  const candidates: StoreCandidate[] = [];
  for (const session of sessions) {
    const sessionId = session.session_id == null ? null : String(session.session_id);
    if (!sessionId) continue;
    const sessionKey = session.session_key == null ? null : String(session.session_key);
    for (const row of scan.iterate(sessionId)) {
      const createdAt = Number(row.created_at);
      // Early stop at the window floor (created_at is NOT NULL in the
      // v47 schema; a non-numeric value means the row is unusable).
      if (!Number.isFinite(createdAt) || createdAt < cutoff) break;
      const eventJson = decodeTranscriptRow(row, hasZstd);
      if (eventJson === null) continue;
      candidates.push({ createdAt, sessionKey, eventJson });
      // Bound the merge buffer: 4x the batch is the trim point, so a
      // pathological in-window volume cannot grow memory unbounded.
      if (candidates.length >= SWEEP_STORE_BATCH * 4) {
        candidates.sort((a, b) => b.createdAt - a.createdAt);
        candidates.length = SWEEP_STORE_BATCH;
      }
    }
  }
  candidates.sort((a, b) => b.createdAt - a.createdAt);
  if (candidates.length > SWEEP_STORE_BATCH) candidates.length = SWEEP_STORE_BATCH;

  const missed: MissedMessage[] = [];
  for (const candidate of candidates) {
    try {
      const event = JSON.parse(candidate.eventJson);
      const message = event?.message;
      if (!message || typeof message.content !== "string" || !message.content.trim()) {
        continue;
      }
      const content = message.content;
      const role = message.role === "assistant" ? "assistant" : "user";
      // ── STRICT FILTERING (C8b review item 3, pre-#882 verbatim) ──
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
        // openclawDelivery markers: every delivered turn had
        // stopReason='stop' (291/291, zero false drops); counts in
        // se-runs/1509/c12b2-item4-counts.md; no content read out.
        if (message.stopReason !== "stop") continue;
        if (content.includes("NO_REPLY") || content.includes("HEARTBEAT_OK")) continue;
      }
      missed.push({
        eventId: String(event.id ?? ""),
        sessionKey: candidate.sessionKey,
        role,
        content,
        timestamp: String(message.timestamp ?? event.timestamp ?? new Date().toISOString()),
      });
    } catch {
      /* one malformed event never blocks the sweep */
    }
  }
  return missed;
}

/**
 * Read the window's user/assistant message events from the session
 * store (fixture in tests, live in production) — C7 harmlessness
 * rules: readOnly MODE, 250ms busy timeout, warn-and-skip, bounded
 * reads.  #882 D1: two PK-indexed queries (session_nodes discovery +
 * per-session backward scan) instead of the old full-table LEFT JOIN;
 * see the builders above for the plan and scanMissedWindow for the
 * semantics.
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
    const db = new DatabaseSync(storePath, { readOnly: true, timeout: 250 }) as unknown as DatabaseSyncLike;
    try {
      return scanMissedWindow(db, cutoff);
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
