import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import * as os from "os";
import { readFileSync } from "fs";
import { join } from "path";

/**
 * C4b LIVE tests: TC-430-037 concurrency on REAL throwaway databases
 * (nova_mind_430_c4_*, created per run by role nova under the C3b
 * guardrails: pre-run sweep, afterAll drop with in-suite count=0,
 * statement_timeout via createPool, template1 only as the default template,
 * no role/ALTER ROLE changes, no production or peer DB connections).
 *
 * The databases are seeded with the REAL migration-067 DDL (channel_sessions
 * + channel_transcripts sliced from the repo's own migration file — cut at
 * the entity_facts marker, which a fresh throwaway DB cannot satisfy), so
 * the conversation probe runs against the actual schema, joins included.
 *
 * Fixture-value derivations (all literals explained):
 * - Content markers "nova-aaa-1..3"/"nova-bbb-1..2"/"nh-ccc-1..3"/
 *   "gb-ddd-1..2" — agent-prefixed so ANY cross-agent row in a response is
 *   detectable by prefix; row counts (3/2/3/2) are small distinct primes-ish
 *   values so a count mismatch cannot hide behind a duplicate.
 * - Session keys "agent:<agent>:discord:channel:<XXX>" — the real OpenClaw
 *   session-key shape; AAA/BBB are the same-agent conversation pair, CCC/DDD
 *   single conversations on the other agents.
 * - 15 concurrent searches (3 agents x 5 rounds) and 10 overlapping
 *   conversation calls — small but comfortably above the pool's ability to
 *   interleave connections (max 5 per pool), which is what makes
 *   cross-attribution observable if the isolation regressed.
 * - 5 concurrent same-agent opens — enough to expose a double-probe race
 *   with certainty if openForAgent lacked in-flight memoization.
 */

import {
  AgentDbRegistry,
  normalizePluginConfig,
  createPool,
  buildMemoryCapability,
  type AgentPoolLike,
  type PoolFactory,
  type MemoryCallerAuthority,
  type MemoryAudience,
} from "../src/index.ts";

const SOCKET_HOST = "/var/run/postgresql"; // peer-auth spelling (verified, C3b)
const PREFIX = `nova_mind_430_c4_${process.pid.toString(36)}${Date.now()
  .toString(36)
  .slice(-4)}`;

const DB = {
  nova: `${PREFIX}_nova`,
  nh: `${PREFIX}_nh`,
  gb: `${PREFIX}_gb`,
};

/** Seed layout per agent: session keys -> content markers. */
const SEED = {
  nova: [
    {
      sessionKey: "agent:nova:discord:channel:AAA",
      externalChatId: "channel:AAA",
      rows: ["nova-aaa-1", "nova-aaa-2", "nova-aaa-3"],
    },
    {
      sessionKey: "agent:nova:discord:channel:BBB",
      externalChatId: "channel:BBB",
      rows: ["nova-bbb-1", "nova-bbb-2"],
    },
  ],
  nh: [
    {
      sessionKey: "agent:newhart:discord:channel:CCC",
      externalChatId: "channel:CCC",
      rows: ["nh-ccc-1", "nh-ccc-2", "nh-ccc-3"],
    },
  ],
  gb: [
    {
      sessionKey: "agent:graybeard:discord:channel:DDD",
      externalChatId: "channel:DDD",
      rows: ["gb-ddd-1", "gb-ddd-2"],
    },
  ],
};

/** Database -> SEED layout key (nova/nh/gb are the seed-bucket names). */
const SEED_KEY_FOR_DB: Record<string, keyof typeof SEED> = {
  [DB.nova]: "nova",
  [DB.nh]: "nh",
  [DB.gb]: "gb",
};

let adminPool: AgentPoolLike;
const createdDatabases: string[] = [];
const seedPools: AgentPoolLike[] = [];
let registries: AgentDbRegistry[] = [];

async function adminQuery(sql: string, values?: unknown[]) {
  const result = await adminPool.query(sql, values);
  return result.rows ?? [];
}

async function sweepLeftovers(): Promise<void> {
  const rows = await adminQuery(
    `SELECT datname FROM pg_database WHERE datname LIKE 'nova_mind_430_c4_%'`
  );
  for (const row of rows) {
    await adminQuery(`DROP DATABASE IF EXISTS "${row.datname}" WITH (FORCE)`);
  }
}

/**
 * Apply the migration-067 DDL for the two channel tables.  Sliced from the
 * repo's own migration file at the entity_facts marker: a fresh throwaway
 * DB has no entity_facts table, so the full migration cannot apply — and
 * the tests must exercise the REAL DDL, not a hand-copied paraphrase.
 *
 * One documented deviation: the sender_entity_id column (FK to entities,
 * created by an EARLIER migration this throwaway DB does not carry) and its
 * index are stripped.  Neither is referenced by the concurrency probes;
 * keeping them would require dragging in the whole entities schema.
 */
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

/** Seed one agent database with its conversations and transcript rows. */
async function seedDatabase(name: string, layout: typeof SEED.nova): Promise<void> {
  const pool = (await createPool({
    database: name,
    host: SOCKET_HOST,
    user: os.userInfo().username,
  })) as unknown as AgentPoolLike;
  seedPools.push(pool);
  // Apply the real migration-067 channel DDL FIRST — one multi-statement
  // simple-protocol query (no parameters), exactly as psql would run it.
  await pool.query(channelDdl());
  for (const conversation of layout) {
    const sessionRows = await pool.query(
      `INSERT INTO channel_sessions (session_key, agent_id, provider, external_chat_id, chat_type, message_count) ` +
        `VALUES ($1, 'main', 'discord', $2, 'direct', $3) RETURNING id`,
      [conversation.sessionKey, conversation.externalChatId, conversation.rows.length]
    );
    const sessionId = sessionRows.rows[0].id;
    let seq = 0;
    for (const content of conversation.rows) {
      seq++;
      await pool.query(
        `INSERT INTO channel_transcripts (session_id, external_message_id, timestamp, role, content) ` +
          `VALUES ($1, $2, NOW(), 'user', $3)`,
        [sessionId, `seed-${seq}`, content]
      );
    }
  }
}

beforeAll(async () => {
  adminPool = (await createPool({
    database: "postgres",
    host: SOCKET_HOST,
    user: os.userInfo().username,
  })) as unknown as AgentPoolLike;

  await sweepLeftovers();

  for (const name of Object.values(DB)) {
    await adminQuery(`CREATE DATABASE "${name}"`); // default template1 (pgvector inherited)
    createdDatabases.push(name);
    await seedDatabase(name, SEED[SEED_KEY_FOR_DB[name]]);
  }
}, 120_000);

afterEach(async () => {
  for (const registry of registries) {
    await registry.closeAll();
  }
  registries = [];
});

afterAll(async () => {
  for (const pool of seedPools) {
    await pool.end();
  }
  for (const name of createdDatabases) {
    await adminQuery(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  }
  const rows = await adminQuery(
    `SELECT count(*)::int AS n FROM pg_database WHERE datname LIKE 'nova_mind_430_c4_%'`
  );
  await adminPool.end();
  expect(Number(rows[0]?.n ?? -1)).toBe(0);
}, 120_000);

/** Real-factory registry on the seeded databases, tracked for cleanup. */
function makeRegistry(
  config: Record<string, unknown>,
  factory?: PoolFactory
): AgentDbRegistry {
  const registry = new AgentDbRegistry({
    config: normalizePluginConfig(config),
    poolFactory:
      factory ??
      (async (overrides) =>
        (await createPool(overrides)) as unknown as AgentPoolLike),
    logger: { warn: vi.fn(), debug: vi.fn() },
  });
  registries.push(registry);
  return registry;
}

/** Open one caller-bound handle from the capability's provider runtime. */
async function openHandle(params: {
  registry: AgentDbRegistry;
  agentId: string;
  authority: MemoryCallerAuthority;
  assertCurrent?: () => void;
}): Promise<Record<string, any>> {
  const capability = buildMemoryCapability({ registry: params.registry });
  const { provider } = await (
    capability as unknown as {
      providerRuntime: { open: (p: unknown) => Promise<{ provider: Record<string, any> }> };
    }
  ).providerRuntime.open({
    agentId: params.agentId,
    context: {
      authority: params.authority,
      assertCurrent: params.assertCurrent,
    },
  });
  return provider;
}

/** Conversation authority for one agent+conversation (C5 note: agent-wide
 *  operator scope now runs the memory_embeddings engine, whose fixtures
 *  arrive with C5b — these concurrency tests exercise the conversation
 *  transcript surface, which is what cross-attribution was about anyway). */
function conversationAuthority(agentId: string, sessionKey: string): MemoryCallerAuthority {
  return { kind: "session", sessionKey, sandboxed: false, audience: { kind: "conversation", agentId, sessionKey } };
}
function conversationAudience(agentId: string, sessionKey: string): MemoryAudience {
  return { kind: "conversation", agentId, sessionKey };
}
const operator: MemoryCallerAuthority = { kind: "operator" };

describe("nova-mind-memory C4b: live concurrency (TC-430-037)", () => {
  it(
    "three agents searched concurrently: zero cross-agent rows, exact seed counts",
    async () => {
      const registry = makeRegistry({
        databaseDefaults: { host: SOCKET_HOST },
        agentDatabases: {
          nova: { database: DB.nova },
          newhart: { database: DB.nh },
          graybeard: { database: DB.gb },
        },
      });

      // Open all three handles concurrently (different agents — also
      // exercises concurrent pool creation across registries' entries).
      // C5 contract evolution: conversation audiences keep these on the
      // transcript surface (agent-wide would run the memory_embeddings
      // engine, whose live fixtures land with C5b).
      const [novaH, nhH, gbH] = await Promise.all([
        openHandle({ registry, agentId: "nova", authority: conversationAuthority("nova", "agent:nova:discord:channel:AAA") }),
        openHandle({ registry, agentId: "newhart", authority: conversationAuthority("newhart", "agent:newhart:discord:channel:CCC") }),
        openHandle({ registry, agentId: "graybeard", authority: conversationAuthority("graybeard", "agent:graybeard:discord:channel:DDD") }),
      ]);

      // 5 concurrent rounds x 3 agents = 15 overlapping agent-wide searches
      // through three separate per-agent pools.
      const rounds = Array.from({ length: 5 }, () =>
        Promise.all([novaH.search({}), nhH.search({}), gbH.search({})])
      );
      const results = await Promise.all(rounds);

      for (const [novaRes, nhRes, gbRes] of results) {
        const novaExcerpts = novaRes.hits.map((h: any) => h.excerpt);
        const nhExcerpts = nhRes.hits.map((h: any) => h.excerpt);
        const gbExcerpts = gbRes.hits.map((h: any) => h.excerpt);
        // Exact seeded counts, every row its own agent's marker.  nova's
        // conversation audience scopes to AAA only (3 rows — the agent-wide
        // 5-row variant moves to C5b's engine fixtures).
        expect(novaExcerpts.length).toBe(3);
        expect(nhExcerpts.length).toBe(3);
        expect(gbExcerpts.length).toBe(2);
        for (const excerpt of novaExcerpts) expect(excerpt).toMatch(/^nova-/);
        for (const excerpt of nhExcerpts) expect(excerpt).toMatch(/^nh-/);
        for (const excerpt of gbExcerpts) expect(excerpt).toMatch(/^gb-/);
      }
    },
    30_000
  );

  it(
    "overlapping conversation-scoped calls through ONE shared pool never cross-attribute",
    async () => {
      const registry = makeRegistry({
        databaseDefaults: { host: SOCKET_HOST },
        agentDatabases: { nova: { database: DB.nova } },
      });
      const [aaaH, bbbH] = await Promise.all([
        openHandle({
          registry,
          agentId: "nova",
          authority: {
            kind: "session",
            sessionKey: "agent:nova:discord:channel:AAA",
            sandboxed: false,
            audience: conversationAudience("nova", "agent:nova:discord:channel:AAA"),
          },
        }),
        openHandle({
          registry,
          agentId: "nova",
          authority: {
            kind: "session",
            sessionKey: "agent:nova:discord:channel:BBB",
            sandboxed: false,
            audience: conversationAudience("nova", "agent:nova:discord:channel:BBB"),
          },
        }),
      ]);

      // 10 overlapping alternating conversation searches through the same
      // nova pool: interleaved connections must never mix scopes.
      const calls = Array.from({ length: 10 }, (_, i) =>
        (i % 2 === 0 ? aaaH : bbbH).search({})
      );
      const results = await Promise.all(calls);
      results.forEach((result: any, i: number) => {
        const excerpts = result.hits.map((h: any) => h.excerpt);
        if (i % 2 === 0) {
          expect(excerpts.length).toBe(3);
          for (const excerpt of excerpts) expect(excerpt).toMatch(/^nova-aaa-/);
        } else {
          expect(excerpts.length).toBe(2);
          for (const excerpt of excerpts) expect(excerpt).toMatch(/^nova-bbb-/);
        }
      });
    },
    30_000
  );

  it(
    "concurrent same-agent opens create exactly ONE pool (in-flight open memoization)",
    async () => {
      let poolCreations = 0;
      const countingFactory: PoolFactory = async (overrides) => {
        poolCreations++;
        return (await createPool(overrides)) as unknown as AgentPoolLike;
      };
      const registry = makeRegistry(
        {
          databaseDefaults: { host: SOCKET_HOST },
          agentDatabases: { nova: { database: DB.nova } },
        },
        countingFactory
      );

      // 5 concurrent handle opens for the SAME agent must share one probe
      // and one pool — a double-open race would create up to 5 pools and
      // leak every extra one for the process lifetime.
      const handles = await Promise.all(
        Array.from({ length: 5 }, () =>
          openHandle({ registry, agentId: "nova", authority: conversationAuthority("nova", "agent:nova:discord:channel:AAA") })
        )
      );
      expect(poolCreations).toBe(1);

      // With in-flight open memoization, EVERY caller awaited the probe:
      // immediate concurrent searches must never observe the transient
      // no_pool state a pending entry used to leak.
      const immediate = await Promise.all(
        handles.map((handle: Record<string, any>) => handle.search({}))
      );
      for (const result of immediate) {
        expect(result.warnings ?? []).toEqual([]);
        expect(result.hits.length).toBe(3); // AAA conversation scope
      }
    },
    30_000
  );

  it(
    "assertCurrent failures mid-flight under load return denials, never rows",
    async () => {
      const registry = makeRegistry({
        databaseDefaults: { host: SOCKET_HOST },
        agentDatabases: { nova: { database: DB.nova } },
      });

      // Stale handle: assertCurrent passes at entry, throws from the second
      // call on — i.e. exactly the mid-flight staleness TC-430-026 pins.
      let callCount = 0;
      const staleHandle = await openHandle({
        registry,
        agentId: "nova",
        authority: {
          kind: "session",
          sessionKey: "agent:nova:discord:channel:AAA",
          sandboxed: false,
          audience: conversationAudience("nova", "agent:nova:discord:channel:AAA"),
        },
        assertCurrent: () => {
          callCount++;
          if (callCount >= 2) throw new Error("authority went stale mid-flight");
        },
      });
      const healthyHandle = await openHandle({
        registry,
        agentId: "nova",
        authority: {
          kind: "session",
          sessionKey: "agent:nova:discord:channel:BBB",
          sandboxed: false,
          audience: conversationAudience("nova", "agent:nova:discord:channel:BBB"),
        },
      });

      // Interleave 6 stale and 6 healthy searches through the same pool.
      const calls: Array<Promise<any>> = [];
      for (let i = 0; i < 6; i++) {
        calls.push(staleHandle.search({}));
        calls.push(healthyHandle.search({}));
      }
      const results = await Promise.all(calls);

      for (let i = 0; i < results.length; i++) {
        const result = results[i];
        if (i % 2 === 0) {
          // Stale caller: denial warning, ZERO rows — never data computed
          // under the expired authority.
          expect(result.hits).toEqual([]);
          expect(result.warnings?.[0]).toMatch(/stale mid-flight/);
        } else {
          // Healthy caller interleaved on the same pool: correct rows.
          expect(result.hits.length).toBe(2);
          for (const hit of result.hits) {
            expect(hit.excerpt).toMatch(/^nova-bbb-/);
          }
        }
      }
    },
    30_000
  );
});
