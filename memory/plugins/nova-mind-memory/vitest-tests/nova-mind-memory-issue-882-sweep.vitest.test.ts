/**
 * nova-mind#882 — hermetic sweep/stagger/adversarial suites (SE #1677, C5).
 *
 * Implements TC-882-001..006, 008..013, 015, 017..025 from
 * tests/TEST-CASES-ISSUE-882.md (Step 4 mutually-agreed revision @ 414b45c,
 * ADJ-1..4 incorporated).  The live-PG TCs (TC-882-007/014/016) live in
 * nova-mind-memory-issue-882-live.vitest.test.ts.
 *
 * Hermeticity (spec §0.2, MANDATORY):
 *   * ZERO production DB access: pg-pool is mocked at module level (the
 *     issue-876-dreaming-fwd pattern); every registry-driven test uses a
 *     capture-pool fake, never a real connection.
 *   * ZERO live SQLite store access: every fixture lives in a per-test
 *     mkdtempSync(join(tmpdir(), "nmm-882-")) dir removed in afterEach.
 *   * ZERO real extractor spawns: every runSweepPass-shaped call passes a
 *     stub runExtractor (none is used in this file's paths anyway).
 *   * ZERO secret leakage: TC-882-025 proves the warning paths never echo
 *     sentinel env values.
 */

import { mkdtempSync, rmSync, existsSync, chmodSync, writeFileSync, readFileSync, openSync, writeSync, closeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { zstdCompressSync } from "node:zlib";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/shared/pg-pool.ts", () => ({
  loadPgConfig: vi.fn(() => ({})),
  getPool: vi.fn(async () => ({ query: vi.fn(), end: vi.fn() })),
  closePool: vi.fn(async () => undefined),
  createPool: vi.fn(async () => ({
    query: vi.fn(async () => ({ rows: [] })),
    end: vi.fn(async () => undefined),
  })),
}));

import {
  readMissedWindow,
  insertMissingTranscripts,
  DEDUPE_TIMESTAMP_WINDOW_MS,
  resolveSessionStorePath,
  SWEEP_WINDOW_DAYS,
  type MissedMessage,
} from "../src/index.ts";
// The EXPLAIN kill-check runs sweep.ts's own exported SQL builders —
// the single source of truth for the shipped statements (TC-882-001).
import { buildSessionDiscoverySql, buildTranscriptScanSql } from "../src/sweep.ts";
import {
  buildMaintenanceCronJob,
  reconcileMaintenanceCron,
  resolveDefaultMaintenanceCron,
  DEFAULT_MAINTENANCE_CRON,
  MAINTENANCE_DECLARATION_KEY,
  type AgentDbRegistry,
} from "../src/index.ts";
import register from "../src/index.ts";
import { extractSqliteDdl } from "./helpers/real-ddl.ts";

/* ── shared fixture helpers ──────────────────────────────────────────── */

const DAY_MS = 24 * 3600_000;

/** The CHECK-compliant v47 navigation_json object (spec §0.1: openclaw-
 * agent-schema.sql lines 490-504 — a zstd or both-NULL row is rejected
 * without exactly this shape). */
const NAV_JSON = JSON.stringify({
  version: 1,
  report: { kind: "canonical" },
  navigation: {},
  reset: {},
  model: {},
  modelBytes: 0,
  modelWithoutCheckpointBytes: 0,
  withoutCustomDataBytes: 0,
});

/** One message event as the live v47 store writes it.  `ts` is a raw
 * JSON number by default (the live numeric shape #882 fixes); pass a
 * string for the ISO partitions. */
function makeEvent(
  id: string,
  role: "user" | "assistant",
  content: string,
  ts: number | string,
  extra: { stopReason?: unknown } = {}
): Record<string, unknown> {
  return {
    type: "message",
    id,
    timestamp: ts,
    message: { role, content, timestamp: ts, ...extra },
  };
}

/** Build a canonical real-DDL v47 store (the c8b 4-table FK closure). */
function buildStore(dir: string, filename = "openclaw-agent.sqlite"): { db: DatabaseSync; storePath: string } {
  const storePath = join(dir, filename);
  const db = new DatabaseSync(storePath);
  db.exec(
    extractSqliteDdl([
      "session_nodes",
      "session_windows",
      "conversations",
      "transcript_events",
    ])
  );
  return { db, storePath };
}

/** Seed one session (session_nodes + session_windows parents first —
 * node:sqlite enforces FKs, so parents precede transcript rows). */
function seedSession(
  db: DatabaseSync,
  sessionKey: string,
  sessionId: string,
  updatedAt: number
): void {
  db.prepare(
    `INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at) VALUES (?, ?, '{}', ?)`
  ).run(sessionKey, sessionId, updatedAt);
  // OR IGNORE: fan-out fixtures seed two keys for ONE session id; a
  // single window row satisfies the FK closure.
  db.prepare(
    `INSERT OR IGNORE INTO session_windows (session_id, session_key, created_at, updated_at) VALUES (?, ?, ?, ?)`
  ).run(sessionId, sessionKey, updatedAt, updatedAt);
}

/** Insert an inline event_json transcript row. */
function insertJsonEvent(
  db: DatabaseSync,
  sessionId: string,
  seq: number,
  createdAt: number,
  messageRole: string,
  event: Record<string, unknown>
): void {
  db.prepare(
    `INSERT INTO transcript_events (session_id, seq, event_json, created_at, message_role) VALUES (?, ?, ?, ?, ?)`
  ).run(sessionId, seq, JSON.stringify(event), createdAt, messageRole);
}

/** Insert a RAW event_json string (malformed / hostile payloads must
 * reach the scan byte-identical — no JSON.parse round trip). */
function insertRawJsonEvent(
  db: DatabaseSync,
  sessionId: string,
  seq: number,
  createdAt: number,
  messageRole: string,
  rawText: string
): void {
  db.prepare(
    `INSERT INTO transcript_events (session_id, seq, event_json, created_at, message_role) VALUES (?, ?, ?, ?, ?)`
  ).run(sessionId, seq, rawText, createdAt, messageRole);
}

/** Insert a v47 zstd-compressed row (CHECK-compliant metadata). */
function insertZstdEvent(
  db: DatabaseSync,
  sessionId: string,
  seq: number,
  createdAt: number,
  messageRole: string,
  eventJsonText: string,
  opts: { forgedUtf8Bytes?: number } = {}
): void {
  const blob = zstdCompressSync(Buffer.from(eventJsonText, "utf8"));
  const utf8Bytes = opts.forgedUtf8Bytes ?? Buffer.byteLength(eventJsonText, "utf8");
  db.prepare(
    `INSERT INTO transcript_events (session_id, seq, event_json, event_zstd, event_utf8_bytes, navigation_json, created_at, message_role) ` +
      `VALUES (?, ?, NULL, ?, ?, ?, ?, ?)`
  ).run(sessionId, seq, blob, utf8Bytes, NAV_JSON, createdAt, messageRole);
}

/** Insert a v47 both-NULL pruned/navigation-only row (CHECK branch 3). */
function insertPrunedEvent(
  db: DatabaseSync,
  sessionId: string,
  seq: number,
  createdAt: number,
  utf8Bytes = 128
): void {
  db.prepare(
    `INSERT INTO transcript_events (session_id, seq, event_json, event_zstd, event_utf8_bytes, navigation_json, created_at, message_role) ` +
      `VALUES (?, ?, NULL, NULL, ?, ?, ?, NULL)`
  ).run(sessionId, seq, utf8Bytes, NAV_JSON, createdAt);
}

/** A capture-pool fake registry: records every query + parameter set.
 * Dedupe SELECTs see zero candidates; INSERTs "succeed" with one row. */
function makeCaptureRegistry() {
  const calls: Array<{ sql: string; values: unknown[] }> = [];
  const pool = {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async query(text: unknown, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> {
      const sql = String(text);
      calls.push({ sql, values: values ?? [] });
      if (/^SELECT ct\.content/i.test(sql)) return { rows: [] };
      if (/INSERT INTO channel_transcripts/i.test(sql)) return { rows: [{ id: calls.length }] };
      if (/INSERT INTO nova_sweep_extraction_queue/i.test(sql)) return { rows: [] };
      return { rows: [] };
    },
    async end(): Promise<void> {},
  };
  const registry = {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    withAgent: async (_agentId: string, fn: (p: unknown) => unknown) => fn(pool),
  } as unknown as AgentDbRegistry;
  return { registry, calls };
}

/** A minimal API mock sufficient for register(api) + service.start(). */
function makeRegisterApi(pluginConfig: Record<string, unknown>) {
  const started: Array<Record<string, unknown>> = [];
  const api = {
    logger: {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    },
    pluginConfig,
    registerMemoryCapability: vi.fn(),
    registerTool: vi.fn(),
    registerCommand: vi.fn(),
    registerCli: vi.fn(),
    on: vi.fn(),
    lifecycle: { onDispose: vi.fn() },
    registerService: vi.fn((service: Record<string, unknown>) => started.push(service)),
  };
  return { api, started };
}

/** The fakeCron reconcile target (the c8a fakeCron shape). */
function makeFakeCron(seed: Array<Record<string, unknown>> = []) {
  const jobs = [...seed];
  let next = 0;
  const cron = {
    jobs,
    async list() {
      return jobs.map((j) => ({ ...j }));
    },
    async add(job: Record<string, unknown>) {
      jobs.push({ id: `cron-${next++}`, ...job });
    },
    async update(id: unknown, patch: Record<string, unknown>) {
      const at = jobs.findIndex((j) => j.id === id);
      if (at >= 0) jobs[at] = { ...jobs[at], ...patch };
    },
    async remove(id: unknown) {
      const at = jobs.findIndex((j) => j.id === id);
      if (at >= 0) jobs.splice(at, 1);
    },
  };
  return cron;
}

describe("nova-mind#882: D1 hermetic sweep suites", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nmm-882-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("TC-882-001: EXPLAIN QUERY PLAN proves PK-indexed search (zero SCAN te, zero temp B-tree)", () => {
    const { db } = buildStore(dir);
    try {
      // 3 channel sessions + 50 non-channel sessions, 100+ rows total.
      const now = Date.now();
      for (let i = 0; i < 3; i++) {
        const key = `agent:nova:discord:channel:CH${i}`;
        seedSession(db, key, `s-ch${i}`, now);
        for (let seq = 0; seq < 10; seq++) {
          insertJsonEvent(db, `s-ch${i}`, seq, now - seq * 1000, "user", makeEvent(`e${i}-${seq}`, "user", `channel message ${i} number ${seq}`, now - seq * 1000));
        }
      }
      for (let i = 0; i < 50; i++) {
        const kinds = ["heartbeat", "main", `cron:job${i}`, "subagent:u1", "agent_chat:bus", "daily-log", "acp:peer", "boot"];
        const key = `agent:nova:${kinds[i % kinds.length]}-${i}`;
        seedSession(db, key, `s-nc${i}`, now);
        insertJsonEvent(db, `s-nc${i}`, 0, now, "user", makeEvent(`nc-${i}`, "user", `non channel event ${i}`, now));
      }

      // Query (2): the per-session backward scan — EXPLAIN must pin the
      // PK autoindex and forbid SCAN + temp B-tree (ADJ-1 untouched).
      const scanPlan = db
        .prepare("EXPLAIN QUERY PLAN " + buildTranscriptScanSql(true))
        .all("s-ch0") as Array<{ detail?: unknown }>;
      const scanText = scanPlan.map((r) => String(r.detail ?? "")).join("\n");
      expect(scanText).toMatch(
        /SEARCH\s+transcript_events\s+USING\s+(?:INDEX\s+sqlite_autoindex_transcript_events_1|PRIMARY\s+KEY)\s*\(session_id=\?\)/i
      );
      expect(scanText).not.toMatch(/\bSCAN\s+transcript_events\b/i);
      expect(scanText).not.toMatch(/USE TEMP B-TREE FOR ORDER BY/i);

      // Query (1): discovery touches ONLY session_nodes and never
      // references transcript_events.  (ADJ-1: the specific
      // session_nodes index is non-normative — planner-dependent — so
      // the test asserts table membership, never an index name.)
      const discoveryPlan = db
        .prepare("EXPLAIN QUERY PLAN " + buildSessionDiscoverySql(true))
        .all(now - 7 * DAY_MS) as Array<{ detail?: unknown }>;
      const discoveryText = discoveryPlan.map((r) => String(r.detail ?? "")).join("\n");
      expect(discoveryText).toMatch(/session_nodes/);
      expect(discoveryText).not.toMatch(/transcript_events/);
    } finally {
      db.close();
    }
  });

  it("TC-882-002: backward .iterate() early-terminates at created_at < cutoff (BVA), skipping non-qualifying recent rows", async () => {
    const { db, storePath } = buildStore(dir);
    const windowDays = 7;
    const now = Date.now();
    // cutoff = readMissedWindow's internal Date.now() - window; the two
    // boundary rows carry +-5_000ms margins so a few ms of call-time
    // jitter cannot flip their side of the boundary.
    const cutoff = now - windowDays * DAY_MS;
    try {
      seedSession(db, "agent:nova:discord:channel:HIST", "s-hist", now);
      // seq 0..2499: strictly historical (< cutoff).
      const insert = db.prepare(
        `INSERT INTO transcript_events (session_id, seq, event_json, created_at, message_role) VALUES (?, ?, ?, ?, ?)`
      );
      // ONE transaction: 2,506 autocommit inserts would fsync ~20s and
      // shift the wall-clock window past the boundary margins.
      db.exec("BEGIN");
      for (let seq = 0; seq < 2500; seq++) {
        const ts = now - 30 * DAY_MS + seq * 1000; // oldest first, all ~30d old
        insert.run("s-hist", seq, JSON.stringify(makeEvent(`h-${seq}`, "user", `historical message ${seq}`, ts)), ts, "user");
      }
      insert.run("s-hist", 2500, JSON.stringify(makeEvent("h-2500", "user", "just outside the window boundary", cutoff - 5_000)), cutoff - 5_000, "user");
      insert.run("s-hist", 2501, JSON.stringify(makeEvent("h-2501", "user", "oldest kept message inside the window", cutoff + 5_000)), cutoff + 5_000, "user");
      // Non-qualifying recent rows that must NOT terminate the scan.
      insert.run("s-hist", 2502, JSON.stringify(makeEvent("h-2502", "user", "tool result payload row", now - 3_600_000)), now - 3_600_000, "toolResult");
      insert.run("s-hist", 2503, JSON.stringify(makeEvent("h-2503", "assistant", "tool use turn", now - 1_800_000, { stopReason: "toolUse" })), now - 1_800_000, "assistant");
      insert.run("s-hist", 2504, JSON.stringify(makeEvent("h-2504", "user", "hi", now - 1_200_000)), now - 1_200_000, "user");
      insert.run("s-hist", 2505, JSON.stringify(makeEvent("h-2505", "user", "newest qualifying message in the window", now - 600_000)), now - 600_000, "user");
      db.exec("COMMIT");
    } finally {
      db.close();
    }

    const t0 = Date.now();
    const messages = await readMissedWindow({ agentId: "nova", storePath, windowDays });
    const elapsed = Date.now() - t0;
    // Exactly 2: seq 2505 first (created_at DESC), then seq 2501.
    expect(messages.length).toBe(2);
    expect(messages[0].eventId).toBe("h-2505");
    expect(messages[1].eventId).toBe("h-2501");
    // Wall-clock bound: the 2,500 historical rows are never visited.
    expect(elapsed).toBeLessThan(500);
  }, 30_000);

  it("TC-882-003: cross-session global top-200 merge (BVA 199 / 200 / 350)", async () => {
    async function sweepCounts(nTotal: number, sessions: Array<{ key: string; id: string; events: Array<{ role: "user" | "assistant"; content: string; ts: number }> }>) {
      const sub = mkdtempSync(join(tmpdir(), "nmm-882-"));
      try {
        const { db, storePath } = buildStore(sub);
        const now = Date.now();
        try {
          db.exec("BEGIN"); // one fsync for the whole fixture (not per row)
          for (const s of sessions) seedSession(db, s.key, s.id, now);
          for (const s of sessions) {
            s.events.forEach((e, i) => insertJsonEvent(db, s.id, i, e.ts, e.role, makeEvent(`${s.id}-${i}`, e.role, e.content, e.ts)));
          }
          db.exec("COMMIT");
        } finally {
          db.close();
        }
        const messages = await readMissedWindow({ agentId: "nova", storePath });
        return messages;
      } finally {
        rmSync(sub, { recursive: true, force: true });
      }
    }
    const now = Date.now();
    const user = (content: string) => content;

    // Case A: 199 qualifying across 2 sessions -> all 199.
    const caseA = await sweepCounts(199, [
      { key: "agent:nova:discord:channel:AAA", id: "sa1", events: Array.from({ length: 100 }, (_, i) => ({ role: "user" as const, content: user(`case A session one message ${i}`), ts: now - 10_000 - i * 1000 })) },
      { key: "agent:nova:discord:channel:BBB", id: "sa2", events: Array.from({ length: 99 }, (_, i) => ({ role: "user" as const, content: user(`case A session two message ${i}`), ts: now - 200_000 - i * 1000 })) },
    ]);
    expect(caseA.length).toBe(199);

    // Case B: 200 qualifying across 2 sessions -> all 200.
    const caseB = await sweepCounts(200, [
      { key: "agent:nova:discord:channel:AAA", id: "sb1", events: Array.from({ length: 101 }, (_, i) => ({ role: "user" as const, content: user(`case B session one message ${i}`), ts: now - 10_000 - i * 1000 })) },
      { key: "agent:nova:discord:channel:BBB", id: "sb2", events: Array.from({ length: 99 }, (_, i) => ({ role: "user" as const, content: user(`case B session two message ${i}`), ts: now - 200_000 - i * 1000 })) },
    ]);
    expect(caseB.length).toBe(200);

    // Case C (starvation trap, ADJ-4 interleaving): s-noisy (alphabeti-
    // cally FIRST) holds 260 qualifying — 150 old in [now-6d, now-3d]
    // plus 110 newer INTERLEAVED with s-mid across [now-2d, now-1d];
    // s-mid holds 50 interleaved in the same span; s-newest holds 40
    // in [now-1h, now-10s].  A first-session-takes-200 truncation
    // would starve s-mid/s-newest; a global merge keeps exactly the
    // 110 newest s-noisy + 50 s-mid + 40 s-newest = 200.
    const noisyNew: Array<{ role: "user"; content: string; ts: number }> = [];
    const midEvents: Array<{ role: "user"; content: string; ts: number }> = [];
    const spanStart = now - 2 * DAY_MS;
    const span = DAY_MS; // [now-2d, now-1d]
    for (let i = 0; i < 110; i++) {
      // s-noisy and s-mid alternate timestamps across the shared span.
      noisyNew.push({ role: "user", content: `case C noisy newer interleave ${i}`, ts: spanStart + Math.floor((span * (2 * i)) / 220) });
      midEvents.push({ role: "user", content: `case C mid interleave ${i < 50 ? i : i}`, ts: spanStart + Math.floor((span * (2 * i + 1)) / 220) });
    }
    midEvents.length = 50; // s-mid carries exactly 50
    const caseC = await sweepCounts(350, [
      {
        key: "agent:nova:discord:channel:AAA", id: "sc-noisy",
        events: [
          ...Array.from({ length: 150 }, (_, i) => ({ role: "user" as const, content: `case C noisy old ${i}`, ts: now - 6 * DAY_MS + i * (3 * DAY_MS / 150) })),
          ...noisyNew,
        ],
      },
      { key: "agent:nova:discord:channel:MMM", id: "sc-mid", events: midEvents },
      {
        key: "agent:nova:discord:channel:ZZZ", id: "sc-newest",
        events: Array.from({ length: 40 }, (_, i) => ({ role: "user" as const, content: `case C newest ${i}`, ts: now - 10_000 - i * (3_500_000 / 40) })),
      },
    ]);
    expect(caseC.length).toBe(200);
    const perSession = { noisy: 0, mid: 0, newest: 0 };
    for (const m of caseC) {
      if (m.content.startsWith("case C noisy newer")) perSession.noisy++;
      else if (m.content.startsWith("case C mid")) perSession.mid++;
      else if (m.content.startsWith("case C newest")) perSession.newest++;
    }
    expect(perSession).toEqual({ noisy: 110, mid: 50, newest: 40 });
    // Strictly non-increasing by store timestamp (the numeric
    // message.timestamp we seeded descends with recency).
    const ts = caseC.map((m) => Number(m.timestamp));
    for (let i = 0; i + 1 < ts.length; i++) expect(ts[i]).toBeGreaterThanOrEqual(ts[i + 1]);
  }, 60_000);

  it("TC-882-004: updated_at pruning, fan-out dedupe & legacy degradation (decision table)", async () => {
    const now = Date.now();
    const cutoff = now - 7 * DAY_MS;

    // Cases A-D on the full v47 schema.
    const { db, storePath } = buildStore(dir);
    try {
      // A: stale session pruned at discovery.
      seedSession(db, "agent:nova:discord:channel:STALE", "s-stale", now - 14 * DAY_MS);
      insertJsonEvent(db, "s-stale", 0, now - 3600_000, "user", makeEvent("stale-ev", "user", "stale session message content", now - 3600_000));
      // B: active session included.
      seedSession(db, "agent:nova:discord:channel:ACTIVE", "s-active", now - 3600_000);
      insertJsonEvent(db, "s-active", 0, now - 3600_000, "user", makeEvent("active-ev", "user", "active session message content", now - 3600_000));
      // C: two keys on one current_session_id -> one row, MIN(session_key)=AAA.
      seedSession(db, "agent:nova:discord:channel:BBB", "s-shared", now - 3600_000);
      seedSession(db, "agent:nova:discord:channel:AAA", "s-shared", now - 7200_000);
      insertJsonEvent(db, "s-shared", 0, now - 300_000, "user", makeEvent("shared-ev", "user", "shared session message content", now - 300_000));
      // D: stale + active key on one session -> active key qualifies.
      seedSession(db, "agent:nova:discord:channel:OLDKEY", "s-mixed", now - 30 * DAY_MS);
      seedSession(db, "agent:nova:discord:channel:MIXKEY", "s-mixed", now - 3600_000);
      insertJsonEvent(db, "s-mixed", 0, now - 200_000, "user", makeEvent("mixed-ev", "user", "mixed session message content", now - 200_000));
    } finally {
      db.close();
    }
    const v47 = await readMissedWindow({ agentId: "nova", storePath });
    expect(v47.map((m) => m.eventId).sort()).toEqual(["active-ev", "mixed-ev", "shared-ev"]);
    // C: keyed to MIN(session_key) = ...:AAA (never BBB, never 2x).
    const shared = v47.find((m) => m.eventId === "shared-ev");
    expect(shared?.sessionKey).toBe("agent:nova:discord:channel:AAA");
    // D: keyed to the ACTIVE key (the stale key was pruned pre-GROUP BY).
    const mixed = v47.find((m) => m.eventId === "mixed-ev");
    expect(mixed?.sessionKey).toBe("agent:nova:discord:channel:MIXKEY");
    // No duplicate rows for s-shared / s-mixed (fan-out dedupe).
    expect(v47.filter((m) => m.eventId === "shared-ev").length).toBe(1);

    // E: legacy schema without session_nodes.updated_at -> degrade, 0 errors.
    const legacyPath = join(dir, "legacy.sqlite");
    const ldb = new DatabaseSync(legacyPath);
    try {
      ldb.exec(
        `CREATE TABLE session_nodes (session_key TEXT NOT NULL PRIMARY KEY, current_session_id TEXT NOT NULL, entry_json TEXT NOT NULL);` +
          `CREATE TABLE transcript_events (session_id TEXT NOT NULL, seq INTEGER NOT NULL, event_json TEXT, created_at INTEGER NOT NULL, message_role TEXT, PRIMARY KEY (session_id, seq));`
      );
      ldb.prepare(`INSERT INTO session_nodes VALUES (?, ?, '{}')`).run("agent:nova:discord:channel:LEGACY", "s-legacy");
      const ts = now - 3600_000;
      ldb.prepare(`INSERT INTO transcript_events VALUES (?, 0, ?, ?, 'user')`).run(
        "s-legacy", JSON.stringify(makeEvent("legacy-ev", "user", "legacy schema message content", ts)), ts
      );
    } finally {
      ldb.close();
    }
    const warns: string[] = [];
    const legacy = await readMissedWindow({ agentId: "nova", storePath: legacyPath, logger: { warn: (m) => warns.push(m) } });
    expect(legacy.length).toBe(1);
    expect(legacy[0].eventId).toBe("legacy-ev");
    expect(warns).toEqual([]); // degradation is silent by design (0 warnings)
  });

  it("TC-882-005: v47 event_zstd decode, mixed encodings, NULL/NULL rows & pre-v47 degradation", async () => {
    const now = Date.now();
    // Hoisted: asserted after the try block (scope).
    const bigContent = "multi-byte ünïcödé ✓ 日本語 " + "x".repeat(70_000);
    const { db, storePath } = buildStore(dir);
    try {
      seedSession(db, "agent:nova:discord:channel:V47", "s-v47", now);
      insertJsonEvent(db, "s-v47", 0, now - 600_000, "user", makeEvent("ev-0", "user", "plain json row", now - 600_000));
      // seq 1: zstd user with multi-byte UTF-8 + >64KB content.
      const bigEvent = makeEvent("ev-1", "user", bigContent, now - 500_000);
      insertZstdEvent(db, "s-v47", 1, now - 500_000, "user", JSON.stringify(bigEvent));
      // seq 2: zstd assistant stopReason=stop (kept).
      insertZstdEvent(db, "s-v47", 2, now - 400_000, "assistant", JSON.stringify(makeEvent("ev-2", "assistant", "final assistant answer", now - 400_000, { stopReason: "stop" })));
      // seq 3: zstd assistant toolUse (filtered AFTER decompression).
      insertZstdEvent(db, "s-v47", 3, now - 300_000, "assistant", JSON.stringify(makeEvent("ev-3", "assistant", "assistant tool use turn", now - 300_000, { stopReason: "toolUse" })));
      // seq 4: zstd assistant HEARTBEAT_OK marker (filtered after decompression).
      insertZstdEvent(db, "s-v47", 4, now - 200_000, "assistant", JSON.stringify(makeEvent("ev-4", "assistant", "HEARTBEAT_OK", now - 200_000, { stopReason: "stop" })));
      // seq 5: v47 CHECK branch 3 — both-NULL pruned row.
      insertPrunedEvent(db, "s-v47", 5, now - 100_000, 128);
    } finally {
      db.close();
    }
    const warns: string[] = [];
    const messages = await readMissedWindow({ agentId: "nova", storePath, logger: { warn: (m) => warns.push(m) } });
    expect(messages.length).toBe(3);
    expect(messages.map((m) => m.eventId)).toEqual(["ev-2", "ev-1", "ev-0"]); // created_at DESC
    expect(messages[1].content).toBe(bigContent); // byte-identical round trip
    expect(warns).toEqual([]); // excluded rows are silently filtered (0 warnings)

    // Pre-v47 schema without event_zstd -> plain rows still read, 0 errors.
    const legacyPath = join(dir, "prev47.sqlite");
    const ldb = new DatabaseSync(legacyPath);
    try {
      ldb.exec(
        `CREATE TABLE session_nodes (session_key TEXT NOT NULL PRIMARY KEY, current_session_id TEXT NOT NULL, entry_json TEXT NOT NULL, updated_at INTEGER NOT NULL);` +
          `CREATE TABLE transcript_events (session_id TEXT NOT NULL, seq INTEGER NOT NULL, event_json TEXT, created_at INTEGER NOT NULL, message_role TEXT, PRIMARY KEY (session_id, seq));`
      );
      ldb.prepare(`INSERT INTO session_nodes VALUES (?, ?, '{}', ?)`).run("agent:nova:discord:channel:PRE", "s-pre", now);
      const ts = now - 3600_000;
      ldb.prepare(`INSERT INTO transcript_events VALUES (?, 0, ?, ?, 'user')`).run(
        "s-pre", JSON.stringify(makeEvent("pre-ev", "user", "pre v47 schema message", ts)), ts
      );
    } finally {
      ldb.close();
    }
    const pre = await readMissedWindow({ agentId: "nova", storePath: legacyPath, logger: { warn: (m) => warns.push(m) } });
    expect(pre.length).toBe(1);
    expect(pre[0].eventId).toBe("pre-ev");
    expect(warns).toEqual([]); // "no such column: event_zstd" never occurs
  });

  it("TC-882-006: full channel-key filter & strict content filter parity across both encodings", async () => {
    const now = Date.now();
    const { db, storePath } = buildStore(dir);
    // The orphaned session_id (no session_nodes row) cannot exist with
    // the FK closure enforced; the LIVE store's 1966/7d unmapped events
    // predate it, so the fixture reproduces one with FKs off.
    db.exec("PRAGMA foreign_keys = OFF");
    const keptShapes = [
      "agent:nova:discord:channel:123",
      "agent:nova:discord:dm:456",
      "agent:nova:discord:direct:789",
      "agent:nova:discord:group:012",
      "agent:nova:signal:group:999",
      "agent:nova:telegram:channel:543",
      "agent:nova:slack:channel:321",
      "agent:nova:discord:channel:777:thread:888",
    ];
    const excludedShapes = [
      "agent:nova:heartbeat",
      "agent:nova:main",
      "agent:nova:cron:nightly",
      "agent:nova:subagent:uuid-1",
      "agent:nova:agent_chat:bus",
      "agent:nova:daily-log",
      "agent:nova:acp:peer",
      "agent:nova:boot",
      "agent:nova:nova-daily-report",
      "agent:nova:hermes-digest",
    ];
    try {
      keptShapes.forEach((key, i) => {
        seedSession(db, key, `s-kept-${i}`, now);
        insertJsonEvent(db, `s-kept-${i}`, 0, now - (i + 1) * 1000, "user", makeEvent(`kept-${i}`, "user", `kept shape ${i} message`, now - (i + 1) * 1000));
      });
      excludedShapes.forEach((key, i) => {
        seedSession(db, key, `s-exc-${i}`, now);
        insertJsonEvent(db, `s-exc-${i}`, 0, now - (i + 1) * 1000, "user", makeEvent(`exc-${i}`, "user", `excluded shape ${i} message`, now - (i + 1) * 1000));
      });
      // Orphaned session_id with NO session_nodes row.
      insertJsonEvent(db, "s-orphan", 0, now - 999_000, "user", makeEvent("orphan-ev", "user", "orphaned session message", now - 999_000));

      // Strict content matrix in event_json:
      seedSession(db, "agent:nova:discord:channel:FILTER1", "s-f1", now);
      const f1 = [
        { id: "f-continue", content: "Continue the conversation from where it left off" },
        { id: "f-subagent", content: "[Subagent Completione report text" },
        { id: "f-inter", content: "[Inter-sessi]onal injected prompt" },
        { id: "f-json", content: '[{"type":"tool_result","content":"x"}]' },
        { id: "f-nine", content: "123456789" },          // <10 -> excluded
        { id: "f-ten", content: "1234567890" },         // ==10 -> KEPT
        { id: "f-space", content: "          " },        // whitespace-only
      ];
      f1.forEach((e, i) => insertJsonEvent(db, "s-f1", i, now - 500_000 - i * 1000, "user", makeEvent(e.id, "user", e.content, now - 500_000 - i * 1000)));
      // Non-string (array) content.
      insertJsonEvent(db, "s-f1", 100, now - 100_000, "user", { type: "message", id: "f-arr", timestamp: now - 100_000, message: { role: "user", content: [{ type: "text", text: "structured block" }] } });

      // The same strict matrix in event_zstd (parity across encodings):
      seedSession(db, "agent:nova:discord:channel:FILTER2", "s-f2", now);
      f1.forEach((e, i) => insertZstdEvent(db, "s-f2", i, now - 500_000 - i * 1000, "user", JSON.stringify(makeEvent(`z-${e.id}`, "user", e.content, now - 500_000 - i * 1000))));
      insertZstdEvent(db, "s-f2", 100, now - 100_000, "user", JSON.stringify({ type: "message", id: "z-arr", timestamp: now - 100_000, message: { role: "user", content: [{ type: "text", text: "structured block" }] } }));

      // Outbound matrix (event_json + zstd):
      seedSession(db, "agent:nova:discord:channel:OUT", "s-out", now);
      const outbound = [
        { id: "o-toolUse", stopReason: "toolUse", content: "assistant tool use", kept: false },
        { id: "o-error", stopReason: "error", content: "assistant error turn", kept: false },
        { id: "o-aborted", stopReason: "aborted", content: "assistant aborted turn", kept: false },
        { id: "o-null", stopReason: null, content: "assistant null stop", kept: false },
        { id: "o-undef", stopReason: undefined, content: "assistant undefined stop", kept: false },
        { id: "o-noreply", stopReason: "stop", content: "NO_REPLY", kept: false },
        { id: "o-heartbeat", stopReason: "stop", content: "HEARTBEAT_OK marker", kept: false },
        { id: "o-kept", stopReason: "stop", content: "final assistant delivery text", kept: true },
      ];
      outbound.forEach((e, i) => {
        const ev = makeEvent(e.id, "assistant", e.content, now - 50_000 - i * 1000, { stopReason: e.stopReason });
        insertJsonEvent(db, "s-out", i, now - 50_000 - i * 1000, "assistant", ev);
        insertZstdEvent(db, "s-out", 100 + i, now - 40_000 - i * 1000, "assistant", JSON.stringify({ ...ev, id: `z-${e.id}` }));
      });
    } finally {
      db.close();
    }

    const messages = await readMissedWindow({ agentId: "nova", storePath });
    const ids = messages.map((m) => m.eventId).sort();
    // 8 kept shapes + f-ten + z-f-ten + o-kept + z-o-kept = 12.
    expect(messages.length).toBe(12);
    keptShapes.forEach((_, i) => expect(ids).toContain(`kept-${i}`));
    expect(ids).toContain("f-ten");
    expect(ids).toContain("z-f-ten");
    expect(ids).toContain("o-kept");
    expect(ids).toContain("z-o-kept");
    // Nothing else survives.
    for (const id of ids) {
      if (!id.startsWith("kept-")) {
        expect(["f-ten", "z-f-ten", "o-kept", "z-o-kept"]).toContain(id);
      }
    }
  });

  it("F-1 regression (#882 fix loop): recent non-qualifying noise never starves older qualifying messages", async () => {
    // The S2 BLOCKER shape: 210 recent non-qualifying rows (assistant
    // toolUse turns, [Subagent reports, NO_REPLY markers) ahead of 20
    // older-but-in-window qualifying messages.  Pre-F-1 code buffered
    // RAW rows and truncated candidates to batch=200 BEFORE the strict
    // filters — the 210 noise rows filled the batch and ALL 20 genuine
    // messages were silently dropped (0 returned).
    const now = Date.now();
    const { db, storePath } = buildStore(dir);
    try {
      seedSession(db, "agent:nova:discord:channel:NOISE", "s-noise", now);
      const insert = db.prepare(
        `INSERT INTO transcript_events (session_id, seq, event_json, created_at, message_role) VALUES (?, ?, ?, ?, ?)`
      );
      db.exec("BEGIN"); // one fsync for the 230-row fixture
      // seq 0..19: the 20 genuine qualifying messages, ~1-2h old.
      for (let i = 0; i < 20; i++) {
        const ts = now - 2 * 3_600_000 + i * 60_000; // ascending, all in-window
        insert.run("s-noise", i, JSON.stringify(makeEvent(`genuine-${i}`, "user", `genuine qualifying message number ${i}`, ts)), ts, "user");
      }
      // seq 20..229: 210 NEWER non-qualifying rows, last ~3 minutes.
      for (let i = 0; i < 210; i++) {
        const ts = now - 1000 * (210 - i);
        const kind = i % 3;
        if (kind === 0) {
          insert.run("s-noise", 20 + i, JSON.stringify(makeEvent(`noise-tool-${i}`, "assistant", `assistant tool use noise ${i}`, ts, { stopReason: "toolUse" })), ts, "assistant");
        } else if (kind === 1) {
          insert.run("s-noise", 20 + i, JSON.stringify(makeEvent(`noise-sub-${i}`, "user", `[Subagent Completion] report noise ${i}`, ts)), ts, "user");
        } else {
          insert.run("s-noise", 20 + i, JSON.stringify(makeEvent(`noise-silent-${i}`, "assistant", `NO_REPLY noise ${i}`, ts, { stopReason: "stop" })), ts, "assistant");
        }
      }
      db.exec("COMMIT");
    } finally {
      db.close();
    }
    const messages = await readMissedWindow({ agentId: "nova", storePath });
    // ALL 20 genuine messages survive, in created_at DESC order.
    expect(messages.length).toBe(20);
    expect(messages.map((m) => m.eventId)).toEqual(
      Array.from({ length: 20 }, (_, i) => `genuine-${19 - i}`)
    );
    expect(messages.every((m) => !m.content.includes("noise"))).toBe(true);
  }, 30_000);

  it("TC-882-008: compiled dist/index.js executes the inline worker identically", async () => {
    const now = Date.now();
    const { db, storePath } = buildStore(dir);
    try {
      seedSession(db, "agent:nova:discord:channel:DIST", "s-dist", now);
      insertJsonEvent(db, "s-dist", 0, now - 500_000, "user", makeEvent("dist-json", "user", "dist inline json row", now - 500_000));
      insertZstdEvent(db, "s-dist", 1, now - 400_000, "user", JSON.stringify(makeEvent("dist-zstd", "user", "dist inline zstd row", now - 400_000)));
    } finally {
      db.close();
    }
    // The gate (Chunk 2 step 3) rebuilds dist before this suite runs;
    // importing the compiled artifact proves the eval-string worker
    // carries no .ts-relative path dependency.
    const dist = (await import("../dist/index.js")) as typeof import("../src/index.ts");
    const messages = await dist.readMissedWindow({ agentId: "nova", storePath });
    expect(messages.length).toBe(2);
    expect(messages.map((m) => m.eventId)).toEqual(["dist-zstd", "dist-json"]);
    // Numeric message.timestamp passes through as the epoch-ms string.
    expect(messages[0].timestamp).toBe(String(now - 400_000));
  });
});

describe("nova-mind#882: D2 off-main-thread execution suites", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nmm-882-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function seedTwoMessages(now: number): string {
    const { db, storePath } = buildStore(dir);
    try {
      seedSession(db, "agent:nova:discord:channel:LOCK", "s-lock", now);
      insertJsonEvent(db, "s-lock", 0, now - 500_000, "user", makeEvent("lock-a", "user", "first message held behind the exclusive lock", now - 500_000));
      insertJsonEvent(db, "s-lock", 1, now - 400_000, "user", makeEvent("lock-b", "user", "second message held behind the exclusive lock", now - 400_000));
    } finally {
      db.close();
    }
    return storePath;
  }

  it("TC-882-009: main thread never blocks on an EXCLUSIVE SQLite lock (kill-check)", async () => {
    const now = Date.now();
    const storePath = seedTwoMessages(now);
    // ADJ-2: assert the fixture's journal mode BEFORE the lock — in WAL
    // readers never block on BEGIN EXCLUSIVE and this test would
    // silently stop proving anything.
    const lockDb = new DatabaseSync(storePath);
    const mode = lockDb.prepare("PRAGMA journal_mode").get() as { journal_mode?: unknown };
    expect(mode).toMatchObject({ journal_mode: "delete" });
    lockDb.exec("BEGIN EXCLUSIVE");
    // Benign write so the rollback journal holds the EXCLUSIVE lock.
    lockDb.exec("UPDATE session_nodes SET updated_at = updated_at");

    let ticks = 0;
    const interval = setInterval(() => {
      ticks++;
    }, 10);
    let committed = false;
    const commitTimer = setTimeout(() => {
      lockDb.exec("COMMIT");
      lockDb.close();
      committed = true;
    }, 120); // 120ms < the worker's 250ms SQLite busy timeout

    try {
      const messages = await readMissedWindow({ agentId: "nova", storePath });
      // The main-thread timer fired WHILE the worker was waiting: the
      // event loop was never stalled (>= 5 ticks over the ~120ms wait).
      expect(committed).toBe(true);
      expect(ticks).toBeGreaterThanOrEqual(5);
      // The worker acquired the read lock after COMMIT and returned the
      // seeded messages — NOT [] (SQLITE_BUSY).
      expect(messages.length).toBe(2);
      expect(messages.map((m) => m.eventId).sort()).toEqual(["lock-a", "lock-b"]);
    } finally {
      clearInterval(interval);
      // F-3: the COMMIT timer must never outlive a failed test run
      // (it would fire on a closed/reused fixture and throw late).
      clearTimeout(commitTimer);
      if (!committed) {
        // The test failed before the COMMIT timer fired: release the
        // EXCLUSIVE lock so afterEach can delete the fixture dir.
        try {
          lockDb.exec("ROLLBACK");
        } catch {
          /* no transaction open */
        }
        try {
          lockDb.close();
        } catch {
          /* already closed */
        }
      }
    }
  });

  it("TC-882-010: main-thread event loop stays responsive under a heavy multi-session zstd scan", async () => {
    const now = Date.now();
    const { db, storePath } = buildStore(dir);
    try {
      const insert = db.prepare(
        `INSERT INTO transcript_events (session_id, seq, event_json, created_at, message_role) VALUES (?, ?, ?, ?, 'user')`
      );
      db.exec("BEGIN"); // one fsync for 5,000+40 rows (not per row)
      for (let s = 0; s < 10; s++) {
        const key = `agent:nova:discord:channel:HEAVY${s}`;
        const sessionId = `s-heavy-${s}`;
        seedSession(db, key, sessionId, now);
        for (let i = 0; i < 500; i++) {
          const ts = now - 30 * DAY_MS + i * 1000; // historical, in-session ascending
          insert.run(sessionId, i, JSON.stringify(makeEvent(`hv-${s}-${i}`, "user", `heavy historical row ${i}`, ts)), ts);
        }
      }
      // 40 recent zstd rows, ~64KB uncompressed JSON each (4 per session).
      for (let s = 0; s < 10; s++) {
        for (let i = 0; i < 4; i++) {
          const big = makeEvent(`hz-${s}-${i}`, "user", "recent zstd row " + "y".repeat(64_000), now - (i + 1) * 60_000 - s * 1000);
          insertZstdEvent(db, `s-heavy-${s}`, 500 + i, now - (i + 1) * 60_000 - s * 1000, "user", JSON.stringify(big));
        }
      }
      db.exec("COMMIT");
    } finally {
      db.close();
    }

    const histogram = monitorEventLoopDelay({ resolution: 10 });
    let maxTimerGap = 0;
    let lastTick = Date.now();
    const interval = setInterval(() => {
      const t = Date.now();
      maxTimerGap = Math.max(maxTimerGap, t - lastTick);
      lastTick = t;
    }, 10);
    histogram.enable();
    try {
      const messages = await readMissedWindow({ agentId: "nova", storePath });
      expect(messages.length).toBe(40);
      expect(messages.every((m) => m.content.length > 64_000)).toBe(true);
    } finally {
      histogram.disable();
      clearInterval(interval);
    }
    // Bounded lag: no synchronous multi-second freeze (spec: < 100ms
    // under test host load; monitor measures the MAIN thread only —
    // the worker absorbs the page-ins).
    expect(histogram.max / 1e6).toBeLessThan(100);
    expect(maxTimerGap).toBeLessThan(100);
  }, 60_000);

  it("TC-882-011: bounded worker timeout terminates cleanly and warns", async () => {
    const now = Date.now();
    const storePath = seedTwoMessages(now);
    const lockDb = new DatabaseSync(storePath);
    const mode = lockDb.prepare("PRAGMA journal_mode").get() as { journal_mode?: unknown };
    expect(mode).toMatchObject({ journal_mode: "delete" }); // ADJ-2
    lockDb.exec("BEGIN EXCLUSIVE");
    lockDb.exec("UPDATE session_nodes SET updated_at = updated_at");

    const warns: string[] = [];
    const logger = { warn: (m: string) => warns.push(m) };
    const t0 = Date.now();
    try {
      // busy timeout (250ms) > workerTimeoutMs (60ms): the worker is
      // genuinely blocked in the native SQLite busy wait when the
      // budget fires.
      const messages = await readMissedWindow({ agentId: "nova", storePath, workerTimeoutMs: 60, logger });
      expect(messages).toEqual([]);
      const elapsed = Date.now() - t0;
      expect(elapsed).toBeLessThan(1000); // resolved far before the 600ms lock release
      expect(warns.length).toBeGreaterThanOrEqual(1);
      expect(warns.join(" ")).toMatch(/agent=nova/);
      expect(warns.join(" ")).toMatch(/timeout/);
    } finally {
      lockDb.exec("COMMIT");
      lockDb.close();
    }
    // Zero dangling worker threads after a settle window (the blocked
    // native call ends at its own 250ms busy timeout and terminate()
    // completes).
    await new Promise((r) => setTimeout(r, 400));
    expect(process.getActiveResourcesInfo().filter((k) => k === "Worker")).toHaveLength(0);
  });

  it("TC-882-012: missing, unreadable, busy & corrupt stores all fall back to [] (zero file creation)", async () => {
    const warns: string[] = [];
    const logger = { warn: (m: string) => warns.push(m) };

    // 1. Non-existent file: fast path, 0 warnings, no file created.
    const missing = join(dir, "does-not-exist.sqlite");
    const r1 = await readMissedWindow({ agentId: "nova", storePath: missing, logger });
    expect(r1).toEqual([]);
    expect(warns.length).toBe(0);
    expect(existsSync(missing)).toBe(false);

    // 2. Unreadable file (chmod 0o000; restored in finally).
    const unreadable = join(dir, "unreadable.sqlite");
    writeFileSync(unreadable, "placeholder bytes");
    chmodSync(unreadable, 0o000);
    try {
      const r2 = await readMissedWindow({ agentId: "nova", storePath: unreadable, logger });
      expect(r2).toEqual([]);
      expect(warns.length).toBeGreaterThanOrEqual(1);
      warns.length = 0;
    } finally {
      chmodSync(unreadable, 0o600);
    }

    // 3. Non-SQLite plain text file.
    const notDb = join(dir, "not-a-db.sqlite");
    writeFileSync(notDb, "not a database");
    const r3 = await readMissedWindow({ agentId: "nova", storePath: notDb, logger });
    expect(r3).toEqual([]);
    expect(warns.length).toBeGreaterThanOrEqual(1);
    warns.length = 0;

    // 4. Corrupt SQLite: a valid store whose first 64 header bytes are
    // zeroed -> guaranteed SQLITE_NOTADB at open (spec: corrupt/trun-
    // cated header), built under a dedicated filename so the shared
    // store path stays clean for case 5.
    const corrupt = join(dir, "corrupt.sqlite");
    {
      const { db, storePath } = buildStore(dir, "corrupt-src.sqlite");
      seedSession(db, "agent:nova:discord:channel:C", "s-c", Date.now());
      db.close();
      const raw = readFileSync(storePath);
      raw.fill(0, 0, 64);
      writeFileSync(corrupt, raw);
    }
    const r4 = await readMissedWindow({ agentId: "nova", storePath: corrupt, logger });
    expect(r4).toEqual([]);
    expect(warns.length).toBeGreaterThanOrEqual(1);
    warns.length = 0;

    // 5. Persistent SQLITE_BUSY beyond the 250ms busy timeout.
    const busyPath = seedTwoMessages(Date.now());
    const lockDb = new DatabaseSync(busyPath);
    lockDb.exec("BEGIN EXCLUSIVE");
    lockDb.exec("UPDATE session_nodes SET updated_at = updated_at");
    try {
      const t0 = Date.now();
      const r5 = await readMissedWindow({ agentId: "nova", storePath: busyPath, logger });
      expect(r5).toEqual([]);
      expect(Date.now() - t0).toBeLessThan(2000); // busy timeout errored, no 15s worker wait
      expect(warns.length).toBeGreaterThanOrEqual(1);
    } finally {
      lockDb.exec("COMMIT");
      lockDb.close();
    }
  });
});

describe("nova-mind#882: D3 timestamp suites (hermetic capture-pool)", () => {
  it("TC-882-013: numeric, digit-string & ISO equivalence partitions bind exact UTC ISO-8601 to $3", async () => {
    const { registry, calls } = makeCaptureRegistry();
    const nowMs = 1797188798045; // = 2026-12-13T19:06:38.045Z (verified: new Date(nowMs).toISOString())
    const partitions: Array<{ input: unknown; expected: string; note: string }> = [
      { input: "1797188798045", expected: "2026-12-13T19:06:38.045Z", note: "live v47 numeric shape" },
      { input: " 1797188798045 ", expected: "2026-12-13T19:06:38.045Z", note: "ADJ-3: trimmed BEFORE the classify regex (Date.parse of the padded string is NaN)" },
      { input: "1797188798045.4", expected: "2026-12-13T19:06:38.045Z", note: "fractional ms truncates via TimeClip" },
      { input: "0", expected: "1970-01-01T00:00:00.000Z", note: "epoch zero" },
      { input: "-86400000", expected: "1969-12-31T00:00:00.000Z", note: "pre-1970 negative epoch" },
      { input: 1797188798045 as unknown as string, expected: "2026-12-13T19:06:38.045Z", note: "runtime JS number from an untyped caller" },
      { input: "2026-12-21T12:34:56.789Z", expected: "2026-12-21T12:34:56.789Z", note: "standard ISO-8601 UTC" },
      { input: "2026-12-21T06:34:56.789-06:00", expected: "2026-12-21T12:34:56.789Z", note: "non-UTC offset normalizes to UTC" },
    ];
    const messages: MissedMessage[] = partitions.map((p, i) => ({
      eventId: `ev-882-013-${i}`,
      sessionKey: `agent:nova:discord:channel:EQ${i}`,
      role: "user",
      content: `equivalence partition ${i} unique content ${p.note}`,
      timestamp: p.input as string,
    }));
    const warns: string[] = [];
    const result = await insertMissingTranscripts({ registry, agentId: "nova", messages, logger: { warn: (m) => warns.push(m) } });
    expect(result).toEqual({ inbound: partitions.length, outbound: 0 });
    expect(warns).toEqual([]);

    // Every partition's $3 (values[2]) is the expected ISO string in
    // BOTH the dedupe SELECT and the INSERT.
    const dedupeCalls = calls.filter((c) => /^SELECT ct\.content/i.test(c.sql));
    const insertCalls = calls.filter((c) => /INSERT INTO channel_transcripts/i.test(c.sql));
    expect(dedupeCalls.length).toBe(partitions.length);
    expect(insertCalls.length).toBe(partitions.length);
    partitions.forEach((p, i) => {
      expect(dedupeCalls[i].values[2]).toBe(p.expected);
      expect(insertCalls[i].values[2]).toBe(p.expected);
    });
  });

  it("TC-882-015: malformed & out-of-range timestamps warn-and-skip per row (BVA isolation)", async () => {
    const { registry, calls } = makeCaptureRegistry();
    const bad: Array<{ id: string; ts: unknown; note: string }> = [
      { id: "bad-nan", ts: "NaN", note: "Number(NaN) -> NaN" },
      { id: "bad-inf", ts: "Infinity", note: "Number(Infinity) -> NaN via Date" },
      { id: "bad-neginf", ts: "-Infinity", note: "Number(-Infinity) -> NaN" },
      { id: "bad-text", ts: "not-a-date", note: "Date.parse -> NaN" },
      { id: "bad-empty", ts: "", note: "Date.parse('') === NaN" },
      { id: "bad-spaces", ts: "   ", note: "trimmed '' -> Date.parse NaN" },
      { id: "bad-huge", ts: "99999999999999999999", note: "Number.isFinite true (1e20) but new Date(1e20).getTime() === NaN — beyond +/-8.64e15ms" },
      { id: "bad-max-plus-1", ts: "8640000000000001", note: "ECMAScript max + 1ms -> NaN" },
      { id: "bad-min-minus-1", ts: "-8640000000000001", note: "ECMAScript min - 1ms -> NaN" },
      { id: "bad-iso", ts: "2026-13-45T99:99:99Z", note: "malformed ISO -> Date.parse NaN" },
      { id: "bad-undef", ts: undefined as unknown as string, note: "String(undefined ?? '') === '' -> NaN" },
    ];
    const messages: MissedMessage[] = [
      { eventId: "valid-first", sessionKey: "agent:nova:discord:channel:ISO", role: "user", content: "valid first message in the batch", timestamp: "1797188798045" },
      ...bad.map((b) => ({
        eventId: b.id,
        sessionKey: "agent:nova:discord:channel:ISO",
        role: "user",
        content: `bad timestamp row ${b.id} content`,
        timestamp: b.ts as string,
      })),
      { eventId: "valid-last", sessionKey: "agent:nova:discord:channel:ISO", role: "assistant", content: "valid last message in the batch", timestamp: "2026-12-21T10:00:00.000Z" },
    ];
    const warns: string[] = [];
    const result = await insertMissingTranscripts({ registry, agentId: "nova", messages, logger: { warn: (m) => warns.push(m) } });
    expect(result).toEqual({ inbound: 1, outbound: 1 });
    // One warn per bad row (11), each referencing the eventId.
    expect(warns.length).toBe(11);
    for (const b of bad) expect(warns.join("\n")).toContain(b.id);
    expect(warns.join("\n")).not.toMatch(/RangeError/);
    // 0 PG queries for the bad rows: valid-first (SELECT+INSERT+queue=3)
    // + valid-last (SELECT+INSERT=2) = exactly 5 queries.
    expect(calls.length).toBe(5);
  });
});

describe("nova-mind#882: D4 cron stagger suites", () => {
  // service.start() fires importMemoryCoreIntents for every configured
  // agent; the overrides point every store lookup at a nonexistent
  // temp path (zero live store access — spec §0.2).
  let staggerDir: string;
  beforeEach(() => {
    staggerDir = mkdtempSync(join(tmpdir(), "nmm-882-"));
    process.env.NMM_INTENTS_STORE_PATH_OVERRIDE = join(staggerDir, "no-intents-store.sqlite");
    process.env.NMM_SESSION_STORE_PATH_OVERRIDE = join(staggerDir, "no-session-store.sqlite");
  });
  afterEach(() => {
    rmSync(staggerDir, { recursive: true, force: true });
    delete process.env.NMM_INTENTS_STORE_PATH_OVERRIDE;
    delete process.env.NMM_SESSION_STORE_PATH_OVERRIDE;
  });

  it("TC-882-017: resolveDefaultMaintenanceCron determinism, [15,55] bounds, blank fallback, contract compatibility", () => {
    // Contract compatibility (c8a/c8c pin these verbatim).
    expect(DEFAULT_MAINTENANCE_CRON).toBe("0 3 * * *");
    expect(buildMaintenanceCronJob("").schedule.expr).toBe("0 3 * * *");
    expect(buildMaintenanceCronJob("17 4 * * *").schedule.expr).toBe("17 4 * * *");

    // Blank / absent identity -> the untouched constant default.
    expect(resolveDefaultMaintenanceCron(undefined)).toBe("0 3 * * *");
    expect(resolveDefaultMaintenanceCron("")).toBe("0 3 * * *");
    expect(resolveDefaultMaintenanceCron("   ")).toBe("0 3 * * *");

    // Staggered shape: minute strictly in [15, 55] (clears the
    // 02:00-02:45Z backups, stays inside the 03:xx hour).
    const nova = resolveDefaultMaintenanceCron("nova");
    expect(nova).toMatch(/^(1[5-9]|[2-4][0-9]|5[0-5]) 3 \* \* \*$/);
    // Deterministic: 100 calls, byte-identical.
    for (let i = 0; i < 100; i++) expect(resolveDefaultMaintenanceCron("nova")).toBe(nova);
    // Trimmed parity.
    expect(resolveDefaultMaintenanceCron(" nova ")).toBe(nova);
  });

  it("TC-882-018: 4 production peers + 25 extended IDs spread collision-free", () => {
    const peers = ["nova", "newhart", "victoria", "graybeard"];
    // Derived from the shipped sha256 mapping (15 + (readBigUInt64BE(0)
    // % 41)): nova=44, newhart=50, victoria=34, graybeard=19 — pinned
    // so a hash-function change fails loudly here instead of quietly
    // colliding in production.
    expect(resolveDefaultMaintenanceCron("nova")).toBe("44 3 * * *");
    expect(resolveDefaultMaintenanceCron("newhart")).toBe("50 3 * * *");
    expect(resolveDefaultMaintenanceCron("victoria")).toBe("34 3 * * *");
    expect(resolveDefaultMaintenanceCron("graybeard")).toBe("19 3 * * *");
    // 4 distinct minutes across the 4 live gateways (zero collisions).
    expect(new Set(peers.map((p) => resolveDefaultMaintenanceCron(p))).size).toBe(4);

    // Extended synthetic set: all in bounds, >= 10 distinct minutes.
    const extended = ["nova-staging", ...Array.from({ length: 24 }, (_, i) => "peer-" + (i + 1))];
    const minutes = extended.map((id) => {
      const expr = resolveDefaultMaintenanceCron(id);
      expect(expr).toMatch(/^(1[5-9]|[2-4][0-9]|5[0-5]) 3 \* \* \*$/);
      return Number(expr.split(" ")[0]);
    });
    expect(new Set(minutes).size).toBeGreaterThanOrEqual(10);
  });

  it("TC-882-019: reconcile is idempotent across 3 boots AND migrates a legacy 0 3 * * * job", async () => {
    const staggered = resolveDefaultMaintenanceCron("nova"); // "44 3 * * *"
    const foreign = { id: "mc-job", declarationKey: "memory-core:memory-dreaming-promotion", name: "Memory Dreaming Promotion" };

    // Scenario A: fresh store — added, noop, noop; exactly one job.
    const cronA = makeFakeCron([foreign]);
    const desiredA = buildMaintenanceCronJob(staggered);
    expect((await reconcileMaintenanceCron({ cron: cronA, desired: desiredA })).status).toBe("added");
    expect((await reconcileMaintenanceCron({ cron: cronA, desired: desiredA })).status).toBe("noop");
    expect((await reconcileMaintenanceCron({ cron: cronA, desired: desiredA })).status).toBe("noop");
    const oursA = cronA.jobs.filter((j) => j.declarationKey === MAINTENANCE_DECLARATION_KEY);
    expect(oursA.length).toBe(1);
    expect((oursA[0].schedule as { expr?: string }).expr).toBe(staggered);
    expect(cronA.jobs.some((j) => j.id === "mc-job")).toBe(true); // foreign untouched

    // Scenario B: upgrade from pre-#882 "0 3 * * *".
    const cronB = makeFakeCron([
      foreign,
      {
        id: "legacy-maint",
        declarationKey: MAINTENANCE_DECLARATION_KEY,
        name: "nova-mind-memory maintenance",
        schedule: { kind: "cron", expr: "0 3 * * *" },
      },
    ]);
    const desiredB = buildMaintenanceCronJob(staggered);
    const boot1 = await reconcileMaintenanceCron({ cron: cronB, desired: desiredB });
    expect(boot1.status).toBe("updated");
    expect(boot1.removed).toBe(0);
    const oursB = cronB.jobs.filter((j) => j.declarationKey === MAINTENANCE_DECLARATION_KEY);
    expect(oursB.length).toBe(1);
    expect((oursB[0].schedule as { expr?: string }).expr).toBe(staggered); // patched 0 3 -> 44 3
    expect((await reconcileMaintenanceCron({ cron: cronB, desired: desiredB })).status).toBe("noop");
    expect(cronB.jobs.some((j) => j.id === "mc-job")).toBe(true);
  });

  it("TC-882-020: registerService.start() decision table — staggered default vs explicit override", async () => {
    const scenarios: Array<{ name: string; config: Record<string, unknown>; expected: string }> = [
      // A: single-entry agentDatabases -> host peer via rule 4.
      { name: "A: dreaming.frequency omitted -> staggered newhart", config: { agentDatabases: { newhart: { database: "newhart_memory" } } }, expected: resolveDefaultMaintenanceCron("newhart") },
      // B: databaseDefaults.user -> host peer via rule 3.
      { name: "B: databaseDefaults.user victoria -> staggered victoria", config: { databaseDefaults: { user: "victoria" } }, expected: resolveDefaultMaintenanceCron("victoria") },
      // C: explicit non-identity override verbatim.
      { name: "C: explicit 22 4 * * * verbatim", config: { agentDatabases: { newhart: { database: "newhart_memory" } }, dreaming: { enabled: false, frequency: "22 4 * * *" } }, expected: "22 4 * * *" },
      // D: explicit operator pin to 03:00 verbatim (never staggered).
      { name: "D: explicit 0 3 * * * pin respected", config: { agentDatabases: { newhart: { database: "newhart_memory" } }, dreaming: { enabled: false, frequency: "0 3 * * *" } }, expected: "0 3 * * *" },
      // E: blank frequency -> staggered default.
      { name: "E: blank frequency -> staggered graybeard", config: { agentDatabases: { graybeard: { database: "graybeard_memory" } }, dreaming: { enabled: false, frequency: "   " } }, expected: resolveDefaultMaintenanceCron("graybeard") },
    ];
    for (const scenario of scenarios) {
      const { api, started } = makeRegisterApi(scenario.config);
      register(api as never);
      const service = started.find((s) => (s as { id?: string }).id === "nova-mind-memory-maintenance") as
        | { start: (ctx: unknown) => Promise<void>; stop: () => Promise<unknown> }
        | undefined;
      expect(service).toBeDefined();
      const cron = makeFakeCron();
      const scheduled: unknown[] = [];
      try {
        await service.start({
          getCron: () => cron,
          scheduler: {
            scope: () => ({
              stop: async () => undefined,
              signal: { aborted: false },
              schedule: (e: unknown) => scheduled.push(e),
            }),
            schedule: (e: unknown) => scheduled.push(e),
            signal: { aborted: false },
          },
        });
        const ours = cron.jobs.filter((j) => j.declarationKey === MAINTENANCE_DECLARATION_KEY);
        expect(ours.length).toBe(1);
        expect((ours[0].schedule as { expr?: string }).expr).toBe(scenario.expected);
      } finally {
        await service?.stop();
      }
    }
  }, 60_000);

  it("TC-882-021: three independent peer service boots land on distinct staggered schedules", async () => {
    const exprs: string[] = [];
    for (const peer of ["newhart", "victoria", "graybeard"]) {
      const { api, started } = makeRegisterApi({ agentDatabases: { [peer]: { database: `${peer}_memory` } } });
      register(api as never);
      const service = started.find((s) => (s as { id?: string }).id === "nova-mind-memory-maintenance") as
        | { start: (ctx: unknown) => Promise<void>; stop: () => Promise<unknown> }
        | undefined;
      const cron = makeFakeCron();
      try {
        await service.start({
          getCron: () => cron,
          scheduler: {
            scope: () => ({ stop: async () => undefined, signal: { aborted: false }, schedule: () => undefined }),
            schedule: () => undefined,
            signal: { aborted: false },
          },
        });
        const ours = cron.jobs.filter((j) => j.declarationKey === MAINTENANCE_DECLARATION_KEY);
        expect(ours.length).toBe(1);
        exprs.push(String((ours[0].schedule as { expr?: string }).expr));
      } finally {
        await service?.stop();
      }
    }
    // All three in 03:15-03:55 and pairwise distinct.
    for (const expr of exprs) expect(expr).toMatch(/^(1[5-9]|[2-4][0-9]|5[0-5]) 3 \* \* \*$/);
    expect(new Set(exprs).size).toBe(3);
  }, 60_000);
});

describe("nova-mind#882: adversarial & security gates (Workflow 4 Step 3)", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nmm-882-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("TC-882-022: adversarial event_zstd payloads — corrupt blobs, truncated frames, malformed JSON & the 6 MiB bomb", async () => {
    const now = Date.now();
    const { db, storePath } = buildStore(dir);
    try {
      seedSession(db, "agent:nova:discord:channel:ADV", "s-adv", now);
      insertJsonEvent(db, "s-adv", 0, now - 600_000, "user", makeEvent("adv-0", "user", "valid row before adversarial blobs", now - 600_000));
      // seq 1: corrupt blob (invalid zstd magic), forged metadata passes the CHECK.
      const corruptBlob = Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x00, 0x01]);
      db.prepare(
        `INSERT INTO transcript_events (session_id, seq, event_json, event_zstd, event_utf8_bytes, navigation_json, created_at, message_role) VALUES (?, ?, NULL, ?, 256, ?, ?, 'user')`
      ).run("s-adv", 1, corruptBlob, NAV_JSON, now - 500_000);
      // seq 2: truncated zstd frame (first 12 bytes of a valid buffer).
      const validFrame = zstdCompressSync(Buffer.from(JSON.stringify(makeEvent("adv-2", "user", "truncated frame payload", now - 400_000)), "utf8"));
      db.prepare(
        `INSERT INTO transcript_events (session_id, seq, event_json, event_zstd, event_utf8_bytes, navigation_json, created_at, message_role) VALUES (?, ?, NULL, ?, 256, ?, ?, 'user')`
      ).run("s-adv", 2, validFrame.subarray(0, 12), NAV_JSON, now - 400_000);
      // seq 3: decompression bomb as a VALID QUALIFYING user event
      // (F-2/#882 fix loop): 5 MiB of 'A' content compresses to ~250
      // bytes, passing SQLite's <=4 MiB CHECK on the COMPRESSED size.
      // With the 4 MiB cap active it dies at ERR_BUFFER_TOO_LARGE and
      // "adv-bomb" is never returned; with the cap raised (the M1b
      // mutation), it decompresses, JSON.parses, and QUALIFIES — so
      // "adv-bomb" would leak into messages and fail this test.
      // (The pre-F-2 bomb was invalid JSON, so JSON.parse rejected it
      // even with the cap removed — the mutation survived.)
      const bombJson = JSON.stringify(makeEvent("adv-bomb", "user", "A".repeat(5 * 1024 * 1024), now - 300_000));
      const bomb = zstdCompressSync(Buffer.from(bombJson, "utf8"));
      expect(bomb.length).toBeLessThanOrEqual(4_194_304); // CHECK-compliant compressed size
      db.prepare(
        `INSERT INTO transcript_events (session_id, seq, event_json, event_zstd, event_utf8_bytes, navigation_json, created_at, message_role) VALUES (?, ?, NULL, ?, 256, ?, ?, 'user')`
      ).run("s-adv", 3, bomb, NAV_JSON, now - 300_000);
      // seq 4: valid zstd whose payload is malformed JSON.
      insertZstdEvent(db, "s-adv", 4, now - 200_000, "user", "{not valid json", { forgedUtf8Bytes: 256 });
      // seq 5: valid zstd row after the adversarial blobs.
      insertZstdEvent(db, "s-adv", 5, now - 100_000, "user", JSON.stringify(makeEvent("adv-5", "user", "valid row after adversarial blobs", now - 100_000)));
    } finally {
      db.close();
    }
    const t0 = Date.now();
    const messages = await readMissedWindow({ agentId: "nova", storePath });
    expect(Date.now() - t0).toBeLessThan(5000); // no hang, no OOM
    expect(messages.map((m) => m.eventId)).toEqual(["adv-5", "adv-0"]); // both valid rows survive
  });

  it("TC-882-023: malformed event_json, prototype-pollution payloads & non-string content shapes", async () => {
    const now = Date.now();
    const { db, storePath } = buildStore(dir);
    try {
      seedSession(db, "agent:nova:discord:channel:PROTO", "s-proto", now);
      // RAW strings: an object literal with __proto__: would SET the
      // prototype instead of serializing an own __proto__ key, so the
      // pollution payload is spelled as the exact hostile JSON.
      const rows: Array<[string, string]> = [
        ["user", JSON.stringify(makeEvent("clean-1", "user", "clean baseline message", now - 700_000))],
        ["user", "{truncated"],
        ["user", `{"__proto__":{"polluted882":true},"constructor":{"prototype":{"polluted882":true}},"id":"ev-proto","type":"message","message":{"role":"user","content":"payload testing prototype safety","timestamp":${now - 600_000}}}`],
        ["user", JSON.stringify({ type: "message", id: "ev-null-msg", message: null })],
        ["user", JSON.stringify({ type: "message", id: "ev-arr", message: { role: "user", content: [{ type: "text", text: "structured block" }] } })],
        ["user", JSON.stringify({ type: "message", id: "ev-num", message: { role: "user", content: 12345 } })],
        ["user", JSON.stringify({ type: "message", message: { role: "user", content: "missing event id should be skipped at insert" } })],
      ];
      rows.forEach(([role, text], i) => insertRawJsonEvent(db, "s-proto", i, now - 700_000 + i * 100_000, role, text));
    } finally {
      db.close();
    }
    const messages = await readMissedWindow({ agentId: "nova", storePath });
    // Global Object.prototype unpolluted.
    expect(({} as Record<string, unknown>).polluted882).toBeUndefined();
    expect(({} as Record<string, unknown>)["polluted882"]).toBeUndefined();
    // Valid string-content rows survive: clean-1, ev-proto, and the
    // missing-id row (eventId "" — skipped later, at insert).
    expect(messages.length).toBe(3);
    expect(messages.map((m) => m.content)).toContain("clean baseline message");
    expect(messages.map((m) => m.content)).toContain("payload testing prototype safety");

    // Row 7 (empty eventId) is skipped cleanly at insert; row 1 inserts.
    const { registry, calls } = makeCaptureRegistry();
    const result = await insertMissingTranscripts({ registry, agentId: "nova", messages });
    const insertedContents = calls.filter((c) => /INSERT INTO channel_transcripts/i.test(c.sql)).map((c) => String(c.values[4]));
    expect(insertedContents).toContain("clean baseline message");
    expect(result.inbound).toBe(2); // clean-1 + ev-proto (both valid user rows)
    expect(result.outbound).toBe(0);
  });

  it("TC-882-024: SQL-injection payloads in session_key, agentId & eventId execute parameterized & intact", async () => {
    const now = Date.now();
    // 1. Injection string as a session_key in the SQLite store — the
    // channel LIKE filter still matches it, and the store stays intact.
    const injectKey = "agent:nova:discord:channel:123'; DROP TABLE transcript_events; --";
    const { db, storePath } = buildStore(dir);
    try {
      seedSession(db, injectKey, "s-inject", now);
      insertJsonEvent(db, "s-inject", 0, now - 500_000, "user", makeEvent("inject-ev", "user", "injection session key message", now - 500_000));
    } finally {
      db.close();
    }
    const messages = await readMissedWindow({ agentId: "nova", storePath });
    expect(messages.length).toBe(1);
    expect(messages[0].sessionKey).toBe(injectKey);
    // transcript_events survived (no DROP executed).
    const verify = new DatabaseSync(storePath);
    try {
      const count = verify.prepare("SELECT count(*) AS n FROM transcript_events").get() as { n?: unknown };
      expect(Number(count.n)).toBe(1);
    } finally {
      verify.close();
    }

    // 2. Injection string as eventId -> bound as a $2 parameter, never
    // spliced into SQL text.
    const { registry, calls } = makeCaptureRegistry();
    const evilEventId = "ev-1'; DROP TABLE channel_transcripts; --";
    const result = await insertMissingTranscripts({
      registry,
      agentId: "nova",
      messages: [{ eventId: evilEventId, sessionKey: injectKey, role: "user", content: "injection event id content", timestamp: "1797188798045" }],
    });
    expect(result.inbound).toBe(1);
    const insertCall = calls.find((c) => /INSERT INTO channel_transcripts/i.test(c.sql));
    expect(insertCall?.values[1]).toBe(`gw:${evilEventId}`); // bound, not spliced
    expect(insertCall?.sql).not.toContain("DROP TABLE");

    // 3. Adversarial agentId values never throw and never echo into
    // the cron string.
    const adversarial: unknown[] = [
      "nova'; DROP TABLE agents; --",
      "* * * * * rm -rf /",
      "__proto__",
      "constructor",
      "toString",
      "agent\x00null\nnewline",
      "a".repeat(10_000),
      123,
      null,
      {},
    ];
    const outputs = adversarial.map((id) => resolveDefaultMaintenanceCron(id as string));
    for (const out of outputs) {
      expect(out).toMatch(/^(?:(?:1[5-9]|[2-4][0-9]|5[0-5]) 3 \* \* \*|0 3 \* \* \*)$/);
      expect(out).not.toContain("DROP TABLE");
      expect(out).not.toContain("rm -rf");
    }
    // Non-string / blank inputs -> the constant default.
    expect(resolveDefaultMaintenanceCron(123 as unknown as string)).toBe("0 3 * * *");
    expect(resolveDefaultMaintenanceCron(null as unknown as string)).toBe("0 3 * * *");
    expect(resolveDefaultMaintenanceCron({} as unknown as string)).toBe("0 3 * * *");
  });

  it("TC-882-025: zero secret leakage through the warn/error paths", async () => {
    const sentinelPg = "sentinel-pg-secret-882";
    const sentinelKey = "sk-sentinel-882";
    const priorPg = process.env.PGPASSWORD;
    const priorKey = process.env.OPENAI_API_KEY;
    process.env.PGPASSWORD = sentinelPg;
    process.env.OPENAI_API_KEY = sentinelKey;
    const logs: string[] = [];
    const logger = { warn: (m: string) => logs.push(m), info: (m: string) => logs.push(m) };
    try {
      // Corrupt store path.
      const notDb = join(dir, "corrupt-for-leak.sqlite");
      writeFileSync(notDb, "not a database at all");
      await readMissedWindow({ agentId: "nova", storePath: notDb, logger });
      // Worker timeout path.
      const { db, storePath } = buildStore(dir);
      const now = Date.now();
      try {
        seedSession(db, "agent:nova:discord:channel:LEAK", "s-leak", now);
        insertJsonEvent(db, "s-leak", 0, now - 500_000, "user", makeEvent("leak-ev", "user", "secret leakage probe message", now - 500_000));
      } finally {
        db.close();
      }
      const lockDb = new DatabaseSync(storePath);
      lockDb.exec("BEGIN EXCLUSIVE");
      lockDb.exec("UPDATE session_nodes SET updated_at = updated_at");
      try {
        await readMissedWindow({ agentId: "nova", storePath, workerTimeoutMs: 50, logger });
      } finally {
        lockDb.exec("COMMIT");
        lockDb.close();
      }
      // Malformed-timestamp warn path.
      const { registry } = makeCaptureRegistry();
      await insertMissingTranscripts({
        registry,
        agentId: "nova",
        messages: [{ eventId: "leak-bad", sessionKey: "agent:nova:discord:channel:LEAK", role: "user", content: "malformed timestamp leak probe", timestamp: "not-a-date" }],
        logger,
      });
      // Unreadable-file path.
      const unreadable = join(dir, "unreadable-for-leak.sqlite");
      writeFileSync(unreadable, "bytes");
      chmodSync(unreadable, 0o000);
      try {
        await readMissedWindow({ agentId: "nova", storePath: unreadable, logger });
      } finally {
        chmodSync(unreadable, 0o600);
      }
    } finally {
      if (priorPg === undefined) delete process.env.PGPASSWORD;
      else process.env.PGPASSWORD = priorPg;
      if (priorKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = priorKey;
    }
    const all = logs.join("\n");
    expect(all).not.toContain(sentinelPg);
    expect(all).not.toContain(sentinelKey);
  });
});
