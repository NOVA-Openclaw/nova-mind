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

export async function runReflectPass(params: {
  registry: AgentDbRegistry;
  agentId: string;
  cycleId: string;
  batchLimit?: number;
}): Promise<string> {
  const limit = params.batchLimit ?? MAINTENANCE_BATCH_LIMIT;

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

  const themes = extractThemes(facts);

  // TC-430-108 reflection dedupe: themes already reflected for this
  // agent+audience inside the dedupe window are skipped (a re-run with a
  // fresh cycle_id would otherwise stack a near-duplicate row).
  const recentlyReflected = await params.registry.withAgent(
    params.agentId,
    async (pool: AgentPoolLike) => {
      const result = await pool.query(
        `SELECT theme FROM nova_reflections
         WHERE agent_id = $1 AND audience_scope = 'agent-wide'
           AND created_at >= NOW() - INTERVAL '24 hours'`,
        [params.agentId]
      );
      return new Set((result.rows ?? []).map((row) => String(row.theme)));
    }
  );
  const themesToRecord = themes.filter((t) => !recentlyReflected.has(t.theme));

  let recorded = 0;
  for (const cluster of themesToRecord) {
    // Build the deterministic reflection text (v1: a summary sentence;
    // LLM-optional later behind a config flag).
    const reflection = `Recurring theme "${cluster.theme}" across ${cluster.recurrenceCount} recent facts (${cluster.keywords.slice(0, 4).join(", ")}).`;
    try {
      await params.registry.withAgent(params.agentId, async (pool: AgentPoolLike) => {
        await pool.query(
          `INSERT INTO nova_reflections (agent_id, audience_scope, theme, keywords, reflection, source_fact_ids, recurrence_count, cycle_id) ` +
          `VALUES ($1, 'agent-wide', $2, $3::jsonb, $4, $5::jsonb, $6, $7) ` +
          `ON CONFLICT (agent_id, audience_scope, theme, cycle_id) DO NOTHING`,
          [
            params.agentId,
            cluster.theme,
            JSON.stringify(cluster.keywords),
            reflection,
            JSON.stringify(cluster.factIds),
            cluster.recurrenceCount,
            params.cycleId,
          ]
        );
      });
      recorded++;
    } catch {
      /* a single failed insert never blocks the rest */
    }
  }
  const skipped = themes.length - themesToRecord.length;
  return `reflected ${recorded} themes from ${facts.length} facts (skipped ${skipped} recently-reflected)`;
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
                recurrence_count
         FROM nova_reflections
         WHERE agent_id = $1 AND audience_scope = 'agent-wide'
           AND recurrence_count >= $2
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
    const lesson = lessonTextForTheme(
      reflection.theme,
      reflection.keywords,
      reflection.recurrenceCount
    );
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
