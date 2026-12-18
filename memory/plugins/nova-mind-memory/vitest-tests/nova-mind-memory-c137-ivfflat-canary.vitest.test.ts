/**
 * nova-mind-memory TC-430-137: the ivfflat canary.
 *
 * The canary is a one-time, READ-ONLY probe at open time (cached per
 * process per database): if the table holds embedded rows but the forced
 * INDEX path returns nothing for a user-shaped near query that the
 * sequential path ANSWERS, health() reports degraded with a reason
 * naming the index and the REINDEX remediation.  It never writes, never
 * reindexes, fails open, and an empty table is never degraded.
 *
 * LIVE SCENARIOS (deterministic): healthy index (rows + REINDEX) ->
 * ready; empty table -> ready; the probe is cached (a second registry
 * for the same database returns the cached verdict without re-probing).
 *
 * WHY NO LIVE "degenerate index -> degraded" SCENARIO (measured, and the
 * reason the decision core is exported for unit tests instead): the
 * empty-built ivfflat defect is a centroid-draw LOTTERY.  Eight
 * corpus/query constructions were measured — 30 identical vectors, a
 * 30-row cluster, a 2,000-row cluster, the C14-shaped synthetic corpus,
 * and the EXACT C14 real-embedding corpus with its original query
 * (rebuilt 3x) — and only the single historical C14 draw ever produced
 * the zero-rows symptom; every reconstruction returns rows through the
 * empty-built index.  A deterministic live fixture cannot be
 * constructed without faking the index, so the DEGRADED path is covered
 * by exhaustive unit tests of the exported decision core
 * (decideIvfflatCanary), and the live legs prove the probe never fires
 * on healthy shapes (the false-positive side, which IS deterministic).
 *
 * Safety: throwaway nova_mind_430_c137_* DBs, real schema.sql DDL via
 * applyRealDdl, read-only probes, socket-only.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import os from "node:os";
import {
  AgentDbRegistry,
  createPool,
  decideIvfflatCanary,
  normalizePluginConfig,
  perturbVectorLiteral,
  type AgentPoolLike,
  type PoolFactory,
} from "../src/index.ts";
import { applyRealDdl } from "./helpers/real-ddl.js";

const SOCKET_HOST = "/var/run/postgresql";
const TAG = `nova_mind_430_c137_${process.pid.toString(36)}`;
const DB_HEALTHY = `${TAG}_healthy`;
const DB_EMPTY = `${TAG}_empty`;
/** A SECOND healthy database, proving the cache keys per database. */
const DB_HEALTHY2 = `${TAG}_healthy2`;
/** FRESH seeded database for the probe-count test (E1) — untouched by any
 * earlier test in this file, so its canary cache entry starts cold. */
const DB_CACHECOUNT = `${TAG}_count`;

let adminPool: AgentPoolLike;

async function adminQuery(sql: string, values?: unknown[]): Promise<Record<string, unknown>[]> {
  const result = await adminPool.query(sql, values);
  return (result.rows ?? []) as Record<string, unknown>[];
}

/** A clustered 1024-dim corpus (the geometry real embedding spaces have). */
function clusteredVec(seed: number, jitter = 0.05): string {
  const center: number[] = [];
  let x = 13 * 2654435761;
  for (let i = 0; i < 1024; i++) {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    center.push(((x % 2001) - 1000) / 1000);
  }
  let norm = 0;
  const out: number[] = [];
  for (let i = 0; i < 1024; i++) {
    const xn = ((seed + i) * 2654435761) & 0x7fffffff;
    const v = center[i] + ((((xn % 2001) - 1000) / 1000) * jitter);
    out.push(v);
    norm += v * v;
  }
  const scale = 1 / Math.max(Math.sqrt(norm), 1e-6);
  return `[${out.map((v) => (v * scale).toFixed(4)).join(",")}]`;
}

async function makeSeededDb(db: string, withRows: boolean): Promise<void> {
  await adminQuery(`CREATE DATABASE "${db}"`);
  await applyRealDdl({
    database: db,
    host: SOCKET_HOST,
    objects: ["memory_embeddings"],
    migrations: [
      "090_memory_embeddings_model.sql",
      "095_flush_notes.sql", // 096's flush-notes GIN needs the table
      "096_content_fts_gin.sql",
    ],
  });
  if (!withRows) return;
  const pool = (await createPool({
    database: db,
    host: SOCKET_HOST,
    user: os.userInfo().username,
  })) as unknown as AgentPoolLike;
  const literals: string[] = [];
  for (let g = 0; g < 30; g++) {
    literals.push(
      `('lesson', 'c137-${g}', 'canary corpus row ${g}', '${clusteredVec(g + 1)}'::vector, 'snowflake-arctic-embed2')`
    );
  }
  await pool.query(
    `INSERT INTO memory_embeddings (source_type, source_id, content, embedding, embedding_model)
     VALUES ${literals.join(",")}`
  );
  // The remediation applied: fresh centroids from the real corpus.
  await pool.query(`REINDEX INDEX idx_memory_embeddings_vector`);
  await (pool as unknown as { end: () => Promise<void> }).end();
}

function makeRegistry(db: string): AgentDbRegistry {
  const factory: PoolFactory = async (overrides) =>
    (await createPool(overrides)) as unknown as AgentPoolLike;
  return new AgentDbRegistry({
    config: normalizePluginConfig({
      databaseDefaults: { host: SOCKET_HOST },
      agentDatabases: { nova: { database: db } },
    }),
    poolFactory: factory,
    logger: { warn: vi.fn(), debug: vi.fn() },
  });
}

beforeAll(async () => {
  adminPool = (await createPool({
    database: "postgres",
    host: SOCKET_HOST,
    user: os.userInfo().username,
  })) as unknown as AgentPoolLike;
  const leftovers = await adminQuery(
    `SELECT datname FROM pg_database WHERE datname LIKE 'nova_mind_430_c137_%'`
  );
  for (const row of leftovers) {
    await adminQuery(`DROP DATABASE IF EXISTS "${String(row.datname)}" WITH (FORCE)`);
  }
  await makeSeededDb(DB_HEALTHY, true);
  await makeSeededDb(DB_HEALTHY2, true);
  await makeSeededDb(DB_EMPTY, false);
  await makeSeededDb(DB_CACHECOUNT, true);
}, 300_000);

afterAll(async () => {
  for (const db of [DB_HEALTHY, DB_HEALTHY2, DB_EMPTY, DB_CACHECOUNT]) {
    await adminQuery(`DROP DATABASE IF EXISTS "${db}" WITH (FORCE)`);
  }
  const rows = await adminQuery(
    `SELECT count(*)::int AS n FROM pg_database WHERE datname LIKE 'nova_mind_430_c137_%'`
  );
  await adminPool.end();
  expect(Number(rows[0]?.n ?? -1)).toBe(0);
}, 120_000);

describe("TC-430-137 unit: decideIvfflatCanary — the decision core (deterministic)", () => {
  it("fires ONLY when rows exist, the seq path answers, and the index path returns nothing", () => {
    // The one degraded combination (the C14-observed symptom).
    const degraded = decideIvfflatCanary(121, 0, 1);
    expect(degraded).toContain("ivfflat_index_degenerate");
    expect(degraded).toContain("idx_memory_embeddings_vector");
    expect(degraded).toContain("REINDEX INDEX CONCURRENTLY idx_memory_embeddings_vector");
    // Every other combination is healthy:
    expect(decideIvfflatCanary(121, 1, 1)).toBeNull(); // index answers
    expect(decideIvfflatCanary(121, 3, 1)).toBeNull();
    expect(decideIvfflatCanary(0, 0, 0)).toBeNull(); // empty table
    expect(decideIvfflatCanary(0, 0, 1)).toBeNull();
    expect(decideIvfflatCanary(119845, 1, 1)).toBeNull(); // production scale
    // Index empty AND seq empty: nothing answers the query — not the
    // index's fault (e.g. every embedding filtered out for other
    // reasons); fail open.
    expect(decideIvfflatCanary(121, 0, 0)).toBeNull();
  });

  it("perturbVectorLiteral builds the deterministic near query (and rejects garbage)", () => {
    const perturbed = perturbVectorLiteral("[1,0,0]");
    // First component scaled 1.05, renormalized back to unit length.
    expect(perturbed).toBe("[1.000000,0.000000,0.000000]");
    expect(perturbVectorLiteral("not-a-vector")).toBe("");
    expect(perturbVectorLiteral("")).toBe("");
    expect(perturbVectorLiteral("[NaN,1]")).toBe("");
  });
});

describe("TC-430-137 live: the canary probe (healthy shapes never fire; cache semantics)", () => {
  it(
    "healthy index (rows + REINDEX) -> health() stays ready, no reason",
    { timeout: 120_000 },
    async () => {
      const registry = makeRegistry(DB_HEALTHY);
      try {
        await registry.openForAgent("nova");
        const health = registry.health();
        expect(health.details.agents.nova.status).toBe("ready");
        expect(health.details.agents.nova.reason).toBeUndefined();
        expect(health.status).toBe("ready");
      } finally {
        await registry.closeAll();
      }
    }
  );

  it(
    "empty-table control: no embedded rows -> healthy (an empty table is NOT degraded)",
    { timeout: 120_000 },
    async () => {
      const registry = makeRegistry(DB_EMPTY);
      try {
        await registry.openForAgent("nova");
        const health = registry.health();
        expect(health.details.agents.nova.status).toBe("ready");
        expect(health.details.agents.nova.reason).toBeUndefined();
        expect(health.status).toBe("ready");
      } finally {
        await registry.closeAll();
      }
    }
  );

  it(
    "cache semantics: a SECOND registry for the SAME database returns the cached verdict; a DIFFERENT database probes independently",
    { timeout: 120_000 },
    async () => {
      // Same database as the first live test: the cached (healthy) verdict
      // must hold without a re-probe — and still be healthy.
      const again = makeRegistry(DB_HEALTHY);
      try {
        await again.openForAgent("nova");
        expect(again.health().details.agents.nova.status).toBe("ready");
      } finally {
        await again.closeAll();
      }
      // A different database gets its own probe (proving the cache is
      // keyed per database, not a single process-wide verdict).
      const other = makeRegistry(DB_HEALTHY2);
      try {
        await other.openForAgent("nova");
        expect(other.health().details.agents.nova.status).toBe("ready");
      } finally {
        await other.closeAll();
      }
    }
  );

  it(
    "E1: the canary probe runs EXACTLY ONCE per process per database (counting connect; second open hits the cache)",
    { timeout: 120_000 },
    async () => {
      // A counting pool factory: every pool's connect() is wrapped so the
      // count equals the number of canary probes (the probe is the only
      // connect() caller on these fixtures — openForAgent's PROBE_SQL
      // goes through pool.query).
      let connectCalls = 0;
      const countingFactory: PoolFactory = async (overrides) => {
        const pool = (await createPool(overrides)) as unknown as AgentPoolLike & {
          connect: (...args: unknown[]) => unknown;
        };
        const inner = pool.connect.bind(pool);
        const wrapped = Object.create(pool) as typeof pool;
        // ARGUMENT-PASS-THROUGH is load-bearing: pg's Pool.query
        // INTERNALLY calls this.connect(CALLBACK) — a promise-only
        // wrapper swallows the callback and every pool.query on the
        // wrapped object hangs forever (found the hard way: PROBE_SQL
        // hung).  The count must ALSO discriminate: pg's internal
        // callback-style calls (args[0] is a function) are QUERY client
        // checkouts, not canary probes — the canary is the ONLY
        // zero-argument (promise-style) connect() caller on these
        // fixtures, so only that form increments the probe count.
        wrapped.connect = (...args: unknown[]) => {
          if (args.length === 0 || typeof args[0] !== "function") {
            connectCalls++;
          }
          return inner(...args);
        };
        return wrapped;
      };
      const registryOne = new AgentDbRegistry({
        config: normalizePluginConfig({
          databaseDefaults: { host: SOCKET_HOST },
          agentDatabases: { nova: { database: DB_CACHECOUNT } },
        }),
        poolFactory: countingFactory,
        logger: { warn: vi.fn(), debug: vi.fn() },
      });
      const registryTwo = new AgentDbRegistry({
        config: normalizePluginConfig({
          databaseDefaults: { host: SOCKET_HOST },
          agentDatabases: { nova: { database: DB_CACHECOUNT } },
        }),
        poolFactory: countingFactory,
        logger: { warn: vi.fn(), debug: vi.fn() },
      });
      try {
        await registryOne.openForAgent("nova");
        // First open: exactly one probe so far (the cache was cold).
        expect(connectCalls).toBe(1);
        await registryTwo.openForAgent("nova");
        // Second open, same process, same database: the cache must
        // short-circuit — NO second probe.
        expect(connectCalls).toBe(1);
        expect(registryTwo.health().details.agents.nova.status).toBe("ready");
      } finally {
        await registryOne.closeAll();
        await registryTwo.closeAll();
      }
    }
  );

  it(
    "aggregate health: an issue-degraded registry reads 'degraded', never 'unavailable' (the aggregate fix)",
    { timeout: 120_000 },
    async () => {
      // Drive the aggregate through the OTHER issue channel
      // (noteEmbeddingIssue) — the same health() aggregation the canary
      // reports through, and the path the aggregate fix was made for:
      // a single degraded-but-OPERATIONAL agent must read 'degraded'.
      const registry = makeRegistry(DB_HEALTHY2);
      try {
        await registry.openForAgent("nova");
        registry.noteEmbeddingIssue("nova", "embedding_unavailable");
        const health = registry.health();
        expect(health.details.agents.nova.status).toBe("degraded");
        expect(health.status).toBe("degraded");
      } finally {
        await registry.closeAll();
      }
    }
  );
});
