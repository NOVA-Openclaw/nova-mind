/**
 * C9b LIVE tests: pass 4 (promotion) + the write boundary against the
 * REAL DDL — on throwaway nova_mind_430_c9_* DBs built entirely from
 * database/schema.sql statements + real migration files (the shared
 * real-ddl helper; no hand-written CREATE TABLE anywhere — the C9b
 * fixture-conversion commit).
 *
 * Covered here:
 * - TC-430-055 (live): qualifying reflections promote fact METADATA
 *   (durability/confidence/last_confirmed_at) and create a lesson.
 * - TC-430-106/107 (live negative): pass 4 and EVERY agent-facing tool
 *   surface (memory_search, memory_get, intent) leave entity_facts
 *   key/value pairs byte-identical — no new facts, no value mutation;
 *   the intent tool's adjacent write goes to nova_intents, a different
 *   table (the TC-430-106 distinction).
 * - TC-430-108 (live): two back-to-back full cycles produce zero
 *   duplicate lessons, fact changes or reflections.
 *
 * Fixture-value derivations (all literals explained):
 * - Entity 42 'Test Entity' (person): synthetic, not a production row.
 * - Three "telescope" facts with distinct keys: the shared keyword
 *   drives a recurrence-3 theme (>= PROMOTION_MIN_RECURRENCE 2).
 * - durability='short_term' + confidence=0.5 seeded EXPLICITLY so the
 *   promotion (long_term, +0.05 bounded) is observable.
 * - The blue/green pair: the never-delete contradiction witness.
 */

import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import * as os from "os";
import { join } from "path";
import { promisify } from "util";
import { applyRealDdl } from "./helpers/real-ddl.js";
import {
  AgentDbRegistry,
  normalizePluginConfig,
  createPool,
  runPromotePass,
  runReflectPass,
  type AgentPoolLike,
  type PoolFactory,
} from "../src/index.ts";
import register, { type PluginApi } from "../src/index.ts";

/**
 * #869 (disclosed assertion-edit helper): unwrap the host's AgentToolResult
 * envelope — { content: [{ type: "text", text }], details } — from a tool
 * execute() result.  Asserts the full host contract (exactly the two keys,
 * iterable non-empty text blocks, JSON round-trip deep-equals details) so
 * the migrated loop assertions run against the real payload.  Mirrors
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

const SOCKET_HOST = "/var/run/postgresql";
const PREFIX = `nova_mind_430_c9_${process.pid.toString(36)}${Date.now().toString(36).slice(-4)}`;
const DB_NAME = `${PREFIX}_nova`;

let adminPool: AgentPoolLike;
const seedPools: AgentPoolLike[] = [];
const registries: AgentDbRegistry[] = [];

async function adminQuery(sql: string): Promise<Record<string, unknown>[]> {
  const result = await adminPool.query(sql);
  return result.rows ?? [];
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

  // REAL DDL: enum types, entities (with the REAL type/CHECK
  // constraints), channel tables, entity_facts + sources, lessons +
  // the agents table + current_agent_id() function (lessons.learned_by
  // DEFAULT), all extracted from database/schema.sql, then the real
  // migration files: 072 merge_facts (gateway memory migrations), 091
  // nova_intents (the intent tool's adjacent write target), 093
  // nova_reflections — applied via psql.
  await applyRealDdl({
    database: DB_NAME,
    host: SOCKET_HOST,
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
    ],
    migrations: [
      "memory/migrations/072_merge_facts_function.sql",
      "091_nova_intents.sql",
      "093_maintenance_passes.sql", "097_reflection_review.sql",
    ],
  });
}, 180_000);

afterEach(async () => {
  for (const registry of registries) await registry.closeAll();
  registries.length = 0;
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

/** The full entity_facts key/value snapshot (the boundary witness). */
async function factSnapshot(
  pool: AgentPoolLike
): Promise<Array<{ id: number; entity_id: number | null; key: string; value: string }>> {
  const result = await pool.query(
    `SELECT id, entity_id, key, value FROM entity_facts ORDER BY id`
  );
  return (result.rows ?? []).map((row) => ({
    id: Number(row.id),
    entity_id: row.entity_id === null ? null : Number(row.entity_id),
    key: String(row.key),
    value: String(row.value),
  }));
}

const TELESCOPE_FACTS = [
  { key: "interest_1", value: "maintains the telescope calibration schedule" },
  { key: "project_2", value: "the telescope mirror alignment is complete" },
  { key: "hobby_3", value: "telescope observations on weekends" },
];

async function seedFixture(pool: AgentPoolLike): Promise<void> {
  await pool.query(
    `INSERT INTO entities (id, name, type) VALUES (42, 'Test Entity', 'person') ON CONFLICT DO NOTHING`
  );
  // Theme facts: durability EXPLICITLY short_term + confidence 0.5 so the
  // promotion (-> long_term, +0.05 bounded) is observable (TC-430-055).
  for (const fact of TELESCOPE_FACTS) {
    await pool.query(
      `INSERT INTO entity_facts (entity_id, key, value, durability, confidence)
       VALUES (42, $1, $2, 'short_term', 0.5)`,
      [fact.key, fact.value]
    );
  }
  // The never-delete contradiction witness (TC-430-103).
  await pool.query(
    `INSERT INTO entity_facts (entity_id, key, value, durability, confidence)
     VALUES (42, 'favorite_color', 'blue', 'short_term', 0.5)`
  );
  await pool.query(
    `INSERT INTO entity_facts (entity_id, key, value, durability, confidence)
     VALUES (42, 'favorite_color', 'green', 'short_term', 0.5)`
  );
}

describe("nova-mind-memory C9b live: pass 4 promotion + write boundary against real DDL", () => {
  it(
    "TC-430-055 (live): a qualifying reflection promotes fact METADATA and creates a lesson; values byte-identical",
    async () => {
      const registry = makeRegistry();
      const pool = seedPools[0];
      await seedFixture(pool);

      // Pass 3 first (the promotion corpus is its output).  DISCLOSED
      // EDIT (F3, I)ruid ruling 2026-12-05): a reasoning-model review
      // must confirm the candidate — the keyword-only path can no longer
      // write a reflection, so this test injects a confirming review
      // (what a green model returns) to keep its promotion intent.
      const confirmingReview = async () => ({
        verdict: "confirm" as const,
        pattern: "The seeded theme recurs across the fixture facts.",
        rationale: "The fixture facts corroborate it.",
      });
      await runReflectPass({
        registry,
        agentId: "nova",
        cycleId: "cycle-A",
        deps: { review: confirmingReview },
      });
      const before = await factSnapshot(pool);

      // promoteLessons: true — the OPT-IN flag (default false); the
      // default-off live assertion closes this test.
      const detail = await runPromotePass({
        registry,
        agentId: "nova",
        promoteLessons: true,
      });
      expect(detail).toMatch(/promoted \d+ fact-metadata/);
      expect(detail).toMatch(/lessons created 1 merged 0/);

      // (a) Metadata promotion on the EXISTING theme facts.
      const themed = await pool.query(
        `SELECT durability, confidence, last_confirmed_at IS NOT NULL AS confirmed, value
         FROM entity_facts WHERE entity_id = 42 AND key IN ('interest_1', 'project_2', 'hobby_3')`
      );
      const rows = themed.rows ?? [];
      for (const row of rows) {
        expect(String(row.durability)).toBe("long_term");
        // Contradiction-neutrality rule 1: pass 4 NEVER changes
        // confidence — the seeded 0.5 stays 0.5 (disclosed assertion
        // edit; v1 briefly bumped to 0.55).
        expect(Number(row.confidence)).toBeCloseTo(0.5, 4);
        expect(row.confirmed).toBe(true);
      }
      // The contradicting pair ALSO gets metadata promotion (it is a
      // source fact? no — it is NOT in the theme), so its durability
      // must stay short_term: the promotion corpus is the reflection's
      // source_fact_ids, never the whole table.
      const colors = await pool.query(
        `SELECT durability FROM entity_facts WHERE entity_id = 42 AND key = 'favorite_color' ORDER BY value`
      );
      expect((colors.rows ?? []).every((r) => String(r.durability) === "short_term")).toBe(true);

      // (b) The lesson row (real lessons schema: lesson/context/source/
      // confidence; learned_by defaults current_agent_id() -> NULL here).
      const lessons = await pool.query(
        `SELECT lesson, context, source, confidence FROM lessons ORDER BY id`
      );
      expect(lessons.rows?.length).toBe(1);
      const lesson = lessons.rows![0] as Record<string, unknown>;
      expect(String(lesson.source)).toBe("nova-mind-memory");
      // DISCLOSED EDIT (D11, nova-mind#860): the lesson text now PREFERS
      // the F3 review chain — review_pattern first, then the reflection
      // text — over the keyword-detector boilerplate.  This test's
      // confirming review sets pattern "The seeded theme recurs across
      // the fixture facts." and pass 3 copies that into the reflection
      // column, so the lesson carries it (was, pre-D11:
      // /^Recurring theme "telescope"/).
      expect(String(lesson.lesson)).toBe("The seeded theme recurs across the fixture facts.");
      expect(String(lesson.lesson)).not.toMatch(/^Recurring theme/);
      expect(String(lesson.context)).toContain("telescope");
      expect(Number(lesson.confidence)).toBeGreaterThan(0);

      // TC-430-107c (live negative): no new facts — same ids, same
      // key/value pairs, byte-identical (metadata is NOT in the snapshot).
      const after = await factSnapshot(pool);
      expect(after).toEqual(before);
    },
    60_000
  );

  it(
    "maintenance.promoteLessons DEFAULT OFF (live): promote writes no lessons rows; fact metadata promotion still runs",
    async () => {
      const registry = makeRegistry();
      const pool = seedPools[0];
      // (The earlier flag-on tests left exactly one lesson.)
      const lessonsBefore = Number(
        (await pool.query(`SELECT count(*)::int AS n FROM lessons`)).rows?.[0]?.n ?? -1
      );
      expect(lessonsBefore).toBeGreaterThanOrEqual(1);
      const reinforcedBefore = Number(
        (
          await pool.query(
            `SELECT count(*)::int AS n FROM lessons WHERE reinforced_at IS NOT NULL`
          )
        ).rows?.[0]?.n ?? -1
      );
      const themesBefore = Number(
        (
          await pool.query(
            `SELECT count(*)::int AS n FROM nova_reflections WHERE agent_id = 'nova'`
          )
        ).rows?.[0]?.n ?? -1
      );

      // Flag OMITTED: the config default (false) applies.
      const detail = await runPromotePass({ registry, agentId: "nova" });
      expect(detail).toMatch(/promoted \d+ fact-metadata/);
      expect(detail).toMatch(/lessons created 0 merged 0/);

      // Lessons table untouched — count AND reinforced state unchanged
      // (a merge would bump reinforced_at; the flag-off run must not).
      const lessonsAfter = Number(
        (await pool.query(`SELECT count(*)::int AS n FROM lessons`)).rows?.[0]?.n ?? -1
      );
      expect(lessonsAfter).toBe(lessonsBefore);
      const reinforcedAfter = await pool.query(
        `SELECT count(*)::int AS n FROM lessons WHERE reinforced_at IS NOT NULL`
      );
      expect(Number(reinforcedAfter.rows?.[0]?.n ?? 0)).toBe(reinforcedBefore);

      // Reflections untouched by promote either way.
      const themesAfter = Number(
        (
          await pool.query(
            `SELECT count(*)::int AS n FROM nova_reflections WHERE agent_id = 'nova'`
          )
        ).rows?.[0]?.n ?? -1
      );
      expect(themesAfter).toBe(themesBefore);
    },
    60_000
  );

  it(
    "TC-430-106/107 (live negative): every agent-facing tool surface leaves entity_facts key/value pairs untouched; intent writes land in nova_intents",
    async () => {
      const registry = makeRegistry();
      const pool = seedPools[0];
      const before = await factSnapshot(pool);

      // Drive the REAL register() and capture every registered tool
      // factory (the agent-facing surfaces this plugin exposes).
      const toolFactories: Array<{
        name: string;
        make: (ctx: Record<string, unknown>) => { name: string; execute: (id: string, raw: unknown) => Promise<unknown> };
      }> = [];
      const api = {
        logger: {
          debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(),
        },
        pluginConfig: {
          agentDatabases: { nova: { database: DB_NAME } },
          databaseDefaults: { host: SOCKET_HOST },
        },
        registerMemoryCapability: vi.fn(),
        registerTool: (
          factory: (ctx: Record<string, unknown>) => { name: string; execute: (id: string, raw: unknown) => Promise<unknown> },
          meta: { names?: string[] }
        ) => {
          toolFactories.push({ name: (meta.names ?? [])[0] ?? "unknown", make: factory });
        },
        registerService: vi.fn(),
        registerCommand: vi.fn(),
        // C11 fixture plumbing: register() registers the memory CLI.
        registerCli: vi.fn(),
        on: vi.fn(),
      } as unknown as PluginApi;
      register(api);
      // C10 (disclosed assertion edit): the flush-save tool is the FOURTH
      // registered surface; the negative test drives all of them.
      expect(toolFactories.length).toBe(4);

      const ctx = {
        agentId: "nova",
        sessionKey: "agent:nova:discord:channel:C9B",
        channelId: "channel:C9B",
        senderId: "tester",
      };
      // Drive each tool with maximal-write-intent inputs.  #869 (disclosed
      // assertion edit): every execute() now resolves the host's { content,
      // details } envelope — the loop asserts the full envelope on all five
      // calls (4 tools, intent driven twice) so the boundary witness below
      // proves no write escaped THROUGH a valid envelope.
      for (const { name, make } of toolFactories) {
        const tool = make(ctx);
        expect(tool.name).toBeTruthy();
        if (name === "memory_search" || tool.name === "memory_search") {
          expectAgentToolResult(await tool.execute("t-search", { query: "telescope calibration" }));
        } else if (name === "memory_get" || tool.name === "memory_get") {
          expectAgentToolResult(await tool.execute("t-get", { path: "entity_facts:1" }));
        } else if (name === "intent" || tool.name === "intent") {
          // intent: create + list + cancel (the TC-430-106 adjacent
          // write — it must land in nova_intents, NEVER entity_facts).
          expectAgentToolResult(
            await tool.execute("t-intent-create", {
              action: "create",
              description: "c9b boundary probe intent",
              triggerKeywords: ["c9b-probe"],
              scope: "channel",
            })
          );
          expectAgentToolResult(await tool.execute("t-intent-list", { action: "list" }));
        } else {
          // memory_flush_save (C10): outside a flush run this ctx has NO
          // memoryFlush.flushId, so the tool refuses — zero writes of any
          // kind, let alone entity_facts.
          const flushDetails = expectAgentToolResult<{ status: string }>(
            await tool.execute("t-flush", { notes: "probe" })
          );
          expect(flushDetails.status).toBe("error");
        }
      }

      // The boundary witness: identical key/value pairs after every
      // agent-facing surface ran (TC-430-106: no proactive entity_facts
      // creation; TC-430-107d: no value mutation).
      const after = await factSnapshot(pool);
      expect(after).toEqual(before);

      // The distinction clause: the intent tool DID write — to
      // nova_intents (migration 091), a different table.
      const intents = await pool.query(
        `SELECT count(*)::int AS n FROM nova_intents WHERE description = 'c9b boundary probe intent'`
      );
      expect(Number((intents.rows ?? [])[0]?.n ?? 0)).toBeGreaterThanOrEqual(1);
    },
    60_000
  );

  it(
    "TC-430-108 (live): a second back-to-back full cycle creates zero duplicate lessons, fact changes or reflections",
    async () => {
      const registry = makeRegistry();
      const pool = seedPools[0];
      // (The previous two tests left one theme reflected + one lesson.)
      const factsBefore = Number(
        (await pool.query(`SELECT count(*)::int AS n FROM entity_facts`)).rows?.[0]?.n ?? -1
      );
      const lessonsBefore = Number(
        (await pool.query(`SELECT count(*)::int AS n FROM lessons`)).rows?.[0]?.n ?? -1
      );
      const reflectionsBefore = Number(
        (await pool.query(`SELECT count(*)::int AS n FROM nova_reflections`)).rows?.[0]?.n ?? -1
      );
      const factValuesBefore = await factSnapshot(pool);

      // Full second cycle: reflect (fresh cycle_id, but inside the 24h
      // dedupe window => zero new reflections) + promote (merges into
      // the existing lesson, promotes metadata only).
      // Cycle-B inside the dedupe window: the theme is DECIDED (never
      // re-asked) — this reviewer must NOT be called; a fresh local
      // binding keeps the test self-contained.
      const cycleBReview = async () => ({
        verdict: "confirm" as const,
        pattern: "unreachable",
        rationale: "unreachable",
      });
      const reflectDetail = await runReflectPass({
        registry,
        agentId: "nova",
        cycleId: "cycle-B",
        deps: { review: cycleBReview },
      });
      // F3 wording: the already-confirmed theme is DECIDED inside the
      // dedupe window — no new candidates, no review calls.
      expect(reflectDetail).toMatch(/0 candidates/);
      const promoteDetail = await runPromotePass({
        registry,
        agentId: "nova",
        promoteLessons: true, // merging is lessons work — flag on
      });
      expect(promoteDetail).toMatch(/lessons created 0 merged 1/);

      // Row counts identical (TC-430-108's pass condition).
      const factsAfter = Number(
        (await pool.query(`SELECT count(*)::int AS n FROM entity_facts`)).rows?.[0]?.n ?? -1
      );
      const lessonsAfter = Number(
        (await pool.query(`SELECT count(*)::int AS n FROM lessons`)).rows?.[0]?.n ?? -1
      );
      const reflectionsAfter = Number(
        (await pool.query(`SELECT count(*)::int AS n FROM nova_reflections`)).rows?.[0]?.n ?? -1
      );
      expect(factsAfter).toBe(factsBefore);
      expect(lessonsAfter).toBe(lessonsBefore);
      expect(reflectionsAfter).toBe(reflectionsBefore);

      // Key/value pairs STILL byte-identical (metadata-only convergence).
      const factValuesAfter = await factSnapshot(pool);
      expect(factValuesAfter).toEqual(factValuesBefore);

      // The merge is real: reinforced_at set, confidence still <= 1.0.
      const lesson = await pool.query(
        `SELECT reinforced_at IS NOT NULL AS reinforced, confidence FROM lessons`
      );
      const row = (lesson.rows ?? [])[0] as Record<string, unknown> | undefined;
      expect(row?.reinforced).toBe(true);
      expect(Number(row?.confidence ?? 0)).toBeLessThanOrEqual(1.0);
    },
    60_000
  );

  it(
    "contradiction neutrality (live): a recurring fact WITH a contradicting sibling stays byte-identical; so does the sibling",
    async () => {
      const registry = makeRegistry();
      const pool = seedPools[0];
      // Make ONE side of the seeded blue/green contradiction recur: a
      // reflection whose source is the blue fact alone.  Runs LAST so
      // its extra qualifying reflection cannot disturb the earlier
      // cycle-count tests.
      const blue = await pool.query(
        `SELECT id FROM entity_facts WHERE entity_id = 42 AND key = 'favorite_color' AND value = 'blue' LIMIT 1`
      );
      const blueId = Number(blue.rows?.[0]?.id);
      expect(Number.isFinite(blueId)).toBe(true);
      await pool.query(
        `INSERT INTO nova_reflections (agent_id, audience_scope, theme, keywords, reflection, source_fact_ids, recurrence_count, cycle_id)
         VALUES ('nova', 'agent-wide', 'color', '[]'::jsonb, $1, $2::jsonb, 2, 'cycle-contrast')`,
        [`Recurring theme "color" probe.`, JSON.stringify([blueId])]
      );
      // Byte-identical witness: BOTH contradicting rows, every column.
      const snap = () =>
        pool
          .query(
            `SELECT id, entity_id, key, value, confidence, learned_at, updated_at, visibility,
                    privacy_scope, visibility_reason, last_confirmed_at, decay_rate,
                    source_channel_transcript_id, source_channel_session_id,
                    extraction_count, expires, durability, category,
                    assertion_intent, mutability_class
             FROM entity_facts WHERE entity_id = 42 AND key = 'favorite_color' ORDER BY id`
          )
          .then((r) => JSON.stringify(r.rows ?? []));
      const before = await snap();

      // Flag off (default) keeps lessons out of this test entirely.
      const detail = await runPromotePass({ registry, agentId: "nova" });
      // The blue side was skipped as contradicted (its sibling green).
      expect(detail).toMatch(/neutral 1 contradicted/);
      // BOTH sides byte-identical in EVERY metadata column: neither
      // durability, nor confirmation, nor confidence moved.
      const after = await snap();
      expect(after).toBe(before);
    },
    60_000
  );

  it(
    "G1 (coverage gap): pass 4 promotes ONLY the CONFIRMED reflection — pending and rejected never promote",
    { timeout: 120_000 } as never,
    async () => {
      // LIVE, not the unit fake: the c9b fake answers by SQL-fragment
      // matching and never evaluates WHERE clauses — removing the
      // review_status filter changes nothing the fake can see (the
      // verifier's mutation left all 234 tests green through it).  Only
      // Postgres against real DDL applies AND review_status = 'confirmed'.
      const registry = makeRegistry();
      const pool = seedPools[0];
      try {
        await pool.query(`INSERT INTO entities (id, name, type) VALUES (77, 'g1-entity', 'person')
          ON CONFLICT DO NOTHING`);
        // Six facts: two per theme, observable promotion state
        // (short_term + 0.5, like the fixture convention).
        const factIds: Record<string, number[]> = {
          g1confirmed: [],
          g1pending: [],
          g1rejected: [],
        };
        for (const theme of Object.keys(factIds)) {
          for (let i = 0; i < 2; i++) {
            const inserted = await pool.query(
              `INSERT INTO entity_facts (entity_id, key, value, durability, confidence)
               VALUES (77, $1, $2, 'short_term', 0.5) RETURNING id`,
              [`${theme}_${i}`, `${theme} fact ${i}`]
            );
            factIds[theme].push(Number(inserted.rows?.[0]?.id));
          }
        }
        // Three reflections, identical qualifying shape (recurrence 2),
        // differing ONLY in review_status.
        for (const [theme, status] of [
          ["g1confirmed", "confirmed"],
          ["g1pending", "pending"],
          ["g1rejected", "rejected"],
        ] as const) {
          await pool.query(
            `INSERT INTO nova_reflections (agent_id, audience_scope, theme, keywords,
               reflection, source_fact_ids, recurrence_count, cycle_id,
               review_status, review_rationale, review_attempts)
             VALUES ('nova', 'agent-wide', $1, $2::jsonb, $3, $4::jsonb, 2, 'g1-cycle',
               $5, 'g1 fixture status', 1)`,
            [
              theme,
              JSON.stringify([theme]),
              `Recurring theme "${theme}" (2 corroborating facts: ${theme}).`,
              JSON.stringify(factIds[theme]),
              status,
            ]
          );
        }

        await runPromotePass({
          registry,
          agentId: "nova",
          promoteLessons: true,
        });
        // (No global-count assertion: the shared throwaway DB carries
        // earlier tests' confirmed reflections — the verifier's point is
        // the STATUS FILTER, proven by the theme-scoped assertions below.)

        // The ONLY g1 lesson is the confirmed theme's.
        const lessons = await pool.query(`SELECT lesson FROM lessons`);
        const lessonTexts = (lessons.rows ?? []).map((r) => String(r.lesson));
        expect(lessonTexts.some((t) => t.includes("g1confirmed"))).toBe(true);
        expect(lessonTexts.some((t) => t.includes("g1pending"))).toBe(false);
        expect(lessonTexts.some((t) => t.includes("g1rejected"))).toBe(false);

        // Metadata promotion touched ONLY the confirmed theme's facts.
        for (const [theme, expected] of [
          ["g1confirmed", true],
          ["g1pending", false],
          ["g1rejected", false],
        ] as const) {
          const rows = await pool.query(
            `SELECT durability, confidence FROM entity_facts WHERE id = ANY($1::int[])`,
            [factIds[theme]]
          );
          for (const row of (rows.rows ?? []) as Array<{ durability?: string; confidence?: number }>) {
            if (expected) {
              // Metadata promotion is durability + last_confirmed_at ONLY
              // (the 2026-11-12 ruling: pass 4 NEVER changes confidence).
              expect(row.durability).toBe("long_term");
              expect(Number(row.confidence)).toBe(0.5);
            } else {
              expect(row.durability).toBe("short_term");
              expect(Number(row.confidence)).toBe(0.5);
            }
          }
        }
      } finally {
        await registry.closeAll();
      }
    }
  );

  it(
    "D11 (nova-mind#860, TC-430-055 live): the promoted lesson text CARRIES F3's confirmed review_pattern (never the keyword-detector boilerplate), and re-runs stay idempotent",
    async () => {
      const registry = makeRegistry();
      const pool = seedPools[0];
      const theme = "d11-lunar-quarantine";
      const pattern =
        "Confirmed operational rule: keep the d11-lunar-quarantine probe " +
        "under lunar quarantine until the winter solstice review.";
      try {
        await pool.query(
          `INSERT INTO entities (id, name, type) VALUES (771, 'd11-entity', 'person')
             ON CONFLICT DO NOTHING`
        );
        const factIds: number[] = [];
        for (let i = 0; i < 2; i++) {
          const inserted = await pool.query(
            `INSERT INTO entity_facts (entity_id, key, value, durability, confidence)
             VALUES (771, $1, $2, 'short_term', 0.5) RETURNING id`,
            [`${theme}_${i}`, `${theme} fact ${i}`]
          );
          factIds.push(Number(inserted.rows?.[0]?.id));
        }
        // A CONFIRMED reflection whose reasoning-model review_pattern is
        // the wording the lesson must carry (migration 097 columns).
        await pool.query(
          `INSERT INTO nova_reflections (agent_id, audience_scope, theme, keywords,
             reflection, source_fact_ids, recurrence_count, cycle_id,
             review_status, review_pattern, review_rationale, review_attempts)
           VALUES ('nova', 'agent-wide', $1, $2::jsonb, $3, $4::jsonb, 2, 'd11-cycle',
             'confirmed', $5, 'd11 fixture: confirmed by stub reviewer', 1)`,
          [
            theme,
            JSON.stringify([theme]),
            `Recurring theme "${theme}" (2 corroborating facts: ${theme}).`,
            JSON.stringify(factIds),
            pattern,
          ]
        );

        await runPromotePass({
          registry,
          agentId: "nova",
          promoteLessons: true,
        });

        const lessons = await pool.query(
          `SELECT lesson FROM lessons WHERE lesson LIKE $1`,
          [`%${theme}%`]
        );
        // The lesson EXISTS and its text IS the confirmed pattern —
        // not the keyword-detector boilerplate (pre-D11 the lesson said
        // `Recurring theme "..." (2 corroborating facts: ...)`).
        expect(lessons.rows?.length).toBe(1);
        const lessonText = String(lessons.rows?.[0]?.lesson);
        expect(lessonText.startsWith(pattern)).toBe(true);
        expect(lessonText).not.toMatch(/^Recurring theme/);

        // Idempotency (normalized-text dedupe): a second promote with the
        // same confirmed pattern MERGES into the same lesson row.
        await runPromotePass({
          registry,
          agentId: "nova",
          promoteLessons: true,
        });
        const again = await pool.query(
          `SELECT lesson FROM lessons WHERE lesson LIKE $1`,
          [`%${theme}%`]
        );
        expect(again.rows?.length).toBe(1);
      } finally {
        await registry.closeAll();
      }
    },
    120_000
  );
});
