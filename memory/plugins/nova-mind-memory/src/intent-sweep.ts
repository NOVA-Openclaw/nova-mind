/**
 * Maintenance pass 5 (C9c): standing-intent sweep / terminalization for
 * nova-mind-memory — memory-core's lifecycle semantics against the
 * per-agent `nova_intents` store (migration 091).
 *
 * WHY A SEPARATE PASS: memory-core runs its lifecycle maintenance lazily
 * before every list/match read (`maintainStandingIntentLifecycle`,
 * standing-intents-kernel.ts:59-133, invoked from
 * `listStandingIntentsInDatabase` at kernel:147) and on a schedule
 * (`startStandingIntentMaintenance` → the worker "sweep" command,
 * standing-intents.ts:123/199). The plugin's intents live in Postgres
 * (nova_intents), so the equivalent scheduled pass runs inside the
 * maintenance cycle — single-flighted by the same advisory lock.
 *
 * SEMANTICS (matched to memory-core, cited):
 * - EXPIRE (kernel:66-72): `status IN ('pending','armed','fired') AND
 *   expires_at <= now` → `expired`.
 * - RE-ARM (kernel:74-102): `fired` intents whose cooldown elapsed
 *   (`last_fired_at + cooldown_seconds*1000 <= now`), not expired
 *   (`expires_at > now`), with fires left (`fire_count < max_fires`)
 *   → `armed`.  Firing itself (kernel:294-320) happens on trigger-match,
 *   not here: the sweep never sets `fired`, never bumps `fire_count`,
 *   and never sets `done` (that transition is the fire path's, at
 *   kernel:305-310 `nextFireCount >= current.max_fires ? "done" : "fired"`).
 * - TERMINAL: `done`/`cancelled`/`expired` are never touched.
 * - The active window the plugin lists (`intents.ts:477`
 *   `status IN ('pending','armed','fired')`) therefore drops expired
 *   intents after the sweep, exactly as memory-core's list does after
 *   its lazy maintenance.
 *
 * IDEMPOTENT: expired is terminal (the expire UPDATE's WHERE excludes it),
 * and a re-armed row leaves the `fired` pool — a second sweep expires
 * 0 (already expired) and re-arms 0 (no eligible fired rows remain).
 * Verified by TC-430-108-style double-run in the c9c tests.
 *
 * CLOCK: `nowMs` is injectable for deterministic tests; production reads
 * the wall clock ONCE per pass (kernel's contract — `nowMs` is captured
 * before the transitions so expire/re-arm agree on one instant).
 */

import type { AgentDbRegistry, AgentPoolLike } from "./agent-db.js";
import { MAINTENANCE_BATCH_LIMIT } from "./maintenance.js";

/** The statuses expire can consume (memory-core kernel:70's "in" list). */
const EXPIRABLE_STATUSES = ["pending", "armed", "fired"] as const;

/**
 * Pass 5 body: expire stale intents, re-arm cooldown-elapsed fired ones.
 * Returns the detail line for the cycle log.
 */
export async function runIntentSweepPass(params: {
  registry: AgentDbRegistry;
  agentId: string;
  /** Injectable clock (deterministic tests); default Date.now(). */
  nowMs?: number;
  batchLimit?: number;
}): Promise<string> {
  const limit = params.batchLimit ?? MAINTENANCE_BATCH_LIMIT;
  const nowMs = params.nowMs ?? Date.now();

  // 1) EXPIRE (kernel:66-72): one bounded UPDATE, terminal transition.
  const expiredRows = await params.registry.withAgent(
    params.agentId,
    async (pool: AgentPoolLike) => {
      const result = await pool.query(
        `UPDATE nova_intents SET status = 'expired'
         WHERE status = ANY($1::text[])
           AND expires_at <= $2::bigint
         AND id IN (
           SELECT id FROM nova_intents
           WHERE status = ANY($1::text[]) AND expires_at <= $2::bigint
           ORDER BY created_at ASC, id ASC LIMIT $3
         )`,
        [[...EXPIRABLE_STATUSES], nowMs, limit]
      );
      return Number((result as { rowCount?: number | null }).rowCount ?? 0);
    }
  );

  // 2) RE-ARM (kernel:74-102): fetch the fired pool (ordered, bounded),
  //    decide eligibility in JS — `last_fired_at + cooldown*1000 <= now`
  //    is arithmetic, not SQL-comparable across drivers cleanly — then
  //    one guarded UPDATE back to armed.
  const firedRows = await params.registry.withAgent(
    params.agentId,
    async (pool: AgentPoolLike) => {
      const result = await pool.query(
        `SELECT id, expires_at, max_fires, fire_count, cooldown_seconds, last_fired_at
         FROM nova_intents
         WHERE status = 'fired' AND expires_at > $1::bigint AND fire_count < max_fires
         ORDER BY created_at ASC, id ASC LIMIT $2`,
        [nowMs, limit]
      );
      return (result.rows ?? []).map((row) => ({
        id: String(row.id),
        lastFiredAt: row.last_fired_at === null ? null : Number(row.last_fired_at),
        cooldownSeconds: Number(row.cooldown_seconds ?? 0),
      }));
    }
  );
  // kernel:100-101: cooldown elapsed = last_fired_at + cooldown*1000 <= now.
  const readyIds = firedRows
    .filter(
      (row) =>
        row.lastFiredAt !== null &&
        row.lastFiredAt + row.cooldownSeconds * 1_000 <= nowMs
    )
    .map((row) => row.id);
  let rearmed = 0;
  if (readyIds.length > 0) {
    rearmed = await params.registry.withAgent(params.agentId, async (pool: AgentPoolLike) => {
      const result = await pool.query(
        `UPDATE nova_intents SET status = 'armed'
         WHERE id = ANY($1::text[]) AND status = 'fired'`,
        [readyIds]
      );
      return Number((result as { rowCount?: number | null }).rowCount ?? 0);
    });
  }

  return `intents expired ${expiredRows} rearmed ${rearmed}`;
}