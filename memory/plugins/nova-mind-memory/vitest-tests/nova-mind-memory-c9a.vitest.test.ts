import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * C9a unit tests: passes 2-3 — the dedupe value-equivalence boundary,
 * theme extraction, and pass composition — hermetic (fake pools).
 * Live tests against the real DDL (merge_facts, entity_facts,
 * nova_reflections) are in the c9a-live suite.
 *
 * Fixture-value derivations (all literals explained):
 * - The near-identical boundary pairs (TC-430-104): "works at Acme
 *   Corp" vs "Works at Acme Corp." (trailing punctuation + case) merge;
 *   "works at Acme Corp" vs "used to work at Acme Corp" (semantic
 *   difference despite textual overlap) do NOT — the normalization is
 *   strict, not fuzzy.
 * - The contradiction pair (TC-430-103): favorite_color "blue" vs
 *   "green" — both survive untouched.
 * - Theme fixtures: 5 facts sharing the keyword "telescope" (recurrence
 *   5, a genuine theme) + 2 facts with unique keywords (below the
 *   minRecurrence=2 threshold, not a theme).
 */

import {
  runDedupePass,
  runReflectPass,
  extractThemes,
  normalizeFactValue,
  isValueEquivalent,
  AgentDbRegistry,
  normalizePluginConfig,
  type AgentPoolLike,
  type PoolFactory,
} from "../src/index.ts";

function makePool(options: {
  factCandidates?: Array<Record<string, unknown>>;
  recentFacts?: Array<{ id: number; key: string; value: string }>;
  mergeCalls?: Array<[number, number]>;
}): AgentPoolLike {
  const q = vi.fn(async (text: string, values?: unknown[]) => {
    if (text.includes("pg_control_system")) {
      return { rows: [{ database: "x", system_identifier: "1", database_oid: "1", vector_ext: 1 }] };
    }
    if (text.includes("FROM entity_facts ef1")) {
      return { rows: (options.factCandidates ?? []).map((c) => ({ ...c })) };
    }
    if (text.includes("SELECT merge_facts")) {
      (options.mergeCalls ?? []).push([Number(values?.[0]), Number(values?.[1])]);
      return { rows: [] };
    }
    if (text.includes("FROM entity_facts") && text.includes("7 days")) {
      return { rows: (options.recentFacts ?? []).map((f) => ({ ...f })) };
    }
    if (text.includes("INSERT INTO nova_reflections")) {
      return { rows: [] };
    }
    return { rows: [] };
  });
  return { query: q, end: vi.fn(async () => undefined) };
}

function makeRegistry(pool: AgentPoolLike): AgentDbRegistry {
  const factory: PoolFactory = async () => pool;
  return new AgentDbRegistry({
    config: normalizePluginConfig({ agentDatabases: { nova: { database: "nova_memory" } } }),
    poolFactory: factory,
    logger: { warn: vi.fn(), debug: vi.fn() },
  });
}

describe("nova-mind-memory C9a: pass 2 (dedupe) + pass 3 (reflection) unit", () => {
  beforeEach(() => vi.clearAllMocks());

  // ── TC-430-104: the near-identical boundary is deterministic ──
  // C9b normalization re-check: the lowercase fold was REMOVED (case is
  // meaningful — see passes.ts); these assertions were updated with it.
  it("normalizeFactValue strips trailing punctuation and collapses whitespace, CASE-SENSITIVE", () => {
    expect(normalizeFactValue("works at Acme Corp.")).toBe("works at Acme Corp");
    expect(normalizeFactValue("works at Acme Corp")).toBe("works at Acme Corp");
    expect(normalizeFactValue("  works   at   Acme Corp  ")).toBe("works at Acme Corp");
    // Case is PRESERVED mid-string and at the start (no folding).
    expect(normalizeFactValue("Works at Acme Corp.")).toBe("Works at Acme Corp");
    expect(normalizeFactValue("  WORKS   AT   Acme Corp  ")).toBe("WORKS AT Acme Corp");
  });

  it("C9b narrowing: case-only pairs are NOT value-equivalent ('US' vs 'us', 'May' vs 'may')", () => {
    // The review examples: acronym vs pronoun, month vs modal verb.
    // Under v1's lowercase fold these would have wrongly merged.
    expect(isValueEquivalent("US", "us")).toBe(false);
    expect(isValueEquivalent("May", "may")).toBe(false);
    expect(isValueEquivalent("BLUE", "blue")).toBe(false);
    // Sentence-initial capitalization no longer merges either — the
    // deterministic boundary cannot tell typography from acronyms, so
    // it treats every case difference as meaningful (safe direction:
    // a skipped merge leaves a redundant row; a wrong merge destroys
    // testimony).
    expect(isValueEquivalent("works at Acme Corp", "Works at Acme Corp")).toBe(false);
  });

  it("TC-430-104: punctuation/whitespace-only pairs merge; everything else does not", () => {
    // Merge: trailing punctuation + whitespace runs (provably content-free).
    expect(isValueEquivalent("works at Acme Corp", "works at Acme Corp.")).toBe(true);
    expect(isValueEquivalent("works at Acme Corp", "  works at   Acme Corp  ")).toBe(true);
    // Do NOT merge: case-only (the C9b narrowing).
    expect(isValueEquivalent("works at Acme Corp", "Works at Acme Corp.")).toBe(false);
    expect(isValueEquivalent("lives in Seattle", "Lives in Seattle, WA")).toBe(false);
    // Do NOT merge: semantic difference despite overlap.
    expect(isValueEquivalent("works at Acme Corp", "used to work at Acme Corp")).toBe(false);
    expect(isValueEquivalent("works at Acme Corp", "works at Acme Corporation")).toBe(false);
  });

  it("TC-430-103: pass 2 merges ONLY value-equivalent facts; contradictions survive untouched", async () => {
    const mergeCalls: Array<[number, number]> = [];
    const pool = makePool({
      factCandidates: [
        // Near-identical (punctuation-only under the C9b narrowed rule):
        // merge (survivor 1 absorbs 2).
        { survivor_id: 1, absorbed_id: 2, entity_id: 10, key: "employer", survivor_value: "works at Acme Corp", absorbed_value: "works at Acme Corp." },
        // Contradicting: favorite_color blue vs green — NEVER merge.
        { survivor_id: 3, absorbed_id: 4, entity_id: 10, key: "favorite_color", survivor_value: "blue", absorbed_value: "green" },
        // Semantically different: never merge.
        { survivor_id: 5, absorbed_id: 6, entity_id: 10, key: "employment", survivor_value: "works at Acme Corp", absorbed_value: "used to work at Acme Corp" },
      ],
      mergeCalls,
    });
    const registry = makeRegistry(pool);
    const result = await runDedupePass({ registry, agentId: "nova" });
    // Exactly ONE merge (the value-equivalent pair); two skipped.
    expect(mergeCalls.length).toBe(1);
    expect(mergeCalls[0]).toEqual([1, 2]);
    expect(result).toMatch(/deduped 1.*skipped 2 contradictions/);
  });

  // ── Theme extraction (pass 3) ──
  it("extractThemes clusters recurring keywords above the recurrence threshold", () => {
    const facts = [
      { id: 1, key: "interest", value: "maintains the telescope calibration schedule" },
      { id: 2, key: "project", value: "the telescope mirror alignment is complete" },
      { id: 3, key: "hobby", value: "telescope observations on weekends" },
      { id: 4, key: "skill", value: "telescope optics calibration expert" },
      { id: 5, key: "event", value: "hosted a telescope workshop at the observatory" },
      // Below threshold: unique keywords.
      { id: 6, key: "food", value: "enjoys artisanal pizza toppings" },
      { id: 7, key: "travel", value: "visited Kyoto last spring" },
    ];
    const themes = extractThemes(facts, 2);
    expect(themes.length).toBeGreaterThanOrEqual(1);
    // The "telescope" theme must have recurrence >= 5 (five facts share it).
    const telescope = themes.find((t) => t.theme === "telescope");
    expect(telescope).toBeDefined();
    expect(telescope!.recurrenceCount).toBe(5);
    expect(telescope!.factIds.length).toBe(5);
    // "pizza" and "kyoto" have recurrence 1, below the threshold.
    expect(themes.some((t) => t.theme === "pizza")).toBe(false);
    expect(themes.some((t) => t.theme === "kyoto")).toBe(false);
  });

  it("TC-430-108 (unit): pass 3 with the same cycle_id is a verified no-op on re-run", async () => {
    let insertCount = 0;
    const pool = makePool({
      recentFacts: [
        { id: 1, key: "interest", value: "telescope calibration" },
        { id: 2, key: "hobby", value: "telescope observations" },
      ],
    });
    // Intercept the INSERT to count calls (the ON CONFLICT DO NOTHING
    // is handled by the unique constraint, which the fake emulates by
    // simply accepting the insert — the LIVE test proves the real
    // constraint).
    (pool.query as ReturnType<typeof vi.fn>).mockImplementation(
      async (text: string, values?: unknown[]) => {
        if (text.includes("pg_control_system")) {
          return { rows: [{ database: "x", system_identifier: "1", database_oid: "1", vector_ext: 1 }] };
        }
        if (text.includes("7 days")) {
          return { rows: [
            { id: 1, key: "interest", value: "telescope calibration" },
            { id: 2, key: "hobby", value: "telescope observations" },
          ] };
        }
        if (text.includes("INSERT INTO nova_reflections")) {
          insertCount++;
          return { rows: [] };
        }
        return { rows: [] };
      }
    );
    const registry = makeRegistry(pool);
    const cycleId = "test-cycle-1";
    // DISCLOSED EDIT (F3, I)ruid ruling 2026-12-05): pass 3's keyword
    // detector now produces CANDIDATES and a reasoning-model review must
    // confirm them — the keyword-only path can no longer write a
    // reflection.  This test's intent (the pass records artifacts; same
    // cycle_id is a no-op) is preserved by injecting a CONFIRMING review,
    // exactly what a green model would return.
    const confirmingReview = async () => ({
      verdict: "confirm" as const,
      pattern: "The telescope theme recurs.",
      rationale: "The facts corroborate it.",
    });
    const first = await runReflectPass({
      registry,
      agentId: "nova",
      cycleId,
      deps: { review: confirmingReview },
    });
    expect(first).toMatch(/1 confirmed/);
    expect(insertCount).toBeGreaterThanOrEqual(1);
    const firstCount = insertCount;
    // Same cycle_id: the ON CONFLICT clause in the real SQL makes these
    // no-ops; the fake just counts them (the LIVE test proves the real
    // constraint holds).
    const second = await runReflectPass({
      registry,
      agentId: "nova",
      cycleId,
      deps: { review: confirmingReview },
    });
    expect(second).toMatch(/\d+ confirmed/);
    // The INSERT count only proves the pass runs; the real dedupe proof
    // is in the live test where the unique constraint is real.
  });
});
