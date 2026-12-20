/**
 * C10a LIVE tests: the tools-arm flush against REAL DDL — memory_embeddings
 * (schema.sql) + migration 095 (nova_flush_notes) — on a throwaway
 * nova_mind_430_c10_* database, applied via psql (the installer path).
 *
 * Covered:
 * - TC-430-062 (live): flushed content is searchable through memory_search
 *   in a fresh session — embedded (vector+keyword halves) AND keyword-only
 *   (NULL embedding, the stated degradation).
 * - TC-430-061 (live): a retried flush (same derived flushId) inserts
 *   nothing — the UNIQUE(flush_id) dedupe.
 * - TC-430-064 (live): an unreachable DB at flush time is a clean
 *   unavailable result; compaction-side logic (the tool) never sees a throw.
 * - Audience lineage: agent_id + session_key recorded from the compacting
 *   session.
 *
 * Derivations: the embedder is INJECTED (deterministic fake) — the real
 * snowflake client against live Ollama is already proven by the C5b live
 * suite; here the fake keeps the SQL paths under test hermetic.
 */

import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";

/**
 * #869 (disclosed assertion-edit helper): unwrap the host's AgentToolResult
 * envelope — { content: [{ type: "text", text }], details } — from a tool
 * execute() result.  Asserts the full host contract (exactly the two keys,
 * iterable non-empty text blocks, JSON round-trip deep-equals details) so
 * migrated assertions run against the real payload.  Mirrors
 * TEST-CASES-ISSUE-869.md §3.
 */
function expectAgentToolResult<T extends Record<string, unknown>>(res: unknown): T {
  expect(res).toBeTruthy();
  expect(typeof res).toBe("object");
  const envelope = res as { content?: unknown; details?: unknown };
  expect(Object.keys(envelope).sort()).toEqual(["content", "details"]);
  expect(Array.isArray(envelope.content)).toBe(true);
  const blocks = [...(envelope.content as Array<{ type: unknown; text: unknown }>)];
  expect(blocks.length).toBeGreaterThanOrEqual(1);
  expect(blocks[0].type).toBe("text");
  expect(typeof blocks[0].text).toBe("string");
  const parsed = JSON.parse(blocks[0].text as string);
  expect(parsed).toEqual(envelope.details);
  return envelope.details as T;
}
import * as os from "os";
import { join } from "path";
import { execFile } from "child_process";
import { promisify } from "util";
import { applyRealDdl } from "./helpers/real-ddl.js";
import {
  AgentDbRegistry,
  normalizePluginConfig,
  createPool,
  searchMemory,
  persistFlushNote,
  createMemoryFlushSaveTool,
  getMemoryRecord,
} from "../src/index.ts";
import { resolveFlushPlan } from "../src/capability.ts";
import { AGENT_WIDE } from "../src/audience.ts";

const execFileAsync = promisify(execFile);
const SOCKET_HOST = "/var/run/postgresql";
const PREFIX = `nova_mind_430_c10_${process.pid.toString(36)}${Date.now().toString(36).slice(-4)}`;
const DB_NAME = `${PREFIX}_nova`;
const DEAD_DB = `${PREFIX}_dead`;

let adminPool: ReturnType<typeof createPool> extends Promise<infer P> ? P : never;
const seedPools: Array<Awaited<ReturnType<typeof createPool>>> = [];
const registries: AgentDbRegistry[] = [];

/** A deterministic fake embedder: 4 dims, stable per text. */
const fakeEmbed = async (text: string): Promise<number[]> => {
  const dims = 1024;
  const out = new Array<number>(dims).fill(0);
  for (let i = 0; i < text.length; i++) out[i % dims] += (text.charCodeAt(i) % 7) / 10;
  return out;
};

beforeAll(async () => {
  adminPool = (await createPool({
    database: "postgres",
    host: SOCKET_HOST,
    user: os.userInfo().username,
  })) as never;
  const adminQuery = async (sql: string) => ((await adminPool.query(sql)).rows ?? []) as Record<string, unknown>[];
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
  })) as unknown as Awaited<ReturnType<typeof createPool>>;
  seedPools.push(pool);

  // REAL DDL: memory_embeddings (schema.sql — the search corpus) plus
  // migration 095 (nova_flush_notes), applied via psql exactly as the
  // installer does.
  await applyRealDdl({
    database: DB_NAME,
    host: SOCKET_HOST,
    objects: ["memory_embeddings"],
    migrations: ["095_flush_notes.sql"],
  });
}, 180_000);

afterEach(async () => {
  for (const registry of registries) await registry.closeAll();
  registries.length = 0;
});

afterAll(async () => {
  for (const pool of seedPools) await pool.end();
  const adminQuery = async (sql: string) => ((await adminPool.query(sql)).rows ?? []) as Record<string, unknown>[];
  await adminQuery(`DROP DATABASE IF EXISTS "${DB_NAME}" WITH (FORCE)`);
  await adminQuery(`DROP DATABASE IF EXISTS "${DEAD_DB}" WITH (FORCE)`);
  const rows = await adminQuery(
    `SELECT count(*)::int AS n FROM pg_database WHERE datname LIKE '${PREFIX}%'`
  );
  await adminPool.end();
  expect(Number(rows[0]?.n ?? -1)).toBe(0);
}, 120_000);

function makeRegistry(): AgentDbRegistry {
  const factory = async (overrides: unknown) =>
    (await createPool(overrides as Record<string, unknown>)) as unknown as AgentPoolLike;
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

describe("nova-mind-memory C10a live: tools-arm flush against real DDL", () => {
  it(
    "TC-430-020/060 (live): the resolver's plan persists through OUR tool names (tools arm, never a file path)",
    async () => {
      const plan = await resolveFlushPlan();
      expect(plan).not.toBeNull();
      expect(plan!.persistenceToolNames).toEqual(["memory_flush_save"]);
      expect(plan!.lookupToolNames).toEqual(["memory_search", "memory_get"]);
      // No workspace file target on a tools plan.
      expect(JSON.stringify(plan)).not.toMatch(/relativePath/);
    },
    30_000
  );

  it(
    "TC-430-061/062 (live): a flushed note lands with lineage, dedupes on a retried flushId, and is searchable via memory_search",
    async () => {
      const registry = makeRegistry();
      const pool = seedPools[0];
      const flushId = "c10a-flush-1";
      const notes =
        "Pre-compaction context: decided the mirror alignment procedure " +
        "waits for the lunar calendar; open thread: telescope optics " +
        "calibration schedule needs I)ruid's confirmation.";

      const saved = await persistFlushNote({
        registry,
        agentId: "nova",
        sessionKey: "agent:nova:discord:channel:C10",
        flushId,
        notes,
        deps: { embedFn: fakeEmbed },
      });
      expect(saved.status).toBe("saved");

      // Lineage: agent + session that compacted (the audience root).
      const row = await pool.query(
        `SELECT agent_id, session_key, flush_id, embedding IS NOT NULL AS embedded,
                embedding_model FROM nova_flush_notes WHERE flush_id = $1`,
        [flushId]
      );
      expect(row.rows?.length).toBe(1);
      expect(String(row.rows?.[0]?.agent_id)).toBe("nova");
      expect(String(row.rows?.[0]?.session_key)).toBe("agent:nova:discord:channel:C10");
      expect(row.rows?.[0]?.embedded).toBe(true);
      expect(String(row.rows?.[0]?.embedding_model)).toBe("snowflake-arctic-embed2");

      // TC-430-061: the RETRY (same derived flushId) inserts nothing.
      const retried = await persistFlushNote({
        registry,
        agentId: "nova",
        sessionKey: "agent:nova:discord:channel:C10",
        flushId, // host derives it deterministically per compaction
        notes: notes + " (retry payload differs — dedupe must still hold)",
        deps: { embedFn: fakeEmbed },
      });
      expect(retried.status).toBe("skipped");
      expect(retried.reason).toBe("duplicate flush id");
      const count = await pool.query(
        `SELECT count(*)::int AS n FROM nova_flush_notes WHERE flush_id = $1`,
        [flushId]
      );
      expect(Number(count.rows?.[0]?.n)).toBe(1);

      // TC-430-062: searchable through memory_search (memory corpus),
      // fresh registry = fresh session reading back the flushed content.
      const fresh = makeRegistry();
      const results = await searchMemory({
        registry: fresh,
        agentId: "nova",
        query: "telescope optics calibration schedule",
        corpus: "memory",
        config: normalizePluginConfig({
          memory_type_priorities: { lesson: 3.0 },
        }),
        deps: { embedFn: fakeEmbed },
      });
      // SearchHit shape (search.ts:43-50): path = "<source_type>:<source_id>".
      const hit = results.results.find(
        (r: { path?: string }) => r.path === `flush_note:${flushId}`
      );
      expect(hit).toBeDefined();
      expect(String(hit!.snippet)).toContain("lunar calendar");
    },
    60_000
  );

  it(
    "D9 (nova-mind#860, TC-430-062/096 live): memory_search's flush_note path ROUND-TRIPS through memory_get — ok, matching text, deterministic render",
    async () => {
      const registry = makeRegistry();
      const pool = seedPools[0];
      const flushId = "c10a-d9-roundtrip";
      const notes =
        "Pre-compaction context: the D9 round-trip note — deciding whether " +
        "to keep the aurora watch schedule through the winter months.";
      const saved = await persistFlushNote({
        registry,
        agentId: "nova",
        sessionKey: "agent:nova:discord:channel:D9",
        flushId,
        notes,
        deps: { embedFn: fakeEmbed },
      });
      expect(saved.status).toBe("saved");

      // 1. memory_search surfaces it with path flush_note:<flush_id>.
      const results = await searchMemory({
        registry,
        agentId: "nova",
        query: "aurora watch schedule round-trip",
        corpus: "memory",
        config: normalizePluginConfig({}),
        deps: { embedFn: fakeEmbed },
      });
      const hit = results.results.find(
        (r: { path?: string }) => r.path === `flush_note:${flushId}`
      );
      expect(hit).toBeDefined();

      // 2. The RETURNED path goes straight into memory_get — status ok
      //    (before D9 the get side queried only memory_embeddings and
      //    returned not_found for the very path search had handed out).
      const got = await getMemoryRecord({
        registry,
        agentId: "nova",
        path: hit!.path,
        scope: AGENT_WIDE,
      });
      expect(got.status).toBe("ok");
      expect(String(got.text)).toContain("D9 round-trip note");
      // Deterministic 4-line header + content, byte-stable across calls.
      const again = await getMemoryRecord({
        registry,
        agentId: "nova",
        path: hit!.path,
        scope: AGENT_WIDE,
      });
      expect(String(again.text)).toBe(String(got.text));

      // 3. Conversation scope is DENIED a flush note (unmarked corpus —
      //    the F1 rule), as a clean not_found, never content.
      const denied = await getMemoryRecord({
        registry,
        agentId: "nova",
        path: hit!.path,
        scope: {
          kind: "conversation",
          agentId: "nova",
          sessionKey: "agent:nova:discord:channel:D9",
        },
        corpus: "all",
      });
      expect(denied.status).toBe("not_found");
      expect(JSON.stringify(denied)).not.toContain("D9 round-trip");

      // 4. A foreign flush id is a clean not_found (no existence leak).
      const missing = await getMemoryRecord({
        registry,
        agentId: "nova",
        path: `flush_note:${flushId}-no-such`,
        scope: AGENT_WIDE,
      });
      expect(missing.status).toBe("not_found");
      void pool;
    },
    60_000
  );

  it(
    "TC-430-062 (keyword-only half): a NULL-embedding flush note still surfaces via the keyword half",
    async () => {
      const pool = seedPools[0];
      // The stated degradation: embedding service down at flush time.
      const registry = makeRegistry();
      const result = await persistFlushNote({
        registry,
        agentId: "nova",
        sessionKey: "agent:nova:discord:channel:C10",
        flushId: "c10a-flush-kw",
        notes: "The unikernel flavourboard snapshot decision was recorded pre-compaction.",
        deps: {
          embedFn: async () => {
            throw new Error("embedding service unreachable");
          },
        },
      });
      // Persisted anyway — keyword-only coverage, never a blocked flush.
      expect(result.status).toBe("saved");
      const row = await pool.query(
        `SELECT embedding IS NULL AS kw_only FROM nova_flush_notes WHERE flush_id = 'c10a-flush-kw'`
      );
      expect(row.rows?.[0]?.kw_only).toBe(true);

      const hits = await searchMemory({
        registry: makeRegistry(),
        agentId: "nova",
        query: "flavourboard snapshot decision",
        corpus: "memory",
        config: normalizePluginConfig({}),
        deps: { embedFn: fakeEmbed },
      });
      const hit = hits.results.find(
        (r: { path?: string }) => r.path === "flush_note:c10a-flush-kw"
      );
      expect(hit).toBeDefined();
    },
    60_000
  );

  it(
    "TC-430-064 (live): an unreachable DB at flush time is a clean failure — the tool result carries it, nothing throws",
    async () => {
      // A registry pointed at a database that does not exist: every
      // connection attempt fails = the flush-time outage, exactly.
      const registry = new AgentDbRegistry({
        config: normalizePluginConfig({
          databaseDefaults: { host: SOCKET_HOST },
          agentDatabases: { nova: { database: `${PREFIX}_does_not_exist` } },
        }),
        poolFactory: async (overrides: unknown) =>
          (await createPool(overrides as Record<string, unknown>)) as unknown as AgentPoolLike,
        logger: { warn: vi.fn(), debug: vi.fn() },
      });
      registries.push(registry);
      const tool = createMemoryFlushSaveTool({
        registry,
        ctx: {
          agentId: "nova",
          sessionKey: "agent:nova:main",
          memoryFlush: { flushId: "c10a-dead" },
        },
      });
      // Never a rejection: a clean error result the host logs; compaction
      // is NOT blocked (TC-430-064's pass condition).  #869 (disclosed
      // assertion edit): unwrap the { content, details } envelope first;
      // the original domain assertions move onto `details` unchanged.
      const details = expectAgentToolResult<{ status: string; error?: string }>(
        await tool.execute("t-dead", { notes: "pre-compaction note" })
      );
      expect(details.status).toBe("error");
      // The stable prefix is the contract: a CLEAN contained failure the
      // host logs and skips (the driver detail behind it varies).
      expect(String(details.error)).toMatch(/database unavailable at flush time/);
    },
    60_000
  );
});