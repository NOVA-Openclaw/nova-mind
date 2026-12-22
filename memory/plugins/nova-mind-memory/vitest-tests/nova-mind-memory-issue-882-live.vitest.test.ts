/**
 * nova-mind#882 — live throwaway-PG + canonical real-DDL v47 SQLite
 * suites (SE #1677, C5): TC-882-007, TC-882-014, TC-882-016.
 *
 * Hermeticity (spec §0.2, MANDATORY):
 *   * ZERO production DB access: everything runs on ONE throwaway
 *     database named nova_mind_882_<pid><ts>_nova, created via the
 *     Unix socket, seeded with applyRealDdl (real schema.sql DDL +
 *     real migrations 091/092/094, applied through psql exactly like
 *     the installer), and dropped WITH (FORCE) in afterAll with a
 *     count=0 post-drop proof.  Only the nova_mind_882_% prefix is
 *     ever dropped — the pre-existing nova_mind#883 debris DBs are
 *     never touched.
 *   * ZERO live SQLite store access: fixtures live in per-test
 *     mkdtempSync(join(tmpdir(), "nmm-882-")) dirs, removed in
 *     afterEach.
 *   * ZERO real extractor spawns: runSweepPass always receives a stub
 *     runExtractor (async () => 0).
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { zstdCompressSync } from "node:zlib";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  runSweepPass,
  readMissedWindow,
  insertMissingTranscripts,
  runMaintenanceCycle,
  persistMaintenanceState,
  MAINTENANCE_LOCK_KEY,
  AgentDbRegistry,
  normalizePluginConfig,
  createPool,
  type AgentPoolLike,
  type PoolFactory,
} from "../src/index.ts";
import { extractSqliteDdl, applyRealDdl } from "./helpers/real-ddl.ts";

const SOCKET_HOST = "/var/run/postgresql";
// ONLY this prefix is created/dropped — never nova_memory, never the
// pre-existing #883 debris, never another suite's prefix.
const PREFIX = `nova_mind_882_${process.pid.toString(36)}${Date.now().toString(36).slice(-4)}`;
const DB_NAME = `${PREFIX}_nova`;

let adminPool: AgentPoolLike;
let seedPool: AgentPoolLike;
let registries: AgentDbRegistry[] = [];

async function adminQuery(sql: string): Promise<Record<string, unknown>[]> {
  const result = await adminPool.query(sql);
  return result.rows ?? [];
}

beforeAll(async () => {
  adminPool = (await createPool({
    database: "postgres",
    host: SOCKET_HOST,
    user: userInfo().username,
  })) as unknown as AgentPoolLike;
  // Drop ONLY this run's prefix (leftovers from an aborted run).
  const leftovers = await adminQuery(
    `SELECT datname FROM pg_database WHERE datname LIKE '${PREFIX}%'`
  );
  for (const row of leftovers) {
    await adminQuery(`DROP DATABASE IF EXISTS "${row.datname}" WITH (FORCE)`);
  }
  await adminQuery(`CREATE DATABASE "${DB_NAME}"`);
  seedPool = (await createPool({
    database: DB_NAME,
    host: SOCKET_HOST,
    user: userInfo().username,
  })) as unknown as AgentPoolLike;

  // REAL DDL + the real migrations the sweep touches (the c8c-live
  // object set: channel tables, entities, extraction_failures).
  await applyRealDdl({
    database: DB_NAME,
    host: SOCKET_HOST,
    objects: ["channel_sessions", "channel_transcripts", "entities", "extraction_failures"],
    migrations: [
      "091_nova_intents.sql",
      "092_maintenance_state.sql",
      "094_sweep_extraction_queue.sql",
    ],
  });
}, 180_000);

afterEach(async () => {
  for (const registry of registries) await registry.closeAll();
  registries = [];
  // Cross-test state on the SHARED scratch DB: drain the sweep
  // extraction queue (a prior TC's pending rows would inflate the
  // next TC's replayed count) and release any advisory lock a failed
  // cycle left held.
  try {
    await seedPool.query(`DELETE FROM nova_sweep_extraction_queue`);
  } catch {
    /* table absent: no-op */
  }
  try {
    await seedPool.query(`SELECT pg_advisory_unlock(${MAINTENANCE_LOCK_KEY}::bigint)`);
  } catch {
    /* not held: no-op */
  }
});

afterAll(async () => {
  await seedPool.end();
  await adminQuery(`DROP DATABASE IF EXISTS "${DB_NAME}" WITH (FORCE)`);
  const rows = await adminQuery(
    `SELECT count(*)::int AS n FROM pg_database WHERE datname LIKE 'nova_mind_882_%'`
  );
  await adminPool.end();
  expect(Number(rows[0]?.n ?? -1)).toBe(0);
}, 120_000);

function makeRegistry(): AgentDbRegistry {
  const factory: PoolFactory = async (overrides) =>
    (await createPool(overrides)) as unknown as AgentPoolLike;
  const registry = new AgentDbRegistry({
    config: normalizePluginConfig({
      databaseDefaults: { host: SOCKET_HOST },
      agentDatabases: { nova: { database: DB_NAME } },
    }),
    poolFactory: factory,
    logger: { warn: vi.fn(), debug: vi.fn() },
  });
  registries.push(registry);
  return registry;
}

/* ── SQLite real-DDL fixture helpers (same shapes as the hermetic file) ── */

const DAY_MS = 24 * 3600_000;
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

function makeEvent(
  id: string,
  role: "user" | "assistant",
  content: string,
  ts: number,
  extra: { stopReason?: unknown } = {}
): Record<string, unknown> {
  return { type: "message", id, timestamp: ts, message: { role, content, timestamp: ts, ...extra } };
}

function buildStore(dir: string): { db: DatabaseSync; storePath: string } {
  const storePath = join(dir, "openclaw-agent.sqlite");
  const db = new DatabaseSync(storePath);
  db.exec(
    extractSqliteDdl(["session_nodes", "session_windows", "conversations", "transcript_events"])
  );
  return { db, storePath };
}

function seedSession(db: DatabaseSync, sessionKey: string, sessionId: string, updatedAt: number): void {
  db.prepare(
    `INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at) VALUES (?, ?, '{}', ?)`
  ).run(sessionKey, sessionId, updatedAt);
  db.prepare(
    `INSERT INTO session_windows (session_id, session_key, created_at, updated_at) VALUES (?, ?, ?, ?)`
  ).run(sessionId, sessionKey, updatedAt, updatedAt);
}

function insertJsonEvent(db: DatabaseSync, sessionId: string, seq: number, createdAt: number, role: string, event: Record<string, unknown>): void {
  db.prepare(
    `INSERT INTO transcript_events (session_id, seq, event_json, created_at, message_role) VALUES (?, ?, ?, ?, ?)`
  ).run(sessionId, seq, JSON.stringify(event), createdAt, role);
}

function insertZstdEvent(db: DatabaseSync, sessionId: string, seq: number, createdAt: number, role: string, eventJsonText: string): void {
  const blob = zstdCompressSync(Buffer.from(eventJsonText, "utf8"));
  db.prepare(
    `INSERT INTO transcript_events (session_id, seq, event_json, event_zstd, event_utf8_bytes, navigation_json, created_at, message_role) ` +
      `VALUES (?, ?, NULL, ?, ?, ?, ?, ?)`
  ).run(sessionId, seq, blob, Buffer.byteLength(eventJsonText, "utf8"), NAV_JSON, createdAt, role);
}

async function seedChannelSession(sessionKey: string): Promise<unknown> {
  const inserted = await seedPool.query(
    `INSERT INTO channel_sessions (session_key, agent_id, provider, external_chat_id, chat_type, message_count)
     VALUES ($1, 'main', 'discord', $2, 'direct', 0) RETURNING id`,
    [sessionKey, sessionKey]
  );
  return inserted.rows?.[0]?.id;
}

/** Assert one channel_transcripts row's timestamp is the exact
 * millisecond (spec: ABS(EXTRACT(EPOCH...) * 1000 - expectedMs) < 1). */
function expectMsRow(row: Record<string, unknown>, expectedMs: number) {
  const delta = Math.abs(
    Number(row.epoch_ms ?? row.epochMs ?? 0) - expectedMs
  );
  expect(delta).toBeLessThan(1);
}

describe("nova-mind#882: live scratch-PG + real-DDL SQLite integration", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nmm-882-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it(
    "TC-882-007: end-to-end runSweepPass over real v47 SQLite + scratch PG (C1 dedupe, zstd decode, queue, re-sweep no-op)",
    async () => {
      const registry = makeRegistry();
      const now = Date.now();
      const sessionKey = "agent:nova:discord:channel:LIVE882A";
      const sessionId = "s-882a";
      const T0 = now - 3_600_000; // C1-captured event, one hour ago

      // PG: the channel session + the C1-captured row (platform id).
      const pgSessionId = await seedChannelSession(sessionKey);
      await seedPool.query(
        `INSERT INTO channel_transcripts (session_id, external_message_id, timestamp, role, content)
         VALUES ($1, '123456789', $2::timestamptz, 'user', 'live c1 already captured content')`,
        [pgSessionId, new Date(T0).toISOString()]
      );

      // SQLite: numeric message.timestamp everywhere (the live v47
      // shape), mixed encodings.
      const { db, storePath } = buildStore(dir);
      try {
        seedSession(db, sessionKey, sessionId, now);
        // C1-captured user event (inline JSON) — must dedupe, never insert.
        insertJsonEvent(db, sessionId, 0, T0, "user", makeEvent("ev-c1", "user", "live c1 already captured content", T0));
        // Missed user event (event_zstd) — must insert + enqueue.
        insertZstdEvent(db, sessionId, 1, now - 1_800_000, "user", JSON.stringify(makeEvent("ev-miss-u", "user", "live missed inbound message zstd", now - 1_800_000)));
        // Missed assistant event (event_zstd, stopReason=stop) — must insert, never enqueue.
        insertZstdEvent(db, sessionId, 2, now - 900_000, "assistant", JSON.stringify(makeEvent("ev-miss-a", "assistant", "live missed assistant reply zstd", now - 900_000, { stopReason: "stop" })));
      } finally {
        db.close();
      }

      const stubExtractor = vi.fn(async () => 0);
      const warns: string[] = [];
      const first = await runSweepPass({
        registry,
        agentId: "nova",
        storePath,
        runExtractor: stubExtractor,
        logger: { warn: (m) => warns.push(m) },
      });
      // in=1 (the missed user), out=1 (the missed assistant); the C1
      // row deduped; replayed ok=1 (the enqueued miss resolved by the
      // stub extractor).
      expect(first).toBe("swept in=1 out=1 replayed ok=1 fail=0 unrep=0");
      expect(warns).toEqual([]); // 0 RangeError, 0 warnings
      expect(stubExtractor).toHaveBeenCalledTimes(1);

      // Direct SQL: C1 row + exactly 2 new gw: rows, ms-accurate.
      const rows = await seedPool.query(
        `SELECT ct.external_message_id AS id, ct.role AS role, ct.content AS content,
                EXTRACT(EPOCH FROM ct.timestamp) * 1000 AS epoch_ms
         FROM channel_transcripts ct ORDER BY ct.timestamp DESC`
      );
      expect(rows.rows?.length).toBe(3);
      expect(rows.rows?.map((r) => String(r.id))).toEqual(
        expect.arrayContaining(["123456789", "gw:ev-miss-u", "gw:ev-miss-a"])
      );
      const byId = new Map(rows.rows?.map((r) => [String(r.id), r]));
      expectMsRow(byId.get("gw:ev-miss-u") ?? {}, now - 1_800_000);
      expectMsRow(byId.get("gw:ev-miss-a") ?? {}, now - 900_000);
      expectMsRow(byId.get("123456789") ?? {}, T0);

      // The queue holds exactly the 1 resolved miss — never the C1
      // duplicate, never the assistant row.
      const queue = await seedPool.query(
        `SELECT q.channel_transcript_id, q.status FROM nova_sweep_extraction_queue q`
      );
      expect(queue.rows?.length).toBe(1);
      expect(String(queue.rows?.[0]?.status)).toBe("resolved");

      // Second sweep: pure dedupe, zero new work.
      const second = await runSweepPass({
        registry,
        agentId: "nova",
        storePath,
        runExtractor: stubExtractor,
        logger: { warn: (m) => warns.push(m) },
      });
      expect(second).toBe("swept in=0 out=0 replayed ok=0 fail=0 unrep=0");
    },
    60_000
  );

  it(
    "TC-882-014: numeric message.timestamp end-to-end seam & DEDUPE_TIMESTAMP_WINDOW_MS boundary (24_820 vs 24_821)",
    async () => {
      const registry = makeRegistry();
      const now = Date.now();
      const sessionKey = "agent:nova:discord:channel:LIVE882B";
      const sessionId = "s-882b";
      const T0 = now - 3_600_000; // C1 row's exact timestamp
      const content = "dedupe boundary canary message";

      const pgSessionId = await seedChannelSession(sessionKey);
      await seedPool.query(
        `INSERT INTO channel_transcripts (session_id, external_message_id, timestamp, role, content)
         VALUES ($1, '123456790', $2::timestamptz, 'user', $3)`,
        [pgSessionId, new Date(T0).toISOString(), content]
      );

      // SQLite: raw JSON numbers — the live production shape.
      const { db, storePath } = buildStore(dir);
      try {
        seedSession(db, sessionKey, sessionId, now);
        // A: T0 + 24_820 (== DEDUPE_TIMESTAMP_WINDOW_MS) -> MUST dedupe.
        insertJsonEvent(db, sessionId, 0, T0 + 24_820, "user", makeEvent("ev-a-boundary", "user", content, T0 + 24_820));
        // B: T0 + 24_821 (boundary + 1ms) -> MUST NOT dedupe (inserted).
        insertJsonEvent(db, sessionId, 1, T0 + 24_821, "user", makeEvent("ev-b-boundary", "user", content, T0 + 24_821));
        // C: message.timestamp OMITTED -> falls back to the numeric
        // event.timestamp (raw JSON number) and inserts.
        const evC = { type: "message", id: "ev-c-fallback" }; // message built below
        insertJsonEvent(db, sessionId, 2, now - 100_000, "user", {
          type: "message",
          id: "ev-c-fallback",
          timestamp: now - 100_000, // raw JSON number — the fallback source
          message: { role: "user", content: "fallback to event timestamp content" },
        });
        void evC;
      } finally {
        db.close();
      }

      // The seam: store -> readMissedWindow -> insertMissingTranscripts,
      // with ZERO RangeError across the numeric timestamps.
      const messages = await readMissedWindow({ agentId: "nova", storePath });
      expect(messages.length).toBe(3); // A, B, C all qualify at the scan
      const warns: string[] = [];
      const inserted = await insertMissingTranscripts({
        registry,
        agentId: "nova",
        messages,
        logger: { warn: (m) => warns.push(m) },
      });
      expect(inserted).toEqual({ inbound: 2, outbound: 0 }); // B + C; A deduped
      expect(warns).toEqual([]);

      // Millisecond-accurate timestamptz rows for B and C.
      const rows = await seedPool.query(
        `SELECT ct.external_message_id AS id, EXTRACT(EPOCH FROM ct.timestamp) * 1000 AS epoch_ms
         FROM channel_transcripts ct
         JOIN channel_sessions cs ON cs.id = ct.session_id
         WHERE cs.session_key = $1 AND ct.external_message_id LIKE 'gw:%'`,
        [sessionKey]
      );
      expect(rows.rows?.length).toBe(2);
      const byId = new Map(rows.rows?.map((r) => [String(r.id), Number(r.epoch_ms)]));
      expect(Math.abs((byId.get("gw:ev-b-boundary") ?? 0) - (T0 + 24_821))).toBeLessThan(1);
      expect(Math.abs((byId.get("gw:ev-c-fallback") ?? 0) - (now - 100_000))).toBeLessThan(1);
    },
    60_000
  );

  it(
    "TC-882-016: kill-check — full 5-pass maintenance cycle survives numeric + malformed timestamps",
    async () => {
      const registry = makeRegistry();
      const now = Date.now();
      const sessionKey = "agent:nova:discord:channel:LIVE882C";
      const sessionId = "s-882c";

      await seedChannelSession(sessionKey);
      const { db, storePath } = buildStore(dir);
      try {
        seedSession(db, sessionKey, sessionId, now);
        // 1 valid numeric-timestamp user, 1 malformed-timestamp user
        // ("not-a-date"), 1 valid numeric-timestamp assistant.
        insertJsonEvent(db, sessionId, 0, now - 2_500_000, "user", makeEvent("kc-valid", "user", "kill check valid numeric user message", now - 2_500_000));
        insertJsonEvent(db, sessionId, 1, now - 2_000_000, "user", makeEvent("kc-bad", "user", "kill check malformed timestamp message", "not-a-date"));
        insertJsonEvent(db, sessionId, 2, now - 1_500_000, "assistant", makeEvent("kc-assist", "assistant", "kill check valid numeric assistant reply", now - 1_500_000, { stopReason: "stop" }));
      } finally {
        db.close();
      }

      // Wire Pass 1 to the REAL sweep body (stub extractor) and record
      // execution across Passes 2-5.
      const executed: string[] = [];
      const result = await runMaintenanceCycle({
        registry,
        agentId: "nova",
        deps: {
          passes: {
            sweep: () =>
              runSweepPass({
                registry,
                agentId: "nova",
                storePath,
                runExtractor: async () => 0,
                logger: { warn: () => undefined },
              }),
            dedupe: async () => {
              executed.push("dedupe");
              return "dedupe marker";
            },
            reflect: async () => {
              executed.push("reflect");
              return "reflect marker";
            },
            promote: async () => {
              executed.push("promote");
              return "promote marker";
            },
            intents: async () => {
              executed.push("intents");
              return "intents marker";
            },
          },
        },
      });

      // The kill-check: pre-#882 code threw RangeError in Pass 1 and
      // aborted Passes 2-5 entirely; the guarded code survives.
      expect(result.ran).toBe(true);
      expect(result.passes.map((p) => p.pass)).toEqual([
        "sweep",
        "dedupe",
        "reflect",
        "promote",
        "intents",
      ]);
      expect(result.passes[0].detail).toMatch(/swept in=1 out=1.*replayed ok=1/);
      expect(executed).toEqual(["dedupe", "reflect", "promote", "intents"]);

      // Durable state: persist + verify the 5-pass row survives.
      await persistMaintenanceState({ registry, agentId: "nova" });
      const state = await seedPool.query(
        `SELECT last_cycle_result FROM nova_maintenance_state WHERE agent_id = 'nova'`
      );
      const persisted = state.rows?.[0]?.last_cycle_result as
        | { passes?: Array<{ pass?: string }> }
        | string
        | undefined;
      const parsed =
        typeof persisted === "string" ? JSON.parse(persisted) : persisted;
      expect(parsed?.passes?.map((p) => p.pass)).toEqual([
        "sweep",
        "dedupe",
        "reflect",
        "promote",
        "intents",
      ]);
    },
    60_000
  );
});
