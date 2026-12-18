/**
 * Maintenance passes 2-4 for nova-mind-memory (C9a passes 2-3, C9b pass 4).
 *
 * Pass 2 (dedupe/consolidate): merge ONLY value-equivalent entity_facts
 * through a merge_facts()-equivalent primitive (migration 072: sum
 * extraction_count, MAX confidence, merge entity_fact_sources rows —
 * every source pointer preserved).  NEVER merge or delete contradicting
 * facts: I)ruid's directive is "facts are testimony" — contradictions
 * persist, no write-time resolution (TC-430-103/104).
 *
 * Pass 3 (theme reflection): deterministic v1 — keyword co-occurrence
 * clustering over recent entity_facts, producing a recorded reflection
 * artifact in nova_reflections, scoped by agent and audience (TC-430-054).
 * No LLM in v1 (the design allows an optional LLM enhancement later
 * behind a config flag — never an uncontrolled model call).
 */

import type { AgentDbRegistry, AgentPoolLike } from "./agent-db.js";
import { MAINTENANCE_BATCH_LIMIT } from "./maintenance.js";

// ── Pass 2: dedupe/consolidate ──

/**
 * The near-identical boundary (TC-430-104): two facts are
 * value-equivalent when their VALUES normalize to the same
 * whitespace-collapsed, punctuation-trimmed string — CASE-SENSITIVE.
 *
 * C9b normalization re-check (review directive): the v1 lowercase fold
 * could wrongly merge case-only pairs like 'US' (the country) vs 'us'
 * (the pronoun) or 'May' (the month) vs 'may' (the modal verb).  No
 * deterministic rule can distinguish acronym-case from typography-case
 * (that judgment is semantic, i.e. LLM-shaped, and the boundary must
 * NEVER be), so the fold is REMOVED: case differences are treated as
 * meaningful.  The safe direction — the merge set only shrinks, and a
 * skipped merge merely leaves a redundant row (pass 2 runs nightly),
 * while a wrong merge destroys testimony ("facts are testimony").
 *
 * What still normalizes (provably content-free): trailing punctuation
 * ('works at Acme Corp' == 'works at Acme Corp.') and whitespace runs.
 *
 * "works at Acme Corp" vs "works at Acme Corporation" — different
 * strings, NOT near-identical (the boundary stays strict).
 * 'US' vs 'us', 'May' vs 'may' — NOT near-identical anymore.
 */
export function normalizeFactValue(value: string): string {
  return value
    .replace(/[.,;:!?]+$/g, "")  // trailing punctuation
    .replace(/\s+/g, " ")         // collapse whitespace
    .trim();                      // CASE-SENSITIVE (see above)
}

/**
 * Are two facts value-equivalent (near-identical per TC-430-104)?
 * Deterministic: normalized values must match exactly.
 */
export function isValueEquivalent(a: string, b: string): boolean {
  return normalizeFactValue(a) === normalizeFactValue(b);
}

/**
 * Candidate pair for deduplication.
 */
export interface DedupeCandidate {
  survivorId: number;
  absorbedId: number;
  entityId: number;
  key: string;
  survivorValue: string;
  absorbedValue: string;
}

/**
 * Pass 2 body: find value-equivalent duplicate entity_facts and merge
 * them through the merge_facts() primitive.  Bounded batches; every
 * source pointer preserved; contradicting facts NEVER touched.
 *
 * Returns the merge count and a "skipped-contradictions" count for the
 * pass detail line (transparency, not silent drops).
 */
export async function runDedupePass(params: {
  registry: AgentDbRegistry;
  agentId: string;
  batchLimit?: number;
}): Promise<string> {
  const limit = params.batchLimit ?? MAINTENANCE_BATCH_LIMIT;

  // Find candidate pairs: same entity, same key, different id — fetch
  // them and compare values in JS (the normalization is deterministic
  // but non-trivial in SQL).
  const candidates = await params.registry.withAgent(params.agentId, async (pool: AgentPoolLike) => {
    const result = await pool.query(
      `SELECT ef1.id AS survivor_id, ef2.id AS absorbed_id, ef1.entity_id,
              ef1.key, ef1.value AS survivor_value, ef2.value AS absorbed_value
       FROM entity_facts ef1
       JOIN entity_facts ef2 ON ef1.entity_id = ef2.entity_id
                            AND ef1.key = ef2.key
                            AND ef1.id < ef2.id
       WHERE ef1.entity_id IS NOT NULL
       ORDER BY ef1.id, ef2.id
       LIMIT $1`,
      [limit]
    );
    return result.rows ?? [];
  });

  let merged = 0;
  let skipped = 0;
  for (const row of candidates) {
    const candidate: DedupeCandidate = {
      survivorId: Number(row.survivor_id),
      absorbedId: Number(row.absorbed_id),
      entityId: Number(row.entity_id),
      key: String(row.key),
      survivorValue: String(row.survivor_value),
      absorbedValue: String(row.absorbed_value),
    };
    // The value-equivalence gate: NEVER merge contradicting values.
    if (!isValueEquivalent(candidate.survivorValue, candidate.absorbedValue)) {
      skipped++;
      continue;
    }
    // Merge through the merge_facts() primitive — it handles source
    // preservation, extraction_count summing, and absorbed-row removal.
    await params.registry.withAgent(params.agentId, async (pool: AgentPoolLike) => {
      await pool.query(`SELECT merge_facts($1, $2)`, [
        candidate.survivorId,
        candidate.absorbedId,
      ]);
    });
    merged++;
  }
  return `deduped ${merged} (skipped ${skipped} contradictions)`;
}

// ── Pass 3: theme reflection ──

/** A theme cluster found by deterministic keyword co-occurrence. */
export interface ThemeCluster {
  theme: string;
  keywords: string[];
  factIds: number[];
  recurrenceCount: number;
}

/**
 * Deterministic theme extraction (v1, no LLM): extract the top keywords
 * from recent entity_facts values, group facts sharing >= 2 keywords,
 * and produce clusters with a recurrence count (how many distinct
 * facts touched the theme).  Only clusters with recurrence >= 2 are
 * recorded (a single fact is not a "recurring theme").
 */
export function extractThemes(
  facts: Array<{ id: number; key: string; value: string }>,
  minRecurrence: number = 2
): ThemeCluster[] {
  // Tokenize values into lowercase word sets (stop words removed).
  const STOP_WORDS = new Set([
    "the", "a", "an", "is", "are", "was", "were", "be", "been", "to",
    "of", "in", "that", "it", "on", "for", "with", "as", "at", "by",
    "from", "this", "and", "or", "not", "but", "has", "have", "had",
    "do", "does", "did", "will", "would", "can", "could", "should",
  ]);
  const factKeywords = facts.map((fact) => {
    const words = fact.value
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 3 && !STOP_WORDS.has(w));
    return { id: fact.id, key: fact.key, words: [...new Set(words)] };
  });

  // Count keyword frequency across facts.
  const keywordCount = new Map<string, number>();
  for (const fk of factKeywords) {
    for (const w of fk.words) {
      keywordCount.set(w, (keywordCount.get(w) ?? 0) + 1);
    }
  }

  // Group facts by shared keywords (>= 2 shared = a cluster).
  const clusters: ThemeCluster[] = [];
  const claimed = new Set<number>();
  for (const [keyword, count] of [...keywordCount.entries()].sort((a, b) => b[1] - a[1])) {
    if (count < minRecurrence) continue;
    const members = factKeywords.filter(
      (fk) => !claimed.has(fk.id) && fk.words.includes(keyword)
    );
    if (members.length < minRecurrence) continue;
    for (const m of members) claimed.add(m.id);
    clusters.push({
      theme: keyword,
      keywords: [...keywordCount.entries()]
        .filter(([k, c]) => c >= minRecurrence && members.some((m) => m.words.includes(k)))
        .map(([k]) => k)
        .slice(0, 8),
      factIds: members.map((m) => m.id),
      recurrenceCount: members.length,
    });
  }
  return clusters;
}

/**
 * Pass 3 body: deterministic theme reflection over recent entity_facts.
 * Produces reflection artifacts in nova_reflections, scoped by agent
 * and audience, with the cycle_id unique constraint making double-runs
 * verified no-ops (TC-430-108).
 */
/** TC-430-108: a theme is reflected at most once per window (24h) —
 * back-to-back cycles (or a re-run with a fresh cycle_id) must not
 * stack duplicate reflection rows.  Daily cadence => 24h covers it. */
export const REFLECT_DEDUPE_WINDOW_HOURS = 24;

/**
 * F3 (I)ruid ruling 2026-12-05): the review verdict contract.  The
 * reasoning model must return strict JSON; anything else is a RETRYABLE
 * failure (the candidate stays pending, never auto-accepted).
 */
export interface ReflectionReviewVerdict {
  verdict: "confirm" | "reject";
  /** One-sentence statement of the real pattern (confirm). */
  pattern: string;
  /** Why the model decided as it did (always present). */
  rationale: string;
}

/** The review call the production wiring makes through runtime.llm.complete. */
export type ReflectionReviewer = (candidate: {
  theme: string;
  keywords: string[];
  recurrenceCount: number;
  supportingFacts: string[];
}) => Promise<ReflectionReviewVerdict>;

/** F3: bounded retries — a candidate that never reviews cleanly is
 * rejected after this many attempts (never auto-accepted). */
export const REFLECTION_REVIEW_MAX_ATTEMPTS = 3;

/**
 * Parse the model's strict-JSON verdict.  Throws on malformed output
 * (the caller treats a throw as retryable: pending, never accepted).
 */
export function parseReflectionReview(text: string): ReflectionReviewVerdict {
  // Tolerate a fenced code block ONLY around the JSON object (models do
  // this despite the prompt); the JSON itself must parse and validate.
  const stripped = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  const start = stripped.indexOf("{");
  const end = stripped.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("review output is not JSON");
  const parsed = JSON.parse(stripped.slice(start, end + 1)) as Record<string, unknown>;
  if (parsed.verdict !== "confirm" && parsed.verdict !== "reject") {
    throw new Error(`review verdict must be confirm|reject, got ${String(parsed.verdict)}`);
  }
  if (typeof parsed.pattern !== "string" || parsed.pattern.trim().length === 0) {
    throw new Error("review output missing pattern");
  }
  if (typeof parsed.rationale !== "string" || parsed.rationale.trim().length === 0) {
    throw new Error("review output missing rationale");
  }
  return {
    verdict: parsed.verdict,
    pattern: parsed.pattern.trim(),
    rationale: parsed.rationale.trim(),
  };
}

export async function runReflectPass(params: {
  registry: AgentDbRegistry;
  agentId: string;
  cycleId: string;
  batchLimit?: number;
  /** F3: the per-cycle review cap (config reflection.reviewCapPerCycle). */
  reviewCapPerCycle?: number;
  deps?: {
    /** The reasoning-model review (production: runtime.llm.complete).
     *  ABSENT = the pre-F3 keyword-only path, which can no longer
     *  confirm anything: candidates are persisted PENDING and retried
     *  by a later cycle that has a reviewer.  Never auto-accepted. */
    review?: ReflectionReviewer;
    /** Which model reviewed (recorded on each row; undefined = agent default). */
    reviewModel?: string;
  };
}): Promise<string> {
  const limit = params.batchLimit ?? MAINTENANCE_BATCH_LIMIT;
  const reviewCap = params.reviewCapPerCycle ?? 5;

  // Fetch recent entity_facts (the reflection corpus).
  const facts = await params.registry.withAgent(params.agentId, async (pool: AgentPoolLike) => {
    const result = await pool.query(
      `SELECT id, key, value FROM entity_facts
       WHERE updated_at >= NOW() - INTERVAL '7 days'
       ORDER BY updated_at DESC LIMIT $1`,
      [limit]
    );
    return (result.rows ?? []).map((row) => ({
      id: Number(row.id),
      key: String(row.key),
      value: String(row.value),
    }));
  });

  // F3: the keyword detector's output is CANDIDATES, not themes to write.
  const candidates = extractThemes(facts);

  // TC-430-108 dedupe (F3 revision): skip themes already DECIDED inside
  // the window — confirmed (reflected) OR rejected (the model spoke; it
  // must not be re-asked every cycle).  PENDING rows are the retry
  // queue: they are re-reviewed up to the attempt bound.
  const recentRows = await params.registry.withAgent(
    params.agentId,
    async (pool: AgentPoolLike) => {
      const result = await pool.query(
        `SELECT id, theme, review_status, review_attempts, keywords, reflection,
                recurrence_count, source_fact_ids
         FROM nova_reflections
         WHERE agent_id = $1 AND audience_scope = 'agent-wide'
           AND created_at >= NOW() - INTERVAL '24 hours'`,
        [params.agentId]
      );
      return (result.rows ?? []).map((row) => ({
        id: Number(row.id),
        theme: String(row.theme),
        reviewStatus: String(row.review_status ?? "confirmed"),
        reviewAttempts: Number(row.review_attempts ?? 0),
        keywords: Array.isArray(row.keywords) ? (row.keywords as string[]) : [],
        reflection: String(row.reflection ?? ""),
        recurrenceCount: Number(row.recurrence_count ?? 0),
        sourceFactIds: Array.isArray(row.source_fact_ids)
          ? (row.source_fact_ids as number[])
          : [],
      }));
    }
  );
  const decidedThemes = new Set(
    recentRows
      .filter((row) => row.reviewStatus === "confirmed" || row.reviewStatus === "rejected")
      .map((row) => row.theme)
  );
  const pendingRetries = recentRows.filter(
    (row) =>
      row.reviewStatus === "pending" &&
      row.reviewAttempts < REFLECTION_REVIEW_MAX_ATTEMPTS
  );

  // The work queue for THIS cycle, capped: fresh candidates first, then
  // pending retries.  A theme with a pending retry row is EXCLUDED from
  // the fresh list — the retry entry handles it (queueing both would
  // review the same theme twice and duplicate its rows; verified live).
  // Rows beyond the cap wait for the next cycle.
  const retryThemes = new Set(pendingRetries.map((row) => row.theme));
  const fresh = candidates.filter(
    (candidate) => !decidedThemes.has(candidate.theme) && !retryThemes.has(candidate.theme)
  );
  const queue: Array<{
    kind: "fresh" | "retry";
    theme: string;
    keywords: string[];
    recurrenceCount: number;
    factIds: number[];
    retryRowId?: number;
    priorAttempts?: number;
  }> = [
    ...fresh.map((candidate) => ({
      kind: "fresh" as const,
      theme: candidate.theme,
      keywords: candidate.keywords,
      recurrenceCount: candidate.recurrenceCount,
      factIds: candidate.factIds,
    })),
    ...pendingRetries.map((row) => ({
      kind: "retry" as const,
      theme: row.theme,
      keywords: row.keywords,
      recurrenceCount: row.recurrenceCount,
      factIds: row.sourceFactIds,
      retryRowId: row.id,
      priorAttempts: row.reviewAttempts,
    })),
  ];
  const capped = queue.slice(0, reviewCap);
  const deferred = queue.length - capped.length;

  // No candidates and no retries: NO review call at all — zero model
  // invocation for the pass (F3's explicit requirement).
  if (queue.length === 0) {
    return `0 candidates from ${facts.length} facts — no review calls`;
  }

  let confirmed = 0;
  let rejected = 0;
  let stillPending = 0;
  let stalledNoReviewer = 0;
  for (const item of capped) {
    const deterministicText =
      `Recurring theme "${item.theme}" across ${item.recurrenceCount} recent facts (${item.keywords.slice(0, 4).join(", ")}).`;
    let verdict: ReflectionReviewVerdict | null = null;
    let failure: string | null = null;
    if (params.deps?.review) {
      try {
        verdict = await params.deps.review({
          theme: item.theme,
          keywords: item.keywords,
          recurrenceCount: item.recurrenceCount,
          supportingFacts: facts
            .filter((fact) => item.factIds.includes(fact.id))
            .map((fact) => `${fact.key}: ${fact.value}`)
            .slice(0, 10),
        });
      } catch (err) {
        failure = String((err as Error)?.message ?? err);
      }
    } else {
      // Pre-F3 wiring (no reviewer available): the candidate can NOT be
      // accepted — persisted pending for a later cycle with a reviewer.
      failure = "no reviewer wired";
    }

    const attempts = (item.priorAttempts ?? 0) + 1;
    try {
      await params.registry.withAgent(params.agentId, async (pool: AgentPoolLike) => {
        if (verdict && verdict.verdict === "confirm") {
          const reflection = verdict.pattern; // the model's statement IS the reflection
          if (item.kind === "retry" && item.retryRowId !== undefined) {
            await pool.query(
              `UPDATE nova_reflections SET review_status = 'confirmed',
                 reflection = $1, review_pattern = $1, review_rationale = $2,
                 review_model = $3, review_attempts = $4
               WHERE id = $5`,
              [reflection, verdict.rationale, params.deps?.reviewModel ?? null, attempts, item.retryRowId]
            );
          } else {
            await pool.query(
              `INSERT INTO nova_reflections (agent_id, audience_scope, theme, keywords,
                 reflection, source_fact_ids, recurrence_count, cycle_id,
                 review_status, review_model, review_pattern, review_rationale, review_attempts)
               VALUES ($1, 'agent-wide', $2, $3::jsonb, $4, $5::jsonb, $6, $7,
                 'confirmed', $8, $4, $9, $10)
               ON CONFLICT (agent_id, audience_scope, theme, cycle_id) DO NOTHING`,
              [
                params.agentId,
                item.theme,
                JSON.stringify(item.keywords),
                reflection,
                JSON.stringify(item.factIds),
                item.recurrenceCount,
                params.cycleId,
                params.deps?.reviewModel ?? null,
                verdict.rationale,
                attempts,
              ]
            );
          }
          confirmed++;
        } else if (verdict && verdict.verdict === "reject") {
          // Persist the rejection WITH the rationale: the keyword
          // detector's false-positive rate becomes measurable.
          const rationale = verdict.rationale;
          if (item.kind === "retry" && item.retryRowId !== undefined) {
            await pool.query(
              `UPDATE nova_reflections SET review_status = 'rejected',
                 review_rationale = $1, review_model = $2, review_attempts = $3
               WHERE id = $4`,
              [rationale, params.deps?.reviewModel ?? null, attempts, item.retryRowId]
            );
          } else {
            await pool.query(
              `INSERT INTO nova_reflections (agent_id, audience_scope, theme, keywords,
                 reflection, source_fact_ids, recurrence_count, cycle_id,
                 review_status, review_model, review_rationale, review_attempts)
               VALUES ($1, 'agent-wide', $2, $3::jsonb, $4, $5::jsonb, $6, $7,
                 'rejected', $8, $9, $10)
               ON CONFLICT (agent_id, audience_scope, theme, cycle_id) DO NOTHING`,
              [
                params.agentId,
                item.theme,
                JSON.stringify(item.keywords),
                deterministicText,
                JSON.stringify(item.factIds),
                item.recurrenceCount,
                params.cycleId,
                params.deps?.reviewModel ?? null,
                rationale,
                attempts,
              ]
            );
          }
          rejected++;
        } else {
          // Retryable failure (LLM error/timeout/malformed JSON — or no
          // reviewer wired): PENDING, never auto-accepted.  At the
          // attempt bound the row flips to rejected (budget exhausted).
          const exhausted = attempts >= REFLECTION_REVIEW_MAX_ATTEMPTS;
          const status = exhausted ? "rejected" : "pending";
          const rationale = exhausted
            ? `review retry budget exhausted (${REFLECTION_REVIEW_MAX_ATTEMPTS} attempts) — last failure: ${failure ?? "unknown"}`
            : `review inconclusive (attempt ${attempts}): ${failure ?? "unknown"} — retried next cycle`;
          if (item.kind === "retry" && item.retryRowId !== undefined) {
            await pool.query(
              `UPDATE nova_reflections SET review_status = $1, review_rationale = $2,
                 review_model = $3, review_attempts = $4
               WHERE id = $5`,
              [status, rationale, params.deps?.reviewModel ?? null, attempts, item.retryRowId]
            );
          } else {
            await pool.query(
              `INSERT INTO nova_reflections (agent_id, audience_scope, theme, keywords,
                 reflection, source_fact_ids, recurrence_count, cycle_id,
                 review_status, review_model, review_rationale, review_attempts)
               VALUES ($1, 'agent-wide', $2, $3::jsonb, $4, $5::jsonb, $6, $7,
                 $8, $9, $10, $11)
               ON CONFLICT (agent_id, audience_scope, theme, cycle_id) DO NOTHING`,
              [
                params.agentId,
                item.theme,
                JSON.stringify(item.keywords),
                deterministicText,
                JSON.stringify(item.factIds),
                item.recurrenceCount,
                params.cycleId,
                status,
                params.deps?.reviewModel ?? null,
                rationale,
                attempts,
              ]
            );
          }
          if (exhausted) rejected++;
          else {
            stillPending++;
            if (failure === "no reviewer wired") stalledNoReviewer++;
          }
        }
      });
    } catch {
      /* a single failed write never blocks the rest */
    }
  }
  // G2 (F3 observability): surface a NO-REVIEWER stall in health() as a
  // non-fatal detail — without this, candidates could sit 'pending'
  // forever with nothing reporting it.  Cleared automatically by any
  // cycle that leaves no such pendings (recovery mirrors the
  // embedding-issue path).
  if (stalledNoReviewer > 0) {
    params.registry.noteReflectionStall(
      params.agentId,
      `${stalledNoReviewer} reflection candidate(s) pending: no reviewer wired ` +
        `(api.runtime.llm absent) — pass 3 stalls until a reviewer is available; ` +
        `nothing is auto-accepted`
    );
  } else if (capped.length > 0) {
    params.registry.noteReflectionStall(params.agentId, null);
  }
  return `reviewed ${capped.length} candidates from ${facts.length} facts: ${confirmed} confirmed, ${rejected} rejected, ${stillPending} pending (${deferred} deferred by the cycle cap)`;
}

// ── Pass 4: promotion (C9b) ──

/**
 * Promotion threshold (documented, deterministic): a reflection theme is
 * promoted only when its recurrence_count >= 2 — the same recurrence bar
 * pass 3 already requires, so only genuinely recurring themes ever
 * reach lessons.  (LLM judgment never gates this.)
 */
export const PROMOTION_MIN_RECURRENCE = 2;

/**
 * Confidence is promoted by a small bounded step, never above 1.0
 * (the chk_confidence constraint range).  Deterministic: no model.
 */
export const PROMOTION_CONFIDENCE_STEP = 0.05;

/** The deterministic lesson text for a promoted theme. */
export function lessonTextForTheme(
  theme: string,
  keywords: string[],
  recurrenceCount: number
): string {
  return `Recurring theme "${theme}" (${recurrenceCount} corroborating facts: ${keywords.slice(0, 4).join(", ")}).`;
}

/**
 * Pass 4 body (TC-430-055/106/107/108): promote durable themes.
 *
 * MAY  (TC-430-107a): adjust promotion metadata on EXISTING facts —
 *   durability -> 'long_term' (never downgrading 'permanent'),
 *   confidence +step (bounded <= 1.0), last_confirmed_at = now().
 *   extraction_count is NOT touched: it counts real extraction events
 *   and promotion must never fabricate one.
 * MAY  (TC-430-107b): create new rows in `lessons` — the ONLY content
 *   creation pass 4 performs.
 * NEVER (TC-430-106/107c): create a new key/value entity_facts row —
 *   entity_facts creation is solely the extraction pipeline's job
 *   (the plugin registers no agent-facing write surface for facts).
 * NEVER (TC-430-107d): alter an existing fact's `value`.
 * NEVER (TC-430-107e): alter visibility/privacy_scope.
 *
 * TC-430-108 idempotency: lessons are deduped against existing rows by
 * normalized text (fetch-and-compare, the C8 pattern) and merged by
 * weight (reinforced_at + bounded confidence step) instead of inserting
 * near-duplicates; already-promoted facts converge (capped confidence)
 * instead of re-promoting rows.
 */
export async function runPromotePass(params: {
  registry: AgentDbRegistry;
  agentId: string;
  batchLimit?: number;
  /**
   * LESSON CREATION IS OPT-IN (default false): pass 3's themes auto-creating
   * lessons is the "filed too fast and too many" failure I)ruid ruled
   * against (2026-11-12). The config flag maintenance.promoteLessons
   * (config.example.json/README) turns it on; fact METADATA promotion
   * stays on regardless.
   */
  promoteLessons?: boolean;
}): Promise<string> {
  const limit = params.batchLimit ?? MAINTENANCE_BATCH_LIMIT;
  const promoteLessons = params.promoteLessons ?? false;

  // Corpus: recent reflections for this agent that clear the promotion
  // threshold (deterministic — recurrence_count is pass 3's count).
  const reflections = await params.registry.withAgent(
    params.agentId,
    async (pool: AgentPoolLike) => {
      const result = await pool.query(
        `SELECT theme, keywords::text AS keywords, source_fact_ids::text AS source_fact_ids,
                recurrence_count, review_pattern, reflection
         FROM nova_reflections
         WHERE agent_id = $1 AND audience_scope = 'agent-wide'
           AND recurrence_count >= $2
           -- F3 (I)ruid 2026-12-05: only CONFIRMED reflections promote;
           -- pending and rejected candidates are never promoted.
           AND review_status = 'confirmed'
           AND created_at >= NOW() - INTERVAL '7 days'
         ORDER BY id
         LIMIT $3`,
        [params.agentId, PROMOTION_MIN_RECURRENCE, limit]
      );
      return (result.rows ?? []).map((row) => ({
        theme: String(row.theme),
        keywords: JSON.parse(String(row.keywords ?? "[]")) as string[],
        factIds: JSON.parse(String(row.source_fact_ids ?? "[]")) as number[],
        recurrenceCount: Number(row.recurrence_count ?? 0),
        // D11 (nova-mind#860, TC-430-055): carry F3's confirmed
        // reasoning-model wording into pass 4 — review_pattern is the
        // model's confirmed statement, reflection the pre-review text.
        reviewPattern: String(row.review_pattern ?? "").trim(),
        reflection: String(row.reflection ?? "").trim(),
      }));
    }
  );

  // Existing lessons for the dedupe (fetch-and-compare in JS: the
  // normalization is deterministic but non-trivial in SQL).  ONLY behind
  // promoteLessons — with the flag off (the default) pass 4 touches the
  // lessons table not at all, not even a read.
  const lessons = promoteLessons
    ? await params.registry.withAgent(params.agentId, async (pool: AgentPoolLike) => {
        const result = await pool.query(
          `SELECT id, lesson FROM lessons ORDER BY id LIMIT $1`,
          [limit]
        );
        return (result.rows ?? []).map((row) => ({
          id: Number(row.id),
          lesson: String(row.lesson),
          normalized: normalizeFactValue(String(row.lesson)),
        }));
      })
    : [];

  let promotedFacts = 0;
  let createdLessons = 0;
  let mergedLessons = 0;

  // Defense in depth: the SQL filters recurrence_count >= threshold, but
  // the boundary is a named constant of THIS pass — enforce it in code
  // too, so no pool/fake/sql regression can slip a sub-threshold theme
  // into a write path.
  const qualifying = reflections.filter(
    (r) => r.recurrenceCount >= PROMOTION_MIN_RECURRENCE
  );

  // ── Contradiction neutrality (review adjustment 2, the
  //     fact-judgement directive: "both sides of a contradiction persist
  //     and both degrade equally; no mechanism to artificially suppress
  //     one side").  Pass 4 NEVER changes confidence — on any fact.  And
  //     durability/last_confirmed_at promotions apply ONLY to facts with
  //     NO contradicting sibling (same entity + key, different value):
  //     promoting one side of a live contradiction would tilt the
  //     testimony toward whichever side happened to recur.  A fact WITH a
  //     contradicting sibling is left byte-identical, and so is the
  //     sibling. ──
  const contradictionNeutralFactIds = new Set<number>();
  {
    // Gather every fact id the qualifying reflections touch (one query,
    // bounded by the batch limit twice: reflections <= limit).
    const batchIds = [
      ...new Set(qualifying.flatMap((r) => r.factIds)),
    ].slice(0, limit * 2);
    if (batchIds.length > 0) {
      // The batch facts themselves (entity_id/key/value for sibling
      // matching; entity_id/key NULL facts can never contradict).
      const batchFacts = await params.registry.withAgent(
        params.agentId,
        async (pool: AgentPoolLike) => {
          const result = await pool.query(
            `SELECT id, entity_id, key, value FROM entity_facts WHERE id = ANY($1::int[])`,
            [batchIds]
          );
          return (result.rows ?? []).map((row) => ({
            id: Number(row.id),
            entityId: row.entity_id === null ? null : Number(row.entity_id),
            key: row.key === null ? null : String(row.key),
            value: String(row.value ?? ""),
          }));
        }
      );
      // Siblings: every OTHER fact sharing (entity_id, key) with a batch
      // fact.  One query, set-driven; bounded by the same batch slice.
      const keyed = batchFacts.filter((f) => f.entityId !== null && f.key !== null);
      const contradicting = new Set<number>();
      if (keyed.length > 0) {
        const siblings = await params.registry.withAgent(
          params.agentId,
          async (pool: AgentPoolLike) => {
            const result = await pool.query(
              `SELECT ef1.id AS batch_id, ef2.id AS sibling_id, ef2.value AS sibling_value
               FROM entity_facts ef1
               JOIN entity_facts ef2
                 ON ef2.entity_id = ef1.entity_id
                AND ef2.key = ef1.key
                AND ef2.id <> ef1.id
               WHERE ef1.id = ANY($1::int[])`,
              [keyed.map((f) => f.id)]
            );
            return (result.rows ?? []).map((row) => ({
              batchId: Number(row.batch_id),
              siblingId: Number(row.sibling_id),
              siblingValue: String(row.sibling_value ?? ""),
            }));
          }
        );
        // Same-entity+key with a DIFFERENT normalized value = a live
        // contradiction (pass 2's strict boundary, JS-side).  BOTH ids
        // go in the neutral set: the recurring side must not gain
        // durability/confirmation, and the sibling must not either.
        const valueById = new Map(batchFacts.map((f) => [f.id, f.value]));
        for (const row of siblings) {
          const batchValue = valueById.get(row.batchId);
          if (
            batchValue !== undefined &&
            !isValueEquivalent(batchValue, row.siblingValue)
          ) {
            contradicting.add(row.batchId);
            contradicting.add(row.siblingId);
          }
        }
      }
      for (const id of contradicting) contradictionNeutralFactIds.add(id);
    }
  }

  let contradictedSkipped = 0;
  for (const reflection of qualifying) {
    // (a) Metadata-only promotion on the EXISTING source facts, MINUS
    //     the contradicting ones.  The SET list is exhaustive and fixed:
    //     durability/last_confirmed_at — NEVER confidence (rule 1 of the
    //     adjustment), and `value`, `key`, visibility, privacy_scope and
    //     extraction_count never appear (TC-430-107d/e).
    const promotableFactIds = reflection.factIds.filter(
      (id) => !contradictionNeutralFactIds.has(id)
    );
    contradictedSkipped += reflection.factIds.length - promotableFactIds.length;
    if (promotableFactIds.length > 0) {
      const updated = await params.registry.withAgent(
        params.agentId,
        async (pool: AgentPoolLike) => {
          const result = await pool.query(
            `UPDATE entity_facts SET
               durability = CASE WHEN durability IN ('long_term', 'permanent')
                                 THEN durability ELSE 'long_term' END,
               last_confirmed_at = NOW()
             WHERE id = ANY($1::int[])`,
            [promotableFactIds]
          );
          // AgentPoolLike's query result types `rows` only; rowCount is
          // the pg driver field the real pool always returns (cast, not
          // re-modeled — the live tests run this against real pg).
          return Number((result as { rowCount?: number | null }).rowCount ?? 0);
        }
      );
      promotedFacts += Number(updated);
    }
  }

  // (b) Lesson promotion — ONLY behind maintenance.promoteLessons
  // (default false; the review directive), and NEVER touching lesson
  // confidence either (rule 1: pass 4 changes confidence nowhere).
  // Deduped by normalized text: merge into the existing lesson by
  // weight (reinforced_at) instead of a near-duplicate (TC-430-108).
  if (promoteLessons) {
  for (const reflection of qualifying) {
    // D11: the lesson text PREFERS F3's confirmed reasoning wording —
    // review_pattern (the model's confirmed statement) first, then the
    // pre-review reflection text, then the deterministic boilerplate.
    // The fallback chain is deterministic and stable per reflection, so
    // re-runs produce byte-identical text and keep the normalized-text
    // dedupe idempotent (TC-430-108).
    const lesson =
      reflection.reviewPattern ||
      reflection.reflection ||
      lessonTextForTheme(reflection.theme, reflection.keywords, reflection.recurrenceCount);
    const normalized = normalizeFactValue(lesson);
    const existing = lessons.find((l) => l.normalized === normalized);
    if (existing) {
      await params.registry.withAgent(params.agentId, async (pool: AgentPoolLike) => {
        // Weight = reinforced_at ONLY: pass 4 never changes confidence
        // anywhere (rule 1 of the contradiction-neutrality adjustment).
        await pool.query(
          `UPDATE lessons SET reinforced_at = NOW() WHERE id = $1`,
          [existing.id]
        );
      });
      mergedLessons++;
      continue;
    }
    // Genuinely new lesson (the ONLY content creation in pass 4).
    await params.registry.withAgent(params.agentId, async (pool: AgentPoolLike) => {
      await pool.query(
        `INSERT INTO lessons (lesson, context, source, confidence)
         VALUES ($1, $2, 'nova-mind-memory', $3)`,
        [
          lesson,
          reflection.keywords.slice(0, 8).join(", "),
          Math.min(1.0, 0.5 + reflection.recurrenceCount * PROMOTION_CONFIDENCE_STEP),
        ]
      );
    });
    createdLessons++;
    lessons.push({ id: -1, lesson, normalized });
  }
  }
  return `promoted ${promotedFacts} fact-metadata (neutral ${contradictedSkipped} contradicted), lessons created ${createdLessons} merged ${mergedLessons}`;
}
