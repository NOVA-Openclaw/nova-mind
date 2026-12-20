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
import type { ReadScope } from "./audience.js";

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
  corpus: "memory" | "sessions";
}

export type CorpusOutcome = "ok" | "unavailable" | "not-registered";

/** Whether the sessions corpus's vector half ran — the result says which. */
export type SessionsVectorHalf = "ran" | "skipped-no-transcript-embeddings";

/** The search result: hits + per-corpus outcomes + top-level warning. */
export interface SearchOutcome {
  results: SearchHit[];
  corpusOutcomes: Record<string, CorpusOutcome>;
  /** Present ONLY when results are partial — callers must surface it. */
  warning?: string;
  /** Set when the sessions corpus was requested: did its vector half run? */
  sessionsVectorHalf?: SessionsVectorHalf;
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
 * ── C14 KNN-SPLIT SHAPE (production-scale fix, TC-430-119/122) ──
 * The pre-C14 shape computed cosine + ts_rank over EVERY row and selected
 * candidates with `ORDER BY id LIMIT n`: candidate selection was by
 * INSERTION ORDER (semantic recall degenerated above the 4x overfetch
 * window) and the full scan cost ~700ms/query at 119,845 rows (measured;
 * p95 1,330ms end-to-end vs the pinned 750ms gate).  The split runs each
 * half on its own index-assisted path and merges per record in JS:
 *   - vector limb: ORDER BY embedding <=> $2 LIMIT $4 — the EXISTING
 *     ivfflat index (schema.sql idx_memory_embeddings_vector) serves this
 *     (measured 13ms vs 697ms full scan on the same corpus);
 *   - keyword limb: to_tsvector @@ plainto_tsquery, ordered by ts_rank —
 *     served by the additive GIN expression index (migration 096) when
 *     present, plain scan otherwise (results identical, slower).
 * TC-430-040/041 semantics are preserved by the MERGE, not by per-row
 * dual computation: a record appearing in one limb only surfaces with
 * the other half contributing zero (null -> 0 in scoreCandidate); a
 * record in both limbs combines both scores.  One approximation is
 * inherent to top-k KNN and documented here: a keyword-matched record
 * OUTSIDE the vector limb's top-k ranks with kw_rank only (vec_sim null
 * -> 0) — its true similarity is not fetched.  This affects only
 * records that keyword-match AND are outside the k nearest, which the
 * pre-C14 shape also effectively discarded whenever the corpus exceeded
 * the overfetch window (there it lost them by id-order instead).
 */
/**
 * Whether the memory corpus includes flush notes: nova_flush_notes exists
 * (migration 095).  Probed once per search via to_regclass — a
 * pre-migration database (or a fresh throwaway without 095) serves the
 * memory corpus exactly as before, never an error.
 */
async function flushNotesPresent(pool: AgentPoolLike): Promise<boolean> {
  try {
    const result = await pool.query(`SELECT to_regclass('nova_flush_notes') AS t`);
    return Boolean((result.rows ?? [])[0]?.t);
  } catch {
    return false;
  }
}

export function buildHybridSql(keywordOnly: boolean, includeFlushNotes: boolean = true): string {
  const modelParam = keywordOnly ? "$2" : "$3";
  const limitParam = keywordOnly ? "$3" : "$4";
  // ── C14 KNN-split: each limb is a parenthesized SELECT with its own
  // ORDER BY + LIMIT so the planner can use the ivfflat index for the
  // vector limb (KNN) and the GIN expression index (migration 096) for
  // the keyword limb.  The same bound limit applies to every limb; the
  // JS merge (mergeHybridLimbs) dedupes per record and combines halves.
  // Vector limb (hybrid mode only): the ivfflat index serves
  // ORDER BY embedding <=> $q LIMIT k directly.
  const memoryVectorLimb = keywordOnly
    ? ""
    : `(SELECT me.id::text AS id, me.source_type, me.source_id, me.content, ` +
      `1 - (me.embedding <=> $2::vector) AS vec_sim, ` +
      `NULL::double precision AS kw_rank ` +
      `FROM memory_embeddings me ` +
      `WHERE me.embedding_model = ${modelParam} ` +
      `ORDER BY me.embedding <=> $2::vector LIMIT ${limitParam})`;
  // Keyword limb: GIN-assisted after migration 096 (the expression must
  // match the index expression exactly); plain filtered scan otherwise.
  const memoryKeywordLimb =
    `(SELECT me.id::text AS id, me.source_type, me.source_id, me.content, ` +
    `NULL::double precision AS vec_sim, ` +
    `ts_rank(to_tsvector('english', me.content), plainto_tsquery('english', $1)) AS kw_rank ` +
    `FROM memory_embeddings me ` +
    `WHERE me.embedding_model = ${modelParam} ` +
    `AND to_tsvector('english', me.content) @@ plainto_tsquery('english', $1) ` +
    `ORDER BY kw_rank DESC LIMIT ${limitParam})`;
  // C10: flush notes (nova_flush_notes, migration 095) join the MEMORY
  // corpus so pre-compaction notes are searchable (TC-430-062).  Same
  // limb treatment: KNN vector limb for attributed rows; keyword limb
  // covers embedding_model NULL (keyword-only degraded flush note).
  // Included ONLY when the table exists (flushNotesPresent) —
  // pre-migration DBs keep the memory-only query.
  const flushVectorLimb =
    includeFlushNotes && !keywordOnly
      ? `(SELECT fn.id::text AS id, 'flush_note' AS source_type, fn.flush_id AS source_id, ` +
        `fn.content, 1 - (fn.embedding <=> $2::vector) AS vec_sim, ` +
        `NULL::double precision AS kw_rank ` +
        `FROM nova_flush_notes fn ` +
        `WHERE fn.embedding IS NOT NULL AND fn.embedding_model = ${modelParam} ` +
        `ORDER BY fn.embedding <=> $2::vector LIMIT ${limitParam})`
      : "";
  const flushKeywordLimb = includeFlushNotes
    ? `(SELECT fn.id::text AS id, 'flush_note' AS source_type, fn.flush_id AS source_id, ` +
      `fn.content, NULL::double precision AS vec_sim, ` +
      `ts_rank(to_tsvector('english', fn.content), plainto_tsquery('english', $1)) AS kw_rank ` +
      `FROM nova_flush_notes fn ` +
      `WHERE (fn.embedding_model = ${modelParam} OR fn.embedding_model IS NULL) ` +
      `AND to_tsvector('english', fn.content) @@ plainto_tsquery('english', $1) ` +
      `ORDER BY kw_rank DESC LIMIT ${limitParam})`
    : "";
  const limbs = [
    memoryVectorLimb,
    memoryKeywordLimb,
    flushVectorLimb,
    flushKeywordLimb,
  ].filter((limb) => limb.length > 0);
  return limbs.join(" UNION ALL ");
}

/**
 * Merge the KNN-split limbs' rows per record (C14): the same record can
 * appear in the vector limb (vec_sim set) and the keyword limb (kw_rank
 * set) — combine both halves; a record in ONE limb only keeps the other
 * half null (scoreCandidate treats null as zero — TC-430-040/041 kept).
 * Keyed by (source_type, id) — flush_note ids and memory ids are
 * separate namespaces.
 */
export function mergeHybridLimbs(rows: HybridRow[]): HybridRow[] {
  const byRecord = new Map<string, HybridRow>();
  for (const row of rows) {
    const key = `${row.source_type}\u0000${row.id}`;
    const existing = byRecord.get(key);
    if (!existing) {
      byRecord.set(key, { ...row });
      continue;
    }
    // Same record from the other limb: combine the halves.
    if (existing.vec_sim === null && row.vec_sim !== null) existing.vec_sim = row.vec_sim;
    if (existing.kw_rank === null && row.kw_rank !== null) existing.kw_rank = row.kw_rank;
  }
  return [...byRecord.values()];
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
  /** Audience-derived read scope (C4 rules); scopes the sessions corpus. */
  scope?: ReadScope;
  config: Pick<NormalizedPluginConfig, "memoryTypePriorities" | "conversation">;
  deps?: {
    embedFn?: (text: string) => Promise<number[]>;
    assertCurrent?: () => void;
    logger?: { warn?: (m: string) => void };
  };
}): Promise<SearchOutcome> {
  const { registry, agentId, query } = params;
  const deps = params.deps ?? {};
  const assertCurrent = () => deps.assertCurrent?.();
  // F1 (I)ruid ruling 2026-12-05: a CONVERSATION audience gets
  // privacy-filtered PUBLIC FACTS from the memory corpus — never the
  // unmarked hybrid corpus.  Before this, searchMemory never gated the
  // memory corpus by scope at all: a conversation-scoped caller with
  // corpus=memory|all received the FULL unfiltered memory_embeddings
  // corpus (a leak against the documented v1 decision, enforced only in
  // get.ts and capability.ts — found during this ruling's corpus audit).
  const conversationScope =
    params.scope?.kind === "conversation" ? params.scope : undefined;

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
      corpus === "memory" || corpus === "sessions" ? "ok" : "not-registered";
  }
  if (!requested.includes("memory") && !requested.includes("sessions")) {
    // Nothing this plugin can serve: explicit outcome, never silent empty.
    return { results: [], corpusOutcomes, warning: `corpus ${requested.join(",")} is not available in nova-mind-memory` };
  }

  const warnings: string[] = [];
  const wantsMemory = requested.includes("memory");

  // ── Embed the query (single model, no fallback — TC-430-034/036) ──
  // Only when the UNMARKED hybrid corpus is requested for an
  // agent-wide scope: the conversation public-facts path is keyword-only
  // (entity_facts carry no embeddings), and a sessions-only search must
  // not fail just because the embedding service is down.
  let queryVector: number[] | null = null;
  let keywordOnly = false;
  if (wantsMemory && !conversationScope) try {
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
  // Conversation-scoped memory requests never touch the embedded corpus,
  // so the integrity scan (a scan OF memory_embeddings) does not apply.
  const mismatched = wantsMemory && !conversationScope
    ? await registry.withAgent(agentId, async (pool) => {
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
    })
    : { n: 0, sample_ids: "" };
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

  // ── The conversation public-facts corpus (F1) ──
  // HybridRow-compatible rows feed the SAME ranking/shaping pipeline;
  // the visibility filter is the only corpus difference.
  const conversationFactRows: HybridRow[] =
    wantsMemory && conversationScope
      ? await registry.withAgent(agentId, async (pool: AgentPoolLike) => {
          const admitTrusted = params.config.conversation?.admitTrustedFacts === true;
          const result = await pool.query(
            `SELECT ef.id::text AS id, 'entity_fact' AS source_type, ` +
              `('entity_facts:' || ef.id) AS source_id, ` +
              `(ef.key || ': ' || ef.value) AS content, ` +
              `ts_rank(to_tsvector('english', ef.key || ' ' || ef.value), ` +
              `plainto_tsquery('english', $1)) AS kw_rank ` +
              `FROM entity_facts ef ` +
              // F1 privacy filter, fail closed: NULL/unknown visibility is
              // not public; 'private' is never admitted to a conversation
              // in v1 (privacy_scope needs a reliable viewer-entity mapping
              // a session key does not carry — excluded rather than
              // guessed); 'trusted' only behind the named config flag.
              `WHERE (ef.visibility = 'public' OR ($2 AND ef.visibility = 'trusted')) ` +
              `AND to_tsvector('english', ef.key || ' ' || ef.value) ` +
              `@@ plainto_tsquery('english', $1) ` +
              `ORDER BY kw_rank DESC LIMIT $3`,
            [params.query, admitTrusted, maxResults * 4]
          );
          return (((result.rows ?? []) as unknown) as HybridRow[]).map((row) => ({
            ...row,
            vec_sim: null,
          }));
        })
      : [];

  // ── The hybrid query itself (agent-wide scopes only) ──
  const rows: HybridRow[] =
    wantsMemory && !conversationScope
      ? await registry.withAgent(agentId, async (pool: AgentPoolLike) => {
    // Overfetch 4x the requested cap, then rank+slice in-process: the SQL
    // cannot rank by type-weighted hybrid score (weights are live config),
    // so it must not pre-truncate the candidate set at maxResults.
    const values = keywordOnly
      ? [params.query, SUPPORTED_EMBEDDING_MODEL, maxResults * 4]
      : [params.query, vectorLiteral(queryVector!), SUPPORTED_EMBEDDING_MODEL, maxResults * 4];
      const result = await pool.query(
        buildHybridSql(keywordOnly, await flushNotesPresent(pool)),
        values
      );
      // C14: the KNN-split limbs may return the same record twice (vector
      // limb + keyword limb) — merge per record before ranking.
      return mergeHybridLimbs(((result.rows ?? []) as unknown) as HybridRow[]);
    })
    : [];
  assertCurrent();
  // F1: the conversation path's rows are the public facts above; agent-wide
  // paths use the hybrid rows.  Exactly one of the two is non-empty.
  const corpusRows: HybridRow[] = conversationScope
    ? conversationFactRows
    : rows;

  // ── Sessions corpus (C5c): served from channel_transcripts + the
  // migration-067 join.  Keyword half ALWAYS runs; the vector half runs
  // only when transcript embeddings exist (detected live; the result says
  // which via sessionsVectorHalf).  Audience scoping is the C4 rule set:
  // owner-private = agent-wide, conversation = its own session only.
  const sessionHits: SearchHit[] = [];
  let sessionsVectorHalf: SessionsVectorHalf | undefined;
  if (requested.includes("sessions")) {
    sessionsVectorHalf = await runSessionsSearch({
      registry,
      agentId,
      query: params.query,
      maxResults,
      minScore: params.minScore,
      scope: params.scope,
      queryVector: keywordOnly ? null : queryVector,
      emitHits: (hits) => sessionHits.push(...hits),
    });
    assertCurrent();
  }

  // ── #869 Area 3 (TC-869-012..014): live DB-backed per-type weights,
  //    merged UNDER the config overrides (config wins: the operator's
  //    explicit openclaw.json setting beats the DB row — D3 in the
  //    decision table).  Loaded ONLY when the memory corpus is ranked —
  //    both the agent-wide hybrid path AND the conversation public-facts
  //    path rank memory source types — so a sessions-only search never
  //    queries memory_type_priorities (TC-869-014 step 5), and the
  //    per-agent TTL cache keeps the cost ~1 load/min (TC-869-014 step 2).
  let effectivePriorities = params.config.memoryTypePriorities;
  if (wantsMemory) {
    const dbPriorities = await registry.typePrioritiesFor(agentId);
    // Merge order is load-bearing: { ...db, ...config } — config overrides.
    effectivePriorities = { ...dbPriorities, ...params.config.memoryTypePriorities };
    assertCurrent();
  }

  // ── Rank, filter, shape (TC-430-092) ──
  const scored = corpusRows
    .map((row) => ({
      row,
      score: scoreCandidate({
        vectorSimilarity: row.vec_sim === null ? null : Number(row.vec_sim),
        keywordRank: row.kw_rank === null ? null : Number(row.kw_rank),
        memoryType: row.source_type,
        // #869: the DB-backed weights with config overrides merged on top.
        priorities: effectivePriorities,
      }),
    }))
    .filter((entry) => entry.score > 0)
    .filter((entry) => (params.minScore === undefined ? true : entry.score >= params.minScore))
    .sort((a, b) => b.score - a.score)
    .slice(0, maxResults);

  const memoryHits: SearchHit[] = scored.map(({ row, score }) => ({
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
  }));

  // Merge corpora, best score first (each corpus already capped at
  // maxResults, so the merged list is bounded at 2x maxResults).
  const merged = [...memoryHits, ...sessionHits].sort((a, b) => b.score - a.score);
  return {
    results: merged,
    corpusOutcomes,
    ...(warnings.length > 0 ? { warning: warnings.join("; ") } : {}),
    ...(sessionsVectorHalf ? { sessionsVectorHalf } : {}),
  };
}

/**
 * Sessions-corpus search over channel_transcripts (C5c).
 *
 * Keyword half ALWAYS runs (ts_rank over the transcript content).  The
 * vector half runs only if channel_transcripts carries an embedding column
 * — detected live via information_schema, because whether transcript
 * embeddings exist is a schema fact, not a config claim.  The returned
 * value tells the caller which half ran.
 *
 * Audience scoping (C4 rules): owner-private/operator -> every session in
 * the agent's own database (per-agent DBs make cross-agent impossible by
 * construction); conversation -> ONLY the audience's own session key.
 */
async function runSessionsSearch(params: {
  registry: AgentDbRegistry;
  agentId: string;
  query: string;
  maxResults: number;
  minScore?: number;
  scope?: ReadScope;
  queryVector: number[] | null;
  emitHits: (hits: SearchHit[]) => void;
}): Promise<SessionsVectorHalf> {
  const rows = await params.registry.withAgent(params.agentId, async (pool) => {
    // Live capability detection: does the transcripts table carry vectors?
    const embeddingColumn = await pool.query(
      `SELECT 1 FROM information_schema.columns ` +
        `WHERE table_name = 'channel_transcripts' AND column_name = 'embedding'`
    );
    const hasEmbeddings = (embeddingColumn.rows ?? []).length > 0;

    // Narrow in the ternary itself: TS cannot hold narrowing across async
    // callback boundaries (the capability.ts lesson).
    const conversationScope =
      params.scope?.kind === "conversation" ? params.scope : undefined;

    // Placeholder numbering per variant (an unused positional parameter
    // fails server-side type inference with 42P18 — the C5 lesson):
    //   keyword-only, agent-wide:        $1 query,        $2 limit
    //   keyword-only, conversation:      $1 query, $2 key, $3 limit
    //   vector,     agent-wide:          $1 query, $2 vec, $3 limit
    //   vector,     conversation:        $1 query, $3 key, $2 vec, $4 limit
    if (hasEmbeddings && params.queryVector) {
      const vectorParam = 2;
      const limitParam = conversationScope ? 4 : 3;
      const sql =
        `SELECT ct.id::text AS id, ct.content, ` +
        `ts_rank(to_tsvector('english', ct.content), plainto_tsquery('english', $1)) AS kw_rank, ` +
        `1 - (ct.embedding <=> $${vectorParam}::vector) AS vec_sim ` +
        `FROM channel_transcripts ct ` +
        `JOIN channel_sessions cs ON cs.id = ct.session_id ` +
        (conversationScope ? `WHERE cs.session_key = $3 AND ` : `WHERE `) +
        `to_tsvector('english', ct.content) @@ plainto_tsquery('english', $1) ` +
        // C14 review (sessions corpus): the candidate set is already
        // keyword-FILTERED (tsvector @@), so the scan is bounded by the
        // match count — but ordering those matches by ct.id biased
        // candidate selection to EARLIEST rows whenever matches exceeded
        // the 4x overfetch window.  Order by keyword rank instead; the
        // vector half stays a per-row computation over MATCHES ONLY
        // (bounded — no corpus-wide scan here, no index change needed).
        `ORDER BY kw_rank DESC LIMIT $${limitParam}`;
      const values = conversationScope
        ? [params.query, vectorLiteral(params.queryVector), conversationScope.sessionKey, params.maxResults * 4]
        : [params.query, vectorLiteral(params.queryVector), params.maxResults * 4];
      const result = await pool.query(sql, values);
      return { rows: ((result.rows ?? []) as unknown) as SessionRow[], vectorRan: true };
    }
    const limitParam = conversationScope ? 3 : 2;
    const sql =
      `SELECT ct.id::text AS id, ct.content, ` +
      `ts_rank(to_tsvector('english', ct.content), plainto_tsquery('english', $1)) AS kw_rank, ` +
      `NULL::double precision AS vec_sim ` +
      `FROM channel_transcripts ct ` +
      `JOIN channel_sessions cs ON cs.id = ct.session_id ` +
      (conversationScope ? `WHERE cs.session_key = $2 AND ` : `WHERE `) +
      `to_tsvector('english', ct.content) @@ plainto_tsquery('english', $1) ` +
      `ORDER BY kw_rank DESC LIMIT $${limitParam}`;
    const values = conversationScope
      ? [params.query, conversationScope.sessionKey, params.maxResults * 4]
      : [params.query, params.maxResults * 4];
    const result = await pool.query(sql, values);
    return { rows: ((result.rows ?? []) as unknown) as SessionRow[], vectorRan: false };
  });

  const scored = rows.rows
    .map((row) => ({
      row,
      score: scoreCandidate({
        vectorSimilarity: row.vec_sim === null ? null : Number(row.vec_sim),
        keywordRank: row.kw_rank === null ? null : Number(row.kw_rank),
        // Transcript rows carry no memory_type; the neutral default weight
        // (1.0) keeps the math identical to the memory corpus.
        memoryType: "sessions",
        priorities: {},
      }),
    }))
    .filter((entry) => entry.score > 0)
    .filter((entry) =>
      params.minScore === undefined ? true : entry.score >= params.minScore
    )
    .sort((a, b) => b.score - a.score)
    .slice(0, params.maxResults);

  params.emitHits(
    scored.map(({ row, score }) => ({
      // Shared path builder (TC-430-095): <table>:<id> so C6's memory_get
      // round-trips session hits exactly like memory hits.
      path: memoryRecordPath("channel_transcripts", row.id),
      snippet: String(row.content ?? "").slice(0, 240),
      score: Number(score.toFixed(4)),
      startLine: 1,
      endLine: 1,
      corpus: "sessions" as const,
    }))
  );
  return rows.vectorRan ? "ran" : "skipped-no-transcript-embeddings";
}

/** Row shape returned by the sessions SQL. */
interface SessionRow {
  id: string;
  content: string;
  vec_sim: number | null;
  kw_rank: number | null;
}

/** Production default embedder (kept last for a single import site). */
import { embedQuery as embedQueryDefault } from "./embedding.js";
