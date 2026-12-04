/**
 * Hybrid memory_search engine for nova-mind-memory (C5).
 *
 * pgvector cosine half + keyword half over the agent's memory_embeddings
 * table (the product's real semantic store: vector(1024), ivfflat cosine
 * index, search_memories() precedent in database/schema.sql), ranked with
 * memory_type_priorities applied MULTIPLICATIVELY to relevance (AC1 /
 * TC-430-038/039).  Every SQL path here also runs live against the real DDL
 * in the C5b staging tests — the dc8d81d lesson: hermetic fakes that model
 * projected output hide schema errors.
 *
 * Invariants:
 *   * Only rows embedded with the configured model are ever compared —
 *     mismatched-model rows are excluded from BOTH halves, named in an
 *     integrity warning, and degrade health (TC-430-035, never blend).
 *   * Embedding-service failure yields an explicit keyword-only partial
 *     result with a TOP-LEVEL warning — never a silent empty (TC-430-036).
 *   * All variable input goes through bind parameters ($1...), never
 *     interpolation (TC-430-100).
 */

import type { AgentDbRegistry, AgentPoolLike } from "./agent-db.js";
import { resolveTypeWeight, type NormalizedPluginConfig } from "./config.js";
import { SUPPORTED_EMBEDDING_MODEL } from "./config.js";
import { EmbeddingUnavailableError } from "./embedding.js";

/** Hybrid merge weights: symmetric, documented, tunable (TC-430-038/039). */
export const W_VECTOR = 0.5;
export const W_KEYWORD = 0.5;
/**
 * Keyword-rank calibration from the host's documented PostgreSQL hybrid
 * merge (docs/concepts/memory.md): r / (r + 0.0027) fits ts_rank onto the
 * same scale as cosine similarity.
 */
export const KEYWORD_CALIBRATION = 0.0027;

/** Default + hard cap for maxResults (bounded fields per C5 mandate). */
export const DEFAULT_MAX_RESULTS = 5;
export const MAX_RESULTS_CAP = 100;

/** A single shaped search hit (TC-430-092: path, snippet, score, bounds). */
export interface SearchHit {
  path: string;
  snippet: string;
  score: number;
  startLine: number;
  endLine: number;
  corpus: "memory";
}

export type CorpusOutcome = "ok" | "unavailable" | "not-registered";

/** The search result: hits + per-corpus outcomes + top-level warning. */
export interface SearchOutcome {
  results: SearchHit[];
  corpusOutcomes: Record<string, CorpusOutcome>;
  /** Present ONLY when results are partial — callers must surface it. */
  warning?: string;
}

/**
 * Build the addressable record path for one memory row.  Shared with C6's
 * memory_get so search→get round-trips resolve to the same record
 * (TC-430-095/096): `<source_type>:<source_id>`.
 */
export function memoryRecordPath(sourceType: unknown, sourceId: unknown): string {
  return `${String(sourceType)}:${String(sourceId)}`;
}

/**
 * Calibrate a raw ts_rank onto the cosine scale (see KEYWORD_CALIBRATION).
 */
export function calibrateKeywordRank(rank: number): number {
  if (!Number.isFinite(rank) || rank <= 0) return 0;
  return rank / (rank + KEYWORD_CALIBRATION);
}

/**
 * Final ranking function (pure, TC-430-038/039 unit-tested):
 *   score = (W_VECTOR * vectorSimilarity + W_KEYWORD * calibratedKeyword)
 *           * memoryTypeWeight
 * The type weight multiplies relevance — it never REPLACES it, so a
 * low-priority type with far higher relevance can still outrank a
 * high-priority type.
 */
export function scoreCandidate(params: {
  vectorSimilarity: number | null;
  keywordRank: number | null;
  memoryType: string;
  priorities: Record<string, number>;
}): number {
  const vec = params.vectorSimilarity ?? 0;
  const kw = calibrateKeywordRank(params.keywordRank ?? 0);
  const relevance = W_VECTOR * vec + W_KEYWORD * kw;
  return relevance * resolveTypeWeight(params.memoryType, params.priorities);
}

/**
 * Serialize an embedding vector as a pgvector literal for use as a BOUND
 * PARAMETER value ($2::vector).  Every element must be a finite number —
 * the serializer throws otherwise, so the parameter can never smuggle SQL
 * text (TC-430-100).
 */
export function vectorLiteral(vector: number[]): string {
  return `[${vector
    .map((n) => {
      if (!Number.isFinite(n)) {
        throw new Error(`nova-mind-memory: embedding vector has a non-finite element`);
      }
      return String(n);
    })
    .join(",")}]`;
}

/** Row shape returned by the hybrid SQL (both halves LEFT JOINed). */
interface HybridRow {
  id: string;
  source_type: string;
  source_id: string | null;
  content: string;
  vec_sim: number | null;
  kw_rank: number | null;
}

/**
 * The hybrid SQL.  Both halves restricted to the configured embedding
 * model — mixed-model rows are excluded from ranking entirely (TC-430-035).
 * Hybrid mode: $1 = query text, $2 = query vector, $3 = model, $4 = limit.
 * Keyword-only mode (embedding service down): $1 = query text, $2 = model,
 * $3 = limit — placeholders RENUMBER, because unused positional parameters
 * would otherwise fail server-side type inference (42P18).
 *
 * WHY one query computing both halves per row instead of a UNION: a row
 * matched by only one half (vector-only or keyword-only) must still surface
 * (TC-430-040/041) with the other half contributing zero — an either/or
 * union would drop that nuance.
 */
export function buildHybridSql(keywordOnly: boolean): string {
  const modelParam = keywordOnly ? "$2" : "$3";
  const limitParam = keywordOnly ? "$3" : "$4";
  const vectorPart = keywordOnly
    ? "NULL::double precision"
    : `CASE WHEN me.embedding IS NULL THEN NULL ELSE 1 - (me.embedding <=> $2::vector) END`;
  return (
    `SELECT me.id::text AS id, me.source_type, me.source_id, me.content, ` +
    `${vectorPart} AS vec_sim, ` +
    `ts_rank(to_tsvector('english', me.content), plainto_tsquery('english', $1)) AS kw_rank ` +
    `FROM memory_embeddings me ` +
    `WHERE me.embedding_model = ${modelParam} ` +
    `AND (to_tsvector('english', me.content) @@ plainto_tsquery('english', $1)` +
    (keywordOnly ? "" : ` OR me.embedding IS NOT NULL`) +
    `) ` +
    `ORDER BY me.id LIMIT ${limitParam}`
  );
}

/**
 * Run one hybrid search end-to-end for one agent.
 *
 * @param deps.embedFn  injectable embedder (unit tests fake it; production
 *                     uses src/embedding.ts with the local Ollama, which is
 *                     a read-only compute service).
 * @param deps.assertCurrent  caller-currency revalidation around awaits
 *                            (the provider handle passes its C4 hook).
 */
export async function searchMemory(params: {
  registry: AgentDbRegistry;
  agentId: string;
  query: string;
  maxResults?: number;
  minScore?: number;
  corpus?: "memory" | "wiki" | "all" | "sessions";
  config: Pick<NormalizedPluginConfig, "memoryTypePriorities">;
  deps?: {
    embedFn?: (text: string) => Promise<number[]>;
    assertCurrent?: () => void;
    logger?: { warn?: (m: string) => void };
  };
}): Promise<SearchOutcome> {
  const { registry, agentId, query } = params;
  const deps = params.deps ?? {};
  const assertCurrent = () => deps.assertCurrent?.();

  // Ensure the registry entry exists FIRST: the embedding-issue notes below
  // land on the entry, and without this the embed-failure note (which fires
  // before any withAgent call) would silently no-op on a missing entry.
  await registry.openForAgent(agentId);
  assertCurrent();

  // ── Corpus handling (TC-430-101: honoured or rejected, never ignored) ──
  // sessions: this plugin wires no session-transcript indexing (by design;
  // session search stays with the host's session-history tools).
  // wiki: no memory-wiki supplement is registered in v1.
  const corpusOutcomes: Record<string, CorpusOutcome> = {};
  const requested: string[] = [];
  switch (params.corpus) {
    case undefined:
    case "memory":
      requested.push("memory");
      break;
    case "sessions":
      requested.push("sessions");
      break;
    case "wiki":
      requested.push("wiki");
      break;
    case "all":
      requested.push("memory", "wiki", "sessions");
      break;
    default:
      // Unknown corpus values are rejected loudly, never ignored.
      throw new Error(`nova-mind-memory: unsupported corpus "${String(params.corpus)}"`);
  }
  for (const corpus of requested) {
    corpusOutcomes[corpus] =
      corpus === "memory" ? "ok" : corpus === "sessions" ? "unavailable" : "not-registered";
  }
  if (!requested.includes("memory")) {
    // Nothing this plugin can serve: explicit outcome, never silent empty.
    return { results: [], corpusOutcomes, warning: `corpus ${requested.join(",")} is not available in nova-mind-memory` };
  }

  const warnings: string[] = [];

  // ── Embed the query (single model, no fallback — TC-430-034/036) ──
  let queryVector: number[] | null = null;
  let keywordOnly = false;
  try {
    queryVector = await (deps.embedFn ?? (async (text: string) => embedQueryDefault(text)))(query);
    assertCurrent();
  } catch (err) {
    if (err instanceof EmbeddingUnavailableError) {
      // Explicit partial: keyword half only, top-level warning (TC-430-036).
      keywordOnly = true;
      warnings.push(`vector search skipped: ${err.message}`);
      registry.noteEmbeddingIssue(agentId, "embedding_unavailable");
    } else {
      throw err;
    }
  }

  const maxResults = Math.min(
    Math.max(1, params.maxResults ?? DEFAULT_MAX_RESULTS),
    MAX_RESULTS_CAP
  );

  // ── Integrity scan: rows embedded with a different model (TC-430-035) ──
  const mismatched = await registry.withAgent(agentId, async (pool) => {
    // Two independent scalar subqueries: a total count and a bounded id
    // sample.  (An earlier draft cross-joined them, which multiplied the
    // count — caught in review before any run; kept as a note because the
    // dc8d81d lesson says SQL must be checked against reality, not fakes.)
    const result = await pool.query(
      `SELECT ` +
        `(SELECT count(*)::int FROM memory_embeddings ` +
        ` WHERE embedding IS NOT NULL AND embedding_model IS DISTINCT FROM $1) AS n, ` +
        `(SELECT coalesce(string_agg(coalesce(source_id, id::text), ',' ORDER BY id), '') ` +
        ` FROM (SELECT id, source_id FROM memory_embeddings ` +
        `  WHERE embedding IS NOT NULL AND embedding_model IS DISTINCT FROM $1 ` +
        `  ORDER BY id LIMIT 5) s) AS sample_ids`,
      [SUPPORTED_EMBEDDING_MODEL]
    );
    return result.rows?.[0] ?? { n: 0, sample_ids: "" };
  });
  assertCurrent();
  const mismatchCount = Number(mismatched?.n ?? 0);
  if (mismatchCount > 0) {
    warnings.push(
      `embedding integrity: ${mismatchCount} row(s) embedded with a different model skipped ` +
        `(first ids: ${mismatched.sample_ids || "unknown"}); they are never blended into results`
    );
    registry.noteEmbeddingIssue(agentId, "mixed_embedding_model");
  } else if (!keywordOnly) {
    registry.noteEmbeddingIssue(agentId, null);
  }

  // ── The hybrid query itself ──
  const rows: HybridRow[] = await registry.withAgent(agentId, async (pool: AgentPoolLike) => {
    // Overfetch 4x the requested cap, then rank+slice in-process: the SQL
    // cannot rank by type-weighted hybrid score (weights are live config),
    // so it must not pre-truncate the candidate set at maxResults.
    const values = keywordOnly
      ? [params.query, SUPPORTED_EMBEDDING_MODEL, maxResults * 4]
      : [params.query, vectorLiteral(queryVector!), SUPPORTED_EMBEDDING_MODEL, maxResults * 4];
    const result = await pool.query(buildHybridSql(keywordOnly), values);
    return ((result.rows ?? []) as unknown) as HybridRow[];
  });
  assertCurrent();

  // ── Rank, filter, shape (TC-430-092) ──
  const scored = rows
    .map((row) => ({
      row,
      score: scoreCandidate({
        vectorSimilarity: row.vec_sim === null ? null : Number(row.vec_sim),
        keywordRank: row.kw_rank === null ? null : Number(row.kw_rank),
        memoryType: row.source_type,
        priorities: params.config.memoryTypePriorities,
      }),
    }))
    .filter((entry) => entry.score > 0)
    .filter((entry) => (params.minScore === undefined ? true : entry.score >= params.minScore))
    .sort((a, b) => b.score - a.score)
    .slice(0, maxResults);

  return {
    results: scored.map(({ row, score }) => ({
      path: memoryRecordPath(row.source_type, row.source_id ?? row.id),
      // Snippet bound: 240 chars keeps a hit's excerpt useful without
      // dumping full rows into tool output (memory-core's snippet scale).
      snippet: String(row.content ?? "").slice(0, 240),
      score: Number(score.toFixed(4)),
      // Bounds for a single-record hit: the record IS one addressable unit;
      // C6's rendered text blocks refine these for citation purposes.
      startLine: 1,
      endLine: 1,
      corpus: "memory" as const,
    })),
    corpusOutcomes,
    ...(warnings.length > 0 ? { warning: warnings.join("; ") } : {}),
  };
}

/** Production default embedder (kept last for a single import site). */
import { embedQuery as embedQueryDefault } from "./embedding.js";
