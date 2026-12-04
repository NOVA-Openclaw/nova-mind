import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import * as os from "os";
import { readFileSync } from "fs";
import { join } from "path";
import { execFile } from "child_process";
import { promisify } from "util";

/**
 * C5c LIVE tests: corpus=sessions served from channel_transcripts against
 * the REAL migration-067 DDL (channel_sessions + channel_transcripts,
 * sliced from memory/migrations/067_*.sql at the entity_facts marker — the
 * same slice the C4b suite proved) plus the memory_embeddings DDL for the
 * corpus=all merge.  Throwaway nova_mind_430_c5_* DBs under the C3b
 * guardrails: pre-sweep, afterAll drop, in-suite count=0, statement_timeout
 * on every connection, migration 090 applied via the psql CLI exactly as
 * agent-install.sh:1027 does, no template/role changes, no production
 * writes, no secrets (peer-auth unix socket).
 *
 * Fixture-value derivations (all literals explained):
 * - Session keys "agent:nova:discord:channel:AAA"/"BBB" — the same
 *   two-conversation pair the C4 suites use, so audience-scoping semantics
 *   are consistent across chunks.
 * - Contents mention "telescope optics" (AAA) and "tea ceremonies" (BBB) —
 *   dictionary-distinct stems, so a keyword query provably hits one
 *   conversation only.
 * - The memory-corpus row also mentions "telescope" so corpus=all must
 *   return hits from BOTH corpora for one query.
 */

import {
  AgentDbRegistry,
  normalizePluginConfig,
  createPool,
  searchMemory,
  type AgentPoolLike,
  type PoolFactory,
} from "../src/index.ts";

const execFileAsync = promisify(execFile);
const SOCKET_HOST = "/var/run/postgresql";
const PREFIX = `nova_mind_430_c5_c${process.pid.toString(36)}${Date.now()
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

/** migration-067 channel DDL, sliced at the entity_facts marker (C4b). */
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

/** memory_embeddings DDL from database/schema.sql (C5b slice). */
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
  // Migration 090 via the psql CLI — agent-install.sh:1027's exact pattern.
  await execFileAsync("psql", [
    `host=${SOCKET_HOST} dbname=${DB_NAME}`,
    "-v",
    "ON_ERROR_STOP=1",
    "-f",
    join(import.meta.dirname, "..", "database", "migrations", "090_memory_embeddings_model.sql"),
  ]);

  // Two conversations, dictionary-distinct contents.
  const sessions: Array<{ key: string; chat: string; rows: string[] }> = [
    {
      key: "agent:nova:discord:channel:AAA",
      chat: "channel:AAA",
      rows: [
        "session transcript about telescope optics calibration",
        "session transcript continuing telescope mirror alignment",
      ],
    },
    {
      key: "agent:nova:discord:channel:BBB",
      chat: "channel:BBB",
      rows: ["session transcript about traditional tea ceremonies"],
    },
  ];
  for (const conversation of sessions) {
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

  // One memory-corpus row sharing a stem with AAA so corpus=all must merge.
  const embedResult = await pool.query(
    `SELECT id FROM memory_embeddings LIMIT 0` // shape check only
  );
  expect(embedResult).toBeDefined();
  // Embed through the REAL local Ollama (read-only compute).
  const { embedQuery } = await import("../src/embedding.js");
  const vector = await embedQuery("memory record about telescope maintenance");
  await pool.query(
    `INSERT INTO memory_embeddings (source_type, source_id, content, embedding, embedding_model) ` +
      `VALUES ($1, $2, $3, $4::vector, $5)`,
    ["lesson", "L-1", "memory record about telescope maintenance", `[${vector.join(",")}]`, "snowflake-arctic-embed2"]
  );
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
function conversationScope(sessionKey: string) {
  return { kind: "conversation", sessionKey } as const;
}

describe("nova-mind-memory C5c: corpus=sessions from channel_transcripts (live)", () => {
  it(
    "owner-private scope: agent-wide sessions served, keyword half, vector half states itself skipped",
    async () => {
      const registry = makeRegistry();
      const outcome = await searchMemory({
        registry,
        agentId: "nova",
        query: "telescope",
        corpus: "sessions",
        scope: AGENT_WIDE,
        config: normalizePluginConfig({}),
      });
      expect(outcome.corpusOutcomes.sessions).toBe("ok");
      // Both conversations' telescope/tea rows are in scope agent-wide.
      const snippets = outcome.results.map((h) => h.snippet);
      expect(snippets.some((s) => s.includes("telescope optics"))).toBe(true);
      expect(snippets.some((s) => s.includes("tea ceremonies"))).toBe(false);
      // Every hit is a sessions hit with the shared path builder.
      for (const hit of outcome.results) {
        expect(hit.corpus).toBe("sessions");
        expect(hit.path).toMatch(/^channel_transcripts:\d+$/);
      }
      // The live schema has NO transcript embedding column — the result
      // must SAY the vector half was skipped (which half ran).
      expect(outcome.sessionsVectorHalf).toBe("skipped-no-transcript-embeddings");
      expect(outcome.warning).toBeUndefined();
    },
    60_000
  );

  it(
    "conversation scope: only the audience's own session is served (C4 rules)",
    async () => {
      const registry = makeRegistry();
      const bbb = await searchMemory({
        registry,
        agentId: "nova",
        query: "tea",
        corpus: "sessions",
        scope: conversationScope("agent:nova:discord:channel:BBB"),
        config: normalizePluginConfig({}),
      });
      expect(bbb.results.length).toBe(1);
      expect(bbb.results[0].snippet).toContain("tea ceremonies");

      // AAA's rows must never leak into BBB's scope, and vice versa.
      const aaa = await searchMemory({
        registry,
        agentId: "nova",
        query: "tea",
        corpus: "sessions",
        scope: conversationScope("agent:nova:discord:channel:AAA"),
        config: normalizePluginConfig({}),
      });
      expect(aaa.results.length).toBe(0);
      expect(aaa.corpusOutcomes.sessions).toBe("ok"); // empty, not failed
    },
    60_000
  );

  it(
    "corpus=all merges the memory corpus and sessions, with both outcomes ok",
    async () => {
      const registry = makeRegistry();
      const outcome = await searchMemory({
        registry,
        agentId: "nova",
        query: "telescope",
        corpus: "all",
        scope: AGENT_WIDE,
        config: normalizePluginConfig({}),
      });
      expect(outcome.corpusOutcomes).toEqual({
        memory: "ok",
        sessions: "ok",
        wiki: "not-registered",
      });
      // Both corpora answered the same query.
      expect(outcome.results.some((h) => h.corpus === "memory")).toBe(true);
      expect(outcome.results.some((h) => h.corpus === "sessions")).toBe(true);
      // Merged best-score-first ordering.
      const scores = outcome.results.map((h) => h.score);
      expect([...scores].sort((a, b) => b - a)).toEqual(scores);
    },
    60_000
  );

  it(
    "a non-matching sessions query returns an honest empty with outcome ok",
    async () => {
      const registry = makeRegistry();
      const outcome = await searchMemory({
        registry,
        agentId: "nova",
        query: "defenestration",
        corpus: "sessions",
        scope: AGENT_WIDE,
        config: normalizePluginConfig({}),
      });
      expect(outcome.results).toEqual([]);
      expect(outcome.corpusOutcomes.sessions).toBe("ok");
      expect(outcome.warning).toBeUndefined();
    },
    60_000
  );
});
