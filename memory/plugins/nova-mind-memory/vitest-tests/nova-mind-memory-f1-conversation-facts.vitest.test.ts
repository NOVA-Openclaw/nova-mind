/**
 * nova-mind-memory F1 (I)ruid ruling 2026-12-05: conversation audiences
 * get PRIVACY-FILTERED facts instead of none.
 *
 * Corpus semantics under test (the corpus audit's findings, made
 * contract):
 *   - The memory corpus for a CONVERSATION scope is entity_facts with
 *     visibility='public' ONLY.  'private' is never admitted in v1
 *     (privacy_scope admission needs a reliable viewer-entity mapping a
 *     session key does not carry — excluded rather than guessed, even
 *     when privacy_scope lists entities); 'trusted' is excluded by
 *     default behind the named config flag (conversation.admitTrusted-
 *     Facts, default false — I)ruid may rule differently); NULL/unknown
 *     visibility is NOT public (fail closed).
 *   - UNMARKED corpus sources (memory_embeddings, flush notes) stay
 *     EXCLUDED for conversation audiences: unmarked does not mean
 *     public.  Before F1, searchMemory never gated the memory corpus by
 *     scope at all — a conversation-scoped corpus=memory|all call
 *     served the FULL unfiltered hybrid corpus (a leak against the
 *     documented v1 decision, enforced only in get.ts/capability.ts).
 *   - Owner-private/operator (agent-wide) scopes are UNCHANGED: the
 *     hybrid corpus (unmarked embeddings included) still serves.
 *
 * Real schema.sql DDL via applyRealDdl; throwaway nova_mind_430_f1_* DB;
 * fake embedder (no Ollama dependency: the owner-path test uses the
 * keyword-only degradation the C5 engine already defines).
 */

import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import os from "node:os";
import {
  AgentDbRegistry,
  EmbeddingUnavailableError,
  createPool,
  normalizePluginConfig,
  searchMemory,
  type AgentPoolLike,
  type PoolFactory,
} from "../src/index.ts";
import { applyRealDdl } from "./helpers/real-ddl.js";
import { buildMemoryCapability } from "../src/capability.ts";
import type { PluginApi } from "../src/plugin-types.ts";

const SOCKET_HOST = "/var/run/postgresql";
const DB_NAME = `nova_mind_430_f1_${process.pid.toString(36)}`;

let adminPool: AgentPoolLike;
let seedPool: AgentPoolLike;

async function adminQuery(sql: string, values?: unknown[]): Promise<Record<string, unknown>[]> {
  const result = await adminPool.query(sql, values);
  return (result.rows ?? []) as Record<string, unknown>[];
}

const CONV_KEY = "agent:nova:discord:channel:F1";
const convScope = { kind: "conversation", sessionKey: CONV_KEY } as const;

beforeAll(async () => {
  adminPool = (await createPool({
    database: "postgres",
    host: SOCKET_HOST,
    user: os.userInfo().username,
  })) as unknown as AgentPoolLike;
  const leftovers = await adminQuery(
    `SELECT datname FROM pg_database WHERE datname LIKE 'nova_mind_430_f1_%'`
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
      "entity_facts",
      "channel_sessions",
      "channel_transcripts",
      "memory_embeddings",
    ],
    migrations: ["090_memory_embeddings_model.sql"],
  });
  seedPool = (await createPool({
    database: DB_NAME,
    host: SOCKET_HOST,
    user: os.userInfo().username,
  })) as unknown as AgentPoolLike;

  await seedPool.query(
    `INSERT INTO entities (id, name, type) VALUES (1, 'f1-entity', 'person')`
  );
  // The visibility ladder: public / private / private+privacy_scope /
  // trusted / NULL.  Distinct keywords per fact so the tsquery targets
  // exactly one fact per test probe.
  const facts: Array<[string, string, string | null, number[] | null]> = [
    ["kite", "public fact about kite flying", "public", null],
    ["lantern", "private fact about lantern signals", "private", null],
    ["meridian", "private fact with privacy_scope listing entity 1", "private", [1]],
    ["harbor", "trusted fact about harbor rules", "trusted", null],
    ["zephyr", "fact with NULL visibility about zephyr winds", null, null],
  ];
  for (const [key, value, visibility, privacyScope] of facts) {
    await seedPool.query(
      `INSERT INTO entity_facts (entity_id, key, value, visibility, privacy_scope)
       VALUES (1, $1, $2, $3, $4)`,
      [key, value, visibility, privacyScope]
    );
  }
  // UNMARKED corpus row: a memory_embeddings copy of the PRIVATE fact's
  // text.  Even though its content matches a "private" fact, the hybrid
  // row carries no marker — for a conversation it must stay excluded
  // (unmarked does not mean public); for the OWNER it still serves.
  const unmarkedVector = `[${Array.from({ length: 1024 }, (_, i) => (((i * 37) % 101 - 50) / 50).toFixed(3)).join(",")}]`;
  await seedPool.query(
    `INSERT INTO memory_embeddings (source_type, source_id, content, embedding, embedding_model)
     VALUES ('lesson', 'f1-unmarked', 'lantern signals seen from the pier at dusk',
             $1::vector, 'snowflake-arctic-embed2')`,
    [unmarkedVector]
  );
  // One transcript row for the capability-path probe.
  const session = await seedPool.query(
    `INSERT INTO channel_sessions (session_key, provider, external_chat_id, chat_type)
     VALUES ($1, 'discord', 'f1-chat', 'channel') RETURNING id`,
    [CONV_KEY]
  );
  await seedPool.query(
    `INSERT INTO channel_transcripts (session_id, external_message_id, timestamp, role, content)
     VALUES ($1, 'f1-t1', now(), 'user', 'the f1 conversation transcript line')`,
    [Number(session.rows?.[0]?.id)]
  );
}, 300_000);

afterAll(async () => {
  await seedPool?.end();
  await adminQuery(`DROP DATABASE IF EXISTS "${DB_NAME}" WITH (FORCE)`);
  const rows = await adminQuery(
    `SELECT count(*)::int AS n FROM pg_database WHERE datname LIKE 'nova_mind_430_f1_%'`
  );
  await adminPool.end();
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

/** Keyword-only search (embedding service down = the C5 degradation). */
const DOWN_EMBEDDER = async (): Promise<number[]> => {
  throw new EmbeddingUnavailableError("f1 test: embeddings intentionally down");
};

describe("F1: conversation audiences get privacy-filtered PUBLIC facts (never the unmarked corpus)", () => {
  it(
    "public admitted; private excluded; private+privacy_scope excluded in v1; trusted excluded (default); NULL excluded",
    { timeout: 120_000 },
    async () => {
      const registry = makeRegistry();
      try {
        const outcome = await searchMemory({
          registry,
          agentId: "nova",
          query: "kite",
          corpus: "memory",
          scope: convScope,
          config: normalizePluginConfig({}),
          deps: { embedFn: DOWN_EMBEDDER },
        });
        expect(outcome.results.length).toBe(1);
        expect(outcome.results[0].snippet).toContain("public fact about kite flying");

        // Every non-public marker stays excluded — one probe per fact.
        for (const [keyword, note] of [
          ["lantern", "private"],
          ["meridian", "private+privacy_scope (v1: no reliable viewer mapping)"],
          ["harbor", "trusted (flag off)"],
          ["zephyr", "NULL visibility (fail closed)"],
        ] as const) {
          const excluded = await searchMemory({
            registry,
            agentId: "nova",
            query: keyword,
            corpus: "memory",
            scope: convScope,
            config: normalizePluginConfig({}),
            deps: { embedFn: DOWN_EMBEDDER },
          });
          expect(excluded.results.length, `${note} must not surface`).toBe(0);
          expect(excluded.corpusOutcomes.memory).toBe("ok"); // empty, not failed
        }
      } finally {
        await registry.closeAll();
      }
    }
  );

  it(
    "UNMARKED corpus (memory_embeddings) stays excluded for conversations — the pre-F1 leak is closed",
    { timeout: 120_000 },
    async () => {
      const registry = makeRegistry();
      try {
        const outcome = await searchMemory({
          registry,
          agentId: "nova",
          query: "lantern",
          corpus: "memory",
          scope: convScope,
          config: normalizePluginConfig({}),
          deps: { embedFn: DOWN_EMBEDDER },
        });
        // The unmarked hybrid row (content 'lantern signals seen from the
        // pier') matches the keyword but carries no visibility marker: a
        // conversation audience must NOT receive it.
        expect(outcome.results.length).toBe(0);
        // corpus=all must not leak it either (memory + sessions merge).
        const all = await searchMemory({
          registry,
          agentId: "nova",
          query: "lantern",
          corpus: "all",
          scope: convScope,
          config: normalizePluginConfig({}),
          deps: { embedFn: DOWN_EMBEDDER },
        });
        expect(all.results.some((h) => h.snippet?.includes("pier at dusk"))).toBe(false);
      } finally {
        await registry.closeAll();
      }
    }
  );

  it(
    "trusted admitted ONLY behind the named config flag (conversation.admitTrustedFacts)",
    { timeout: 120_000 },
    async () => {
      const registry = makeRegistry();
      try {
        const withFlag = await searchMemory({
          registry,
          agentId: "nova",
          query: "harbor",
          corpus: "memory",
          scope: convScope,
          config: normalizePluginConfig({ conversation: { admitTrustedFacts: true } }),
          deps: { embedFn: DOWN_EMBEDDER },
        });
        expect(withFlag.results.length).toBe(1);
        expect(withFlag.results[0].snippet).toContain("harbor rules");
        // The flag admits trusted ONLY: private still excluded with it on.
        const stillPrivate = await searchMemory({
          registry,
          agentId: "nova",
          query: "lantern",
          corpus: "memory",
          scope: convScope,
          config: normalizePluginConfig({ conversation: { admitTrustedFacts: true } }),
          deps: { embedFn: DOWN_EMBEDDER },
        });
        expect(stillPrivate.results.length).toBe(0);
      } finally {
        await registry.closeAll();
      }
    }
  );

  it(
    "OWNER audience unchanged: agent-wide scope still serves the unmarked hybrid corpus",
    { timeout: 120_000 },
    async () => {
      const registry = makeRegistry();
      try {
        const owner = await searchMemory({
          registry,
          agentId: "nova",
          query: "lantern",
          corpus: "memory",
          config: normalizePluginConfig({}),
          deps: { embedFn: DOWN_EMBEDDER }, // keyword-only degradation
        });
        expect(owner.results.some((h) => h.snippet?.includes("pier at dusk"))).toBe(true);
        expect(owner.corpusOutcomes.memory).toBe("ok");
      } finally {
        await registry.closeAll();
      }
    }
  );

  it(
    "capability path: a conversation audience gets its transcript probe AND the public facts",
    { timeout: 120_000 },
    async () => {
      const registry = makeRegistry();
      try {
        const { provider } = await (
          buildMemoryCapability({
            registry,
            config: normalizePluginConfig({}),
            deps: { embedFn: DOWN_EMBEDDER },
          }) as {
            providerRuntime: {
              open: (p: unknown) => Promise<{ provider: Record<string, any> }>;
            };
          }
        ).providerRuntime.open({
          agentId: "nova",
          context: {
            authority: {
              kind: "session",
              sessionKey: CONV_KEY,
              sandboxed: false,
              audience: {
                kind: "conversation",
                agentId: "nova",
                sessionKey: CONV_KEY,
              },
            },
            assertCurrent: () => {},
          },
        });
        const handle = provider as {
          search: (request: Record<string, unknown>) => Promise<{ hits: Array<{ excerpt?: string }> }>;
        };
        const result = await handle.search({ query: "kite" });
        // The public fact is served...
        expect(result.hits.some((h) => String(h.excerpt).includes("public fact about kite flying"))).toBe(true);
        // ...alongside the conversation's own transcript row.
        expect(result.hits.some((h) => String(h.excerpt).includes("f1 conversation transcript"))).toBe(true);
        // And the private fact never reaches the capability path either.
        const privateProbe = await handle.search({ query: "lantern" });
        expect(
          privateProbe.hits.some((h) => String(h.excerpt).includes("lantern signals"))
        ).toBe(false);
      } finally {
        await registry.closeAll();
      }
    }
  );
});

// Keep the PluginApi import honest (the capability test drives the
// provider handle, not the full register() surface).
void ({} as unknown as PluginApi);
