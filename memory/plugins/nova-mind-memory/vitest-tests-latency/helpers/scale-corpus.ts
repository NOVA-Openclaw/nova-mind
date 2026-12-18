/**
 * C13b (TC-430-119..123) — production-scale SYNTHETIC corpus builder.
 *
 * Scale source: PRODUCTION row counts, read READ-ONLY (count(*) only,
 * 2026-12-04, nova_memory) — synthetic content ONLY, never production
 * data.  nova_flush_notes is ABSENT in production (migration 095 not yet
 * deployed there) → its production count is 0; the table is created from
 * the real migration DDL but seeded empty, matching production state.
 *
 * All DDL comes from database/schema.sql + the real plugin migrations via
 * applyRealDdl (vitest-tests/helpers/real-ddl.ts) — never hand-written.
 * All bulk data is synthesized IN-DATABASE (INSERT ... SELECT from
 * generate_series / a VALUES vector pool) — no production bytes.
 *
 * The 1024-dim embeddings come from a pool of 64 pseudo-random unit
 * vectors generated in JS: the vector half of the hybrid search needs
 * real 1024-dim geometry at production volume; exact values don't matter
 * for latency.  Row counts DO (they set the scan/index cost).
 */

import type { AgentPoolLike } from "../../src/index.ts";
import { applyRealDdl } from "../../vitest-tests/helpers/real-ddl.js";

/** PRODUCTION counts — read-only count(*) on nova_memory, 2026-12-04. */
export const PRODUCTION_COUNTS = {
  memory_embeddings: 119_845,
  entity_facts: 22_044,
  lessons: 1_472,
  channel_transcripts: 45_770,
  nova_flush_notes: 0, // table absent in production (095 undeployed) → 0
} as const;

export const SOCKET_HOST = "/var/run/postgresql";

const VECTOR_POOL = 64;

function syntheticUnitVector(seed: number): string {
  // Deterministic pseudo-random 1024-dim vector, normalized to ~unit
  // length (cosine distance meaningful), formatted as pgvector literal.
  const parts: string[] = [];
  let norm = 0;
  let x = seed * 2654435761;
  for (let i = 0; i < 1024; i++) {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    const v = ((x % 2001) - 1000) / 1000; // [-1, 1)
    parts.push(v.toFixed(3));
    norm += v * v;
  }
  const scale = 1 / Math.max(Math.sqrt(norm), 1e-6);
  return `[${parts.map((p) => (Number(p) * scale).toFixed(3)).join(",")}]`;
}

export function vectorPoolLiterals(): string[] {
  const out: string[] = [];
  for (let i = 0; i < VECTOR_POOL; i++) out.push(syntheticUnitVector(i + 1));
  return out;
}

/**
 * Build the corpus database (real DDL + production-scale synthetic data).
 * The DB must already exist and be EMPTY.
 */
export async function buildScaleCorpus(params: {
  database: string;
  host?: string;
}): Promise<void> {
  const host = params.host ?? SOCKET_HOST;
  await applyRealDdl({
    database: params.database,
    host,
    objects: [
      "assertion_intent_enum",
      "mutability_class_enum",
      "current_agent_id",
      "agents",
      "entities",
      "channel_sessions",
      "channel_transcripts",
      "entity_facts",
      "entity_fact_sources",
      "lessons",
      "memory_embeddings",
      "extraction_failures",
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
}

/**
 * Seed production-scale SYNTHETIC rows into the corpus DB (via its pool).
 * Everything is INSERT ... SELECT from generate_series against a VALUES
 * vector pool — synthesized inside Postgres, no production data.
 */
export async function seedScaleCorpus(
  pool: AgentPoolLike,
  opts: { database: string; host?: string } = { database: "" }
): Promise<void> {
  // 500 synthetic entities (parents of entity_facts).
  await pool.query(
    `INSERT INTO entities (id, name, type)
     SELECT g, 'synthetic entity ' || g, 'person' FROM generate_series(1, 500) g`
  );
  // 100 synthetic channel sessions (parents of channel_transcripts).
  await pool.query(
    `INSERT INTO channel_sessions (id, session_key, provider, external_chat_id, chat_type)
     SELECT g, 'agent:synthetic:channel:' || g, 'synthetic', 'chat-' || g, 'channel'
     FROM generate_series(1, 100) g`
  );
  // 45,770 synthetic transcripts (production channel_transcripts count).
  await pool.query(
    `INSERT INTO channel_transcripts (session_id, external_message_id, timestamp, role, content)
     SELECT 1 + (g % 100), 'syn-' || g, now() - (g || ' seconds')::interval,
            CASE WHEN g % 2 = 0 THEN 'user' ELSE 'assistant' END,
            'synthetic transcript message ' || g || ' mentioning topic ' || (g % 64)
     FROM generate_series(1, ${PRODUCTION_COUNTS.channel_transcripts}) g`
  );
  // 22,044 synthetic entity facts (production entity_facts count).
  await pool.query(
    `INSERT INTO entity_facts (entity_id, key, value, durability, category)
     SELECT 1 + (g % 500), 'synthetic_key_' || (g % 40),
            'synthetic fact value ' || g || ' about topic ' || (g % 64),
            'long_term', 'observation'
     FROM generate_series(1, ${PRODUCTION_COUNTS.entity_facts}) g`
  );
  // 1,472 synthetic lessons (production lessons count).
  await pool.query(
    `INSERT INTO lessons (lesson, context, source)
     SELECT 'synthetic lesson ' || g || ' about topic ' || (g % 64),
            'synthetic context ' || g, 'synthetic-source'
     FROM generate_series(1, ${PRODUCTION_COUNTS.lessons}) g`
  );
  // 119,845 synthetic embeddings at production count: content + 1024-dim
  // vector from the 64-vector VALUES pool (g % 64).  source_id unique per
  // the (source_type, source_id) UNIQUE index.
  const vectors = vectorPoolLiterals()
    .map((v, i) => `SELECT ${i} AS vidx, '${v}'::vector AS vec`)
    .join(" UNION ALL ");
  // CHUNKED: the plugin's pools carry an 8s query read timeout (the C3b
  // convention), and one 119,845-row INSERT ... SELECT exceeds it.  8k-row
  // statements stay comfortably inside; the UNION-ALL vector pool rides
  // along in every chunk (64 literals — no extra round trips).
  const CHUNK = 8_000;
  for (let start = 1; start <= PRODUCTION_COUNTS.memory_embeddings; start += CHUNK) {
    const end = Math.min(start + CHUNK - 1, PRODUCTION_COUNTS.memory_embeddings);
    await pool.query(
      `INSERT INTO memory_embeddings (source_type, source_id, content, embedding, embedding_model)
       SELECT 'lesson', 'syn-' || g,
              'synthetic memory corpus row ' || g || ' about topic ' || (g % 64) ||
                ' with keywords alpha beta gamma delta ' || (g % 16),
              vp.vec, 'snowflake-arctic-embed2'
       FROM generate_series(${start}, ${end}) g
       JOIN (${vectors}) vp ON vp.vidx = g % 64`
    );
  }
  // nova_flush_notes: production count is 0 (table absent there) — the
  // table exists (migration 095) and stays EMPTY, matching production.
  // Planner statistics at the production-scale shape (ivfflat included).
  // REINDEX FIRST: applyRealDdl creates the ivfflat index on the EMPTY
  // table, so its centroids are degenerate (measured on 121 rows: index
  // KNN returned ZERO rows where the sequential scan returned the right
  // ones).  Rebuilding after seeding samples centroids from the real
  // corpus — the same step the cutover runbook needs for any deployment
  // whose ivfflat predates its bulk data (C14 deploy finding).  At
  // 119,845 rows the rebuild exceeds the plugin pools' hardcoded 8s
  // client read timeout, so it runs via psql (the applyRealDdl pattern)
  // — no client-side bound.
  if (opts.database) {
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const execFileAsync = promisify(execFile);
    await execFileAsync(
      "psql",
      ["-h", opts.host ?? SOCKET_HOST, "-d", opts.database, "-c", "REINDEX INDEX idx_memory_embeddings_vector"],
      { timeout: 180_000 }
    );
  }
  await pool.query(`ANALYZE`);
}

/**
 * Clone an existing corpus DB via CREATE DATABASE ... TEMPLATE (instant,
 * same scale) — the 3-agent concurrency leg gets full-scale corpora
 * without rebuilding.  No connections may be open on the template.
 */
export async function cloneCorpusDatabase(params: {
  adminPool: AgentPoolLike;
  template: string;
  newName: string;
}): Promise<void> {
  // Terminate only OUR OWN role's backends (usename = current_user): the
  // bulk-seeded template churn attracts AUTOVACUUM workers, which run as
  // the bootstrap superuser — terminating those is permission-denied for
  // a normal role (verified live).  Remaining blockers (autovacuum)
  // finish on their own; CREATE DATABASE retries bounded below.
  await params.adminPool.query(
    `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
     WHERE datname = $1 AND pid <> pg_backend_pid() AND usename = current_user`,
    [params.template]
  );
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 15; attempt++) {
    try {
      await params.adminPool.query(`CREATE DATABASE "${params.newName}" TEMPLATE "${params.template}"`);
      return;
    } catch (err) {
      lastError = err;
      const msg = String((err as Error)?.message ?? "");
      if (!/being accessed by other users/i.test(msg)) throw err;
      await new Promise((r) => setTimeout(r, 2_000));
    }
  }
  throw lastError ?? new Error("cloneCorpusDatabase: retries exhausted");
}
