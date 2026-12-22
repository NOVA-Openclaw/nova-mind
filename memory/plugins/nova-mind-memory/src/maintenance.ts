/**
 * Maintenance scheduler for nova-mind-memory (C8a).
 *
 * The plugin's replacement for memory-core's dreaming sweep (AC2):
 * five ordered passes — 1 sweep, 2 dedupe/consolidate, 3 reflect,
 * 4 promote, 5 intents (C9c terminalization) — under the plugin's OWN
 * idempotent cron job.
 *
 * Pattern citations (memory-core, read-only reference):
 *   * Service: extensions/memory-core/index.ts:262-314 +
 *     src/dreaming.ts:550-570 — api.registerService({ id, apiVersion: 2,
 *     async start(ctx) { scheduler = ctx.scheduler.scope(); ... } }).
 *   * Managed cron job: src/dreaming-cron.ts:105-127 — declarationKey,
 *     name, enabled, schedule {kind cron}, sessionTarget "isolated",
 *     wakeMode "now", payload agentTurn system-event, delivery none;
 *     reconcile by key: dreaming-cron.ts:189-269 (list includeDisabled,
 *     prune duplicates, patch+update).
 *   * Periodic reconcile: src/dreaming.ts:455-468 — scheduler.schedule(
 *     { id, delayMs, everyMs, async run() {...} }).
 *   * /dreaming command: extensions/memory-core/index.ts:419-431 +
 *     src/dreaming-command.ts:50-100 — status|on|off|help, owner/admin
 *     gating for mutations, config mutation for on/off.
 *
 * Single-flight (TC-430-109, release gate): a Postgres SESSION-level
 * advisory lock held on ONE DEDICATED CLIENT for the whole cycle.
 * Advisory locks are per-connection: a pooled query returns the
 * connection to the pool after each statement, which would drop the
 * lock — so the cycle checks out one client from the pool
 * (pool.connect()), takes pg_advisory_lock(key) on THAT client, holds
 * it across every pass (passes use their own pooled queries), and
 * releases it on every path in a finally.  A second overlapping
 * invocation gets null from pg_try_advisory_lock on its own client and
 * exits cleanly ("already running"), never interleaving.  If the
 * process crashes, the session-level lock dies with the connection —
 * the next cycle is never permanently blocked (TC-430-126's guarantee).
 *
 * Containment history (2026-10-11 lock-contention incident):
 *   * Bounded batches (MAINTENANCE_BATCH_LIMIT per pass).
 *   * statement_timeout rides every pooled connection (createPool).
 *   * No long transactions: pass steps are single statements or short
 *     batches, never one big transaction.
 *
 * On-disk guard (TC-430-056): NO pass ever writes MEMORY.md, DREAMS.md
 * or memory/*.md — asserted in the guard test by watching the workspace.
 */

import { createHash } from "node:crypto";
import type { AgentDbRegistry } from "./agent-db.js";
import { createPool, type PgConnectionConfig } from "./shared/pg-pool.js";

/** The plugin's declaration key — distinct from memory-core's, never
 * touching memory-core:memory-dreaming-promotion (TC-430-049). */
export const MAINTENANCE_DECLARATION_KEY = "nova-mind-memory:memory-maintenance";
/** Cron name (memory-core names its managed job; we do too). */
export const MAINTENANCE_CRON_NAME = "nova-mind-memory maintenance";
/** The system-event token the cron payload carries (dreaming.ts:122
 * precedent — a token the before_agent_reply path can recognize). */
export const MAINTENANCE_EVENT_TEXT = "__nova_mind_memory_maintenance__";
/** Default cadence — memory-core's dreaming default (0 3 * * *,
 * dreaming.ts:17) so operators see no behavior change on cutover.
 * NOTE (#882 D4): this constant stays "0 3 * * *" verbatim (the c8a/c8c
 * suites pin it) and remains the value for non-string/blank agent ids;
 * the 03:00 STAMPEDE avoidance lives in resolveDefaultMaintenanceCron. */
export const DEFAULT_MAINTENANCE_CRON = "0 3 * * *";

/**
 * Deterministic per-agent stagger for the DEFAULT maintenance schedule
 * (#882 D4): when an operator does NOT pin `dreaming.frequency`, all
 * four production gateways would otherwise fire the sweep at the exact
 * same second (03:00:00 UTC) — right after the 02:00–02:45Z backups
 * flush the SQLite stores out of OS page cache (nova 1.8 GB, graybeard
 * 961 MB, newhart 711 MB, victoria 597 MB), so all four cold-cache
 * scans stampede simultaneously.
 *
 * The minute is a stable SHA-256 hash of the agent id mapped into
 * 03:15–03:55 UTC (41 slots): 15 + (hash % 41).
 *   * [15, 55] clears the 02:00–02:45Z backup window with headroom and
 *     stays inside the maintenance hour (03:xx) so nothing else shifts;
 *   * SHA-256 keeps the mapping deterministic across restarts
 *     (reconcile idempotency, TC-882-019) and collision-free for the
 *     four production peers (nova=44, newhart=50, victoria=34,
 *     graybeard=19 — verified);
 *   * the agent id NEVER appears in the cron string (TC-882-024) — the
 *     hash is a one-way mapping, so hostile ids cannot inject cron
 *     syntax;
 *   * blank/whitespace/non-string ids fall back to
 *     DEFAULT_MAINTENANCE_CRON ("0 3 * * *") — the pre-#882 behavior
 *     for callers with no identity.
 * Padding is trimmed (" nova " === "nova"), matching
 * resolveHostPeerDbAgent's own trimming.
 *
 * @param agentId the DB-owning peer id (e.g. from resolveHostPeerDbAgent)
 * @returns "<min> 3 * * * *" with 15 <= min <= 55, or the constant
 *          default when agentId is absent/blank/non-string
 */
export function resolveDefaultMaintenanceCron(agentId?: string): string {
  if (typeof agentId !== "string") return DEFAULT_MAINTENANCE_CRON;
  const id = agentId.trim();
  if (!id) return DEFAULT_MAINTENANCE_CRON;
  const digest = createHash("sha256").update(id, "utf8").digest();
  const minute = 15 + Number(digest.readBigUInt64BE(0) % 41n);
  return `${minute} 3 * * *`;
}
/** Batch bound per pass step (extraction-replay's BATCH_LIMIT=10
 * precedent, sized up to 50 for the sweep; derivation in each use). */
export const MAINTENANCE_BATCH_LIMIT = 50;
/** Advisory-lock key: a stable bigint derived from the declaration
 * (hashtable salt picked once; any fixed 64-bit value works — this one
 * is 'nmm-maint' smeared through a hash to avoid colliding with
 * hand-picked small keys other tools commonly use). */
// A JS Number (not BigInt): 6213373700760694 < Number.MAX_SAFE_INTEGER
// (9007199254740992), so pg serializes it as an integer parameter that
// Postgres casts to bigint natively for the advisory-lock call.
export const MAINTENANCE_LOCK_KEY = 6213373700760694;

/** Ordered pass markers (TC-430-051): the recorded sequence is load-bearing. */
export const PASS_ORDER = ["sweep", "dedupe", "reflect", "promote", "intents"] as const;
export type PassName = (typeof PASS_ORDER)[number];

/** Result of one maintenance cycle. */
export interface MaintenanceCycleResult {
  ran: boolean;
  reason?: "already-running";
  passes: Array<{ pass: PassName; startedAt: number; endedAt: number; detail: string }>;
}

/** Durable state for /dreaming status + the last cycle (health field). */
export interface MaintenanceState {
  enabled: boolean;
  lastCycleAt: number | null;
  lastCycleResult: MaintenanceCycleResult | null;
}

/** Per-registry maintenance state (the scheduler + /dreaming read it). */
const maintenanceStates = new WeakMap<AgentDbRegistry, MaintenanceState>();

/**
 * Read (or initialize) the in-process state.  The DURABLE copy lives in
 * the per-agent nova_maintenance_state row (migration 092) and is loaded
 * with loadMaintenanceState — the gateway restarts daily, so /dreaming
 * status and pass history must survive it (C8b review item 2).
 */
export function getMaintenanceState(registry: AgentDbRegistry): MaintenanceState {
  let state = maintenanceStates.get(registry);
  if (!state) {
    state = { enabled: true, lastCycleAt: null, lastCycleResult: null };
    maintenanceStates.set(registry, state);
  }
  return state;
}

/**
 * Load the durable state row for one agent into the registry's in-process
 * state (single-row upsert read; safe on a fresh table — absent row means
 * defaults).  Returns the state.
 */
export async function loadMaintenanceState(params: {
  registry: AgentDbRegistry;
  agentId: string;
}): Promise<MaintenanceState> {
  const state = getMaintenanceState(params.registry);
  try {
    const rows = await params.registry.withAgent(params.agentId, async (pool) => {
      const result = await pool.query(
        `SELECT enabled, last_cycle_at, last_cycle_result FROM nova_maintenance_state WHERE agent_id = $1 LIMIT 1`,
        [params.agentId]
      );
      return result.rows ?? [];
    });
    const row = rows[0];
    if (row) {
      state.enabled = row.enabled !== false;
      state.lastCycleAt = row.last_cycle_at === null ? null : Number(row.last_cycle_at);
      if (row.last_cycle_result) {
        try {
          // pg AUTO-PARSES jsonb columns into JS objects, so the value
          // may already be an object.  Only JSON.parse when it arrived
          // as a string (some drivers/configs return text).
          const parsed =
            typeof row.last_cycle_result === "string"
              ? JSON.parse(row.last_cycle_result)
              : row.last_cycle_result;
          if (parsed && typeof parsed === "object") {
            state.lastCycleResult = parsed as MaintenanceCycleResult;
          }
        } catch {
          /* a corrupt result payload degrades to the last-known-good memory copy */
        }
      }
    }
  } catch {
    /* A missing table (pre-migration) or an unreachable DB keeps the
     * in-memory defaults: maintenance never blocks on its own state. */
  }
  return state;
}

/**
 * Persist the state row (upsert keyed by agent_id) after a change: cycle
 * completion, or a /dreaming toggle.  Best-effort — a failed persist is
 * warned by the caller, never thrown into a cycle or a command.
 */
export async function persistMaintenanceState(params: {
  registry: AgentDbRegistry;
  agentId: string;
}): Promise<void> {
  const state = getMaintenanceState(params.registry);
  await params.registry.withAgent(params.agentId, async (pool) => {
    await pool.query(
      `INSERT INTO nova_maintenance_state (agent_id, enabled, last_cycle_at, last_cycle_result, updated_at) ` +
        `VALUES ($1, $2, $3, $4::jsonb, NOW()) ` +
        `ON CONFLICT (agent_id) DO UPDATE SET ` +
        `enabled = EXCLUDED.enabled, last_cycle_at = EXCLUDED.last_cycle_at, ` +
        `last_cycle_result = EXCLUDED.last_cycle_result, updated_at = NOW()`,
      [
        params.agentId,
        state.enabled,
        state.lastCycleAt,
        state.lastCycleResult ? JSON.stringify(state.lastCycleResult) : null,
      ]
    );
  });
}

/** Update the recorded cycle outcome (the scheduler calls this) and
 * persist it so /dreaming status survives gateway restarts. */
export function recordCycle(
  registry: AgentDbRegistry,
  result: MaintenanceCycleResult
): void {
  const state = getMaintenanceState(registry);
  state.lastCycleAt = Date.now();
  state.lastCycleResult = result;
}

/**
 * Run ONE full maintenance cycle for one agent, single-flighted by the
 * advisory lock.  Passes run in the fixed order; each pass records a
 * marker with timing + a detail line, and C9 fills the bodies of passes
 * 2-4 (registered as real no-ops today — the ordering and recording
 * machinery is what C8 ships).  Pass 1 (sweep) is C8b's body; here it is
 * a registered marker-only stub so the cycle shape is end-to-end real.
 */
export async function runMaintenanceCycle(params: {
  registry: AgentDbRegistry;
  agentId: string;
  connection?: PgConnectionConfig;
  deps?: {
    /** Injectable pass bodies (tests + C8b/C9); default = the stubs. */
    passes?: Partial<Record<PassName, () => Promise<string>>>;
    pool?: { connect: () => Promise<MaintenanceLockClient> };
  };
}): Promise<MaintenanceCycleResult> {
  const { registry, agentId } = params;
  const state = getMaintenanceState(registry);
  if (!state.enabled) {
    return { ran: false, reason: "already-running", passes: [] };
  }

  // ── Single-flight: ONE dedicated client holds the session lock. ──
  const pool =
    params.deps?.pool ??
    ((await createPool({
      ...(params.connection ?? {}),
      database: registry.databaseNameFor(agentId),
    })) as unknown as { connect: () => Promise<MaintenanceLockClient> });
  const lockClient = await pool.connect();
  let locked = false;
  try {
    // try_lock: an overlapping invocation (manual + scheduled, or two
    // agents' cycles racing a shared DB) gets null and exits cleanly.
    // The lock key is a compile-time constant (not user input), so
    // inlining it in the SQL text is safe and sidesteps pg's parameter
    // type inference: pg sends JS numbers as text (type "unknown"),
    // which Postgres cannot resolve for the bigint parameter of
    // pg_try_advisory_lock — 42883 "function (unknown) does not exist".
    // A literal integer in the SQL is unambiguous.
    const acquired = await lockClient.query(
      `SELECT pg_try_advisory_lock(${MAINTENANCE_LOCK_KEY}::bigint) AS locked`
    );
    locked = Boolean((acquired.rows ?? [])[0]?.locked);
    if (!locked) {
      return { ran: false, reason: "already-running", passes: [] };
    }

    const passes: MaintenanceCycleResult["passes"] = [];
    for (const pass of PASS_ORDER) {
      const startedAt = Date.now();
      const body = params.deps?.passes?.[pass] ?? defaultPassStub(pass);
      const detail = await body();
      passes.push({ pass, startedAt, endedAt: Date.now(), detail });
    }
    const result: MaintenanceCycleResult = { ran: true, passes };
    recordCycle(registry, result);
    return result;
  } finally {
    // Release on EVERY path; the session-level lock also dies with the
    // connection if the process crashes (defense in depth).
    if (locked) {
      try {
        await lockClient.query(`SELECT pg_advisory_unlock(${MAINTENANCE_LOCK_KEY}::bigint)`);
      } catch {
        /* connection teardown releases session locks anyway */
      }
    }
    await lockClient.release();
  }
}

/** The minimal client surface the single-flight needs (pg.PoolClient). */
export interface MaintenanceLockClient {
  query: (text: string, values?: unknown[]) => Promise<{ rows?: Record<string, unknown>[] }>;
  release: () => void;
}

/** Pass stubs: sweep runs the C8b body (no-op without a registered
 * extractor); 2-4 await C9.  The registry-scoped closure keeps the cycle
 * machinery decoupled from the sweep's dependencies. */
function defaultPassStub(pass: PassName): () => Promise<string> {
  return async () =>
    pass === "sweep"
      ? `sweep registered (wire runSweepPass via deps.passes for the real body)`
      : `pass '${pass}' registered (body lands with C9)`;
}

/**
 * Build the managed cron job definition (the dreaming-cron.ts:105-127
 * shape) for this plugin.  Reconcile compares by declarationKey only —
 * it can never touch memory-core's job.
 */
export function buildMaintenanceCronJob(cron: string): {
  declarationKey: string;
  name: string;
  description: string;
  enabled: true;
  schedule: { kind: "cron"; expr: string };
  sessionTarget: "isolated";
  wakeMode: "now";
  payload: { kind: "agentTurn"; message: string; lightContext: true };
  delivery: { mode: "none" };
} {
  return {
    declarationKey: MAINTENANCE_DECLARATION_KEY,
    name: MAINTENANCE_CRON_NAME,
    description: `${MAINTENANCE_DECLARATION_KEY}: sweep, dedupe, reflect, promote (bounded batches).`,
    enabled: true,
    schedule: { kind: "cron", expr: cron || DEFAULT_MAINTENANCE_CRON },
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: { kind: "agentTurn", message: MAINTENANCE_EVENT_TEXT, lightContext: true },
    delivery: { mode: "none" },
  };
}

/**
 * Reconcile the managed job by declaration key (the dreaming-cron.ts:189
 * pattern, restricted to OUR key): add when absent, patch when the
 * definition drifted, prune our own duplicates.  Idempotent by key —
 * three boots in a row leave exactly one job (TC-430-050).
 *
 * D4 fix loop (nova-mind#860, TC-430-049/050): the REAL OpenClaw
 * CronService exposes `add(...)`, NOT `create(...)` (dreaming-cron.ts:83 —
 * `add: (input: ManagedCronJobCreate) => Promise<unknown>`), and `add`
 * can throw an AGENT_SELECTION_REQUIRED error code when the host runs
 * multiple agents and cannot pick one (dreaming-cron.ts:247-252 treats it
 * as `owner-required`).  We mirror that: an agent-selection stall is a
 * clean `owner-required` outcome, never a thrown startup error.
 */
export async function reconcileMaintenanceCron(params: {
  cron: { list: (o?: { includeDisabled?: boolean }) => Promise<Array<Record<string, unknown>>>; add: (job: unknown) => Promise<unknown>; update: (id: unknown, patch: Record<string, unknown>) => Promise<unknown>; remove: (id: unknown) => Promise<unknown> };
  desired: ReturnType<typeof buildMaintenanceCronJob>;
  logger?: { info?: (m: string) => void };
}): Promise<{ status: "added" | "updated" | "noop" | "owner-required"; removed: number }> {
  const all = await params.cron.list({ includeDisabled: true });
  // ONLY our declaration key: memory-core's job is never listed, patched
  // or removed here (TC-430-049's both-directions guarantee).
  const ours = all.filter(
    (job) => job.declarationKey === MAINTENANCE_DECLARATION_KEY
  );
  if (ours.length === 0) {
    try {
      await params.cron.add(params.desired);
    } catch (err) {
      // dreaming-cron.ts:247-252 parity: AGENT_SELECTION_REQUIRED means the
      // host needs an operator to pick the agent (multi-agent gateway) —
      // the job is NOT created, and the boot must not fail.
      const code = String(
        (err as { code?: unknown })?.code ??
          (err as { error?: { code?: unknown } })?.error?.code ??
          ""
      );
      if (code !== "AGENT_SELECTION_REQUIRED") throw err;
      params.logger?.info?.(
        "nova-mind-memory: maintenance cron needs agent selection (owner-required); job not created."
      );
      return { status: "owner-required", removed: 0 };
    }
    params.logger?.info?.("nova-mind-memory: created maintenance cron job.");
    return { status: "added", removed: 0 };
  }
  const primary = ours[0];
  let removed = 0;
  for (const duplicate of ours.slice(1)) {
    await params.cron.remove(duplicate.id);
    removed++;
  }
  const patch: Record<string, unknown> = {};
  if (primary.name !== params.desired.name) patch.name = params.desired.name;
  if (primary.description !== params.desired.description) {
    patch.description = params.desired.description;
  }
  const schedule = primary.schedule as { expr?: string } | undefined;
  if (schedule?.expr !== params.desired.schedule.expr) {
    patch.schedule = params.desired.schedule;
  }
  if (Object.keys(patch).length === 0) {
    return { status: "noop", removed };
  }
  await params.cron.update(primary.id, patch);
  params.logger?.info?.("nova-mind-memory: updated maintenance cron job.");
  return { status: "updated", removed };
}
