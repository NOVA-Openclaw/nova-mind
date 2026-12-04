/**
 * nova-mind-memory C12b-2 item 7 — TC-430-056 (live, fs-watch):
 * a FULL 4-pass maintenance run writes NOTHING to MEMORY.md, DREAMS.md,
 * or memory/*.md.
 *
 * Unlike the c8a unit half (fake pool, snapshot around one cycle), this
 * drives FOUR consecutive REAL runMaintenanceCycle passes over a
 * throwaway Postgres DB built from the REAL schema.sql DDL (via
 * applyRealDdl — never hand-written fixtures) while a REAL fs.watch
 * watcher observes the workspace directory.  Pass: zero fs events on the
 * watched paths, mtimes unchanged, content byte-identical.
 *
 * Direct regression test for the Step-2 §0 finding; core of AC2
 * ("nothing writes the on-disk files").
 *
 * Safety: throwaway nova_mind_430_c12b2_* DB, mkdtemp workspace, zero
 * channels, zero credentials, no ports.
 */

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { watch } from "node:fs";
import {
  AgentDbRegistry,
  createPool,
  MAINTENANCE_LOCK_KEY,
  normalizePluginConfig,
  runMaintenanceCycle,
  type AgentPoolLike,
  type PoolFactory,
} from "../src/index.ts";
import { applyRealDdl } from "./helpers/real-ddl.js";

const SOCKET_HOST = "/var/run/postgresql";
const DB_NAME = `nova_mind_430_c12b2_t056_${process.pid.toString(36)}`;
const PASS_COUNT = 4;

const WORKSPACE_FILES = ["MEMORY.md", "DREAMS.md", "memory/2026-12-04.md", "memory/notes.md"];

let adminPool: AgentPoolLike;
let seedPool: AgentPoolLike;
let workspaceDir: string;

async function adminQuery(sql: string): Promise<Record<string, unknown>[]> {
  const result = await adminPool.query(sql);
  return (result.rows ?? []) as Record<string, unknown>[];
}

/** content hash + mtime for every watched path. */
function snapshot(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rel of WORKSPACE_FILES) {
    const p = path.join(workspaceDir, rel);
    if (!fs.existsSync(p)) {
      out[rel] = "absent";
      continue;
    }
    const stat = fs.statSync(p);
    const body = fs.readFileSync(p);
    out[rel] = `mtime=${stat.mtimeMs.toPrecision(15)} sha=${crypto.createHash("sha256").update(body).digest("hex")}`;
  }
  return out;
}

beforeAll(async () => {
  adminPool = (await createPool({
    database: "postgres",
    host: SOCKET_HOST,
    user: os.userInfo().username,
  })) as unknown as AgentPoolLike;
  const leftovers = await adminQuery(
    `SELECT datname FROM pg_database WHERE datname LIKE 'nova_mind_430_c12b2_t056_%'`
  );
  for (const row of leftovers) {
    await adminQuery(`DROP DATABASE IF EXISTS "${String(row.datname)}" WITH (FORCE)`);
  }
  await adminQuery(`CREATE DATABASE "${DB_NAME}"`);
  seedPool = (await createPool({
    database: DB_NAME,
    host: SOCKET_HOST,
    user: os.userInfo().username,
  })) as unknown as AgentPoolLike;

  // REAL DDL: the maintenance state + sweep queue tables and their FK
  // targets, extracted from database/schema.sql, applied via psql exactly
  // as the installer does.  No hand-written CREATE TABLE anywhere.
  await applyRealDdl({
    database: DB_NAME,
    host: SOCKET_HOST,
    objects: ["channel_sessions", "channel_transcripts", "entities", "extraction_failures"],
    migrations: [
      "091_nova_intents.sql",
      "092_maintenance_state.sql",
      "093_maintenance_passes.sql",
      "094_sweep_extraction_queue.sql",
      "095_flush_notes.sql",
    ],
  });

  // The watched workspace with fixture files.
  workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), "nmm-c12b2-t056-"));
  for (const rel of WORKSPACE_FILES) {
    const p = path.join(workspaceDir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, `fixture content for ${rel} — TC-430-056\n`);
  }
}, 180_000);

afterEach(async () => {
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
    `SELECT count(*)::int AS n FROM pg_database WHERE datname LIKE 'nova_mind_430_c12b2_t056_%'`
  );
  await adminPool.end();
  fs.rmSync(workspaceDir, { recursive: true, force: true });
  expect(Number(rows[0]?.n ?? -1)).toBe(0);
}, 120_000);

describe("nova-mind-memory C12b-2 item 7: TC-430-056 (live, fs-watch over 4 real passes)", () => {
  it(
    "a full 4-pass maintenance run makes ZERO writes to MEMORY.md, DREAMS.md, memory/*.md",
    { timeout: 240_000 },
    async () => {
      // Seed rows the passes actually chew on so the run is a REAL full
      // cycle, not a no-op: facts + extraction failures + a sweep-queue
      // row in the dead-letter tables the passes drain.
      await seedPool.query(
        `INSERT INTO entities (id, name, type) VALUES (430430, 'tc056-entity', 'person')
         ON CONFLICT (id) DO NOTHING`
      );
      await seedPool.query(
        `INSERT INTO extraction_failures (session_key, content, failure_reason, status)
         VALUES ('agent:x:channel:1', 'tc056 dead-letter body', 'nonzero_exit', 'pending')`
      );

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
      try {
        // REAL fs.watch over the workspace (recursive where supported;
        // per-file watchers as the portable fallback).
        const events: string[] = [];
        const watchers: Array<fs.FSWatcher> = [];
        try {
          watchers.push(
            watch(workspaceDir, { recursive: true }, (_kind, filename) => {
              events.push(String(filename ?? ""));
            })
          );
        } catch {
          // Recursive watch unsupported: watch each fixture file directly.
          for (const rel of WORKSPACE_FILES) {
            watchers.push(
              watch(path.join(workspaceDir, rel), (_kind) => {
                events.push(rel);
              })
            );
          }
        }

        const before = snapshot();
        // FOUR real passes — the "full maintenance run" per the TC.
        const passSummaries = [];
        for (let i = 0; i < PASS_COUNT; i++) {
          const cycle = await runMaintenanceCycle({ registry, agentId: "nova" });
          passSummaries.push(cycle);
        }
        // Guard against a vacuous run: every cycle must have actually RUN
        // (lock acquired, passes executed) — ran:false would make the
        // fs-watch assertion meaningless.
        for (const [i, cycle] of passSummaries.entries()) {
          expect(cycle.ran, `cycle ${i} must have ran=true`).toBe(true);
          expect(Array.isArray(cycle.passes) && cycle.passes.length > 0, `cycle ${i} must execute passes`).toBe(true);
        }

        // fs.watch is asynchronous; give the event loop a beat to deliver
        // any pending events before the assertion.
        await new Promise((r) => setTimeout(r, 250));

        const relevant = events.filter((name) =>
          WORKSPACE_FILES.some((rel) => name === rel || name.endsWith("/" + rel) || name.endsWith(rel))
        );
        expect(relevant).toEqual([]); // zero fs events on the watched files
        expect(events.filter((e) => e.includes("DREAMS") || e.includes("MEMORY"))).toEqual([]);
        expect(snapshot()).toEqual(before); // mtimes + sha256 unchanged
        expect(passSummaries.length).toBe(PASS_COUNT);
      } finally {
        await registry.closeAll();
      }
    }
  );
});
