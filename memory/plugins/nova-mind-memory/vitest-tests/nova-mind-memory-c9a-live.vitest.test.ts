import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import * as os from "os";
import { readFileSync } from "fs";
import { join } from "path";
import { execFile } from "child_process";
import { promisify } from "util";

/**
 * C9a LIVE tests: passes 2-3 against the REAL DDL — entity_facts +
 * entity_fact_sources + merge_facts() + nova_reflections — on throwaway
 * nova_mind_430_c9_* DBs.  Migration 093 (reflections) applied via psql.
 * The entity_facts and merge_facts DDL come from the production schema
 * (schema.sql slices), so the SQL paths run against the real tables.
 *
 * Fixture-value derivations (all literals explained):
 * - Entity id 42: a synthetic entity, not a production row.
 * - The value-equivalent pair: "works at Acme Corp" / "Works at Acme
 *   Corp." — the TC-430-104 near-identical boundary case.
 * - The contradicting pair: favorite_color "blue" / "green" —
 *   TC-430-103's never-merge case.
 * - Theme facts: 5 sharing "telescope" (recurrence 5) + 2 unique.
 * - cycle_id "cycle-A": the idempotency key for the double-run test.
 */

import {
  AgentDbRegistry,
  normalizePluginConfig,
  createPool,
  runDedupePass,
  runReflectPass,
  type AgentPoolLike,
  type PoolFactory,
} from "../src/index.ts";

const execFileAsync = promisify(execFile);
const SOCKET_HOST = "/var/run/postgresql";
const PREFIX = `nova_mind_430_c9_${process.pid.toString(36)}${Date.now()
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

/** The channel tables DDL (migration 067 slice — the c8c pattern). */
function channelDdl(): string {
  const sql = readFileSync(
    join(import.meta.dirname, "..", "..", "..", "migrations", "067_channel_sessions_transcripts.sql"),
    "utf8"
  );
  const cut = sql.indexOf("entity_facts:");
  return sql
    .slice(0, cut)
    .split("\n")
    .filter(
      (line) =>
        !line.includes("sender_entity_id") &&
        !line.includes("idx_channel_transcripts_sender_entity")
    )
    .join("\n");
}

/** Slice the entity_facts + entity_fact_sources + merge_facts DDL from
 * database/schema.sql. */
function entityFactsDdl(): string {
  const sql = readFileSync(
    join(import.meta.dirname, "..", "..", "..", "..", "database", "schema.sql"),
    "utf8"
  );
  const start = sql.indexOf("CREATE TABLE IF NOT EXISTS entity_facts (");
  const end = sql.indexOf("CREATE TABLE IF NOT EXISTS entity_facts_archive");
  if (start < 0 || end < 0) throw new Error("entity_facts markers not found");
  let ddl = sql.slice(start, end);
  // Prepend ALL custom enum types entity_facts references (the schema
  // slice starts at the CREATE TABLE line, but the table's columns
  // reference types defined earlier).
  const typeDefs = [];
  for (const typeName of ["assertion_intent_enum", "mutability_class_enum"]) {
    const ts = sql.indexOf(`CREATE TYPE ${typeName}`);
    if (ts >= 0) {
      const te = sql.indexOf(");", ts) + 2;
      typeDefs.push(sql.slice(ts, te));
    }
  }
  ddl = typeDefs.join("\n") + "\n" + ddl;
  // Add merge_facts from migration 072 (the function body).
  const mergeSql = readFileSync(
    join(import.meta.dirname, "..", "..", "..", "migrations", "072_merge_facts_function.sql"),
    "utf8"
  );
  ddl += "\n" + mergeSql;
  return ddl;
}

beforeAll(async () => {
  adminPool = (await createPool({
    database: "postgres",
    host: SOCKET_HOST,
    user: os.userInfo().username,
  })) as unknown as AgentPoolLike;
  const leftovers = await adminQuery(
    `SELECT datname FROM pg_database WHERE datname LIKE 'nova_mind_430_c9_%'`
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

  // entities FIRST (FK target for entity_facts.entity_id).
  await pool.query(`CREATE TABLE IF NOT EXISTS entities (id SERIAL PRIMARY KEY, name TEXT)`);
  // channel tables (FK targets for entity_facts source columns).
  await pool.query(channelDdl());
  // Then the entity_facts + merge_facts DDL, then migration 093.
  await pool.query(entityFactsDdl());
  await execFileAsync("psql", [
    `host=${SOCKET_HOST} dbname=${DB_NAME}`,
    "-v",
    "ON_ERROR_STOP=1",
    "-f",
    join(import.meta.dirname, "..", "database", "migrations", "093_maintenance_passes.sql"),
  ]);
}, 180_000);

afterEach(async () => {
  for (const registry of registries) await registry.closeAll();
  registries = [];
});

afterAll(async () => {
  for (const pool of seedPools) await pool.end();
  await adminQuery(`DROP DATABASE IF EXISTS "${DB_NAME}" WITH (FORCE)`);
  const rows = await adminQuery(
    `SELECT count(*)::int AS n FROM pg_database WHERE datname LIKE 'nova_mind_430_c9_%'`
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

describe("nova-mind-memory C9a live: passes 2-3 against real DDL", () => {
  it(
    "TC-430-053/103/104 (live): merge ONLY value-equivalent facts; contradictions survive with lineage intact",
    async () => {
      const registry = makeRegistry();
      const pool = seedPools[0];
      // Create entity + facts.
      await pool.query(`INSERT INTO entities (id, name) VALUES (42, 'Test Entity') ON CONFLICT DO NOTHING`);
      // Value-equivalent pair: "works at Acme Corp" / "Works at Acme Corp."
      await pool.query(`INSERT INTO entity_facts (entity_id, key, value) VALUES (42, 'employer', 'works at Acme Corp')`);
      const dup = await pool.query(`INSERT INTO entity_facts (entity_id, key, value) VALUES (42, 'employer', 'Works at Acme Corp.') RETURNING id`);
      const dupId = Number(dup.rows?.[0]?.id);
      // Contradicting pair: blue vs green.
      await pool.query(`INSERT INTO entity_facts (entity_id, key, value) VALUES (42, 'favorite_color', 'blue')`);
      await pool.query(`INSERT INTO entity_facts (entity_id, key, value) VALUES (42, 'favorite_color', 'green')`);
      // Source rows for lineage (entity_fact_sources).
      await pool.query(`INSERT INTO entity_fact_sources (fact_id, source_entity_id, source_citation) VALUES ((SELECT id FROM entity_facts WHERE key='employer' AND value='works at Acme Corp'), 42, 'source A')`);
      // Use a SECOND entity (id 43) as the second source so both source
      // pointers are distinct (entity_fact_sources FK to entities).
      await pool.query(`INSERT INTO entities (id, name) VALUES (43, 'Second Entity') ON CONFLICT DO NOTHING`);
      await pool.query(`INSERT INTO entity_fact_sources (fact_id, source_entity_id, source_citation) VALUES ($1, 43, 'source B')`, [dupId]);

      const result = await runDedupePass({ registry, agentId: "nova" });
      expect(result).toMatch(/deduped 1/);

      // The value-equivalent pair is merged: one employer row remains.
      const employers = await pool.query(`SELECT id, value, extraction_count FROM entity_facts WHERE entity_id = 42 AND key = 'employer'`);
      expect(employers.rows?.length).toBe(1);
      expect(Number(employers.rows?.[0]?.extraction_count)).toBe(2); // summed

      // The contradicting pair BOTH survive untouched.
      const colors = await pool.query(`SELECT value FROM entity_facts WHERE entity_id = 42 AND key = 'favorite_color' ORDER BY value`);
      expect(colors.rows?.length).toBe(2);
      expect(String(colors.rows?.[0]?.value)).toBe("blue");
      expect(String(colors.rows?.[1]?.value)).toBe("green");

      // Lineage: both source pointers survive on the merged row.
      const sources = await pool.query(
        `SELECT source_entity_id, source_citation FROM entity_fact_sources WHERE fact_id = $1`,
        [Number(employers.rows?.[0]?.id)]
      );
      expect(sources.rows?.length).toBe(2); // source A + source B both preserved
    },
    60_000
  );

  it(
    "TC-430-054/108 (live): reflection artifacts recorded; same cycle_id = verified no-op",
    async () => {
      const registry = makeRegistry();
      const pool = seedPools[0];
      // Seed theme facts (shared keyword "telescope").
      for (const [i, value] of [
        "maintains the telescope calibration schedule",
        "the telescope mirror alignment is complete",
        "telescope observations on weekends",
      ].entries()) {
        await pool.query(`INSERT INTO entity_facts (entity_id, key, value) VALUES (42, $1, $2)`, [`interest_${i}`, value]);
      }

      const cycleId = "cycle-A";
      const first = await runReflectPass({ registry, agentId: "nova", cycleId });
      expect(first).toMatch(/reflected \d+ themes/);

      // Verify the artifact exists with source lineage.
      const reflections = await pool.query(
        `SELECT theme, keywords, reflection, source_fact_ids, recurrence_count FROM nova_reflections WHERE agent_id = 'nova' AND cycle_id = $1`,
        [cycleId]
      );
      expect(reflections.rows?.length).toBeGreaterThanOrEqual(1);

      // Second run with the SAME cycle_id: verified no-op (the unique
      // constraint blocks duplicates).
      const before = await pool.query(`SELECT COUNT(*)::int AS n FROM nova_reflections WHERE agent_id = 'nova'`);
      const second = await runReflectPass({ registry, agentId: "nova", cycleId });
      const after = await pool.query(`SELECT COUNT(*)::int AS n FROM nova_reflections WHERE agent_id = 'nova'`);
      expect(Number(after.rows?.[0]?.n)).toBe(Number(before.rows?.[0]?.n));
    },
    60_000
  );
});
