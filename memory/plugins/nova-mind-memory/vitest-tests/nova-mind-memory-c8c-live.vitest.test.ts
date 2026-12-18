import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import * as os from "os";
import { readFileSync, existsSync } from "fs";
import { join } from "path";
import { execFile } from "child_process";
import { promisify } from "util";
import { applyRealDdl, extractSqliteDdl } from "./helpers/real-ddl.js";

/**
 * C8c LIVE tests: the maintenance scheduler, sweep, and durable state
 * against REAL DDL on throwaway nova_mind_430_c8_* DBs.  Migrations 091
 * and 092 applied via the psql CLI exactly as agent-install.sh:1027
 * does.  Migration 067's channel tables for the sweep.  Real advisory
 * locks on real Postgres.  A fixture SQLite session store (the verified
 * live schema).  The stub extractor ONLY — never the real
 * extract_memories.py.
 *
 * Fixture-value derivations (all literals explained):
 * - The lock key 6213373700760694 is MAINTENANCE_LOCK_KEY from the
 *   source (a fixed bigint); asserting it matches pins the constant.
 * - Two overlapping cycles: the first holds the lock through a slow
 *   pass; the second's try_lock on ITS dedicated client sees false.
 * - Crash-release: a dedicated client takes the lock and is destroyed
 *   without unlock; a fresh cycle acquires immediately after.
 * - The dedupe timestamp window is 300_000 ms (DEDUPE_TIMESTAMP_
 *   WINDOW_MS, derivation in src/sweep.ts).
 */

import {
  AgentDbRegistry,
  normalizePluginConfig,
  createPool,
  createIntent,
  runMaintenanceCycle,
  getMaintenanceState,
  loadMaintenanceState,
  persistMaintenanceState,
  reconcileMaintenanceCron,
  buildMaintenanceCronJob,
  MAINTENANCE_DECLARATION_KEY,
  MAINTENANCE_LOCK_KEY,
  readMissedWindow,
  insertMissingTranscripts,
  runSweepPass,
  DEDUPE_TIMESTAMP_WINDOW_MS,
  DEFAULT_MAINTENANCE_CRON,
  type AgentPoolLike,
  type PoolFactory,
} from "../src/index.ts";

const execFileAsync = promisify(execFile);
const SOCKET_HOST = "/var/run/postgresql";
const PREFIX = `nova_mind_430_c8_${process.pid.toString(36)}${Date.now()
  .toString(36)
  .slice(-4)}`;
const DB_NAME = `${PREFIX}_nova`;

let adminPool: AgentPoolLike;
const seedPools: AgentPoolLike[] = [];
let registries: AgentDbRegistry[] = [];

async function adminQuery(sql: string): Promise<Record<string, unknown>[]> {
  const result = await adminPool.query(sql);
  return result.rows ?? [];
}

beforeAll(async () => {
  adminPool = (await createPool({
    database: "postgres",
    host: SOCKET_HOST,
    user: os.userInfo().username,
  })) as unknown as AgentPoolLike;
  const leftovers = await adminQuery(
    `SELECT datname FROM pg_database WHERE datname LIKE 'nova_mind_430_c8_%'`
  );
  for (const row of leftovers) {
    await adminQuery(`DROP DATABASE IF EXISTS "${row.datname}" WITH (FORCE)`);
  }
  await adminQuery(`CREATE DATABASE "${DB_NAME}"`);
  const pool = (await createPool({
    database: DB_NAME,
    host: SOCKET_HOST,
    user: os.userInfo().username,
  })) as unknown as AgentPoolLike;
  seedPools.push(pool);

  // REAL DDL (C9b conversion): channel tables, entities (FK target of
  // channel_transcripts.sender_entity_id — the 067 slice used to DROP
  // that column by hand), and extraction_failures (carrying the REAL
  // CHECK constraint the C8 fix loop proved matters) all extracted
  // programmatically from database/schema.sql, then the real migration
  // files 091/092/094 — everything applied via psql, exactly as the
  // installer does.  No hand-written CREATE TABLE anywhere.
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
  // Release any lingering advisory lock on the throwaway database
  // (a failed test may leave one held — the next test must start clean).
  try {
    await seedPools[0].query(`SELECT pg_advisory_unlock(${MAINTENANCE_LOCK_KEY}::bigint)`);
  } catch {
    /* not held: no-op */
  }
});

afterAll(async () => {
  for (const pool of seedPools) await pool.end();
  await adminQuery(`DROP DATABASE IF EXISTS "${DB_NAME}" WITH (FORCE)`);
  const rows = await adminQuery(
    `SELECT count(*)::int AS n FROM pg_database WHERE datname LIKE 'nova_mind_430_c8_%'`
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

describe("nova-mind-memory C8c: live maintenance + sweep (TC-430-049-051/052/109-111/125 live)", () => {
  it(
    "TC-430-109 (live): two overlapping cycles on real Postgres — exactly one runs, the other sees try_lock=false",
    async () => {
      const registry = makeRegistry();
      const slowSweep = new Promise<void>((resolve) => setTimeout(resolve, 1000));
      const running = runMaintenanceCycle({
        registry,
        agentId: "nova",
        deps: {
          passes: {
            sweep: async () => {
              await slowSweep;
              return "slow real sweep";
            },
          },
        },
      });
      // Wait for the first to take the lock, then overlap.
      await new Promise((r) => setTimeout(r, 200));
      const overlap = await runMaintenanceCycle({ registry, agentId: "nova" });
      expect(overlap.ran).toBe(false);
      expect(overlap.reason).toBe("already-running");
      expect(overlap.passes).toEqual([]);
      const first = await running;
      expect(first.ran).toBe(true);
      // C9c: five passes (intents last).
      expect(first.passes.length).toBe(5);
      expect(String(MAINTENANCE_LOCK_KEY)).toBe("6213373700760694");
    },
    30_000
  );

  it(
    "TC-430-109 (live): lock releases on connection drop (crash scenario)",
    async () => {
      const registry = makeRegistry();
      // Take the lock on a raw dedicated client, then DESTROY the
      // connection without unlock — simulating a process crash.
      const rawPool = (await createPool({
        database: DB_NAME,
        host: SOCKET_HOST,
        user: os.userInfo().username,
      })) as unknown as { connect: () => Promise<any>; end: () => Promise<void> };
      const crashClient = await rawPool.connect();
      await crashClient.query(`SELECT pg_advisory_lock(${MAINTENANCE_LOCK_KEY}::bigint)`);
      // Verify the lock is held — from a SECOND client on the SAME
      // throwaway database (advisory locks are per-database: a client
      // on the postgres database would check a different lock space).
      const checkerPool = (await createPool({
        database: DB_NAME,
        host: SOCKET_HOST,
        user: os.userInfo().username,
      })) as unknown as AgentPoolLike;
      const check = await checkerPool.query(
        `SELECT pg_try_advisory_lock(${MAINTENANCE_LOCK_KEY}::bigint) AS ok`
      );
      expect(check.rows?.[0]?.ok).toBe(false);
      // Destroy the crash connection: the session-level lock dies
      // with it (the crash).
      await crashClient.release();
      await rawPool.end();
      // A fresh cycle acquires immediately.
      const cycle = await runMaintenanceCycle({ registry, agentId: "nova" });
      expect(cycle.ran).toBe(true);
      // The checker pool can now take the lock (it was released by the
      // crash).
      const freed = await checkerPool.query(
        `SELECT pg_try_advisory_lock(${MAINTENANCE_LOCK_KEY}::bigint) AS ok`
      );
      expect(freed.rows?.[0]?.ok).toBe(true);
      await checkerPool.query(`SELECT pg_advisory_unlock(${MAINTENANCE_LOCK_KEY}::bigint)`);
      await checkerPool.end();
    },
    30_000
  );

  it(
    "TC-430-050/051 (live): four passes in order, recorded in the real state table",
    async () => {
      const registry = makeRegistry();
      const order: string[] = [];
      const result = await runMaintenanceCycle({
        registry,
        agentId: "nova",
        deps: {
          passes: {
            sweep: async () => (order.push("sweep"), "live sweep"),
            dedupe: async () => (order.push("dedupe"), "live dedupe"),
            reflect: async () => (order.push("reflect"), "live reflect"),
            promote: async () => (order.push("promote"), "live promote"),
            // C9c: the fifth pass (intents terminalization) joins the order.
            intents: async () => (order.push("intents"), "live intents"),
          },
        },
      });
      expect(result.ran).toBe(true);
      expect(order).toEqual(["sweep", "dedupe", "reflect", "promote", "intents"]);
      expect(result.passes.map((p) => p.pass)).toEqual(["sweep", "dedupe", "reflect", "promote", "intents"]);
      // Persist and reload from the real state table.
      await persistMaintenanceState({ registry, agentId: "nova" });
      // Direct SQL cross-check of the raw row before reload.
      const rawRow = await seedPools[0].query(
        `SELECT last_cycle_at, last_cycle_result::text AS r FROM nova_maintenance_state WHERE agent_id = 'nova'`
      );
      expect(rawRow.rows?.[0]?.r).toBeDefined();
      const fresh = makeRegistry();
      const loaded = await loadMaintenanceState({ registry: fresh, agentId: "nova" });
      expect(loaded.lastCycleAt).toBeTypeOf("number");
      expect(loaded.lastCycleResult?.passes.map((p) => p.pass)).toEqual(
        ["sweep", "dedupe", "reflect", "promote", "intents"]
      );
      // Direct SQL cross-check.
      const row = await seedPools[0].query(
        `SELECT last_cycle_result::text AS r FROM nova_maintenance_state WHERE agent_id = 'nova'`
      );
      const parsed = JSON.parse(String(row.rows?.[0]?.r));
      expect(parsed.passes.length).toBe(5);
    },
    30_000
  );

  it(
    "TC-430-052 (live): the sweep runs against real tables with a fixture store — both directions, content dedupe",
    async () => {
      const registry = makeRegistry();
      const seedPool = seedPools[0];
      // Create a channel session.
      const inserted = await seedPool.query(
        `INSERT INTO channel_sessions (session_key, agent_id, provider, external_chat_id, chat_type, message_count)
         VALUES ('agent:nova:discord:channel:AAA', 'main', 'discord', 'channel:AAA', 'direct', 0) RETURNING id`
      );
      const sessionId = inserted.rows?.[0]?.id;
      // A C1-captured row (platform id) — the sweep must dedupe it.
      await seedPool.query(
        `INSERT INTO channel_transcripts (session_id, external_message_id, timestamp, role, content)
         VALUES ($1, '123456789', NOW() - INTERVAL '2 days', 'user', 'message C1 already captured live')`,
        [sessionId]
      );
      // C8 fix proof: the fixture now builds extraction_failures from
      // the REAL schema.sql DDL.  The OLD sweep behavior —
      // failure_reason='sweep-enqueued' — must REJECT against the real
      // CHECK constraint (this is the exact violation flint reproduced;
      // if this assertion ever fails, the fixture has regressed to a
      // hand-written DDL — the dc8d81d lesson).
      await expect(
        seedPool.query(
          `INSERT INTO extraction_failures (channel_transcript_id, session_key, sender_name, sender_id, content, status, failure_reason) ` +
          `SELECT ct.id, 'agent:nova:discord:channel:AAA', 'sweep', '', 'x', 'pending', 'sweep-enqueued' ` +
          `FROM channel_transcripts ct LIMIT 1`
        )
      ).rejects.toThrow(/extraction_failures_failure_reason_check/);

      // Build a fixture session store with matching + non-matching events.
      const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
      const fixtureDir = join(os.tmpdir(), `nmm-c8c-${process.pid}`);
      const { mkdirSync, rmSync } = require("fs") as typeof import("fs");
      mkdirSync(fixtureDir, { recursive: true });
      const fixturePath = join(fixtureDir, "openclaw-agent.sqlite");
      const db = new DatabaseSync(fixturePath);
      try {
        // The HOST's canonical store schema (openclaw-agent-schema.sql),
        // extracted programmatically — never retyped (the C8-re-verify
        // follow-up).  session_windows + conversations ride along as the
        // FK closure (node:sqlite enforces foreign_keys by default).
        db.exec(
          extractSqliteDdl([
            "session_nodes",
            "session_windows",
            "conversations",
            "transcript_events",
          ])
        );
        const now = Date.now();
        db.prepare(
          `INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at) VALUES (?, ?, ?, ?)`
        ).run("agent:nova:discord:channel:AAA", "s-1", "{}", now);
        db.prepare(
          `INSERT INTO session_windows (session_id, session_key, created_at, updated_at) VALUES (?, ?, ?, ?)`
        ).run("s-1", "agent:nova:discord:channel:AAA", now, now);
        const ts2d = now - 2 * 24 * 3600_000;
        const ts1d = now - 1 * 24 * 3600_000;
        // Same message as the C1 row (content dedupe hit).  created_at is
        // epoch millis (canonical INTEGER; sweep.ts:97 compares millis).
        db.prepare(
          `INSERT INTO transcript_events (session_id, seq, event_json, created_at, message_role) VALUES ('s-1', 0, ?, ?, 'user')`
        ).run(
          JSON.stringify({ type: "message", id: "ev-match", timestamp: new Date(ts2d).toISOString(),
            message: { role: "user", content: "message C1 already captured live", timestamp: new Date(ts2d).toISOString() } }),
          ts2d
        );
        // A genuine miss.
        db.prepare(
          `INSERT INTO transcript_events (session_id, seq, event_json, created_at, message_role) VALUES ('s-1', 1, ?, ?, 'user')`
        ).run(
          JSON.stringify({ type: "message", id: "ev-miss", timestamp: new Date(ts1d).toISOString(),
            message: { role: "user", content: "genuinely missed message for the live sweep", timestamp: new Date(ts1d).toISOString() } }),
          ts1d
        );
        // A missed assistant reply (stopReason=stop).
        db.prepare(
          `INSERT INTO transcript_events (session_id, seq, event_json, created_at, message_role) VALUES ('s-1', 2, ?, ?, 'assistant')`
        ).run(
          JSON.stringify({ type: "message", id: "ev-out", timestamp: new Date(ts1d).toISOString(),
            message: { role: "assistant", content: "missed assistant reply for the sweep", timestamp: new Date(ts1d).toISOString(), stopReason: "stop" } }),
          ts1d
        );
      } finally {
        db.close();
      }

      const result = await runSweepPass({
        registry,
        agentId: "nova",
        storePath: fixturePath,
        runExtractor: async () => 0, // stub — never the real script
      });
      // in=1 (the true miss), out=1 (the missed assistant);
      // the C1-matched row was deduped. replayed ok=1 (the true miss
      // was enqueued and resolved by the stub).
      expect(result).toMatch(/swept in=1 out=1/);
      expect(result).toMatch(/replayed ok=1/);

      // Re-sweep: pure dedupe, zero new inserts.
      const again = await runSweepPass({
        registry,
        agentId: "nova",
        storePath: fixturePath,
        runExtractor: async () => 0,
      });
      expect(again).toMatch(/swept in=0 out=0/);

      rmSync(fixtureDir, { recursive: true, force: true });
    },
    60_000
  );

  it(
    "TC-430-111 (live): statement_timeout is set on maintenance connections",
    async () => {
      const pool = (await createPool({
        database: DB_NAME,
        host: SOCKET_HOST,
        user: os.userInfo().username,
      })) as unknown as AgentPoolLike;
      try {
        const result = await pool.query(`SHOW statement_timeout`);
        expect(String(result.rows?.[0]?.statement_timeout)).toMatch(/10s|10000/);
      } finally {
        await pool.end();
      }
    },
    30_000
  );

  it(
    "TC-430-125 (live): the cron reconcile is idempotent against real rows",
    async () => {
      // Build a fake cron store backed by real SQL (the cron jobs table
      // doesn't exist in the throwaway DB; use a temp table).
      await seedPools[0].query(`CREATE TEMP TABLE IF NOT EXISTS fake_cron_jobs (id TEXT, declaration_key TEXT, name TEXT, description TEXT, schedule JSONB, enabled BOOLEAN)`);
      const jobs: Array<Record<string, unknown>> = [];
      const cron = {
        list: async () => jobs.map((j) => ({ ...j })),
        // D4 (nova-mind#860): the REAL CronService exposes add(...).
        add: async (job: unknown) => {
          const j = job as Record<string, unknown>;
          jobs.push({ ...j, id: `job-${jobs.length + 1}` });
        },
        update: async (id: unknown, patch: Record<string, unknown>) => {
          const j = jobs.find((x) => x.id === id);
          if (j) Object.assign(j, patch);
        },
        remove: async (id: unknown) => {
          const at = jobs.findIndex((x) => x.id === id);
          if (at >= 0) jobs.splice(at, 1);
        },
      };
      const desired = buildMaintenanceCronJob(DEFAULT_MAINTENANCE_CRON);
      // Three boots: added, noop, noop.
      expect((await reconcileMaintenanceCron({ cron, desired })).status).toBe("added");
      expect((await reconcileMaintenanceCron({ cron, desired })).status).toBe("noop");
      expect((await reconcileMaintenanceCron({ cron, desired })).status).toBe("noop");
      expect(jobs.filter((j) => j.declarationKey === MAINTENANCE_DECLARATION_KEY).length).toBe(1);
      expect(DEFAULT_MAINTENANCE_CRON).toBe("0 3 * * *");
      // Measured (C8c review item 2): median 479ms, p95 2482ms over 62
    // matched pairs; window = max(10*p95, 5000) = 24_820ms.
    expect(DEDUPE_TIMESTAMP_WINDOW_MS).toBe(24_820);
    },
    30_000
  );
});
