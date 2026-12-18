import { extractSqliteDdl } from "./helpers/real-ddl.js";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

// R4-1 (nova-mind#860): HERMETIC pg — the c8b register()/before_agent_reply
// test drives the REAL register() with agentId "nova", whose registry
// resolves "nova_memory" and reads ~/.openclaw/postgres.json.  Without
// this mock, vitest as nova opened a REAL pg.Pool against LIVE
// nova_memory, read the LIVE ~/.openclaw/agents/nova store, and — once
// D5 fixed the ESM spawn — actually spawned REAL extract_memories.py
// against live data until the 5000ms test timeout: the long-standing
// "c8b flake" was a test-hermeticity bug, not flakiness (the c8a/c11a
// pattern; R4-1 audit: every non-live suite that drives register() must
// carry this block or an injected poolFactory).
vi.mock("pg", () => ({
  Pool: class FakePool {
    options: Record<string, unknown> = {};
    constructor(options?: Record<string, unknown>) {
      this.options = options ?? {};
    }
    async query() {
      throw new Error("hermetic-fake-pool: no real connections");
    }
    async end() {}
    async connect() {
      throw new Error("hermetic-fake-pool: no real connections");
    }
  },
}));

/**
 * C8b unit tests: the sweep body, dead-letter parity, durable state, and
 * the zero-model claim — hermetic (fixture SQLite stores built from the
 * VERIFIED live schema, fake pools, injected stub extractors).  Live
 * tests (real advisory locks on throwaway nova_mind_430_c8_* DBs) are C8c.
 *
 * Fixture-value derivations (all literals explained):
 * - The fixture store uses the verified live schema's table/column names
 *   (transcript_events: session_id, seq, event_json, message_role,
 *   created_at; session_nodes: session_key, current_session_id) — read
 *   from the 11.10 host, metadata only (C8b review item 3).
 * - 'gw:' prefix: transcript events carry NO platform messageId (key
 *   list verified), so swept rows use the host event id under a prefix
 *   that cannot collide with C1's numeric Discord ids.
 * - windowDays=7 — the module-header derivation (7x the nightly
 *   cadence: a miss survives six consecutive failed cycles).
 * - The stub extractor records (body, env) pairs and returns a
 *   configurable exit code; the REAL extract_memories.py is never
 *   invoked in tests.
 * - 3 pending dead-letter rows spanning resolved/failed/exhausted/
 *   unreplayable outcomes — the extraction-replay.sh matrix.
 */

import {
  readMissedWindow,
  insertMissingTranscripts,
  replayFailedExtractions,
  runSweepPass,
  runExtractorViaStdin,
  resolveMemoryCoreStorePath,
  resolveSessionStorePath,
  SWEEP_WINDOW_DAYS,
  MAX_EXTRACTION_RETRIES,
  DEDUPE_TIMESTAMP_WINDOW_MS,
  AgentDbRegistry,
  normalizePluginConfig,
  loadMaintenanceState,
  persistMaintenanceState,
  getMaintenanceState,
  type AgentPoolLike,
  type PoolFactory,
  type MissedMessage,
} from "../src/index.ts";

/** In-memory Postgres emulation for the sweep's tables. */
function sweepPool(seed: {
  sessions: Array<{ id: number; key: string }>;
  transcripts?: Array<{ id: number; sessionId: number; externalId: string; role: string; content: string }>;
  failures?: Array<Record<string, unknown>>;
}): { pool: AgentPoolLike; state: ReturnType<typeof makeState> } {
  const state = makeState(seed);
  const pool: AgentPoolLike = {
    query: async (text: string, values?: unknown[]) => {
      if (text.includes("pg_control_system")) {
        return { rows: [{ database: "x", system_identifier: "1", database_oid: "1", vector_ext: 1 }] };
      }
      const v = (values ?? []) as unknown[];
      // channel_transcripts insert (sweep): INSERT ... SELECT with NOT EXISTS.
      if (text.includes("INSERT INTO channel_transcripts")) {
        const [sessionKey, externalId, timestamp, role, content] = v as [string, string, string, string, string];
        const session = state.sessions.find((s) => s.key === sessionKey);
        if (!session) return { rows: [] };
        const dup = state.transcripts.some(
          (t) => t.sessionId === session.id && t.externalId === externalId
        );
        if (dup) return { rows: [] };
        const id = state.transcripts.length + 1;
        state.transcripts.push({ id, sessionId: session.id, externalId, role, content });
        return { rows: [{ id }] };
      }
      // Sweep queue enqueue for a NEW inbound row (C8 fix: dedicated
      // nova_sweep_extraction_queue, NOT extraction_failures).
      if (text.includes("INSERT INTO nova_sweep_extraction_queue")) {
        const [sessionKey, content, externalId] = v as [string, string, string];
        const session = state.sessions.find((s) => s.key === sessionKey);
        if (!session) return { rows: [] };
        const tx = state.transcripts.find(
          (t) => t.sessionId === session.id && t.externalId === externalId
        );
        if (!tx) return { rows: [] };
        const dup = state.sweepQueue.some(
          (q) => q.channel_transcript_id === tx.id
        );
        if (dup) return { rows: [] };
        state.sweepQueue.push({
          id: state.sweepQueue.length + 1,
          channel_transcript_id: tx.id,
          session_key: sessionKey,
          content,
          status: "pending",
          retry_count: 0,
        });
        return { rows: [] };
      }
      // Sweep queue batch select (the replay drain).
      if (text.includes("FROM nova_sweep_extraction_queue")) {
        return {
          rows: state.sweepQueue
            .filter((q) => q.status === "pending")
            .sort((a, b) => Number(a.retry_count) - Number(b.retry_count))
            .slice(0, Number(v[0] ?? 50))
            .map((q) => ({ ...q })),
        };
      }
      // Sweep queue status updates (resolved / retry bump).
      if (text.includes("nova_sweep_extraction_queue SET status")) {
        const q = state.sweepQueue.find((q2) => q2.id === v[0]);
        if (q) {
          q.retry_count = Number(v[1] ?? q.retry_count);
          q.status = String(v[2] ?? "resolved");
        }
        return { rows: [] };
      }
      // Content-hash dedupe (C8c fix 1): the SQL narrows by session +
      // role + timestamp window, then the SOURCE compares normalized
      // content in JS.  The fake emulates both halves: fetch candidates
      // (session+role), return their content for JS comparison.
      if (text.includes("ABS(EXTRACT(EPOCH")) {
        const [sessionKey, role, , ] = v as [string, string, string, number];
        const session = state.sessions.find((s2) => s2.key === sessionKey);
        if (!session) return { rows: [] };
        const candidates = state.transcripts
          .filter((t) => t.sessionId === session.id && t.role === role)
          .map((t) => ({ content: t.content }));
        return { rows: candidates };
      }
      // Dead-letter batch select.
      if (text.includes("FROM extraction_failures ef")) {
        return {
          rows: state.failures
            .filter((f) => f.status === "pending")
            .sort((a, b) => Number(a.retry_count) - Number(b.retry_count))
            .slice(0, Number(v[0] ?? 50))
            .map((f) => ({ ...f })),
        };
      }
      // Transcript body lookup for a dead-letter row.
      if (text.includes("FROM channel_transcripts WHERE id")) {
        const tx = state.transcripts.find((t) => t.id === Number(v[0]));
        return { rows: tx ? [{ content: tx.content, session_id: tx.sessionId }] : [] };
      }
      // Dead-letter outcome updates.
      if (text.includes("unreplayable")) {
        const f = state.failures.find((f) => f.id === v[0]);
        if (f) f.status = "unreplayable";
        return { rows: [] };
      }
      if (text.includes("resolved")) {
        const f = state.failures.find((f) => f.id === v[0]);
        if (f) f.status = "resolved";
        return { rows: [] };
      }
      if (text.includes("retry_count = $2")) {
        const f = state.failures.find((f) => f.id === v[0]);
        if (f) {
          f.retry_count = Number(v[1]);
          f.status = String(v[2]);
        }
        return { rows: [] };
      }
      // Maintenance state (durable, review item 2).
      if (text.includes("FROM nova_maintenance_state")) {
        return { rows: state.maintenance ? [{ ...state.maintenance }] : [] };
      }
      if (text.includes("INSERT INTO nova_maintenance_state")) {
        const [agentId, enabled, lastCycleAt, resultJson] = v as [string, boolean, number, string];
        state.maintenance = {
          agent_id: agentId,
          enabled,
          last_cycle_at: lastCycleAt,
          last_cycle_result: resultJson,
        };
        return { rows: [] };
      }
      return { rows: [] };
    },
    end: vi.fn(async () => undefined),
  };
  return { pool, state };
}

function makeState(seed: {
  sessions: Array<{ id: number; key: string }>;
  transcripts?: Array<{ id: number; sessionId: number; externalId: string; role: string; content: string }>;
  failures?: Array<Record<string, unknown>>;
}) {
  return {
    sessions: [...seed.sessions],
    transcripts: [...(seed.transcripts ?? [])],
    failures: [...(seed.failures ?? [])],
    sweepQueue: [] as Array<Record<string, unknown>>,
    maintenance: null as Record<string, unknown> | null,
  };
}

function makeRegistry(pool: AgentPoolLike): AgentDbRegistry {
  const factory: PoolFactory = async () => pool;
  return new AgentDbRegistry({
    config: normalizePluginConfig({ agentDatabases: { nova: { database: "nova_memory" } } }),
    poolFactory: factory,
    logger: { warn: vi.fn(), debug: vi.fn() },
  });
}

/** A fixture session store in the VERIFIED live schema shape. */
function buildFixtureStore(dir: string, events: Array<{
  id: string; role: "user" | "assistant"; content: string; sessionId: string; sessionKey: string; ageDays: number;
}>): string {
  const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
  const storePath = join(dir, "openclaw-agent.sqlite");
  const db = new DatabaseSync(storePath);
  try {
    // The HOST's canonical store schema (openclaw-agent-schema.sql),
    // extracted programmatically — never retyped (the C8-re-verify
    // follow-up).  session_windows + conversations ride along as the
    // FK closure: node:sqlite enforces foreign_keys by default, so
    // transcript_events' FK target must exist.
    db.exec(
      extractSqliteDdl([
        "session_nodes",
        "session_windows",
        "conversations",
        "transcript_events",
      ])
    );
    const seenSessions = new Set<string>();
    const now = Date.now();
    for (const [i, event] of events.entries()) {
      // Parents BEFORE the transcripts: node:sqlite enforces foreign_keys
      // by default, so session_windows (and its session_nodes parent)
      // must exist before transcript_events rows reference them.
      if (!seenSessions.has(event.sessionId)) {
        seenSessions.add(event.sessionId);
        db.prepare(
          `INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at) VALUES (?, ?, ?, ?)`
        ).run(event.sessionKey, event.sessionId, "{}", now);
        db.prepare(
          `INSERT INTO session_windows (session_id, session_key, created_at, updated_at) VALUES (?, ?, ?, ?)`
        ).run(event.sessionId, event.sessionKey, now, now);
      }
      // created_at is epoch MILLISECONDS (canonical INTEGER; the sweep
      // compares against a millis window — sweep.ts:97).
      const ts = now - event.ageDays * 24 * 3600_000;
      db.prepare(
        `INSERT INTO transcript_events (session_id, seq, event_json, created_at, message_role) VALUES (?, ?, ?, ?, ?)`
      ).run(
        event.sessionId, i,
        JSON.stringify({ type: "message", id: event.id, timestamp: new Date(ts).toISOString(), message: { role: event.role, content: event.content, timestamp: new Date(ts).toISOString(), ...(event.role === "assistant" ? { stopReason: "stop" } : {}) } }),
        ts, event.role
      );
    }
  } finally {
    db.close();
  }
  return storePath;
}

describe("nova-mind-memory C8b: sweep + dead-letter + durable state (TC-430-052 + unit halves)", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "nmm-c8b-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it("TC-430-052 (unit half): BOTH directions, content-hash dedupe vs C1 rows, true-miss-only enqueue", async () => {
    // Fixture store with events that hit AND miss the content dedupe:
    // ev-1 is a message C1 already captured (same content, near
    // timestamp); ev-2 is a genuine miss; ev-3 is an already-captured
    // assistant reply; ev-4 is a missed assistant reply.
    const storePath = buildFixtureStore(dir, [
      { id: "ev-1", role: "user", content: "message C1 already captured about telescopes", sessionId: "s-1", sessionKey: "agent:nova:discord:channel:AAA", ageDays: 1 },
      { id: "ev-2", role: "user", content: "genuinely missed inbound message", sessionId: "s-1", sessionKey: "agent:nova:discord:channel:AAA", ageDays: 1 },
      { id: "ev-3", role: "assistant", content: "assistant reply C1 already captured", sessionId: "s-1", sessionKey: "agent:nova:discord:channel:AAA", ageDays: 1 },
      { id: "ev-4", role: "assistant", content: "genuinely missed outbound reply", sessionId: "s-1", sessionKey: "agent:nova:discord:channel:AAA", ageDays: 1 },
    ]);
    const { pool, state } = sweepPool({
      sessions: [{ id: 7, key: "agent:nova:discord:channel:AAA" }],
      // C1 already captured ev-1 and ev-3 (with platform ids, not gw:).
      transcripts: [
        { id: 100, sessionId: 7, externalId: "123456789", role: "user", content: "message C1 already captured about telescopes" },
        { id: 101, sessionId: 7, externalId: "123456790", role: "assistant", content: "assistant reply C1 already captured" },
      ],
    });
    const registry = makeRegistry(pool);

    const messages = await readMissedWindow({ agentId: "nova", storePath });
    // The strict filter passes all four (channel-session keys, real
    // content, assistant stopReason=stop via the fixture builder).
    expect(messages.length).toBe(4);

    const inserted = await insertMissingTranscripts({ registry, agentId: "nova", messages });
    // ONLY the true misses insert: ev-2 and ev-4.  The C1 rows for
    // ev-1/ev-3 match by content+role+timestamp — the id prefix
    // difference (platform vs gw:) is invisible to the content hash.
    expect(inserted.inbound).toBe(1);
    expect(inserted.outbound).toBe(1);

    // ONLY the true miss was enqueued (review item 2): ev-1, which C1
    // already extracted live, has NO dead-letter row.
    expect(state.sweepQueue.filter((q) => q.status === "pending").length).toBe(1);

    // Re-sweep: pure dedupe, zero inserts and zero enqueues.
    const again = await insertMissingTranscripts({ registry, agentId: "nova", messages });
    expect(again.inbound).toBe(0);
    expect(again.outbound).toBe(0);
    expect(SWEEP_WINDOW_DAYS).toBe(7);
    // Measured (C8c review item 2): median 479ms, p95 2482ms over 62
    // matched pairs; window = max(10*p95, 5000) = 24_820ms.
    expect(DEDUPE_TIMESTAMP_WINDOW_MS).toBe(24_820);
  });

  it("inverted session filter: DMs, threads, non-Discord providers kept; every excluded kind dropped", async () => {
    // One event per session kind, all with real user content.  The
    // fixture's buildFixtureStore writes one session_nodes row per
    // unique sessionId, so each event maps to its own key.
    const cases: Array<{ id: string; key: string; keep: boolean; label: string }> = [
      // KEPT: channel conversation kinds from the host grammar
      // (session-key.ts:234: peerKind channel|direct|dm|group).
      { id: "keep-ch", key: "agent:nova:discord:channel:AAA", keep: true, label: "discord channel" },
      { id: "keep-dm", key: "agent:nova:discord:dm:I)ruid", keep: true, label: "discord DM (direct message)" },
      { id: "keep-direct", key: "agent:nova:discord:direct:456", keep: true, label: "discord direct" },
      { id: "keep-group", key: "agent:nova:discord:group:G1", keep: true, label: "discord group" },
      { id: "keep-signal", key: "agent:nova:signal:group:SG1", keep: true, label: "signal group (non-Discord)" },
      { id: "keep-telegram", key: "agent:nova:telegram:channel:TG1", keep: true, label: "telegram channel (non-Discord)" },
      { id: "keep-slack", key: "agent:nova:slack:channel:SL1", keep: true, label: "slack channel (non-Discord)" },
      { id: "keep-thread", key: "agent:nova:discord:channel:AAA:thread:TT1", keep: true, label: "discord thread (channel: prefix)" },
      // EXCLUDED: known non-conversation kinds (each cited from host source).
      { id: "drop-hb", key: "agent:nova:heartbeat", keep: false, label: "heartbeat" },
      { id: "drop-main", key: "agent:nova:main", keep: false, label: "main/system" },
      { id: "drop-cron", key: "agent:nova:cron:7817e60a", keep: false, label: "cron (session-key-utils.ts:90-93)" },
      { id: "drop-sub", key: "agent:nova:subagent:4774c341", keep: false, label: "subagent (session-key-utils.ts:112-114)" },
      { id: "drop-chat", key: "agent:nova:agent_chat:newhart", keep: false, label: "agent_chat internal" },
      { id: "drop-daily", key: "agent:nova:daily-music", keep: false, label: "daily automation" },
      { id: "drop-acp", key: "agent:nova:acp:runtime", keep: false, label: "ACP runtime" },
      { id: "drop-boot", key: "agent:nova:boot", keep: false, label: "boot session" },
      { id: "drop-report", key: "agent:nova:nova-daily-report", keep: false, label: "named automation (no peer-kind)" },
      { id: "drop-digest", key: "agent:nova:hermes-digest", keep: false, label: "named automation (no peer-kind)" },
    ];
    const storePath = buildFixtureStore(dir, cases.map((c, i) => ({
      id: c.id, role: "user" as const,
      content: `real user message from ${c.label} for the filter test`,
      sessionId: `s-${i}`, sessionKey: c.key, ageDays: 1,
    })));
    const messages = await readMissedWindow({ agentId: "nova", storePath });
    const got = new Set(messages.map((m) => m.eventId));
    for (const c of cases) {
      if (c.keep) {
        expect(got.has(c.id)).toBe(true); // `${c.label} must be KEPT`
      } else {
        expect(got.has(c.id)).toBe(false); // `${c.label} must be DROPPED`
      }
    }
    // Exactly the 8 kept kinds survive.
    expect(messages.length).toBe(8);
  });

  it("content filters still drop system injections, subagent completions, and silent assistant turns", async () => {
    const storePath = buildFixtureStore(dir, [
      { id: "ok-1", role: "user", content: "real channel user message here", sessionId: "s-ch", sessionKey: "agent:nova:discord:channel:AAA", ageDays: 1 },
      { id: "sys-1", role: "user", content: "Continue the conversation from the compacted context", sessionId: "s-ch", sessionKey: "agent:nova:discord:channel:AAA", ageDays: 1 },
      { id: "sub-1", role: "user", content: "[Subagent Completion] task finished with output", sessionId: "s-ch", sessionKey: "agent:nova:discord:channel:AAA", ageDays: 1 },
      { id: "silent-1", role: "assistant", content: "NO_REPLY", sessionId: "s-ch", sessionKey: "agent:nova:discord:channel:AAA", ageDays: 1 },
      { id: "short-1", role: "user", content: "hi", sessionId: "s-ch", sessionKey: "agent:nova:discord:channel:AAA", ageDays: 1 },
    ]);
    const messages = await readMissedWindow({ agentId: "nova", storePath });
    expect(messages.length).toBe(1);
    expect(messages[0].eventId).toBe("ok-1");
  });

  it("the window bounds the store read; missing stores and read errors warn-and-skip", async () => {
    // Old event outside the 7-day window: not returned.
    const storePath = buildFixtureStore(dir, [
      { id: "ev-old", role: "user", content: "ancient", sessionId: "s-1", sessionKey: "k", ageDays: 30 },
    ]);
    const messages = await readMissedWindow({ agentId: "nova", storePath });
    expect(messages.length).toBe(0);

    // Missing store: empty, no file created (readOnly semantics).
    const missingPath = join(dir, "nope.sqlite");
    const empty = await readMissedWindow({ agentId: "nova", storePath: missingPath });
    expect(empty).toEqual([]);

    // Junk store: warn-and-skip, never throw.
    const junkPath = join(dir, "junk.sqlite");
    writeFileSync(junkPath, "not a database");
    const logger = { warn: vi.fn() };
    const junk = await readMissedWindow({ agentId: "nova", storePath: junkPath, logger });
    expect(junk).toEqual([]);
    expect(logger.warn.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(typeof resolveSessionStorePath("nova")).toBe("string");
  });

  it("dead-letter parity: resolved, failed-with-retry, exhausted at 5, and unreplayable", async () => {
    const { pool, state } = sweepPool({
      sessions: [{ id: 7, key: "k" }],
      transcripts: [{ id: 42, sessionId: 7, externalId: "gw:x", role: "user", content: "body via FK" }],
      failures: [
        { id: 1, channel_transcript_id: 42, session_key: "k", content: "", status: "pending", retry_count: 0 }, // FK body -> resolved
        { id: 2, channel_transcript_id: null, session_key: "k", content: "fallback body", status: "pending", retry_count: 3 }, // fallback -> resolved
        { id: 3, channel_transcript_id: null, session_key: "k", content: "", status: "pending", retry_count: 0 }, // neither -> unreplayable
        { id: 4, channel_transcript_id: null, session_key: "k", content: "will fail", status: "pending", retry_count: 4 }, // next retry = 5 -> exhausted
      ],
    });
    const registry = makeRegistry(pool);
    const calls: Array<{ body: string; env: Record<string, string> }> = [];
    const result = await replayFailedExtractions({
      registry,
      agentId: "nova",
      runExtractor: async (body, env) => {
        calls.push({ body, env });
        // "will fail" fails; everything else succeeds.
        return body.includes("will fail") ? 1 : 0;
      },
    });
    expect(result.processed).toBe(4);
    expect(result.resolved).toBe(2);
    expect(result.unreplayable).toBe(1);
    expect(result.failed).toBe(1);
    // The failing row exhausted: retry_count=5, retry_exhausted.
    const exhausted = state.failures.find((f) => f.id === 4);
    expect(Number(exhausted?.retry_count)).toBe(5);
    expect(String(exhausted?.status)).toBe("retry_exhausted");
    // Bodies came via stdin (the stub's body arg), env carried the source
    // facts, and no body was ever a shell arg (by construction).
    expect(calls.some((c) => c.body === "body via FK")).toBe(true);
    expect(calls.some((c) => c.body === "fallback body")).toBe(true);
    expect(calls.every((c) => c.env.SOURCE_SESSION_ID === "k")).toBe(true);
    expect(MAX_EXTRACTION_RETRIES).toBe(5);
  });

  it("runSweepPass composes both halves into the pass-1 detail line", async () => {
    const storePath = buildFixtureStore(dir, [
      { id: "ev-9", role: "user", content: "compose me", sessionId: "s-1", sessionKey: "agent:nova:discord:channel:AAA", ageDays: 0 },
    ]);
    const { pool } = sweepPool({ sessions: [{ id: 7, key: "agent:nova:discord:channel:AAA" }] });
    const registry = makeRegistry(pool);
    const detail = await runSweepPass({
      registry,
      agentId: "nova",
      storePath,
      runExtractor: async () => 0,
    });
    expect(detail).toMatch(/swept in=1 out=0/);
    expect(detail).toMatch(/replayed ok=1/);
  });

  it("durable state survives a registry restart (review item 2)", async () => {
    const { pool, state } = sweepPool({ sessions: [{ id: 1, key: "k" }] });
    const first = makeRegistry(pool);
    const s = getMaintenanceState(first);
    s.enabled = false;
    s.lastCycleAt = 12345;
    s.lastCycleResult = { ran: true, passes: [{ pass: "sweep", startedAt: 1, endedAt: 2, detail: "d" }] };
    await persistMaintenanceState({ registry: first, agentId: "nova" });
    expect(state.maintenance).toMatchObject({ agent_id: "nova", enabled: false, last_cycle_at: 12345 });

    // "Restart": a fresh registry over the same store — the state row
    // hydrates the in-memory defaults.
    const second = makeRegistry(pool);
    expect(getMaintenanceState(second).enabled).toBe(true); // defaults before load
    const loaded = await loadMaintenanceState({ registry: second, agentId: "nova" });
    expect(loaded.enabled).toBe(false);
    expect(loaded.lastCycleAt).toBe(12345);
    expect(loaded.lastCycleResult?.passes[0].pass).toBe("sweep");
  });

  it("the maintenance turn is CLAIMED with zero model invocation (review item 1)", async () => {
    // Drive register()'s real handler with the token: the return shape is
    // { handled: true } — the host contract (dreaming.ts:607-653) means
    // NO model dispatch and NO delivered output for this turn.  There is
    // no LLM to invoke here; the claim return IS the proof the host
    // needs (a hook that returns handled:true never dispatches).
    const register = (await import("../src/index.ts")).default;
    // R4-1 (b): filesystem/script paths point at nonexistent scratch —
    // even if a code path slips past the pg mock, this suite can NEVER
    // open the live ~/.openclaw/agents store or spawn real
    // extract_memories.py.  Restored in finally.
    const priorSessionStore = process.env.NMM_SESSION_STORE_PATH_OVERRIDE;
    const priorIntentsStore = process.env.NMM_INTENTS_STORE_PATH_OVERRIDE;
    const priorScript = process.env.EXTRACTION_SCRIPT_PATH_OVERRIDE;
    const priorPython = process.env.EXTRACTION_PYTHON_CMD_OVERRIDE;
    const scratch = mkdtempSync(join(tmpdir(), "nmm-r4-1-"));
    process.env.NMM_SESSION_STORE_PATH_OVERRIDE = join(scratch, "no-session-store.sqlite");
    process.env.NMM_INTENTS_STORE_PATH_OVERRIDE = join(scratch, "no-intents-store.sqlite");
    // /bin/false: even a slipped extractor spawn exits 1 immediately, and
    // the sweep's dead-letter path treats it as a failed replay.
    process.env.EXTRACTION_SCRIPT_PATH_OVERRIDE = "/bin/false";
    process.env.EXTRACTION_PYTHON_CMD_OVERRIDE = "/bin/false";
    const handlers: Record<string, any> = {};
    const api = {
      logger: { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined },
      pluginConfig: {},
      registerMemoryCapability: () => undefined,
      registerTool: () => undefined,
      registerCommand: () => undefined,
      // C11 fixture plumbing: register() registers the memory CLI.
      registerCli: () => undefined,
      registerService: () => undefined,
      on: (hook: string, handler: any) => { handlers[hook] = handler; },
    };
    try {
    register(api as never);
    expect(handlers.before_agent_reply).toBeDefined();

    // Non-cron trigger + no token: NOT claimed (a normal turn flows on).
    const unclaimed = await handlers.before_agent_reply(
      { cleanedBody: "hello there" },
      { trigger: "user", agentId: "nova" }
    );
    expect(unclaimed).toBeUndefined();

    // Cron trigger + token: claimed with handled:true — zero model call.
    // (The registry has no agentDatabases configured here, so the cycle
    // errors internally and is warned, but the claim STILL holds.)
    const claimed = await handlers.before_agent_reply(
      { cleanedBody: "__nova_mind_memory_maintenance__" },
      { trigger: "cron", agentId: "nova" }
    );
    expect(claimed).toMatchObject({ handled: true });

    // Cron trigger + token but heartbeat-ish trigger mismatch: not claimed.
    const wrongTrigger = await handlers.before_agent_reply(
      { cleanedBody: "__nova_mind_memory_maintenance__" },
      { trigger: "user", agentId: "nova" }
    );
    expect(wrongTrigger).toBeUndefined();

    // R4-1 (a): HERMETICITY PROOF — the module graph's pg Pool IS the
    // fake (the c8a/c11a pattern), so no real connection to nova_memory
    // was ever possible in this test.
    const pg = (await import("pg")) as unknown as { Pool: unknown };
    expect(String(pg.Pool)).toMatch(/class FakePool/);
    } finally {
      if (priorSessionStore === undefined) {
        delete process.env.NMM_SESSION_STORE_PATH_OVERRIDE;
      } else {
        process.env.NMM_SESSION_STORE_PATH_OVERRIDE = priorSessionStore;
      }
      if (priorIntentsStore === undefined) {
        delete process.env.NMM_INTENTS_STORE_PATH_OVERRIDE;
      } else {
        process.env.NMM_INTENTS_STORE_PATH_OVERRIDE = priorIntentsStore;
      }
      if (priorScript === undefined) {
        delete process.env.EXTRACTION_SCRIPT_PATH_OVERRIDE;
      } else {
        process.env.EXTRACTION_SCRIPT_PATH_OVERRIDE = priorScript;
      }
      if (priorPython === undefined) {
        delete process.env.EXTRACTION_PYTHON_CMD_OVERRIDE;
      } else {
        process.env.EXTRACTION_PYTHON_CMD_OVERRIDE = priorPython;
      }
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it("D5 (nova-mind#860): runExtractorViaStdin spawns through the REAL ESM import path — zero require(), real exit codes", async () => {
    // Before D5 the function resolved child_process through CJS
    // `require()` inside an ESM module — `require is not defined` crashed
    // every live Pass 1 cycle.  This test executes the REAL spawn path
    // with the extractor command injected at the env-override seam
    // (EXTRACTION_*_OVERRIDE), no mocks on child_process at all:
    // /bin/true exits 0, /bin/false exits 1.
    const priorScript = process.env.EXTRACTION_SCRIPT_PATH_OVERRIDE;
    const priorPython = process.env.EXTRACTION_PYTHON_CMD_OVERRIDE;
    try {
      process.env.EXTRACTION_SCRIPT_PATH_OVERRIDE = "/bin/true";
      process.env.EXTRACTION_PYTHON_CMD_OVERRIDE = "/bin/true";
      await expect(runExtractorViaStdin("hello", {})).resolves.toBe(0);
      process.env.EXTRACTION_PYTHON_CMD_OVERRIDE = "/bin/false";
      await expect(runExtractorViaStdin("hello", {})).resolves.toBe(1);
    } finally {
      if (priorScript === undefined) {
        delete process.env.EXTRACTION_SCRIPT_PATH_OVERRIDE;
      } else {
        process.env.EXTRACTION_SCRIPT_PATH_OVERRIDE = priorScript;
      }
      if (priorPython === undefined) {
        delete process.env.EXTRACTION_PYTHON_CMD_OVERRIDE;
      } else {
        process.env.EXTRACTION_PYTHON_CMD_OVERRIDE = priorPython;
      }
    }
  });

  it("D6 (nova-mind#860): resolveMemoryCoreStorePath matches the REAL host layout AND resolveSessionStorePath — no bogus state segment, OPENCLAW_STATE_DIR honored", async () => {
    // The pre-fix path inserted a bogus "state" directory segment
    // (~/.openclaw/state/agents/...), which never exists — silently
    // skipping the boot intent import on every real host.
    const { homedir } = await import("os");
    const { join: j } = await import("path");
    const agentId = "nova-staging";
    const withEnv = async (
      env: Record<string, string | undefined>,
      fn: () => void
    ) => {
      const priors: Record<string, string | undefined> = {};
      for (const [k, v] of Object.entries(env)) {
        priors[k] = process.env[k];
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      try {
        fn();
      } finally {
        for (const [k, v] of Object.entries(priors)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
      }
    };
    // Default (unset OPENCLAW_STATE_DIR): exact parity with sweep.ts and
    // the measured real layout ~/.openclaw/agents/<id>/agent/openclaw-agent.sqlite.
    await withEnv({ OPENCLAW_STATE_DIR: undefined }, () => {
      const intentPath = resolveMemoryCoreStorePath(agentId);
      const sweepPath = resolveSessionStorePath(agentId);
      expect(intentPath).toBe(sweepPath);
      expect(intentPath).toBe(
        j(homedir(), ".openclaw", "agents", agentId, "agent", "openclaw-agent.sqlite")
      );
      expect(intentPath).not.toMatch(/[/^]state[/^]/);
    });
    // Pinned state dir: BOTH resolvers move together.
    await withEnv({ OPENCLAW_STATE_DIR: "/tmp/nmm-s1-d6-state" }, () => {
      expect(resolveMemoryCoreStorePath(agentId)).toBe(
        j("/tmp/nmm-s1-d6-state", "agents", agentId, "agent", "openclaw-agent.sqlite")
      );
      expect(resolveSessionStorePath(agentId)).toBe(
        j("/tmp/nmm-s1-d6-state", "agents", agentId, "agent", "openclaw-agent.sqlite")
      );
    });
  });
});
