import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import * as os from "os";
import { readFileSync, writeFileSync, mkdirSync, rmSync } from "fs";
import { join } from "path";
import { execFile } from "child_process";
import { promisify } from "util";

/**
 * C5b LIVE tests: the hybrid engine against the REAL memory_embeddings DDL
 * (sliced from database/schema.sql) + the REAL migration 090 (applied via
 * the psql CLI exactly as deployments do, so the DO-block backfill and its
 * per-batch COMMIT run outside an implicit transaction) + the REAL local
 * Ollama embedder (read-only compute).  Throwaway nova_mind_430_c5_* DBs
 * under the C3b guardrails: pre-sweep, afterAll drop, in-suite count=0,
 * statement_timeout on every pool connection, no template/role changes, no
 * production writes.
 *
 * Item 2 of the C5b ruling: the agent-wide memory_embeddings path is
 * exercised under CONCURRENCY again (3 agents, overlapping searches) —
 * coverage the c4b contract change had moved to conversation scope only.
 *
 * Fixture-value derivations (all literals explained):
 * - Embedding texts are chosen so the two halves can be told apart live:
 *   the keyword-only row's CONTENT names a rare token while its VECTOR
 *   comes from unrelated text (TC-430-040); the vector-only row's content
 *   shares no dictionary stem with the query (TC-430-041: "stay"/"compos"
 *   vs "maintaining equanimity during stressful moments").
 * - The priorities-flip pair uses IDENTICAL content under two source
 *   types, so live relevance is exactly equal and only the weight decides
 *   order (TC-430-042's live half).
 * - Foreign-model row label "text-embedding-3-large" — a plausible 1024-dim
 *   alternative model; the row carries a REAL 1024-dim vector so only the
 *   provenance label marks it foreign (TC-430-035).
 * - Port 59999 in the dead embedding config — instant refusal, no secret
 *   (C3b convention); TC-430-036's live degrade path.
 */

import {
  AgentDbRegistry,
  normalizePluginConfig,
  createPool,
  searchMemory,
  buildMemoryCapability,
  embedQuery,
  type AgentPoolLike,
  type PoolFactory,
  type MemoryCallerAuthority,
} from "../src/index.ts";

const execFileAsync = promisify(execFile);
const SOCKET_HOST = "/var/run/postgresql"; // peer-auth spelling (verified, C3b)
const PREFIX = `nova_mind_430_c5_${process.pid.toString(36)}${Date.now()
  .toString(36)
  .slice(-4)}`;
const DB = { nova: `${PREFIX}_nova`, nh: `${PREFIX}_nh`, gb: `${PREFIX}_gb` };

let adminPool: AgentPoolLike;
const createdDatabases: string[] = [];
const seedPools: AgentPoolLike[] = [];
let registries: AgentDbRegistry[] = [];

async function adminQuery(sql: string): Promise<Record<string, unknown>[]> {
  const result = await adminPool.query(sql);
  return result.rows ?? [];
}

/** Real embed through the canonical client + the real local Ollama. */
async function realEmbed(text: string): Promise<number[]> {
  return embedQuery(text);
}

/**
 * The REAL memory_embeddings DDL from database/schema.sql, sliced between
 * the table's CREATE and the archive table's CREATE (table + three
 * indexes).  Applied verbatim so schema drift shows up here first — the
 * dc8d81d lesson.
 */
function memoryEmbeddingsDdl(): string {
  const sql = readFileSync(
    // vitest-tests -> plugin -> plugins -> memory -> repo root, then
    // database/schema.sql (the pinned product schema).
    join(import.meta.dirname, "..", "..", "..", "..", "database", "schema.sql"),
    "utf8"
  );
  const start = sql.indexOf("CREATE TABLE IF NOT EXISTS memory_embeddings");
  const end = sql.indexOf("CREATE TABLE IF NOT EXISTS memory_embeddings_archive");
  if (start < 0 || end < 0 || end <= start) {
    throw new Error("memory_embeddings DDL markers not found in schema.sql");
  }
  return sql.slice(start, end);
}

/**
 * Apply migration 090 the way deployments do: psql CLI, autocommit, so the
 * DO-block's per-batch COMMIT is legal.  The migration is exercised against
 * real DDL including one pre-migration row that the verified backfill must
 * label.
 */
async function applyMigration090(database: string): Promise<void> {
  await execFileAsync("psql", [
    `host=${SOCKET_HOST} dbname=${database}`,
    "-v",
    "ON_ERROR_STOP=1",
    "-f",
    // The migration lives in the PLUGIN's database/migrations dir — the
    // path agent-install.sh:1015-1027 applies automatically (moved there in
    // the C5c deploy-path commit so the real deploy path and this fixture
    // are the same path).
    join(import.meta.dirname, "..", "database", "migrations", "090_memory_embeddings_model.sql"),
  ]);
}

async function sweepLeftovers(): Promise<void> {
  const rows = await adminQuery(
    `SELECT datname FROM pg_database WHERE datname LIKE 'nova_mind_430_c5_%'`
  );
  for (const row of rows) {
    await adminQuery(`DROP DATABASE IF EXISTS "${row.datname}" WITH (FORCE)`);
  }
}

/** Insert one memory_embeddings row (parameterized, real vector). */
async function insertMemoryRow(
  pool: AgentPoolLike,
  row: {
    sourceType: string;
    sourceId: string;
    content: string;
    embedding: number[] | null;
    /** undefined = omit the column entirely (pre-migration fixtures). */
    model: string | null | undefined;
  }
): Promise<void> {
  // The pre-migration row predates the embedding_model column, so it is
  // inserted without it — exactly the legacy-row shape the verified
  // backfill must handle.
  if (row.model === undefined) {
    await pool.query(
      `INSERT INTO memory_embeddings (source_type, source_id, content, embedding) ` +
        `VALUES ($1, $2, $3, $4::vector)`,
      [row.sourceType, row.sourceId, row.content, row.embedding ? `[${row.embedding.join(",")}]` : null]
    );
    return;
  }
  await pool.query(
    `INSERT INTO memory_embeddings (source_type, source_id, content, embedding, embedding_model) ` +
      `VALUES ($1, $2, $3, $4::vector, $5)`,
    [
      row.sourceType,
      row.sourceId,
      row.content,
      row.embedding ? `[${row.embedding.join(",")}]` : null,
      row.model,
    ]
  );
}

beforeAll(async () => {
  adminPool = (await createPool({
    database: "postgres",
    host: SOCKET_HOST,
    user: os.userInfo().username,
  })) as unknown as AgentPoolLike;
  await sweepLeftovers();

  for (const name of Object.values(DB)) {
    await adminQuery(`CREATE DATABASE "${name}"`); // template1 -> pgvector
    createdDatabases.push(name);
    const pool = (await createPool({
      database: name,
      host: SOCKET_HOST,
      user: os.userInfo().username,
    })) as unknown as AgentPoolLike;
    seedPools.push(pool);
    await pool.query(memoryEmbeddingsDdl());
    if (name === DB.nova) {
      // Pre-migration row: no embedding_model column exists yet; the
      // verified backfill must label it after migration 090 runs.
      await insertMemoryRow(pool, {
        sourceType: "lesson",
        sourceId: "L-pre",
        content: "pre-migration row awaiting verified backfill",
        embedding: await realEmbed("solar panels convert sunlight into electricity"),
        model: undefined,
      });
      await applyMigration090(name);
    } else {
      await applyMigration090(name);
    }
  }

  // ── Seed the nova corpus with tell-the-halves-apart rows ──
  const novaPool = seedPools[0];
  // TC-430-040: keyword-only — content names a rare token, vector unrelated.
  await insertMemoryRow(novaPool, {
    sourceType: "lesson",
    sourceId: "L-kw",
    content: "the unique-rare-token-42 widget configuration manual",
    embedding: await realEmbed("calm ocean waves at sunrise over the harbour"),
    model: "snowflake-arctic-embed2",
  });
  // TC-430-041: vector-only — content shares no dictionary stem with the
  // query "how to stay composed" (stay/compos).
  await insertMemoryRow(novaPool, {
    sourceType: "episodic",
    sourceId: "EP-vec",
    content: "maintaining equanimity during stressful moments",
    embedding: await realEmbed("maintaining equanimity during stressful moments"),
    model: "snowflake-arctic-embed2",
  });
  // TC-430-084: null embedding, still keyword-searchable.
  await insertMemoryRow(novaPool, {
    sourceType: "entity_fact",
    sourceId: "EF-null",
    content: "null-vector row that mentions xylophone for keyword search",
    embedding: null,
    model: "snowflake-arctic-embed2",
  });
  // TC-430-035: foreign-model row with a REAL 1024-dim vector — excluded,
  // named in the integrity warning, never blended.
  await insertMemoryRow(novaPool, {
    sourceType: "lesson",
    sourceId: "L-foreign",
    content: "foreign model row that must never surface in results",
    embedding: await realEmbed("a completely ordinary sentence about weather"),
    model: "text-embedding-3-large",
  });
  // TC-430-042 (live half): identical content under two types — only the
  // weight can order them.
  const identicalContent = "solar panels convert sunlight into electricity efficiently";
  const identicalVector = await realEmbed(identicalContent);
  await insertMemoryRow(novaPool, {
    sourceType: "lesson",
    sourceId: "L-ident",
    content: identicalContent,
    embedding: identicalVector,
    model: "snowflake-arctic-embed2",
  });
  await insertMemoryRow(novaPool, {
    sourceType: "entity_fact",
    sourceId: "EF-ident",
    content: identicalContent,
    embedding: identicalVector,
    model: "snowflake-arctic-embed2",
  });

  // ── Peer corpora for the concurrency restore (item 2) ──
  for (const [pool, rows] of [
    [seedPools[1], ["newhart marker row about mountain climbing techniques", "newhart marker row about tea cultivation"]],
    [seedPools[2], ["graybeard marker row about rust compiler internals", "graybeard marker row about solar flares"]],
  ] as Array<[AgentPoolLike, string[]]>) {
    for (const [i, content] of rows.entries()) {
      await insertMemoryRow(pool, {
        sourceType: "lesson",
        sourceId: `L-${i}`,
        content,
        embedding: await realEmbed(content),
        model: "snowflake-arctic-embed2",
      });
    }
  }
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
    `SELECT count(*)::int AS n FROM pg_database WHERE datname LIKE 'nova_mind_430_c5_%'`
  );
  await adminPool.end();
  expect(Number(rows[0]?.n ?? -1)).toBe(0);
}, 120_000);

function makeRegistry(
  agentDatabases: Record<string, { database: string }>,
  memory_type_priorities?: Record<string, number>
): AgentDbRegistry {
  const factory: PoolFactory = async (overrides) =>
    (await createPool(overrides)) as unknown as AgentPoolLike;
  const registry = new AgentDbRegistry({
    config: normalizePluginConfig({
      databaseDefaults: { host: SOCKET_HOST },
      agentDatabases,
      ...(memory_type_priorities ? { memory_type_priorities } : {}),
    }),
    poolFactory: factory,
    logger: { warn: vi.fn(), debug: vi.fn() },
  });
  registries.push(registry);
  return registry;
}

const operator: MemoryCallerAuthority = { kind: "operator" };

/** Open an agent-wide (operator) provider handle bound to the engine. */
async function openOperatorHandle(
  registry: AgentDbRegistry,
  agentId: string
): Promise<Record<string, any>> {
  const capability = buildMemoryCapability({
    registry,
    config: normalizePluginConfig({}),
  });
  const { provider } = await (
    capability as unknown as {
      providerRuntime: { open: (p: unknown) => Promise<{ provider: Record<string, any> }> };
    }
  ).providerRuntime.open({ agentId, context: { authority: operator } });
  return provider;
}

describe("nova-mind-memory C5b: live engine against real DDL + real Ollama", () => {
  it(
    "migration 090's verified backfill labels the pre-migration row (applied via psql like production)",
    async () => {
      const pool = seedPools[0];
      const result = await pool.query(
        `SELECT embedding_model FROM memory_embeddings WHERE source_id = 'L-pre'`
      );
      // Dimension-verified backfill: this row is a real 1024-dim vector,
      // so it carries the label; a blind label could not be distinguished
      // from a verified one by this row alone — the foreign-model test
      // below is the one that proves the gate.
      expect(result.rows[0]?.embedding_model).toBe("snowflake-arctic-embed2");
    },
    30_000
  );

  it(
    "TC-430-034: the real client embeds with the single supported model at 1024 dims",
    async () => {
      const vector = await embedQuery("connectivity probe for the c5b suite");
      expect(vector.length).toBe(1024);
    },
    30_000
  );

  it(
    "TC-430-035: the foreign-model row never surfaces; the warning names it; health degrades",
    async () => {
      const registry = makeRegistry({ nova: { database: DB.nova } });
      const outcome = await searchMemory({
        registry,
        agentId: "nova",
        query: "ordinary sentence about weather",
        config: normalizePluginConfig({}),
      });
      // The foreign row's own content must NOT appear even for a query
      // semantically near its (real) vector.
      expect(outcome.results.map((h) => h.snippet)).not.toContain(
        "foreign model row that must never surface in results"
      );
      expect(outcome.warning).toMatch(/1 row\(s\) embedded with a different model/);
      expect(outcome.warning).toContain("L-foreign");
      expect(registry.health().details.agents.nova.reason).toBe("mixed_embedding_model");
    },
    60_000
  );

  it(
    "TC-430-036: embedding service down -> keyword-only partial with a top-level warning (live)",
    async () => {
      // Dead endpoint via the override config — no secret, instant refusal.
      const tmpConfigDir = join(os.tmpdir(), `nmm-c5b-${process.pid}`);
      mkdirSync(tmpConfigDir, { recursive: true });
      const configPath = join(tmpConfigDir, "embedding-config.json");
      writeFileSync(
        configPath,
        JSON.stringify({
          provider: "ollama",
          model: "snowflake-arctic-embed2",
          base_url: "http://localhost:59999",
          dimensions: 1024,
        })
      );
      process.env.EMBEDDING_CONFIG_PATH_OVERRIDE = configPath;
      try {
        // Runs against newhart's database: it carries no foreign-model row,
        // so the embedding_unavailable note is what health reports (the
        // nova DB would legitimately overwrite it with the integrity note).
        const registry = makeRegistry({ newhart: { database: DB.nh } });
        const outcome = await searchMemory({
          registry,
          agentId: "newhart",
          query: "mountain climbing",
          config: normalizePluginConfig({}),
        });
        // Keyword half served the hit; vector half explicitly skipped.
        expect(outcome.results.length).toBeGreaterThanOrEqual(1);
        expect(outcome.results[0].snippet).toMatch(/newhart/);
        expect(outcome.warning).toMatch(/vector search skipped/);
        expect(registry.health().details.agents.newhart.reason).toBe("embedding_unavailable");
      } finally {
        delete process.env.EMBEDDING_CONFIG_PATH_OVERRIDE;
        rmSync(tmpConfigDir, { recursive: true, force: true });
      }
    },
    60_000
  );

  it(
    "TC-430-040: a keyword-only match (vector distant) still surfaces",
    async () => {
      const registry = makeRegistry({ nova: { database: DB.nova } });
      const outcome = await searchMemory({
        registry,
        agentId: "nova",
        query: "unique-rare-token-42",
        config: normalizePluginConfig({}),
      });
      expect(
        outcome.results.some((h) => h.snippet.includes("unique-rare-token-42"))
      ).toBe(true);
    },
    60_000
  );

  it(
    "TC-430-041: a vector-only match (no shared stems) still surfaces",
    async () => {
      const registry = makeRegistry({ nova: { database: DB.nova } });
      const outcome = await searchMemory({
        registry,
        agentId: "nova",
        query: "how to stay composed under pressure",
        config: normalizePluginConfig({}),
      });
      expect(
        outcome.results.some((h) => h.snippet.includes("equanimity"))
      ).toBe(true);
    },
    60_000
  );

  it(
    "TC-430-084: a null-embedding row surfaces via the keyword half without crashing",
    async () => {
      const registry = makeRegistry({ nova: { database: DB.nova } });
      const outcome = await searchMemory({
        registry,
        agentId: "nova",
        query: "xylophone",
        config: normalizePluginConfig({}),
      });
      expect(outcome.results.some((h) => h.snippet.includes("xylophone"))).toBe(true);
    },
    60_000
  );

  it(
    "TC-430-092: live hits carry the full output contract shape",
    async () => {
      const registry = makeRegistry({ nova: { database: DB.nova } });
      const outcome = await searchMemory({
        registry,
        agentId: "nova",
        query: "solar panels convert sunlight",
        config: normalizePluginConfig({}),
      });
      expect(outcome.results.length).toBeGreaterThan(0);
      for (const hit of outcome.results) {
        expect(hit.path).toMatch(/^[a-z_]+:[A-Za-z0-9_-]+$/);
        expect(typeof hit.snippet).toBe("string");
        expect(hit.score).toBeGreaterThan(0);
        expect(hit.startLine).toBe(1);
        expect(hit.endLine).toBe(1);
        expect(hit.corpus).toBe("memory");
      }
      expect(outcome.corpusOutcomes.memory).toBe("ok");
    },
    60_000
  );

  it(
    "TC-430-042 (live half): live config weights flip the order of identical-relevance rows",
    async () => {
      const lessonFirst = makeRegistry(
        { nova: { database: DB.nova } },
        { lesson: 3.0, entity_fact: 1.0 }
      );
      const factFirst = makeRegistry(
        { nova: { database: DB.nova } },
        { lesson: 0.5, entity_fact: 2.0 }
      );
      const query = "solar panels convert sunlight into electricity efficiently";
      const a = await searchMemory({
        registry: lessonFirst, agentId: "nova", query,
        config: normalizePluginConfig({ memory_type_priorities: { lesson: 3.0, entity_fact: 1.0 } }),
      });
      const b = await searchMemory({
        registry: factFirst, agentId: "nova", query,
        config: normalizePluginConfig({ memory_type_priorities: { lesson: 0.5, entity_fact: 2.0 } }),
      });
      const topA = a.results[0]?.path;
      const topB = b.results[0]?.path;
      // Identical content => identical relevance => only the weight orders.
      expect(topA?.startsWith("lesson:")).toBe(true);
      expect(topB?.startsWith("entity_fact:")).toBe(true);
    },
    60_000
  );

  it(
    "TC-430-101 (live): every corpus value honoured or rejected against the live engine",
    async () => {
      const registry = makeRegistry({ nova: { database: DB.nova } });
      const base = {
        registry,
        agentId: "nova",
        query: "solar panels",
        config: normalizePluginConfig({}),
      } as const;
      // C5c flip (disclosed): sessions is now SERVED, so corpus=all runs
      // the sessions query too — which needs the channel_transcripts tables
      // these memory-only fixtures don't carry.  Both the sessions corpus
      // and corpus=all are asserted in the c5c live suite against the real
      // migration-067 DDL; here only the table-free corpora run.
      const wiki = await searchMemory({ ...base, corpus: "wiki" });
      expect(wiki.corpusOutcomes.wiki).toBe("not-registered");
      const memory = await searchMemory({ ...base, corpus: "memory" });
      expect(memory.corpusOutcomes.memory).toBe("ok");
    },
    60_000
  );

  it(
    "C5b item 2: agent-wide engine search under CONCURRENCY — three agents, zero cross-agent rows",
    async () => {
      const registry = makeRegistry({
        nova: { database: DB.nova },
        newhart: { database: DB.nh },
        graybeard: { database: DB.gb },
      });
      const handles = await Promise.all([
        openOperatorHandle(registry, "nova"),
        openOperatorHandle(registry, "newhart"),
        openOperatorHandle(registry, "graybeard"),
      ]);

      // 5 concurrent rounds x 3 agents through the full stack: provider
      // handle -> engine -> real embedder -> per-agent pools.
      const rounds = Array.from({ length: 5 }, () =>
        Promise.all([
          handles[0].search({ query: "marker row" }),
          handles[1].search({ query: "marker row" }),
          handles[2].search({ query: "marker row" }),
        ])
      );
      const results = await Promise.all(rounds);
      for (const [novaRes, nhRes, gbRes] of results) {
        // The cross-agent guarantee, stated as exclusions: NO response
        // ever contains another agent's markers.  (nova's corpus holds
        // several fixture rows beyond the marker set, so its positive
        // pattern is "no peer markers" rather than a fixed list.)
        for (const hit of novaRes.hits) {
          expect(hit.excerpt).not.toMatch(/newhart|graybeard/);
        }
        for (const hit of nhRes.hits) {
          expect(hit.excerpt).toMatch(/newhart/);
          expect(hit.excerpt).not.toMatch(/graybeard/);
        }
        for (const hit of gbRes.hits) {
          expect(hit.excerpt).toMatch(/graybeard/);
          expect(hit.excerpt).not.toMatch(/newhart/);
        }
        // The peer corpora are pure: exact counts, own markers only.
        expect(nhRes.hits.length).toBe(2);
        expect(gbRes.hits.length).toBe(2);
      }
    },
    120_000
  );
});
