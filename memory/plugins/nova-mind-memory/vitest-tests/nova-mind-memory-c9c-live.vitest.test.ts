/**
 * C9c LIVE tests: pass 5 — standing-intent sweep / terminalization against
 * the REAL nova_intents DDL (migration 091) on a throwaway
 * nova_mind_430_c9_* database, applied via psql (the installer path).
 *
 * Covered:
 * - Expire/re-arm transitions with the real statuses CHECK constraint.
 * - The list afterwards: memory-core's list runs lifecycle maintenance
 *   lazily then shows statuses (kernel:143-160); the plugin's listIntents
 *   reads the same rows, so expired intents show 'expired' and drop out of
 *   the active window (intents.ts:477's status IN ('pending','armed','fired')).
 * - Idempotency: a second sweep transitions nothing.
 */

import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import * as os from "os";
import { join } from "path";
import { execFile } from "child_process";
import { promisify } from "util";
import {
  AgentDbRegistry,
  normalizePluginConfig,
  createPool,
  runIntentSweepPass,
  listIntents,
  type AgentPoolLike,
  type PoolFactory,
} from "../src/index.ts";

const execFileAsync = promisify(execFile);
const SOCKET_HOST = "/var/run/postgresql";
const PREFIX = `nova_mind_430_c9_${process.pid.toString(36)}${Date.now().toString(36).slice(-4)}`;
const DB_NAME = `${PREFIX}_int`;

let adminPool: AgentPoolLike;
const seedPools: AgentPoolLike[] = [];
const registries: AgentDbRegistry[] = [];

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
    `SELECT datname FROM pg_database WHERE datname LIKE '${PREFIX}%'`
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
  // The REAL migration file, via psql -f (agent-install.sh's path).
  await execFileAsync("psql", [
    `host=${SOCKET_HOST} dbname=${DB_NAME}`,
    "-v",
    "ON_ERROR_STOP=1",
    "-f",
    join(import.meta.dirname, "..", "database", "migrations", "091_nova_intents.sql"),
  ]);
}, 180_000);

afterEach(async () => {
  for (const registry of registries) await registry.closeAll();
  registries.length = 0;
});

afterAll(async () => {
  for (const pool of seedPools) await pool.end();
  await adminQuery(`DROP DATABASE IF EXISTS "${DB_NAME}" WITH (FORCE)`);
  const rows = await adminQuery(
    `SELECT count(*)::int AS n FROM pg_database WHERE datname LIKE '${PREFIX}%'`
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

const NOW = 1_700_000_000_000;
const DAY = 86_400_000;

interface SeedIntent {
  id: string;
  status: string;
  expires_at: number;
  max_fires: number;
  fire_count: number;
  cooldown_seconds: number;
  last_fired_at: number | null;
}

const SEED: SeedIntent[] = [
  { id: "li-pending-past", status: "pending", expires_at: NOW - DAY, max_fires: 3, fire_count: 0, cooldown_seconds: 3600, last_fired_at: null },
  { id: "li-armed-past", status: "armed", expires_at: NOW - 1000, max_fires: 3, fire_count: 0, cooldown_seconds: 3600, last_fired_at: null },
  { id: "li-armed-future", status: "armed", expires_at: NOW + DAY, max_fires: 3, fire_count: 0, cooldown_seconds: 3600, last_fired_at: null },
  { id: "li-fired-ready", status: "fired", expires_at: NOW + DAY, max_fires: 3, fire_count: 1, cooldown_seconds: 60, last_fired_at: NOW - 120_000 },
  { id: "li-fired-waiting", status: "fired", expires_at: NOW + DAY, max_fires: 3, fire_count: 1, cooldown_seconds: 60, last_fired_at: NOW - 10_000 },
  { id: "li-fired-exhausted", status: "fired", expires_at: NOW + DAY, max_fires: 2, fire_count: 2, cooldown_seconds: 60, last_fired_at: NOW - 120_000 },
  { id: "li-done", status: "done", expires_at: NOW - DAY, max_fires: 3, fire_count: 3, cooldown_seconds: 3600, last_fired_at: NOW - DAY },
  { id: "li-cancelled", status: "cancelled", expires_at: NOW - DAY, max_fires: 3, fire_count: 0, cooldown_seconds: 3600, last_fired_at: null },
  { id: "li-fired-expired", status: "fired", expires_at: NOW - 1000, max_fires: 3, fire_count: 1, cooldown_seconds: 60, last_fired_at: NOW - 120_000 },
];

async function statusesById(pool: AgentPoolLike): Promise<Map<string, string>> {
  const result = await pool.query(`SELECT id, status FROM nova_intents ORDER BY id`);
  return new Map((result.rows ?? []).map((row) => [String(row.id), String(row.status)]));
}

describe("nova-mind-memory C9c live: intent sweep against real nova_intents DDL", () => {
  it(
    "TC-430-055/C9c (live): expire past-deadline pending/armed/fired; re-arm cooldown-elapsed fired with fires left; terminal untouched",
    async () => {
      const registry = makeRegistry();
      const pool = seedPools[0];
      for (const row of SEED) {
        await pool.query(
          `INSERT INTO nova_intents (id, description, trigger_keywords, scope, status,
             expires_at, max_fires, fire_count, cooldown_seconds, last_fired_at, created_at)
           VALUES ($1, $2, '[]', 'channel', $3, $4, $5, $6, $7, $8, $9)`,
          [
            row.id,
            `c9c ${row.id}`,
            row.status,
            row.expires_at,
            row.max_fires,
            row.fire_count,
            row.cooldown_seconds,
            row.last_fired_at,
            NOW - 2 * DAY,
          ]
        );
      }

      const detail = await runIntentSweepPass({
        registry,
        agentId: "nova",
        nowMs: NOW,
      });
      expect(detail).toBe("intents expired 3 rearmed 1");

      const after = await statusesById(pool);
      expect(after.get("li-pending-past")).toBe("expired");
      expect(after.get("li-armed-past")).toBe("expired");
      expect(after.get("li-fired-expired")).toBe("expired");
      expect(after.get("li-armed-future")).toBe("armed");
      expect(after.get("li-fired-ready")).toBe("armed");
      expect(after.get("li-fired-waiting")).toBe("fired");
      expect(after.get("li-fired-exhausted")).toBe("fired");
      expect(after.get("li-done")).toBe("done");
      expect(after.get("li-cancelled")).toBe("cancelled");

      // The list afterwards (memory-core kernel:143-160 semantics):
      // listIntents reads the same rows, so an expired intent SHOWS as
      // 'expired' — lifecycle settled — and drops out of the ACTIVE
      // window (intents.ts:477's pending/armed/fired filter).
      const all = await listIntents({ registry, agentId: "nova" });
      const byId = new Map(all.map((i) => [i.id, i.status]));
      expect(byId.get("li-pending-past")).toBe("expired");
      const activeWindow = await pool.query(
        `SELECT id FROM nova_intents WHERE status IN ('pending', 'armed', 'fired') ORDER BY id`
      );
      const activeIds = (activeWindow.rows ?? []).map((r) => String(r.id));
      expect(activeIds).toEqual([
        "li-armed-future",
        "li-fired-exhausted",
        "li-fired-ready",
        "li-fired-waiting",
      ]);
    },
    60_000
  );

  it(
    "TC-430-108 (live): a second sweep transitions nothing — byte-identical statuses",
    async () => {
      const registry = makeRegistry();
      const pool = seedPools[0];
      const before = await statusesById(pool);
      const detail = await runIntentSweepPass({
        registry,
        agentId: "nova",
        nowMs: NOW,
      });
      expect(detail).toBe("intents expired 0 rearmed 0");
      const after = await statusesById(pool);
      expect([...after.entries()].sort()).toEqual([...before.entries()].sort());
    },
    60_000
  );

  it(
    "the cycle runs intents LAST: runMaintenanceCycle executes all five passes in order (TC-430-050 live re-pin)",
    async () => {
      const registry = makeRegistry();
      const result = await await_runMaintenanceCycle(registry);
      expect(result.ran).toBe(true);
      expect(result.passes.map((p: { pass: string }) => p.pass)).toEqual([
        "sweep",
        "dedupe",
        "reflect",
        "promote",
        "intents",
      ]);
      // The intents pass body RAN (not the stub): the real detail line.
      const intentsPass = result.passes.find((p: { pass: string }) => p.pass === "intents");
      expect(intentsPass.detail).toBe("intents expired 0 rearmed 0");
    },
    60_000
  );
});

/** Drive the real cycle: stubs for 1-4, the REAL intents body for pass 5. */
async function await_runMaintenanceCycle(registry: AgentDbRegistry) {
  const { runMaintenanceCycle } = await import("../src/maintenance.ts");
  return runMaintenanceCycle({
    registry,
    agentId: "nova",
    deps: {
      passes: {
        // The real pass-5 body (deterministic clock); 1-4 stay stubbed —
        // this DB carries only nova_intents (091).
        intents: () => runIntentSweepPass({ registry, agentId: "nova", nowMs: NOW }),
      },
    },
  });
}