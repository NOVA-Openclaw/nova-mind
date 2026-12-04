/**
 * C12b-1 harness (nova-mind#430, SE #1509): lifecycle — TC-430-124/126/127,
 * under the portable harness (MemoryMax=2G enforced by the runner script).
 *
 * - TC-430-124: graceful closeAll() releases every pool connection —
 *   pg_stat_activity before (>0) and after (0) on a throwaway DB.
 * - TC-430-126: an UNGRACEFUL kill (SIGKILL of a child holding a pool +
 *   the maintenance advisory lock) leaves nothing behind: Postgres reaps
 *   the dead backend within a bounded window, and the session-scoped
 *   advisory lock dies with it — a fresh boot acquires immediately.
 * - TC-430-127: a 10-cycle boot/close soak — pg_stat_activity returns to
 *   the same baseline after EVERY cycle (no cumulative connection leak).
 *
 * Safety: throwaway nova_mind_430_c12b_* DBs only; the child process is a
 * tiny node script (no gateway, no channels, no ports); mkdtemp state.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { harnessPgDefaults } from "./helpers/harness-pg.ts";
import {
  AgentDbRegistry,
  normalizePluginConfig,
  createPool,
  MAINTENANCE_LOCK_KEY,
  type AgentPoolLike,
  type PoolFactory,
} from "../src/index.ts";

const SOCKET_HOST = "/var/run/postgresql";
const HARNESS_ROOT = path.join(
  os.homedir(),
  ".openclaw",
  "workspace",
  "se-runs",
  "1509",
  "harness"
);
const PREFIX = `nova_mind_430_c12b_${process.pid.toString(36)}${Date.now().toString(36).slice(-4)}`;
const LIFE_DB = `${PREFIX}_life`;

let adminPool: AgentPoolLike;

async function adminQuery(sql: string, values?: unknown[]): Promise<Record<string, unknown>[]> {
  const result = await adminPool.query(sql, values);
  return (result.rows ?? []) as Record<string, unknown>[];
}

/** Connections (pid, state) currently open on the throwaway DB. */
function connectionsOn(db: string) {
  return adminQuery(
    `SELECT pid, state FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
    [db]
  );
}

/** A registry bound to the throwaway DB, ready to open. */
function makeRegistry(db: string): AgentDbRegistry {
  const pg = harnessPgDefaults();
  const factory: PoolFactory = async () =>
    (await createPool({ database: db, ...pg })) as unknown as AgentPoolLike;
  return new AgentDbRegistry({
    config: normalizePluginConfig({
      databaseDefaults: { ...pg },
      agentDatabases: { nova: { database: db } },
    }),
    poolFactory: factory,
    logger: { warn: () => {}, debug: () => {} },
  });
}

/** Bounded wait until fn() (sync) is true; fails the test on timeout. */
async function until(desc: string, fn: () => boolean, maxMs = 15_000): Promise<void> {
  const started = Date.now();
  while (!fn()) {
    if (Date.now() - started > maxMs) {
      throw new Error(`timed out waiting for: ${desc}`);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
}

beforeAll(async () => {
  fs.mkdirSync(HARNESS_ROOT, { recursive: true });
  process.env.OPENCLAW_STATE_DIR = fs.mkdtempSync(path.join(HARNESS_ROOT, `c12b1-life-${process.pid}-`));
  adminPool = (await createPool({
    database: "postgres",
    ...harnessPgDefaults(),
  })) as unknown as AgentPoolLike;
  const leftovers = await adminQuery(
    `SELECT datname FROM pg_database WHERE datname LIKE '${PREFIX}%'`
  );
  for (const row of leftovers) {
    await adminQuery(`DROP DATABASE IF EXISTS "${row.datname}" WITH (FORCE)`);
  }
  await adminQuery(`CREATE DATABASE "${LIFE_DB}"`);
}, 180_000);

afterAll(async () => {
  await adminQuery(`DROP DATABASE IF EXISTS "${LIFE_DB}" WITH (FORCE)`);
  const rows = await adminQuery(
    `SELECT count(*)::int AS n FROM pg_database WHERE datname LIKE '${PREFIX}%'`
  );
  await adminPool.end();
  expect(Number(rows[0]?.n ?? -1)).toBe(0);
}, 120_000);

describe("C12b-1 (cap enforced): lifecycle — TC-430-124/126/127", () => {
  it(
    "TC-430-124: graceful closeAll() releases every pool connection (pg_stat_activity before/after)",
    { timeout: 120_000 },
    async () => {
      const registry = makeRegistry(LIFE_DB);
      // Open the agent (health probe holds a pool open).
      await registry.openForAgent("nova");
      await until("connections to appear", async () => false as unknown as boolean, 1).catch(
        async () => {
          // until() is sync-only; poll directly instead:
        }
      );
      // Poll for at least one live connection on the throwaway DB.
      let before = 0;
      for (let i = 0; i < 50; i++) {
        before = (await connectionsOn(LIFE_DB)).length;
        if (before > 0) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(before).toBeGreaterThan(0); // connections existed to be closed

      await registry.closeAll();
      // After: zero lingering connections attributable to this DB.
      let after = -1;
      for (let i = 0; i < 50; i++) {
        after = (await connectionsOn(LIFE_DB)).length;
        if (after === 0) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(after).toBe(0);
    },
  );

  it(
    "TC-430-126: an ungraceful kill reaps the child's connections AND releases the advisory lock (session-scoped)",
    { timeout: 120_000 },
    async () => {
      // A child that opens a pool on the throwaway DB and takes the
      // maintenance advisory lock, then reports READY and waits to be
      // SIGKILLed (no cleanup path — the simulated hard crash).  It loads
      // our BUILT artifact (dist/index.js) — the same code the gateway runs.
      const childFile = path.join(
        fs.mkdtempSync(path.join(HARNESS_ROOT, "c12b1-child-")),
        "crash-holder.cjs"
      );
      fs.writeFileSync(
        childFile,
        [
          `const { AgentDbRegistry, normalizePluginConfig, createPool, MAINTENANCE_LOCK_KEY } = require(${JSON.stringify(
            path.join(__dirname ?? ".", "..", "dist", "index.js")
          )});`,
          `(async () => {`,
          `  const passfile = process.env.NMM_HARNESS_PG_PASSFILE;`,
          `  const pgEnv = { host: process.env.NMM_HARNESS_PGHOST,`,
          `    port: process.env.NMM_HARNESS_PGPORT ? Number(process.env.NMM_HARNESS_PGPORT) : undefined,`,
          `    user: process.env.NMM_HARNESS_PGUSER || undefined,`,
          `    password: (passfile && require("node:fs").existsSync(passfile)`,
          `        ? require("node:fs").readFileSync(passfile, "utf8").trim() : undefined)`,
          `      || process.env.NMM_HARNESS_PGPASSWORD || undefined };`,
          `  const factory = async () => await createPool({ database: ${JSON.stringify(LIFE_DB)}, ...pgEnv });`,
          `  const registry = new AgentDbRegistry({`,
          `    config: normalizePluginConfig({`,
          `      databaseDefaults: pgEnv,`,
          `      agentDatabases: { nova: { database: ${JSON.stringify(LIFE_DB)} } },`,
          `    }),`,
          `    poolFactory: factory,`,
          `    logger: { warn: () => {}, debug: () => {} },`,
          `  });`,
          `  await registry.openForAgent("nova");`,
          `  await registry.withAgent("nova", async (pool) => {`,
          `    await pool.query("SELECT pg_advisory_lock(" + MAINTENANCE_LOCK_KEY + "::bigint)");`,
          `  });`,
          `  process.stdout.write("READY\\n");`,
          `  setInterval(() => {}, 1 << 30);`,
          `})().catch((err) => { process.stderr.write(String(err)); process.exit(1); });`,
        ].join("\n")
      );
      const child = spawn(process.execPath, [childFile], { stdio: ["ignore", "pipe", "pipe"] });
      let childStderr = "";
      child.stderr.on("data", (d) => {
        childStderr += String(d);
      });
      await new Promise<void>((resolve, reject) => {
        child.stdout.on("data", (d) => {
          if (String(d).includes("READY")) resolve();
        });
        child.on("exit", (code) =>
          reject(new Error(`crash-holder exited early (${code}): ${childStderr.slice(0, 300)}`))
        );
        setTimeout(() => reject(new Error("crash-holder never became READY")), 30_000);
      }).catch((err) => {
        child.kill("SIGKILL");
        throw err;
      });

      // The child holds connections + the lock.  try/finally: the child
      // ALWAYS dies inside the test, never outliving it (a stray holder
      // would poison later tests' baselines).
      // WHY the guard below matters: a child can be killed externally
      // (the exec harness's OOM-score wrapper makes child processes the
      // preferred OOM victim) — never hang waiting on an already-dead
      // child's exit event.
      try {
      let held = false;
      for (let i = 0; i < 50; i++) {
        // A BIGINT advisory lock splits across pg_locks as
        // classid=high32, objid=low32, objsubid=1 (verified live) —
        // querying objid with the full key raises 'OID out of range'.
        const rows = await adminQuery(
          `SELECT granted FROM pg_locks WHERE locktype = 'advisory'
             AND classid = (${Number(MAINTENANCE_LOCK_KEY)}::bigint >> 32)
             AND objid = (${Number(MAINTENANCE_LOCK_KEY)}::bigint & 4294967295)
             AND objsubid = 1 LIMIT 1`
        );
        if (rows.length > 0) {
          held = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(held).toBe(true);

      // UNGRACEFUL termination: SIGKILL (no cleanup handlers can run).
      child.kill("SIGKILL");
      await new Promise<void>((resolve) => child.on("exit", () => resolve()));

      // (a) Postgres reaps the dead backend within a bounded window.
      let reaped = false;
      for (let i = 0; i < 100; i++) {
        const remaining = await connectionsOn(LIFE_DB);
        if (remaining.length === 0) {
          reaped = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 200));
      }
      expect(reaped).toBe(true);

      // (b) The advisory lock died with the session: a fresh boot acquires
      // immediately (pg_try_advisory_lock true) and releases cleanly.
      const lockRows = await adminQuery(
        `SELECT pg_try_advisory_lock(${Number(MAINTENANCE_LOCK_KEY)}::bigint) AS ok`
      );
      expect(lockRows[0]?.ok).toBe(true);
      await adminQuery(
        `SELECT pg_advisory_unlock(${Number(MAINTENANCE_LOCK_KEY)}::bigint)`
      );
      } finally {
        child.kill("SIGKILL");
        if (child.exitCode === null && child.signalCode === null) {
          await new Promise<void>((resolve) => child.on("exit", () => resolve()));
        }
      }
    },
  );

  it(
    "TC-430-127: a 10-cycle boot/close soak — the connection count returns to baseline after EVERY cycle",
    { timeout: 240_000 },
    async () => {
      const baseline = (await connectionsOn(LIFE_DB)).length;
      expect(baseline).toBe(0);
      for (let cycle = 1; cycle <= 10; cycle++) {
        const registry = makeRegistry(LIFE_DB);
        await registry.openForAgent("nova");
        let opened = 0;
        for (let i = 0; i < 50; i++) {
          opened = (await connectionsOn(LIFE_DB)).length;
          if (opened > 0) break;
          await new Promise((r) => setTimeout(r, 100));
        }
        expect(opened).toBeGreaterThan(0);
        await registry.closeAll();
        let closed = -1;
        for (let i = 0; i < 50; i++) {
          closed = (await connectionsOn(LIFE_DB)).length;
          if (closed === 0) break;
          await new Promise((r) => setTimeout(r, 100));
        }
        // Identical baseline after EVERY cycle — no cumulative leak.
        expect(closed).toBe(baseline);
      }
    },
  );
});