/**
 * Maintenance passes 2-3 for nova-mind-memory (C9a).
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
 * whitespace-collapsed, lowercased, punctuation-trimmed string.
 * This is deterministic and repeatable — not a semantic judgment.
 *
 * "works at Acme Corp" vs "works at Acme Corporation" — different
 * strings, NOT near-identical under this rule (the boundary is strict).
 * "works at Acme Corp" vs "Works at Acme Corp." — same after
 * normalization, near-identical, merge.
 *
 * WHY not fuzzy: a fuzzy boundary is nondeterministic (LLM or
 * embedding-similarity threshold), and the directive is that
 * contradicting facts BOTH persist.  A strict normalization is the
 * only boundary that can never accidentally merge a contradiction.
 */
export function normalizeFactValue(value: string): string {
  return value
    .replace(/[.,;:!?]+$/g, "")  // trailing punctuation
    .replace(/\s+/g, " ")         // collapse whitespace
    .trim()
    .toLowerCase();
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
  let recorded = 0;
  for (const cluster of themes) {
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
  return `reflected ${recorded} themes from ${facts.length} facts`;
}
