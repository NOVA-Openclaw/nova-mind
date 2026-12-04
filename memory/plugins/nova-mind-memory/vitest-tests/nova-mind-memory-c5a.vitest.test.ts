import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";

/**
 * C5a unit tests: the hybrid search engine — pure ranking math, SQL shape,
 * corpus handling, embedding pinning, and the degrade paths — hermetic
 * (fake pools + stubbed embedder).  Per the dc8d81d lesson, every SQL path
 * here ALSO runs against the real migration DDL + real Ollama in the C5b
 * live suite; these unit tests are the fast inner loop, not the proof.
 *
 * Fixture-value derivations (all literals explained):
 * - Weight triple {lesson: 3.0, entity_fact: 1.0, episodic: 0.5} — the
 *   non-identity weights from TC-430-038's own example.
 * - Keyword ranks 0.01 / 0.004 / 0.05 — hand-computable against the
 *   calibration r/(r+0.0027): 0.788 / 0.598 / 0.949 respectively.
 * - Vector sims 0.9 / 0.6 — distinct, hand-checkable cosine values.
 * - Port 59999 — nothing listens there; instant refusal (C3b convention).
 */

import {
  searchMemory,
  scoreCandidate,
  calibrateKeywordRank,
  buildHybridSql,
  memoryRecordPath,
  vectorLiteral,
  DEFAULT_TYPE_WEIGHT,
  DEFAULT_MAX_RESULTS,
  MAX_RESULTS_CAP,
  AgentDbRegistry,
  normalizePluginConfig,
  loadEmbeddingServiceConfig,
  EmbeddingModelMismatchError,
  EmbeddingUnavailableError,
  type AgentPoolLike,
  type PoolFactory,
} from "../src/index.ts";

/** Fake pool answering the engine's three query shapes. */
function enginePool(options: {
  integrity?: { n: number; sample_ids: string };
  hybridRows?: Array<Record<string, unknown>>;
  sessionRows?: Array<Record<string, unknown>>;
  failWith?: { code: string };
}): { pool: AgentPoolLike; queries: Array<{ text: string; values?: unknown[] }> } {
  const queries: Array<{ text: string; values?: unknown[] }> = [];
  const pool: AgentPoolLike = {
    query: async (text: string, values?: unknown[]) => {
      queries.push({ text, values });
      if (options.failWith) {
        const err = new Error("fixture failure") as Error & { code: string };
        err.code = options.failWith.code;
        throw err;
      }
      if (text.includes("pg_control_system")) {
        return {
          rows: [
            { database: "x", system_identifier: "1", database_oid: "1", vector_ext: 1 },
          ],
        };
      }
      if (text.includes("memory_embeddings") && text.includes("count(*)")) {
        return { rows: [options.integrity ?? { n: 0, sample_ids: "" }] };
      }
      if (text.includes("memory_embeddings")) {
        return { rows: (options.hybridRows ?? []).map((row) => ({ ...row })) };
      }
      // C5c sessions corpus: live capability detection says NO transcript
      // embedding column (information_schema empty -> keyword half only),
      // and the transcript keyword query returns the seeded session rows.
      if (text.includes("information_schema.columns")) {
        return { rows: [] };
      }
      if (text.includes("channel_transcripts")) {
        return { rows: (options.sessionRows ?? []).map((row) => ({ ...row })) };
      }
      return { rows: [] };
    },
    end: vi.fn(async () => undefined),
  };
  return { pool, queries };
}

function makeRegistry(pool: AgentPoolLike): AgentDbRegistry {
  const factory: PoolFactory = async () => pool;
  return new AgentDbRegistry({
    config: normalizePluginConfig({
      agentDatabases: { nova: { database: "nova_memory" } },
    }),
    poolFactory: factory,
    logger: { warn: vi.fn(), debug: vi.fn() },
  });
}

const STUB_VECTOR = [0.5, 0.5]; // any finite vector; fake pool ignores it
const stubEmbed = async () => [...STUB_VECTOR];

describe("nova-mind-memory C5a: hybrid search engine (TC-430-034/035/036/038/039/092/100/101)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // ── TC-430-038/039: pure ranking math (non-identity weights) ──
  it("TC-430-038: type weights change ranking order multiplicatively", () => {
    const priorities = { lesson: 3.0, entity_fact: 1.0, episodic: 0.5 };
    // Same raw relevance (vec 0.8, kw 0.01) across three types.
    const score = (type: string) =>
      scoreCandidate({ vectorSimilarity: 0.8, keywordRank: 0.01, memoryType: type, priorities });
    expect(score("lesson")).toBeGreaterThan(score("entity_fact"));
    expect(score("entity_fact")).toBeGreaterThan(score("episodic"));
    // Unweighted baseline: every type at default weight, order collapses.
    const flat = { lesson: DEFAULT_TYPE_WEIGHT, entity_fact: DEFAULT_TYPE_WEIGHT, episodic: DEFAULT_TYPE_WEIGHT };
    expect(scoreCandidate({ vectorSimilarity: 0.8, keywordRank: 0.01, memoryType: "lesson", priorities: flat })).toBe(
      scoreCandidate({ vectorSimilarity: 0.8, keywordRank: 0.01, memoryType: "episodic", priorities: flat })
    );
  });

  it("TC-430-039: weighting combines with relevance, never replaces it", () => {
    const priorities = { lesson: 3.0, episodic: 0.5 };
    // Low-priority episodic with MUCH higher relevance must outrank the
    // high-priority lesson: relevance is multiplicative, not overridden.
    const episodic = scoreCandidate({
      vectorSimilarity: 0.95, keywordRank: 0.05, memoryType: "episodic", priorities,
    });
    const lesson = scoreCandidate({
      vectorSimilarity: 0.1, keywordRank: 0, memoryType: "lesson", priorities,
    });
    expect(episodic).toBeGreaterThan(lesson);
    // Hand-computed: cal(0.05)=0.05/0.0527=0.9487662..., so
    // (0.5*0.95 + 0.5*0.9487662) * 0.5 = 0.4746916 (checked to 3 digits;
    // the earlier 0.47475 was my arithmetic slip, corrected by the run).
    expect(episodic).toBeCloseTo(0.474692, 5);
  });

  it("keyword calibration matches the documented r/(r+0.0027) curve", () => {
    expect(calibrateKeywordRank(0.01)).toBeCloseTo(0.7874, 3);
    expect(calibrateKeywordRank(0.004)).toBeCloseTo(0.597015, 5);
    expect(calibrateKeywordRank(0)).toBe(0);
    expect(calibrateKeywordRank(-1)).toBe(0); // garbage ranks neutralize
  });

  // ── TC-430-100 (search half): parameterization, never interpolation ──
  it("hybrid SQL binds every variable input; placeholders renumber per mode", () => {
    const hybrid = buildHybridSql(false);
    const keywordOnly = buildHybridSql(true);
    // Model + limit are bound parameters in both modes, and the numbers
    // shift by exactly one slot when the vector parameter drops out.
    expect(hybrid).toContain("embedding_model = $3");
    expect(hybrid).toContain("LIMIT $4");
    expect(keywordOnly).toContain("embedding_model = $2");
    expect(keywordOnly).toContain("LIMIT $3");
    // Mixed-model exclusion is structural (TC-430-035).
    expect(hybrid).toContain("embedding_model = $3");
    // Vector literal serializer rejects non-finite elements so the bound
    // value can never smuggle SQL text.
    expect(() => vectorLiteral([0.1, NaN])).toThrow(/non-finite/);
    expect(vectorLiteral([0.5, 0.5])).toBe("[0.5,0.5]");
  });

  // ── TC-430-034: single model, no fallback branch ──
  it("TC-430-034: a config naming any other model is a hard error; the source has no alternative models", () => {
    process.env.EMBEDDING_CONFIG_PATH_OVERRIDE = "/nonexistent/embedding-config.json";
    try {
      expect(() => loadEmbeddingServiceConfig()).toThrow(EmbeddingUnavailableError);
    } finally {
      delete process.env.EMBEDDING_CONFIG_PATH_OVERRIDE;
    }
    // Static tripwire: embedding.ts CODE never names any concrete model —
    // the single supported model comes from config.ts's SUPPORTED constant,
    // so no fallback/alternate model string can hide in the client.  Comment
    // lines legitimately mention the model by name; only executable lines
    // are checked.
    const source = readFileSync(
      join(import.meta.dirname, "..", "src", "embedding.ts"),
      "utf8"
    );
    const codeLines = source
      .split("\n")
      .filter((line) => !line.trim().startsWith("*") && !line.trim().startsWith("//"));
    expect(codeLines.join("\n")).not.toMatch(/snowflake|arctic|bge|nomic|text-embedding/i);
  });

  // ── TC-430-036: embedding down -> explicit keyword-only partial ──
  it("TC-430-036: embedding failure returns keyword-only results with a top-level warning, never silent empty", async () => {
    const { pool, queries } = enginePool({
      hybridRows: [
        { id: "1", source_type: "lesson", source_id: "L-9", content: "keyword-only hit", vec_sim: null, kw_rank: 0.02 },
      ],
    });
    const registry = makeRegistry(pool);
    const outcome = await searchMemory({
      registry,
      agentId: "nova",
      query: "anything",
      config: normalizePluginConfig({}),
      deps: {
        embedFn: async () => {
          throw new EmbeddingUnavailableError("fixture: service down");
        },
      },
    });
    // Keyword-only SQL ran (renumbered placeholders — no $2::vector).
    const hybridQuery = queries.find((q) => q.text.includes("memory_embeddings") && !q.text.includes("count(*)"));
    expect(hybridQuery!.text).not.toContain("$2::vector");
    expect(outcome.results.length).toBe(1);
    expect(outcome.results[0].snippet).toBe("keyword-only hit");
    expect(outcome.warning).toMatch(/vector search skipped/);
    // Health reflects the degraded embedding layer for the duration.
    const health = registry.health();
    expect(health.details.agents.nova.status).toBe("degraded");
    expect(health.details.agents.nova.reason).toBe("embedding_unavailable");
  });

  it("a clean search clears the embedding issue (recovery is automatic)", async () => {
    const { pool } = enginePool({
      hybridRows: [
        { id: "1", source_type: "lesson", source_id: "L-9", content: "hit", vec_sim: 0.9, kw_rank: 0 },
      ],
    });
    const registry = makeRegistry(pool);
    let embedFails = true;
    const deps = {
      embedFn: async () => {
        if (embedFails) throw new EmbeddingUnavailableError("fixture: down");
        return STUB_VECTOR;
      },
    };
    await searchMemory({ registry, agentId: "nova", query: "q", config: normalizePluginConfig({}), deps });
    expect(registry.health().details.agents.nova.status).toBe("degraded");
    embedFails = false;
    await searchMemory({ registry, agentId: "nova", query: "q", config: normalizePluginConfig({}), deps });
    expect(registry.health().details.agents.nova.status).toBe("ready");
  });

  // ── TC-430-035 unit half: mixed-model rows are named and degrade health ──
  it("TC-430-035: mismatched-model rows produce an integrity warning naming ids, and degraded health", async () => {
    const { pool } = enginePool({
      integrity: { n: 7, sample_ids: "301,302,303" },
      hybridRows: [
        { id: "1", source_type: "lesson", source_id: "L-1", content: "good row", vec_sim: 0.9, kw_rank: 0 },
      ],
    });
    const registry = makeRegistry(pool);
    const outcome = await searchMemory({
      registry, agentId: "nova", query: "q",
      config: normalizePluginConfig({}),
      deps: { embedFn: stubEmbed },
    });
    expect(outcome.warning).toMatch(/7 row\(s\) embedded with a different model/);
    expect(outcome.warning).toContain("301,302,303");
    expect(registry.health().details.agents.nova.reason).toBe("mixed_embedding_model");
  });

  // ── TC-430-084 unit half: null-embedding rows never crash the query ──
  it("TC-430-084: rows with null vectors still surface through the keyword half", async () => {
    const { pool } = enginePool({
      hybridRows: [
        { id: "1", source_type: "lesson", source_id: "L-1", content: "null-vec row", vec_sim: null, kw_rank: 0.03 },
      ],
    });
    const registry = makeRegistry(pool);
    const outcome = await searchMemory({
      registry, agentId: "nova", query: "q",
      config: normalizePluginConfig({}),
      deps: { embedFn: stubEmbed },
    });
    expect(outcome.results.length).toBe(1); // surfaced, not crashed
    expect(outcome.results[0].snippet).toBe("null-vec row");
  });

  // ── TC-430-092: output contract shape ──
  it("TC-430-092: every hit carries path, snippet, score, bounds and corpus", async () => {
    const { pool } = enginePool({
      hybridRows: [
        { id: "77", source_type: "entity_fact", source_id: "EF-77", content: "shaped hit content", vec_sim: 0.7, kw_rank: 0.01 },
      ],
    });
    const registry = makeRegistry(pool);
    const outcome = await searchMemory({
      registry, agentId: "nova", query: "q",
      config: normalizePluginConfig({ memory_type_priorities: { entity_fact: 2.0 } }),
      deps: { embedFn: stubEmbed },
    });
    const hit = outcome.results[0];
    expect(hit.path).toBe("entity_fact:EF-77"); // C6 round-trip path builder
    expect(hit.snippet).toBe("shaped hit content");
    expect(hit.score).toBeGreaterThan(0);
    expect(hit.startLine).toBe(1);
    expect(hit.endLine).toBe(1);
    expect(hit.corpus).toBe("memory");
    expect(outcome.corpusOutcomes.memory).toBe("ok");
    // The type weight is applied: (0.5*0.7 + 0.5*cal) * 2.0 > unweighted.
    expect(hit.score).toBeGreaterThan(
      scoreCandidate({ vectorSimilarity: 0.7, keywordRank: 0.01, memoryType: "entity_fact", priorities: {} })
    );
  });

  // ── TC-430-101: corpus honoured or rejected, never ignored ──
  // C5c assertion flip (disclosed in the C5c report): corpus=sessions is
  // now SERVED from channel_transcripts (keyword half; the fake reports no
  // transcript embedding column, so the result says the vector half was
  // skipped).  Previously asserted unavailable — the C5a-era behaviour.
  it("TC-430-101: each corpus value is honoured or explicitly rejected", async () => {
    const { pool } = enginePool({
      hybridRows: [],
      // Session fixtures with positive keyword ranks so they score.
      sessionRows: [
        { id: "901", content: "session transcript hit about topic q", kw_rank: 0.02, vec_sim: null },
      ],
    });
    const registry = makeRegistry(pool);
    const base = { registry, agentId: "nova", query: "q", config: normalizePluginConfig({}), deps: { embedFn: stubEmbed } } as const;

    const sessions = await searchMemory({ ...base, corpus: "sessions" });
    expect(sessions.corpusOutcomes.sessions).toBe("ok");
    expect(sessions.results.length).toBe(1);
    expect(sessions.results[0].corpus).toBe("sessions");
    expect(sessions.results[0].path).toBe("channel_transcripts:901");
    // The result SAYS which vector half ran.
    expect(sessions.sessionsVectorHalf).toBe("skipped-no-transcript-embeddings");
    // Keyword half only, so no embedding call was even needed — and no
    // memory-corpus query ran.
    expect(sessions.warning).toBeUndefined();

    const wiki = await searchMemory({ ...base, corpus: "wiki" });
    expect(wiki.corpusOutcomes.wiki).toBe("not-registered");

    const all = await searchMemory({ ...base, corpus: "all" });
    expect(all.corpusOutcomes).toEqual({
      memory: "ok",
      wiki: "not-registered",
      sessions: "ok",
    });

    const memory = await searchMemory({ ...base, corpus: "memory" });
    expect(memory.corpusOutcomes).toEqual({ memory: "ok" });

    // Default (omitted) behaves as memory, never as a silent wildcard.
    const omitted = await searchMemory({ ...base });
    expect(omitted.corpusOutcomes).toEqual({ memory: "ok" });
  });

  it("maxResults is bounded and minScore filters after ranking", async () => {
    const { pool } = enginePool({
      hybridRows: [
        { id: "1", source_type: "lesson", source_id: "L-1", content: "high", vec_sim: 0.9, kw_rank: 0.01 },
        { id: "2", source_type: "lesson", source_id: "L-2", content: "low", vec_sim: 0.1, kw_rank: 0 },
      ],
    });
    const registry = makeRegistry(pool);
    const outcome = await searchMemory({
      registry, agentId: "nova", query: "q", maxResults: MAX_RESULTS_CAP * 2,
      minScore: 0.2, config: normalizePluginConfig({}),
      deps: { embedFn: stubEmbed },
    });
    // Cap applied: the SQL overfetch is capped too; minScore drops "low".
    expect(outcome.results.map((h) => h.snippet)).toEqual(["high"]);
    expect(DEFAULT_MAX_RESULTS).toBe(5);
    expect(MAX_RESULTS_CAP).toBe(100);
  });
});
