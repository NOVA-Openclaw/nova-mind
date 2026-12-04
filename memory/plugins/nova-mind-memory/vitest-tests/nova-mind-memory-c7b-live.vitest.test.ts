import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import * as os from "os";
import { mkdtempSync, existsSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { execFile } from "child_process";
import { promisify } from "util";

/**
 * C7b LIVE tests: the intent engine against the REAL DDL — migration 091
 * applied via the psql CLI exactly as agent-install.sh:1027 does — on
 * throwaway nova_mind_430_c7_* DBs under the C3b guardrails.  Import
 * fixtures are REAL SQLite files in memory-core's canonical store format
 * (openclaw-agent-schema.sql:768-798); the live gateway store is never
 * touched.
 *
 * Fixture-value derivations (all literals explained):
 * - Two agent DBs (nova/newhart) — per-agent isolation live.
 * - The fixture store carries two source intents: mc-1 armed (imports)
 *   and mc-2 cancelled (skipped — terminal at source).  The staggered
 *   case inserts mc-3 between boots, exactly TC-430-046's scenario.
 * - TURN/TURN_B are the C4/C5 conversation vocabulary (AAA/BBB) so scope
 *   semantics stay consistent across chunks.
 */

import {
  AgentDbRegistry,
  normalizePluginConfig,
  createPool,
  createIntent,
  listIntents,
  cancelIntent,
  fireIntents,
  importMemoryCoreIntents,
  isEligibleIntentTurn,
  type AgentPoolLike,
  type PoolFactory,
  type IntentTurnContext,
} from "../src/index.ts";

const execFileAsync = promisify(execFile);
const SOCKET_HOST = "/var/run/postgresql";
const PREFIX = `nova_mind_430_c7_${process.pid.toString(36)}${Date.now()
  .toString(36)
  .slice(-4)}`;
const DB = { nova: `${PREFIX}_nova`, newhart: `${PREFIX}_nh` };

let adminPool: AgentPoolLike;
const createdDatabases: string[] = [];
const seedPools: AgentPoolLike[] = [];
let registries: AgentDbRegistry[] = [];
let fixtureDir: string;
let fixturePath: string;

async function adminQuery(sql: string): Promise<Record<string, unknown>[]> {
  const result = await adminPool.query(sql);
  return result.rows ?? [];
}

/** Build a fixture store in memory-core's canonical format (never live). */
function buildFixtureStore(): void {
  const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
  const db = new DatabaseSync(fixturePath);
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS standing_intents (
      intent_key INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE,
      description TEXT NOT NULL, trigger_keywords TEXT NOT NULL,
      trigger_embedding TEXT, channel_scope TEXT, sender_scope TEXT,
      creator_sender TEXT,
      status TEXT NOT NULL CHECK (status IN ('pending','armed','fired','done','cancelled','expired')),
      expires_at INTEGER NOT NULL, max_fires INTEGER NOT NULL CHECK (max_fires > 0),
      fire_count INTEGER NOT NULL DEFAULT 0 CHECK (fire_count >= 0),
      cooldown_seconds INTEGER NOT NULL DEFAULT 86400 CHECK (cooldown_seconds >= 0),
      last_fired_at INTEGER, created_at INTEGER NOT NULL, source_session_id TEXT) STRICT;`);
    const insert = db.prepare(
      `INSERT INTO standing_intents (id, description, trigger_keywords, channel_scope,
       sender_scope, creator_sender, status, expires_at, max_fires, fire_count,
       cooldown_seconds, last_fired_at, created_at, source_session_id)
       VALUES (?, ?, ?, ?, NULL, NULL, ?, ?, 3, 0, 86400, NULL, ?, NULL)`
    );
    insert.run(
      "mc-1", "imported telescope calibration reminder", "calibration, telescope",
      JSON.stringify(["v1", "channel", "default", "discord", "channel:AAA"]),
      "armed", Date.now() + 90 * 24 * 3600_000, Date.now()
    );
    insert.run(
      "mc-2", "cancelled source intent is skipped", "skipme",
      null, "cancelled", Date.now() + 90 * 24 * 3600_000, Date.now()
    );
  } finally {
    db.close();
  }
}

beforeAll(async () => {
  adminPool = (await createPool({
    database: "postgres",
    host: SOCKET_HOST,
    user: os.userInfo().username,
  })) as unknown as AgentPoolLike;
  const leftovers = await adminQuery(
    `SELECT datname FROM pg_database WHERE datname LIKE 'nova_mind_430_c7_%'`
  );
  for (const row of leftovers) {
    await adminQuery(`DROP DATABASE IF EXISTS "${row.datname}" WITH (FORCE)`);
  }
  for (const name of Object.values(DB)) {
    await adminQuery(`CREATE DATABASE "${name}"`);
    createdDatabases.push(name);
    const pool = (await createPool({
      database: name,
      host: SOCKET_HOST,
      user: os.userInfo().username,
    })) as unknown as AgentPoolLike;
    seedPools.push(pool);
    // Migration 091 exactly as the installer applies it (autocommit psql).
    await execFileAsync("psql", [
      `host=${SOCKET_HOST} dbname=${name}`,
      "-v",
      "ON_ERROR_STOP=1",
      "-f",
      join(import.meta.dirname, "..", "database", "migrations", "091_nova_intents.sql"),
    ]);
  }
  fixtureDir = mkdtempSync(join(tmpdir(), "nmm-c7b-"));
  fixturePath = join(fixtureDir, "openclaw-agent.sqlite");
  buildFixtureStore();
}, 180_000);

afterEach(async () => {
  for (const registry of registries) await registry.closeAll();
  registries = [];
});

afterAll(async () => {
  for (const pool of seedPools) await pool.end();
  for (const name of createdDatabases) {
    await adminQuery(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  }
  const rows = await adminQuery(
    `SELECT count(*)::int AS n FROM pg_database WHERE datname LIKE 'nova_mind_430_c7_%'`
  );
  await adminPool.end();
  rmSync(fixtureDir, { recursive: true, force: true });
  expect(Number(rows[0]?.n ?? -1)).toBe(0);
}, 120_000);

function makeRegistry(agent: "nova" | "newhart"): AgentDbRegistry {
  const factory: PoolFactory = async (overrides) =>
    (await createPool(overrides)) as unknown as AgentPoolLike;
  const registry = new AgentDbRegistry({
    config: normalizePluginConfig({
      databaseDefaults: { host: SOCKET_HOST },
      agentDatabases: { [agent]: { database: DB[agent] } },
    }),
    poolFactory: factory,
    logger: { warn: vi.fn(), debug: vi.fn() },
  });
  registries.push(registry);
  return registry;
}

const TURN: IntentTurnContext = {
  agentId: "nova",
  sessionKey: "agent:nova:discord:channel:AAA",
  trigger: "user",
  channelId: "discord",
  conversationId: "channel:AAA",
  accountId: "default",
  senderId: "330189773371080716",
};

describe("nova-mind-memory C7b: live intent engine (TC-430-044/046/047/048/132-136)", () => {
  it(
    "TC-430-044/047 (live): create persists into the real nova_intents table with memory-core defaults",
    async () => {
      const registry = makeRegistry("nova");
      const result = await createIntent({
        registry,
        agentId: "nova",
        input: { description: "live telescope reminder", triggerKeywords: ["telescope"] },
        ctx: TURN,
      });
      if ("error" in result) throw new Error(result.error);
      expect(result.status).toBe("armed");
      expect(result.id).toMatch(/^nmm-/);
      expect(result.cooldownSeconds).toBe(86400);
      // Real-table readback through a separate connection.
      const rows = await seedPools[0].query(
        `SELECT id, origin, status FROM nova_intents WHERE id = $1`,
        [result.id]
      );
      expect(rows.rows?.[0]).toMatchObject({ origin: "native", status: "armed" });
    },
    60_000
  );

  it(
    "TC-430-048 (live): per-agent isolation — newhart's intent never appears in nova's table",
    async () => {
      const novaRegistry = makeRegistry("nova");
      const newhartRegistry = makeRegistry("newhart");
      await createIntent({
        registry: newhartRegistry,
        agentId: "newhart",
        input: { description: "newhart only", triggerKeywords: ["newhart"] },
        ctx: { ...TURN, agentId: "newhart", sessionKey: "agent:newhart:discord:channel:CCC" },
      });
      const novaIntents = await listIntents({ registry: novaRegistry, agentId: "nova" });
      expect(novaIntents.some((i) => i.description === "newhart only")).toBe(false);
      const direct = await seedPools[0].query(`SELECT COUNT(*)::int AS n FROM nova_intents WHERE description = 'newhart only'`);
      expect(Number(direct.rows?.[0]?.n)).toBe(0);
    },
    60_000
  );

  it(
    "cancel (live): terminal transitions persist in the real table",
    async () => {
      const registry = makeRegistry("nova");
      const created = await createIntent({
        registry,
        agentId: "nova",
        input: { description: "to be cancelled", triggerKeywords: ["cancelme"] },
        ctx: TURN,
      });
      if ("error" in created) throw new Error(created.error);
      const cancelled = await cancelIntent({ registry, agentId: "nova", id: created.id });
      expect(cancelled?.status).toBe("cancelled");
      const direct = await seedPools[0].query(
        `SELECT status FROM nova_intents WHERE id = $1`,
        [created.id]
      );
      expect(direct.rows?.[0]?.status).toBe("cancelled");
    },
    60_000
  );

  it(
    "TC-430-046 (live): every-boot import from a fixture store — idempotent, staggered, read-only",
    async () => {
      const registry = makeRegistry("nova");
      const logger = { warn: vi.fn() };

      // Boot 1: mc-1 imports; mc-2 (cancelled at source) skipped.
      const first = await importMemoryCoreIntents({
        registry, agentId: "nova", storePath: fixturePath, logger,
      });
      expect(first).toBe(1);
      const afterBoot1 = await listIntents({ registry, agentId: "nova" });
      expect(afterBoot1.some((i) => i.id === "mc-1" && i.origin === "memory-core")).toBe(true);
      expect(afterBoot1.some((i) => i.id === "mc-2")).toBe(false);

      // Boot 2: verified no-op — one row, no duplicates.
      const second = await importMemoryCoreIntents({
        registry, agentId: "nova", storePath: fixturePath, logger,
      });
      expect(second).toBe(0);
      const afterBoot2 = await listIntents({ registry, agentId: "nova" });
      expect(afterBoot2.filter((i) => i.id === "mc-1").length).toBe(1);

      // Staggered cutover: mc-3 created in the source AFTER boot 1.
      const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
      const db = new DatabaseSync(fixturePath);
      try {
        db.prepare(
          `INSERT INTO standing_intents (id, description, trigger_keywords, channel_scope,
           status, expires_at, max_fires, fire_count, cooldown_seconds, created_at)
           VALUES ('mc-3', 'late arrival', 'late, arrival', NULL, 'armed', ?, 3, 0, 86400, ?)`
        ).run(Date.now() + 90 * 24 * 3600_000, Date.now());
      } finally {
        db.close();
      }
      const third = await importMemoryCoreIntents({
        registry, agentId: "nova", storePath: fixturePath, logger,
      });
      expect(third).toBe(1);
      const afterBoot3 = await listIntents({ registry, agentId: "nova" });
      expect(afterBoot3.filter((i) => i.id === "mc-1").length).toBe(1);
      expect(afterBoot3.filter((i) => i.id === "mc-3").length).toBe(1);

      // The fixture store was never written by the import (read-only mode):
      // mc-2 must still exist in the source, untouched.
      const verify = new DatabaseSync(fixturePath, { readOnly: true, timeout: 250 });
      try {
        const source = verify.prepare(`SELECT COUNT(*) AS n FROM standing_intents`).all();
        expect(Number((source[0] as { n: number }).n)).toBe(3);
      } finally {
        verify.close();
      }
      expect(existsSync(fixturePath)).toBe(true);
    },
    120_000
  );

  it(
    "TC-430-132/136 (live): imported intents fire on eligible turns with their legacy scope, and only for their channel",
    async () => {
      const registry = makeRegistry("nova");
      await importMemoryCoreIntents({ registry, agentId: "nova", storePath: fixturePath });

      // Eligibility first (the imported row is channel-scoped to AAA).
      expect(isEligibleIntentTurn(TURN)).toBe(true);
      expect(isEligibleIntentTurn({ ...TURN, trigger: "heartbeat" })).toBe(false);

      // Fires on its keyword, in the exact format, for the AAA turn.
      const injected = await fireIntents({
        registry, ctx: TURN, promptText: "the calibration schedule for the telescope",
      });
      expect(injected).toContain("<standing_intents>");
      expect(injected).toContain("imported telescope calibration reminder");

      // The fire is recorded in the real table.
      const fired = await seedPools[0].query(
        `SELECT fire_count, last_fired_at FROM nova_intents WHERE id = 'mc-1'`
      );
      expect(Number(fired.rows?.[0]?.fire_count)).toBeGreaterThanOrEqual(1);

      // Channel scoping: the BBB turn never matches the AAA-scoped intent.
      const foreign = await fireIntents({
        registry,
        ctx: { ...TURN, conversationId: "channel:BBB" },
        promptText: "the calibration schedule for the telescope",
      });
      expect(foreign).toBeUndefined();
    },
    60_000
  );

  it(
    "TC-430-133/134 (live): non-user turns never fire; cooldown suppression and exhaustion are real-table",
    async () => {
      const registry = makeRegistry("nova");
      const created = await createIntent({
        registry,
        agentId: "nova",
        input: { description: "cooldown probe", triggerKeywords: ["probe"], cooldownSeconds: 3600, maxFires: 1 },
        ctx: TURN,
      });
      if ("error" in created) throw new Error(created.error);

      // Non-user turn: no fire recorded.
      expect(
        await fireIntents({ registry, ctx: { ...TURN, trigger: "cron" }, promptText: "probe" })
      ).toBeUndefined();

      const now = Date.now();
      expect(await fireIntents({ registry, ctx: TURN, promptText: "probe", nowMs: now })).toBeDefined();
      // Cooldown + exhaustion (maxFires=1): no second fire even after the window.
      expect(
        await fireIntents({ registry, ctx: TURN, promptText: "probe", nowMs: now + 7200_000 })
      ).toBeUndefined();
      const row = await seedPools[0].query(
        `SELECT fire_count, status FROM nova_intents WHERE id = $1`,
        [created.id]
      );
      expect(Number(row.rows?.[0]?.fire_count)).toBe(1);
      expect(row.rows?.[0]?.status).toBe("fired");
    },
    60_000
  );
});
