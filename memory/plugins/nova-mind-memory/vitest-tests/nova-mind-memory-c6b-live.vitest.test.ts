import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import * as os from "os";
import { readFileSync } from "fs";
import { join } from "path";
import { execFile } from "child_process";
import { promisify } from "util";

/**
 * C6b LIVE tests: memory_get round-trips against the REAL DDL
 * (memory_embeddings from database/schema.sql + migration 090 via the psql
 * CLI + the migration-067 channel tables) on throwaway nova_mind_430_c6_*
 * DBs under the C3b guardrails.  Real Ollama embeds the seeded rows
 * (read-only compute).
 *
 * Fixture-value derivations (all literals explained):
 * - Three memory rows with DISTINCT contents sharing the stem "calibration"
 *   so a real ranked search returns them in a stable order whose 2nd/3rd
 *   positions exercise TC-430-097 (non-top round-trips).
 * - Session pair AAA/BBB with "telescope"/"tea" — the C4/C5c conversation
 *   vocabulary, so scoping assertions mean the same thing across chunks.
 * - from=1/lines=1 windows — the minimal citation window for the
 *   `Source: <path>#1` round-trip (TC-430-094).
 */

import {
  AgentDbRegistry,
  normalizePluginConfig,
  createPool,
  searchMemory,
  getMemoryRecord,
  parseMemoryPath,
  type AgentPoolLike,
  type PoolFactory,
} from "../src/index.ts";

const execFileAsync = promisify(execFile);
const SOCKET_HOST = "/var/run/postgresql";
const PREFIX = `nova_mind_430_c6_${process.pid.toString(36)}${Date.now()
  .toString(36)
  .slice(-4)}`;
const DB_NAME = `${PREFIX}_full`;

let adminPool: AgentPoolLike;
const seedPools: AgentPoolLike[] = [];
let registries: AgentDbRegistry[] = [];

async function adminQuery(sql: string): Promise<Record<string, unknown>[]> {
  const result = await adminPool.query(sql);
  return result.rows ?? [];
}

function channelDdl(): string {
  const sql = readFileSync(
    join(import.meta.dirname, "..", "..", "..", "migrations", "067_channel_sessions_transcripts.sql"),
    "utf8"
  );
  const cut = sql.indexOf("entity_facts:");
  if (cut < 0) throw new Error("migration 067 marker not found");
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

function memoryEmbeddingsDdl(): string {
  const sql = readFileSync(
    join(import.meta.dirname, "..", "..", "..", "..", "database", "schema.sql"),
    "utf8"
  );
  const start = sql.indexOf("CREATE TABLE IF NOT EXISTS memory_embeddings");
  const end = sql.indexOf("CREATE TABLE IF NOT EXISTS memory_embeddings_archive");
  if (start < 0 || end < 0) throw new Error("memory_embeddings markers not found");
  return sql.slice(start, end);
}

/** Seeded memory rows: distinct contents, shared stem "calibration". */
const MEMORY_SEED = [
  { source_type: "lesson", source_id: "L-1", content: "calibration of the radio telescope primary mirror" },
  { source_type: "entity_fact", source_id: "EF-1", content: "calibration schedule follows the lunar calendar" },
  { source_type: "event", source_id: "EV-1", content: "calibration workshop held at the observatory" },
];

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

  await pool.query(memoryEmbeddingsDdl());
  await pool.query(channelDdl());
  await execFileAsync("psql", [
    `host=${SOCKET_HOST} dbname=${DB_NAME}`,
    "-v",
    "ON_ERROR_STOP=1",
    "-f",
    join(import.meta.dirname, "..", "database", "migrations", "090_memory_embeddings_model.sql"),
  ]);

  // Memory rows with REAL Ollama embeddings.
  const { embedQuery } = await import("../src/embedding.js");
  for (const row of MEMORY_SEED) {
    const vector = await embedQuery(row.content);
    await pool.query(
      `INSERT INTO memory_embeddings (source_type, source_id, content, embedding, embedding_model) ` +
        `VALUES ($1, $2, $3, $4::vector, $5)`,
      [row.source_type, row.source_id, row.content, `[${vector.join(",")}]`, "snowflake-arctic-embed2"]
    );
  }

  // Session pair.
  const conversations = [
    { key: "agent:nova:discord:channel:AAA", chat: "channel:AAA", rows: ["session transcript about telescope maintenance"] },
    { key: "agent:nova:discord:channel:BBB", chat: "channel:BBB", rows: ["session transcript about tea ceremonies"] },
  ];
  for (const conversation of conversations) {
    const inserted = await pool.query(
      `INSERT INTO channel_sessions (session_key, agent_id, provider, external_chat_id, chat_type, message_count) ` +
        `VALUES ($1, 'main', 'discord', $2, 'direct', $3) RETURNING id`,
      [conversation.key, conversation.chat, conversation.rows.length]
    );
    const sessionId = inserted.rows[0].id;
    for (const [i, content] of conversation.rows.entries()) {
      await pool.query(
        `INSERT INTO channel_transcripts (session_id, external_message_id, timestamp, role, content) ` +
          `VALUES ($1, $2, NOW(), 'user', $3)`,
        [sessionId, `seed-${i}`, content]
      );
    }
  }
}, 180_000);

afterEach(async () => {
  for (const registry of registries) await registry.closeAll();
  registries = [];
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

const AGENT_WIDE = { kind: "agent-wide" } as const;

describe("nova-mind-memory C6b: live memory_get round-trips (TC-430-094/096/097/098/099/100)", () => {
  it(
    "TC-430-096/097: every search hit round-trips, including the 2nd and 3rd ranked",
    async () => {
      const registry = makeRegistry();
      const search = await searchMemory({
        registry,
        agentId: "nova",
        query: "calibration",
        maxResults: 3,
        scope: AGENT_WIDE,
        config: normalizePluginConfig({}),
      });
      expect(search.results.length).toBe(3);
      // Every ranked position resolves to the SAME underlying row content
      // — content identity, not merely a plausible-looking result.
      for (const hit of search.results) {
        const got = await getMemoryRecord({
          registry,
          agentId: "nova",
          path: hit.path,
          scope: AGENT_WIDE,
        });
        expect(got.status).toBe("ok");
        const rendered = String(got.text);
        // The hit's snippet text appears verbatim inside the rendered
        // record — same row, not a sibling.
        expect(rendered).toContain(hit.snippet);
        expect(parseMemoryPath(hit.path).kind).toBe("memory");
      }
    },
    60_000
  );

  it(
    "TC-430-094: the citation window Source: <path>#1 round-trips through get",
    async () => {
      const registry = makeRegistry();
      const search = await searchMemory({
        registry,
        agentId: "nova",
        query: "calibration",
        scope: AGENT_WIDE,
        config: normalizePluginConfig({}),
      });
      const hit = search.results[0];
      // The literal contract format with this plugin's addressing scheme.
      const citation = `Source: ${hit.path}#${hit.startLine}`;
      expect(citation).toMatch(/^Source: [a-z_]+:[A-Za-z0-9_.-]+#1$/);
      const window = await getMemoryRecord({
        registry,
        agentId: "nova",
        path: hit.path,
        from: hit.startLine,
        lines: 1,
        scope: AGENT_WIDE,
      });
      expect(window.status).toBe("ok");
      expect(window.from).toBe(hit.startLine);
      expect(String(window.text)).toBe(`[type]: ${hit.path.split(":")[0]}`);
    },
    60_000
  );

  it(
    "session hits round-trip; conversation scope reads own rows only (live)",
    async () => {
      const registry = makeRegistry();
      const search = await searchMemory({
        registry,
        agentId: "nova",
        query: "telescope",
        corpus: "sessions",
        scope: AGENT_WIDE,
        config: normalizePluginConfig({}),
      });
      expect(search.results.length).toBeGreaterThanOrEqual(1);
      const sessionPath = search.results[0].path;
      expect(sessionPath).toMatch(/^channel_transcripts:\d+$/);

      // Round-trip agent-wide.
      const got = await getMemoryRecord({
        registry, agentId: "nova", path: sessionPath, scope: AGENT_WIDE,
      });
      expect(got.status).toBe("ok");
      expect(String(got.text)).toContain("telescope maintenance");

      // Own conversation: readable; foreign conversation: clean not_found
      // (existence not leaked) — the get-side twin of TC-430-024.
      const own = await getMemoryRecord({
        registry, agentId: "nova", path: sessionPath,
        scope: { kind: "conversation", sessionKey: "agent:nova:discord:channel:AAA" },
      });
      expect(own.status).toBe("ok");
      const foreign = await getMemoryRecord({
        registry, agentId: "nova", path: sessionPath,
        scope: { kind: "conversation", sessionKey: "agent:nova:discord:channel:BBB" },
      });
      expect(foreign.status).toBe("not_found");
      expect(foreign.warnings).toBeUndefined();
    },
    60_000
  );

  it(
    "TC-430-098: unknown well-formed paths are clean not_found (live)",
    async () => {
      const registry = makeRegistry();
      const result = await getMemoryRecord({
        registry, agentId: "nova", path: "lesson:L-does-not-exist", scope: AGENT_WIDE,
      });
      expect(result.status).toBe("not_found");
      expect(result.error).toBeUndefined();
      expect(result.warnings).toBeUndefined();
    },
    30_000
  );

  it(
    "TC-430-099/100 (live): traversal dies before any query; injection-shaped tokens stay bound",
    async () => {
      const registry = makeRegistry();
      const traversal = await getMemoryRecord({
        registry, agentId: "nova", path: "../../etc/passwd", scope: AGENT_WIDE,
      });
      expect(traversal).toMatchObject({ status: "error" });

      // A metacharacter-free SQL-word token is a bound parameter: it
      // queries, finds nothing, and never executes as SQL (the live table
      // would still exist if it had — the strongest proof is simply that
      // the lookup returns not_found and the database answers normally).
      const probe = await getMemoryRecord({
        registry, agentId: "nova", path: "x:DROP_TABLE", scope: AGENT_WIDE,
      });
      expect(probe.status).toBe("not_found");
      // The table still exists and serves reads — no injection executed.
      const healthy = await getMemoryRecord({
        registry, agentId: "nova", path: "lesson:L-1", scope: AGENT_WIDE,
      });
      expect(healthy.status).toBe("ok");
    },
    30_000
  );
});
