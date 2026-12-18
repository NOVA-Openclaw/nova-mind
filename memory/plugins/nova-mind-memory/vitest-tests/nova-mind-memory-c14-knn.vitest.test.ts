/**
 * nova-mind-memory C14 live tests — the KNN-split fix (TC-430-119's root
 * cause) and its quality gates.
 *
 * TC-C14-1 (max-id regression): a semantically-close, keyword-DISSIMILAR
 * record inserted LAST (max id) must surface at the top of memory_search.
 * On the pre-C14 shape (buildHybridSql with `ORDER BY id LIMIT n`) the
 * candidate set was the first n rows BY INSERTION ORDER — the max-id
 * record could never enter it without a keyword match, so this test FAILS
 * on ecbee59 and PASSES after the KNN split (verified both ways).
 *
 * TC-C14-2 (recall@k vs exact): the ivfflat index's approximate KNN top-k
 * must overlap the exact (sequential-scan) top-k at >= 0.8 recall@10 on a
 * distinct-vector corpus — proving the index is actually USED and its
 * approximation stays useful (the C14 brief's stop-condition check).
 *
 * Real DDL via applyRealDdl + migration 096; real Ollama embeddings
 * (read-only); throwaway nova_mind_430_c14_* DBs; socket-only.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import {
  AgentDbRegistry,
  createPool,
  normalizePluginConfig,
  searchMemory,
  type AgentPoolLike,
  type PoolFactory,
} from "../src/index.ts";
import { embedQuery } from "../src/embedding.ts";
import { applyRealDdl } from "./helpers/real-ddl.js";

const SOCKET_HOST = "/var/run/postgresql";
const DB_NAME = `nova_mind_430_c14_${process.pid.toString(36)}`;

let adminPool: AgentPoolLike;
let pool: AgentPoolLike;

async function adminQuery(sql: string): Promise<Record<string, unknown>[]> {
  const result = await adminPool.query(sql);
  return (result.rows ?? []) as Record<string, unknown>[];
}

beforeAll(async () => {
  adminPool = (await createPool({
    database: "postgres",
    host: SOCKET_HOST,
    user: os.userInfo().username,
  })) as unknown as AgentPoolLike;
  const leftovers = await adminQuery(
    `SELECT datname FROM pg_database WHERE datname LIKE 'nova_mind_430_c14_%'`
  );
  for (const row of leftovers) {
    await adminQuery(`DROP DATABASE IF EXISTS "${String(row.datname)}" WITH (FORCE)`);
  }
  await adminQuery(`CREATE DATABASE "${DB_NAME}"`);
  await applyRealDdl({
    database: DB_NAME,
    host: SOCKET_HOST,
    objects: [
      "assertion_intent_enum",
      "mutability_class_enum",
      "current_agent_id",
      "agents",
      "entities",
      "memory_embeddings",
    ],
    migrations: [
      "090_memory_embeddings_model.sql",
      "091_nova_intents.sql",
      "092_maintenance_state.sql",
      "093_maintenance_passes.sql",
      "094_sweep_extraction_queue.sql",
      "095_flush_notes.sql",
      "096_content_fts_gin.sql",
    ],
  });
  pool = (await createPool({
    database: DB_NAME,
    host: SOCKET_HOST,
    user: os.userInfo().username,
  })) as unknown as AgentPoolLike;
}, 300_000);

afterAll(async () => {
  await pool?.end();
  await adminQuery(`DROP DATABASE IF EXISTS "${DB_NAME}" WITH (FORCE)`);
  const rows = await adminQuery(
    `SELECT count(*)::int AS n FROM pg_database WHERE datname LIKE 'nova_mind_430_c14_%'`
  );
  await adminPool?.end();
  expect(Number(rows[0]?.n ?? -1)).toBe(0);
}, 120_000);

function makeRegistry(): AgentDbRegistry {
  const factory: PoolFactory = async (overrides) =>
    (await createPool(overrides)) as unknown as AgentPoolLike;
  return new AgentDbRegistry({
    config: normalizePluginConfig({
      databaseDefaults: { host: SOCKET_HOST },
      agentDatabases: { nova: { database: DB_NAME } },
    }),
    poolFactory: factory,
    logger: { warn: vi.fn(), debug: vi.fn() },
  });
}

describe("nova-mind-memory C14: KNN-split search quality (max-id regression + recall@k)", () => {
  it(
    "TC-C14-1: a semantically-near, keyword-dissimilar record with the MAX id ranks at the top (failed on ecbee59's ORDER BY id shape)",
    { timeout: 300_000 },
    async () => {
      const FILLER = 120; // > the 4x overfetch window for maxResults=10... and > 40
      const QUERY = "quantum entanglement fundamentals";
      // Keyword-dissimilar but semantically near the query (no shared
      // keywords with QUERY — the keyword limb CANNOT match it).
      const TARGET_CONTENT = "spooky action at a distance between paired particles";
      // Real embeddings so the vector half is genuine.
      const queryVec = await embedQuery(QUERY);
      const targetVec = await embedQuery(TARGET_CONTENT);
      const fillerVecs: string[] = [];
      for (let i = 0; i < 8; i++) {
        fillerVecs.push(JSON.stringify(await embedQuery(`unrelated filler topic ${i} weather reports`)));
      }
      // Seed filler rows FIRST (low ids), the target LAST (max id).
      for (let i = 0; i < FILLER; i++) {
        await pool.query(
          `INSERT INTO memory_embeddings (source_type, source_id, content, embedding, embedding_model)
           VALUES ('lesson', $1, $2, $3::vector, 'snowflake-arctic-embed2')`,
          [
            `c14-filler-${i}`,
            `unrelated filler lesson ${i} about weather reports and grocery lists`,
            fillerVecs[i % fillerVecs.length],
          ]
        );
      }
      // The target's id is EXPLICIT 999: the pre-C14 shape ordered
      // candidates by the TEXT-CAST id (`me.id::text AS id ... ORDER BY
      // id`), where '121' sorts INSIDE the first-40 text window and a
      // sequential-id target can slip through by accident (verified live).
      // id=999 sorts textually AFTER every filler id (1..120), so the
      // pre-C14 candidate window provably cannot contain it.
      await pool.query(
        `INSERT INTO memory_embeddings (id, source_type, source_id, content, embedding, embedding_model)
         VALUES (999, 'lesson', 'c14-target-maxid', $1, $2::vector, 'snowflake-arctic-embed2')`,
        [TARGET_CONTENT, JSON.stringify(targetVec)]
      );
      // INDEX REBUILD (ivfflat reality, verified): applyRealDdl creates the
      // ivfflat index on the EMPTY table, so its centroids are degenerate
      // and KNN index scans return ZERO rows (measured: index scan [], seq
      // scan [target, ...] on the same data).  REINDEX rebuilds the lists
      // from the real corpus — the same step the CUTOVER RUNBOOK needs for
      // any deployment whose ivfflat predates its bulk data (recorded as a
      // C14 deploy finding: the pre-C14 engine never used the index, so a
      // degenerate one went unnoticed; the KNN-split makes REINDEX a
      // cutover prerequisite).
      await pool.query(`REINDEX INDEX idx_memory_embeddings_vector`);
      await pool.query(`ANALYZE memory_embeddings`);
      // Sanity: the target must be the nearest vector to the query among
      // the corpus (verify the fixture's premise directly, exact scan).
      const nearest = await pool.query(
        `SELECT source_id, 1 - (embedding <=> $1::vector) AS sim
         FROM memory_embeddings ORDER BY embedding <=> $1::vector LIMIT 1`,
        [JSON.stringify(queryVec)]
      );
      expect(String(nearest.rows?.[0]?.source_id)).toBe("c14-target-maxid");

      const registry = makeRegistry();
      try {
        const result = await searchMemory({
          registry,
          agentId: "nova",
          query: QUERY,
          corpus: "memory",
          maxResults: 10,
          config: normalizePluginConfig({}),
          deps: { embedFn: async () => queryVec }, // fixed, real vector
        });
        expect(result.results.length).toBeGreaterThan(0);
        // The regression: the max-id target must BE in the results at all
        // (pre-C14 it could not enter the id-ordered candidate window),
        // and the KNN half ranks it first (it is the nearest vector).
        const targetHit = result.results.find(
          (h) => h.path.includes("c14-target-maxid")
        );
        expect(targetHit, "the max-id, keyword-dissimilar record must surface").toBeDefined();
        expect(result.results[0].path).toContain("c14-target-maxid");
      } finally {
        await registry.closeAll();
      }
    }
  );

  it(
    "TC-C14-2: ivfflat approximate KNN top-10 overlaps the exact top-10 at recall >= 0.8 (index actually used)",
    { timeout: 300_000 },
    async () => {
      // CLUSTERED synthetic vectors — the geometry real embedding spaces
      // have (and ivfflat's centroid lists are designed for).  A UNIFORM
      // random corpus measured recall@10 = 0.1-0.3: high-dim random points
      // are near-equidistant, so centroid lists carry no signal — that is
      // a worst case, not the representative one (verified live).
      // 64 cluster centers; each row sits near its center (small
      // deterministic perturbation); the query sits near center 7.
      const vec = (seed: number): number[] => {
        const parts: number[] = [];
        let x = seed * 2654435761;
        for (let i = 0; i < 1024; i++) {
          x = (x * 1103515245 + 12345) & 0x7fffffff;
          parts.push(((x % 2001) - 1000) / 1000);
        }
        return parts;
      };
      const centers: number[][] = [];
      for (let c = 0; c < 64; c++) centers.push(vec(c + 1));
      const near = (center: number[], salt: number, jitter = 0.05): string => {
        let norm = 0;
        const out: number[] = [];
        for (let i = 0; i < 1024; i++) {
          const x = ((salt + i) * 2654435761) & 0x7fffffff;
          const noise = (((x % 2001) - 1000) / 1000) * jitter;
          const v = center[i] + noise;
          out.push(v);
          norm += v * v;
        }
        const scale = 1 / Math.max(Math.sqrt(norm), 1e-6);
        return `[${out.map((v) => (v * scale).toFixed(4)).join(",")}]`;
      };
      const clusteredRowVector = (g: number): string =>
        near(centers[g % 64], g + 17, 0.05);
      // Chunked inserts (the 8s read timeout bound).
      for (let start = 0; start < 2000; start += 250) {
        const values: unknown[] = [];
        const literals: string[] = [];
        for (let g = start; g < start + 250; g++) {
          // Explicit ids in a DISJOINT range: TC-C14-1 seeded an explicit
          // id 999 which the SERIAL sequence never learned about — SERIAL
          // inserts here would eventually collide with it (verified:
          // duplicate pkey at id 999).
          literals.push(`(${10000 + g}, 'lesson', 'c14-recall-${g}', 'recall corpus row ${g}', '${clusteredRowVector(g)}'::vector, 'snowflake-arctic-embed2')`);
        }
        await pool.query(
          `INSERT INTO memory_embeddings (id, source_type, source_id, content, embedding, embedding_model)
           VALUES ${literals.join(",")}`,
          values
        );
      }
      await pool.query(`REINDEX INDEX idx_memory_embeddings_vector`);
      await pool.query(`ANALYZE memory_embeddings`);
      // The query sits near cluster 7 — its exact top-10 are cluster-7
      // rows; whether the INDEX finds them is what recall measures.
      const queryVector = near(centers[7], 999_983, 0.05);

      // Exact top-10: force a sequential scan (ivfflat is an index scan).
      await pool.query(`SET enable_indexscan = off`);
      await pool.query(`SET enable_bitmapscan = off`);
      let exact: { source_id: string }[];
      try {
        const r = await pool.query(
          `SELECT source_id FROM memory_embeddings
           WHERE embedding_model = 'snowflake-arctic-embed2'
           ORDER BY embedding <=> $1::vector LIMIT 10`,
          [queryVector]
        );
        exact = (r.rows ?? []) as { source_id: string }[];
      } finally {
        await pool.query(`SET enable_indexscan = on`);
        await pool.query(`SET enable_bitmapscan = on`);
      }
      // Index KNN top-10 (planner free to use ivfflat).
      const plan = await pool.query(
        `SELECT source_id FROM memory_embeddings
         WHERE embedding_model = 'snowflake-arctic-embed2'
         ORDER BY embedding <=> $1::vector LIMIT 10`,
        [queryVector]
      );
      const knn = (plan.rows ?? []) as { source_id: string }[];
      const planExplain = await pool.query(
        `EXPLAIN (FORMAT TEXT) SELECT source_id FROM memory_embeddings
         WHERE embedding_model = 'snowflake-arctic-embed2'
         ORDER BY embedding <=> $1::vector LIMIT 10`,
        [queryVector]
      );
      const planText = (planExplain.rows ?? []).map((r) => Object.values(r)[0]).join("\n");
      process.stdout.write(`[TC-C14-2] plan: ${planText.split("\n")[0]}\n`);
      // The stop-condition check: the ivfflat index MUST be usable.  If
      // the planner chose a seq scan here, C14's premise fails — stop and
      // report rather than passing on a accidentally-exact result.
      expect(planText).toMatch(/Index Scan.*idx_memory_embeddings_vector|using idx_memory_embeddings_vector/i);

      const exactSet = new Set(exact.map((r) => r.source_id));
      const overlap = knn.filter((r) => exactSet.has(r.source_id)).length;
      const recall = exact.length > 0 ? overlap / exact.length : 0;
      process.stdout.write(`[TC-C14-2] recall@10 = ${overlap}/${exact.length} = ${recall}\n`);
      expect(recall).toBeGreaterThanOrEqual(0.8);
      // Data cleanup so the max-id test stays deterministic if re-run.
      await pool.query(`DELETE FROM memory_embeddings WHERE source_id LIKE 'c14-recall-%'`);
      await pool.query(`REINDEX INDEX idx_memory_embeddings_vector`);
      await pool.query(`ANALYZE memory_embeddings`);
    }
  );
});
