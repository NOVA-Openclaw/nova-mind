/**
 * nova-mind-memory F3 (I)ruid ruling 2026-12-05): reflection = keyword
 * detector + reasoning-model review.
 *
 * The keyword co-occurrence detector's output is CANDIDATES; a reasoning
 * model reviews each before it is accepted.  Only confirmed candidates
 * become reflections (the model's one-sentence pattern IS the text);
 * rejected candidates persist WITH their rationale (the detector's
 * false-positive rate becomes measurable); LLM error/timeout/malformed
 * JSON leaves the candidate PENDING — retried next cycle, bounded, never
 * auto-accepted.  Zero candidates = zero review calls.
 *
 * The LLM is MOCKED throughout (a live reasoning model in tests would
 * violate the pass-3 no-uncontrolled-model-calls discipline the F3
 * ruling itself maintains).  Real DDL via applyRealDdl + migration 097;
 * throwaway nova_mind_430_f3_* DB.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import os from "node:os";
import {
  AgentDbRegistry,
  createPool,
  normalizePluginConfig,
  runReflectPass,
  parseReflectionReview,
  type AgentPoolLike,
  type PoolFactory,
} from "../src/index.ts";
import { applyRealDdl } from "./helpers/real-ddl.js";

const SOCKET_HOST = "/var/run/postgresql";
const DB_NAME = `nova_mind_430_f3_${process.pid.toString(36)}`;

let adminPool: AgentPoolLike;
let pool: AgentPoolLike;

async function adminQuery(sql: string, values?: unknown[]): Promise<Record<string, unknown>[]> {
  const result = await adminPool.query(sql, values);
  return (result.rows ?? []) as Record<string, unknown>[];
}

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

/**
 * Seed the detector's corpus: N facts sharing ONE keyword => one candidate.
 * Every OTHER token is unique per fact AND contains no separator (the
 * tokenizer splits on non-alphanumerics, so "detail-710" becomes a
 * shared "detail" token that forms a junk super-cluster — verified live:
 * filler words first collapsed six facts into theme "fact", then the
 * hyphenated form collapsed them into theme "detail"; the detector's
 * known v1 coarseness is precisely what the F3 review exists to catch).
 */
async function seedThemeFacts(tag: string, count: number): Promise<void> {
  await pool.query(`INSERT INTO entities (id, name, type) VALUES ($1, $2, 'person')
    ON CONFLICT (id) DO NOTHING`, [hashId(tag), `f3-${tag}`]);
  for (let i = 0; i < count; i++) {
    await pool.query(
      `INSERT INTO entity_facts (entity_id, key, value) VALUES ($1, $2, $3)`,
      [hashId(tag), `${tag}_${i}`, `${tag} ${tag}${hashId(tag)}${i}`]
    );
  }
}

/** A stable small entity id per tag. */
function hashId(tag: string): number {
  let h = 7;
  for (const c of tag) h = (h * 31 + c.charCodeAt(0)) % 100000;
  return h;
}

const CONFIRM: Record<string, unknown> = {
  verdict: "confirm",
  pattern: "The agent consistently maintains the telescope habit.",
  rationale: "Three facts share the telescope context.",
};
const REJECT: Record<string, unknown> = {
  verdict: "reject",
  pattern: "No real recurring pattern.",
  rationale: "The keyword co-occurrence is coincidental.",
};

async function reflections(): Promise<Array<Record<string, unknown>>> {
  const result = await pool.query(
    `SELECT theme, reflection, review_status, review_rationale, review_attempts, review_model
     FROM nova_reflections WHERE agent_id = 'nova' ORDER BY id`
  );
  return (result.rows ?? []) as Array<Record<string, unknown>>;
}

beforeAll(async () => {
  adminPool = (await createPool({
    database: "postgres",
    host: SOCKET_HOST,
    user: os.userInfo().username,
  })) as unknown as AgentPoolLike;
  const leftovers = await adminQuery(
    `SELECT datname FROM pg_database WHERE datname LIKE 'nova_mind_430_f3_%'`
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
      "channel_sessions",
      "channel_transcripts",
      "entity_facts",
      "entity_fact_sources",
    ],
    migrations: ["093_maintenance_passes.sql", "097_reflection_review.sql"],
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
    `SELECT count(*)::int AS n FROM pg_database WHERE datname LIKE 'nova_mind_430_f3_%'`
  );
  await adminPool.end();
  expect(Number(rows[0]?.n ?? -1)).toBe(0);
}, 120_000);

describe("F3: parseReflectionReview (strict JSON contract)", () => {
  it("accepts valid JSON, code-fenced JSON; rejects malformed/missing fields", () => {
    expect(parseReflectionReview(JSON.stringify(CONFIRM))).toEqual({
      verdict: "confirm",
      pattern: CONFIRM.pattern as string,
      rationale: CONFIRM.rationale as string,
    });
    expect(parseReflectionReview("```json\n" + JSON.stringify(REJECT) + "\n```").verdict).toBe("reject");
    expect(() => parseReflectionReview("I think this is a good pattern")).toThrow(/not JSON/);
    expect(() => parseReflectionReview('{"verdict":"maybe","pattern":"x","rationale":"y"}')).toThrow(/confirm\|reject/);
    expect(() => parseReflectionReview('{"verdict":"confirm","rationale":"y"}')).toThrow(/missing pattern/);
    expect(() => parseReflectionReview('{"verdict":"confirm","pattern":"x"}')).toThrow(/missing rationale/);
  });
});

describe("F3: the reviewed reflection pass", () => {
  it(
    "confirm: the model's pattern statement IS the reflection; status confirmed",
    { timeout: 120_000 },
    async () => {
      await seedThemeFacts("telescope", 3);
      const registry = makeRegistry();
      const review = vi.fn(async () => ({ ...CONFIRM } as never));
      try {
        const detail = await runReflectPass({
          registry,
          agentId: "nova",
          cycleId: "f3-confirm",
          deps: { review, reviewModel: "test/reasoning-model" },
        });
        expect(detail).toMatch(/1 confirmed/);
        expect(review).toHaveBeenCalledTimes(1);
        const rows = await reflections();
        const row = rows.find((r) => String(r.theme).includes("telescope"));
        expect(row?.review_status).toBe("confirmed");
        expect(row?.reflection).toBe(CONFIRM.pattern);
        expect(row?.review_model).toBe("test/reasoning-model");
        expect(row?.review_rationale).toBe(CONFIRM.rationale);
      } finally {
        await registry.closeAll();
      }
    }
  );

  it(
    "reject: persisted WITH the rationale; never a reflection; pass 4 never promotes it",
    { timeout: 120_000 },
    async () => {
      await seedThemeFacts("lantern", 3);
      const registry = makeRegistry();
      const review = vi.fn(async () => ({ ...REJECT } as never));
      try {
        const detail = await runReflectPass({
          registry,
          agentId: "nova",
          cycleId: "f3-reject",
          deps: { review },
        });
        expect(detail).toMatch(/1 rejected/);
        const rows = await reflections();
        const row = rows.find((r) => String(r.theme).includes("lantern"));
        expect(row?.review_status).toBe("rejected");
        expect(row?.review_rationale).toBe(REJECT.rationale);
        // The model's pattern is NOT the reflection for a rejection.
        expect(row?.reflection).not.toBe(REJECT.pattern);
      } finally {
        await registry.closeAll();
      }
    }
  );

  it(
    "malformed model output: candidate stays PENDING (no reflection), retried next cycle, then confirmed",
    { timeout: 120_000 },
    async () => {
      await seedThemeFacts("meridian", 3);
      const registry = makeRegistry();
      // Cycle 1: the model returns prose instead of JSON.
      const badReview = vi.fn(async () => {
        throw new Error("malformed");
      });
      try {
        const first = await runReflectPass({
          registry,
          agentId: "nova",
          cycleId: "f3-bad-1",
          deps: { review: badReview },
        });
        expect(first).toMatch(/1 pending/);
        const rows1 = await reflections();
        const pending = rows1.find((r) => String(r.theme).includes("meridian"));
        expect(pending?.review_status).toBe("pending");
        expect(pending?.review_attempts).toBe(1);
        expect(pending?.reflection).not.toBe(CONFIRM.pattern);

        // Cycle 2 (fresh cycle id): the retry confirms in place.
        const goodReview = vi.fn(async () => ({ ...CONFIRM } as never));
        const second = await runReflectPass({
          registry,
          agentId: "nova",
          cycleId: "f3-bad-2",
          deps: { review: goodReview },
        });
        expect(second).toMatch(/1 confirmed/);
        const rows2 = await reflections();
        const meridians = rows2.filter((r) => String(r.theme).includes("meridian"));
        expect(meridians.length).toBe(1); // updated in place, not duplicated
        expect(meridians[0]?.review_status).toBe("confirmed");
        expect(meridians[0]?.reflection).toBe(CONFIRM.pattern);
        expect(meridians[0]?.review_attempts).toBe(2);
      } finally {
        await registry.closeAll();
      }
    }
  );

  it(
    "bounded retries: after REFLECTION_REVIEW_MAX_ATTEMPTS failing cycles the candidate is REJECTED (never auto-accepted)",
    { timeout: 120_000 },
    async () => {
      await seedThemeFacts("harbor", 3);
      const registry = makeRegistry();
      const failing = vi.fn(async () => {
        throw new Error("llm unavailable");
      });
      try {
        for (let cycle = 1; cycle <= 3; cycle++) {
          await runReflectPass({
            registry,
            agentId: "nova",
            cycleId: `f3-bound-${cycle}`,
            deps: { review: failing },
          });
        }
        const rows = await reflections();
        const row = rows.find((r) => String(r.theme).includes("harbor"));
        expect(row?.review_status).toBe("rejected");
        expect(String(row?.review_rationale)).toMatch(/retry budget exhausted/);
        expect(row?.review_attempts).toBe(3);
        // A fourth cycle does not re-ask: decided (rejected) inside the window.
        const fourth = await runReflectPass({
          registry,
          agentId: "nova",
          cycleId: "f3-bound-4",
          deps: { review: failing },
        });
        expect(fourth).toMatch(/0 candidates/);
      } finally {
        await registry.closeAll();
      }
    }
  );

  it(
    "zero candidates => ZERO review calls (the reviewer mock is never invoked)",
    { timeout: 120_000 },
    async () => {
      const registry = makeRegistry();
      const review = vi.fn(async () => ({ ...CONFIRM } as never));
      try {
        const detail = await runReflectPass({
          registry,
          agentId: "nova",
          cycleId: "f3-empty",
          deps: { review },
        });
        expect(detail).toMatch(/0 candidates/);
        expect(review).toHaveBeenCalledTimes(0);
      } finally {
        await registry.closeAll();
      }
    }
  );

  it(
    "the per-cycle cap defers candidates beyond the cap (they stay pending, not lost)",
    { timeout: 120_000 },
    async () => {
      await seedThemeFacts("zephyr", 3);
      await seedThemeFacts("kite", 3);
      const registry = makeRegistry();
      const review = vi.fn(async () => ({ ...CONFIRM } as never));
      try {
        const detail = await runReflectPass({
          registry,
          agentId: "nova",
          cycleId: "f3-cap",
          reviewCapPerCycle: 1,
          deps: { review },
        });
        expect(review).toHaveBeenCalledTimes(1);
        expect(detail).toMatch(/1 deferred by the cycle cap/);
        const rows = await reflections();
        // Scoped to THIS cycle (the DB accumulates earlier tests' decided
        // rows): exactly one theme confirmed by the capped cycle; the
        // deferred candidate was never inserted this cycle (it re-detects
        // next cycle from the corpus).
        const capRows = await pool.query(
          `SELECT theme, review_status FROM nova_reflections
           WHERE agent_id = 'nova' AND cycle_id = 'f3-cap'`
        );
        const thisCycle = (capRows.rows ?? []) as Array<Record<string, unknown>>;
        expect(thisCycle.length).toBe(1);
        expect(thisCycle[0]?.review_status).toBe("confirmed");
      } finally {
        await registry.closeAll();
      }
    }
  );

  it(
    "NO reviewer wired: the keyword-only path can no longer confirm ANY reflection — candidates stay pending",
    { timeout: 120_000 },
    async () => {
      await seedThemeFacts("pinnacle", 3);
      const registry = makeRegistry();
      try {
        const detail = await runReflectPass({
          registry,
          agentId: "nova",
          cycleId: "f3-noreviewer",
        });
        // Nothing confirms without a reviewer; earlier cycles' rows are
        // out of scope — the PINNACLE row is what this cycle must leave
        // pending (a cap-deferred candidate may also re-detect here and
        // is likewise pending — that is correct behavior, not a leak).
        expect(detail).toMatch(/0 confirmed/);
        const rows = await reflections();
        const row = rows.find((r) => String(r.theme).includes("pinnacle"));
        expect(row?.review_status).toBe("pending");
        expect(String(row?.review_rationale)).toMatch(/no reviewer wired/);
        // THE ruling's core: the keyword-only path wrote NO confirmed
        // row anywhere in this cycle.
        const cycleRows = await pool.query(
          `SELECT review_status FROM nova_reflections
           WHERE agent_id = 'nova' AND cycle_id = 'f3-noreviewer'`
        );
        for (const r of (cycleRows.rows ?? []) as Array<{ review_status?: string }>) {
          expect(r.review_status).toBe("pending");
        }
      } finally {
        await registry.closeAll();
      }
    }
  );

  it(
    "G2: a no-reviewer stall surfaces in health() as a NON-FATAL detail, and clears when a reviewer arrives",
    { timeout: 120_000 },
    async () => {
      await seedThemeFacts("aurora", 3);
      const registry = makeRegistry();
      try {
        // Cycle 1, no reviewer: the candidate pends with 'no reviewer
        // wired' — health() must SURFACE the stall (a detail field, NOT
        // a status change: search/get stay fully functional).
        await runReflectPass({ registry, agentId: "nova", cycleId: "g2-stall" });
        const stalled = registry.health();
        const agent = stalled.details.agents.nova;
        expect(agent.reflectionStall).toContain("no reviewer wired");
        expect(agent.reflectionStall).toContain("nothing is auto-accepted");
        expect(agent.status).toBe("ready"); // NON-FATAL: no degraded status

        // Cycle 2 with a confirming reviewer: the stall CLEARS (and the
        // aurora candidate confirms).
        const review = vi.fn(async () => ({ ...CONFIRM } as never));
        await runReflectPass({
          registry,
          agentId: "nova",
          cycleId: "g2-clear",
          deps: { review },
        });
        const cleared = registry.health();
        expect(cleared.details.agents.nova.reflectionStall).toBeUndefined();
        expect(cleared.details.agents.nova.status).toBe("ready");
      } finally {
        await registry.closeAll();
      }
    }
  );

  it(
    "idempotent per cycle id: a re-run with the SAME cycleId writes nothing new",
    { timeout: 120_000 },
    async () => {
      await seedThemeFacts("solstice", 3);
      const registry = makeRegistry();
      const review = vi.fn(async () => ({ ...CONFIRM } as never));
      try {
        await runReflectPass({
          registry,
          agentId: "nova",
          cycleId: "f3-idem",
          deps: { review },
        });
        const before = await pool.query(`SELECT COUNT(*)::int AS n FROM nova_reflections WHERE agent_id='nova'`);
        await runReflectPass({
          registry,
          agentId: "nova",
          cycleId: "f3-idem",
          deps: { review },
        });
        const after = await pool.query(`SELECT COUNT(*)::int AS n FROM nova_reflections WHERE agent_id='nova'`);
        expect(Number(after.rows?.[0]?.n)).toBe(Number(before.rows?.[0]?.n));
      } finally {
        await registry.closeAll();
      }
    }
  );
});
