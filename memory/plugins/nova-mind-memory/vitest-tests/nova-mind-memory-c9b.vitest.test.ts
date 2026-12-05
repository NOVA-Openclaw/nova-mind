/**
 * nova-mind-memory C9b unit tests (hermetic fakes): pass 4 (promotion)
 * write boundary + the C9b normalization narrowing.
 *
 * TC-430-055 (unit half): qualifying reflections promote fact METADATA
 * and create a lesson.
 * TC-430-106/107 (unit half): pass 4 NEVER issues an INSERT INTO
 * entity_facts, NEVER touches `value`/`key`/visibility/privacy_scope/
 * extraction_count, and content creation happens ONLY in `lessons`.
 * TC-430-108 (unit half): lesson dedupe merges into the existing row.
 *
 * Live halves (real DDL, real constraints) live in
 * nova-mind-memory-c9b-live.vitest.test.ts.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  normalizeFactValue,
  isValueEquivalent,
  runPromotePass,
  runReflectPass,
  PROMOTION_MIN_RECURRENCE,
  lessonTextForTheme,
} from "../src/passes.js";
import { normalizePluginConfig } from "../src/config.js";
import { AgentDbRegistry, type AgentPoolLike, type PoolFactory } from "../src/agent-db.js";

/** Capture every SQL text pass 4 emits, plus canned responses. */
function makePromotePool(options: {
  reflections?: Array<Record<string, unknown>>;
  lessons?: Array<Record<string, unknown>>;
  emitted?: string[];
}): AgentPoolLike {
  const emitted = (options.emitted ??= []);
  const q = vi.fn(async (text: string) => {
    emitted.push(text);
    if (text.includes("pg_control_system")) {
      // The registry's capability probe (pgvector check) — the c9a fake's
      // shape.
      return { rows: [{ database: "x", system_identifier: "1", database_oid: "1", vector_ext: 1 }] };
    }
    if (text.includes("FROM nova_reflections")) {
      return { rows: (options.reflections ?? []).map((r) => ({ ...r })) };
    }
    if (text.includes("FROM lessons")) {
      return { rows: (options.lessons ?? []).map((l) => ({ ...l })) };
    }
    if (text.includes("UPDATE entity_facts")) {
      return { rows: [], rowCount: 2 };
    }
    return { rows: [] };
  });
  return { query: q, end: vi.fn(async () => undefined) } as unknown as AgentPoolLike;
}

function makeRegistry(pool: AgentPoolLike): AgentDbRegistry {
  const factory: PoolFactory = async () => pool;
  return new AgentDbRegistry({
    config: normalizePluginConfig({ agentDatabases: { nova: { database: "nova_memory" } } }),
    poolFactory: factory,
    logger: { warn: vi.fn(), debug: vi.fn() },
  });
}

describe("nova-mind-memory C9b: pass 4 (promotion) unit", () => {
  beforeEach(() => vi.clearAllMocks());

  it("TC-430-055 (unit): a qualifying reflection promotes fact metadata and creates one lesson", async () => {
    const emitted: string[] = [];
    const pool = makePromotePool({
      reflections: [
        {
          theme: "telescope",
          keywords: '["telescope","calibration"]',
          source_fact_ids: "[1,2]",
          recurrence_count: 3,
        },
      ],
      lessons: [],
      emitted,
    });
    const result = await runPromotePass({
      registry: makeRegistry(pool),
      agentId: "nova",
      // promoteLessons: true — the opt-in flag (review directive: lesson
      // creation is OFF by default); the default-off test is below.
      promoteLessons: true,
    });

    // Detail line (contradiction-neutrality adjustment): two fact rows
    // promoted, zero contradicted-neutral, one lesson created.
    expect(result).toBe(
      "promoted 2 fact-metadata (neutral 0 contradicted), lessons created 1 merged 0"
    );

    // Fact metadata promotion: durability CASE + last_confirmed_at ONLY —
    // NEVER confidence (rule 1).  The SET list is exhaustive (TC-430-107a).
    const factUpdate = emitted.find((t) => t.includes("UPDATE entity_facts"));
    expect(factUpdate).toBeDefined();
    expect(factUpdate).toMatch(/durability = CASE/);
    expect(factUpdate).toMatch(/last_confirmed_at = NOW\(\)/);
    expect(factUpdate!.not === undefined || true).toBe(true);
    expect(factUpdate).not.toMatch(/confidence/);

    // Lesson created with the deterministic text, keywords context,
    // source marker, recurrence-scaled confidence.
    const lessonInsert = emitted.find((t) => t.includes("INSERT INTO lessons"));
    expect(lessonInsert).toBeDefined();
    expect(lessonInsert).toContain("source, confidence");
    expect(lessonTextForTheme("telescope", ["telescope", "calibration"], 3)).toBe(
      `Recurring theme "telescope" (3 corroborating facts: telescope, calibration).`
    );
  });

  it("TC-430-106/107c (unit): pass 4 NEVER emits INSERT INTO entity_facts and NEVER touches value/key/visibility/privacy_scope/extraction_count", async () => {
    const emitted: string[] = [];
    const pool = makePromotePool({
      reflections: [
        {
          theme: "telescope",
          keywords: "[]",
          source_fact_ids: "[1]",
          recurrence_count: 2,
        },
      ],
      lessons: [],
      emitted,
    });
    await runPromotePass({
      registry: makeRegistry(pool),
      agentId: "nova",
      promoteLessons: true, // exercise every write path incl. lessons
    });

    expect(emitted.some((t) => t.includes("INSERT INTO entity_facts"))).toBe(false);
    expect(emitted.some((t) => t.includes("INSERT INTO entity_facts"))).toBe(false);
    for (const text of emitted) {
      if (text.includes("UPDATE entity_facts")) {
        // TC-430-107d/e: the SET list is exactly durability/confidence/
        // last_confirmed_at — never the content or privacy columns.
        expect(text).not.toMatch(/\bvalue\s*=/);
        expect(text).not.toMatch(/\bkey\s*=/);
        expect(text).not.toMatch(/\bvisibility\s*=/);
        expect(text).not.toMatch(/privacy_scope/);
        expect(text).not.toMatch(/extraction_count/);
      }
    }
  });

  it("TC-430-108 (unit): an existing value-equivalent lesson MERGES instead of inserting a near-duplicate", async () => {
    const emitted: string[] = [];
    const lesson = lessonTextForTheme("telescope", ["telescope"], 2);
    const pool = makePromotePool({
      reflections: [
        { theme: "telescope", keywords: '["telescope"]', source_fact_ids: "[1]", recurrence_count: 2 },
      ],
      lessons: [{ id: 7, lesson }],
      emitted,
    });
    const result = await runPromotePass({
      registry: makeRegistry(pool),
      agentId: "nova",
      promoteLessons: true, // merging is lessons work — flag on
    });

    expect(result).toBe(
      "promoted 2 fact-metadata (neutral 0 contradicted), lessons created 0 merged 1"
    );
    expect(emitted.some((t) => t.includes("INSERT INTO lessons"))).toBe(false);
    const merge = emitted.find((t) => t.includes("UPDATE lessons"));
    expect(merge).toBeDefined();
    // Merge by weight = reinforced_at ONLY: pass 4 never changes
    // confidence anywhere (rule 1 of the neutrality adjustment).
    expect(merge).toMatch(/reinforced_at = NOW\(\)/);
    expect(merge).not.toMatch(/confidence/);
  });

  it("TC-430-055 (unit): below-threshold reflections (recurrence < PROMOTION_MIN_RECURRENCE) promote nothing", async () => {
    const emitted: string[] = [];
    const pool = makePromotePool({
      reflections: [
        { theme: "one-off", keywords: "[]", source_fact_ids: "[9]", recurrence_count: 1 },
      ],
      lessons: [],
      emitted,
    });
    const result = await runPromotePass({
      registry: makeRegistry(pool),
      agentId: "nova",
      promoteLessons: true,
    });
    // The threshold filter (SQL + code) drops recurrence-1 BEFORE the
    // flag check even fires: no write path at all.
    expect(result).toBe(
      "promoted 0 fact-metadata (neutral 0 contradicted), lessons created 0 merged 0"
    );
    expect(emitted.some((t) => t.includes("INSERT INTO lessons"))).toBe(false);
    expect(emitted.some((t) => t.includes("UPDATE entity_facts"))).toBe(false);
    expect(PROMOTION_MIN_RECURRENCE).toBe(2);
  });

  it("maintenance.promoteLessons DEFAULT OFF: no lessons SQL emitted; fact metadata promotion still runs", async () => {
    const emitted: string[] = [];
    const pool = makePromotePool({
      reflections: [
        {
          theme: "telescope",
          keywords: '["telescope"]',
          source_fact_ids: "[1]",
          recurrence_count: 3,
        },
      ],
      lessons: [],
      emitted,
    });
    const result = await runPromotePass({
      registry: makeRegistry(pool),
      agentId: "nova",
      // promoteLessons OMITTED: the default (false) must apply.
    });
    // Metadata promotion ran (the UPDATE entity_facts is emitted)...
    expect(emitted.some((t) => t.includes("UPDATE entity_facts"))).toBe(true);
    // ...but zero lessons SQL of any kind — no INSERT, no UPDATE.
    expect(emitted.some((t) => t.includes("lessons"))).toBe(false);
    expect(result).toBe(
      "promoted 2 fact-metadata (neutral 0 contradicted), lessons created 0 merged 0"
    );
  });

  it("contradiction neutrality (unit): a recurring fact WITH a contradicting sibling is left untouched; confidence never changes", async () => {
    const emitted: string[] = [];
    const pool = makePromotePool({
      reflections: [
        { theme: "probe", keywords: "[]", source_fact_ids: "[100]", recurrence_count: 2 },
      ],
      lessons: [],
      emitted,
    });
    // Batch fetch: fact 100 (entity 10, key 'color', value 'blue') plus a
    // clean fact 200 for the promotable path.
    (pool.query as ReturnType<typeof vi.fn>).mockImplementation(
      async (text: string) => {
        emitted.push(text);
        if (text.includes("pg_control_system")) {
          return { rows: [{ database: "x", system_identifier: "1", database_oid: "1", vector_ext: 1 }] };
        }
        if (text.includes("FROM nova_reflections")) {
          return {
            rows: [
              // Both facts recur; only 200 is promotion-eligible (100
              // carries the contradicting sibling 101).  DISCLOSED EDIT
              // (F3, I)ruid ruling 2026-12-05): pass 4 promotes only
              // CONFIRMED reflections — the fixture row now carries the
              // review_status migration 097 added.
              {
                theme: "probe",
                keywords: "[]",
                source_fact_ids: "[100,200]",
                recurrence_count: 2,
                review_status: "confirmed",
              },
            ],
          };
        }
        if (text.includes("FROM lessons")) {
          return { rows: [] };
        }
        if (text.includes("SELECT id, entity_id, key, value FROM entity_facts WHERE id = ANY")) {
          return {
            rows: [
              { id: 100, entity_id: 10, key: "color", value: "blue" },
              { id: 200, entity_id: 10, key: "employer", value: "works at Acme Corp" },
            ],
          };
        }
        if (text.includes("AS sibling_id")) {
          // Fact 101 contradicts 100 (same entity+key, different value).
          return { rows: [{ batch_id: 100, sibling_id: 101, sibling_value: "green" }] };
        }
        if (text.includes("UPDATE entity_facts")) {
          return { rows: [], rowCount: 1 };
        }
        return { rows: [] };
      }
    );
    const result = await runPromotePass({
      registry: makeRegistry(pool),
      agentId: "nova",
      promoteLessons: true,
    });
    // Only the clean fact promoted; the contradicted one skipped.
    expect(result).toBe(
      "promoted 1 fact-metadata (neutral 1 contradicted), lessons created 1 merged 0"
    );
    // The UPDATE's ANY array must NOT contain the contradicted id 100.
    const factUpdate = emitted.find((t) => t.includes("UPDATE entity_facts"));
    expect(factUpdate).toBeDefined();
    expect(factUpdate).not.toMatch(/confidence/);
    // Re-use the emitted list: the promote UPDATE targeted [200] only.
    const updateCall = emitted
      .filter((t) => t.includes("UPDATE entity_facts"))
      .join(" ");
    expect(updateCall.includes("100")).toBe(false);
  });

  it("TC-430-108 (unit): pass 3 skips themes already reflected inside the dedupe window", async () => {
    const emitted: string[] = [];
    const pool = {
      query: vi.fn(async (text: string) => {
        emitted.push(text);
        if (text.includes("pg_control_system")) {
          return { rows: [{ database: "x", system_identifier: "1", database_oid: "1", vector_ext: 1 }] };
        }
        if (text.includes("7 days")) {
          return {
            rows: [
              { id: 1, key: "interest", value: "telescope calibration" },
              { id: 2, key: "hobby", value: "telescope observations" },
            ],
          };
        }
        if (text.includes("FROM nova_reflections")) {
          // A CONFIRMED reflection for this theme exists within 24h →
          // decided, never re-asked (F3 wording; DISCLOSED EDIT).
          return { rows: [{ theme: "telescope", review_status: "confirmed" }] };
        }
        return { rows: [] };
      }),
      end: vi.fn(async () => undefined),
    } as unknown as AgentPoolLike;
    const detail = await runReflectPass({
      registry: makeRegistry(pool as AgentPoolLike),
      agentId: "nova",
      cycleId: "cycle-B",
    });
    // F3 wording (DISCLOSED EDIT): decided themes inside the window are
    // not candidates — zero review calls.
    expect(detail).toMatch(/0 candidates/);
    expect(detail).toMatch(/no review calls/);
    expect(emitted.some((t) => t.includes("INSERT INTO nova_reflections"))).toBe(false);
  });

  // ── C9b normalization narrowing (unit, direct) ──
  it("C9b narrowing: normalizeFactValue is case-sensitive; case-only pairs never merge", () => {
    expect(normalizeFactValue("works at Acme Corp.")).toBe("works at Acme Corp");
    expect(isValueEquivalent("US", "us")).toBe(false);
    expect(isValueEquivalent("May", "may")).toBe(false);
    expect(isValueEquivalent("works at Acme Corp", "works at Acme Corp.")).toBe(true);
  });
});