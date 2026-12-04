/**
 * Per-agent database registry for nova-mind-memory (C3a).
 *
 * Owns the agent -> <agent>_memory resolution, one pg pool per agent, the
 * live identity probe that catches two agents sharing one PHYSICAL database
 * (the TC-430-086 release gate), and the fail-closed / degraded / reconnect
 * status machine every consumer (health, search, get) reads.
 *
 * Statuses:
 *   pending       - entry created, probe not yet complete
 *   ready         - probed: reachable, pgvector present, identity unique
 *   degraded      - reached before, a query failed mid-session; recovery is
 *                   automatic on the next successful call (pg.Pool
 *                   reconnects; no gateway restart needed — TC-430-081)
 *   unavailable   - probe failed: unreachable / unprovisioned / pgvector
 *                   missing.  Kept entry + pool so later calls retry.
 *   failed-closed - identity collision with another agent.  Release-gate
 *                   semantics (TC-430-086): this agent NEVER serves data.
 *
 * WHY probe-based identity instead of config-string comparison: host
 * aliases ("/var/run/postgresql" vs "/run/postgresql"), pooling layers and
 * schema-only separation all defeat string equality.  The probe keys on
 * (system_identifier, database oid) from the live server, so ANY two
 * connection descriptors that land on the same physical database collide —
 * regardless of how they were spelled in config.
 */

import { resolveAgentDatabaseName, type NormalizedPluginConfig } from "./config.js";
import { createPool } from "./shared/pg-pool.js";

/** Minimal pool surface the registry uses (real pg.Pool satisfies it). */
export interface AgentPoolLike {
  /** Parameterized query — values MUST be used for every variable input (C4). */
  query: (
    text: string,
    values?: unknown[]
  ) => Promise<{ rows: Record<string, unknown>[] }>;
  end: () => Promise<void>;
}

/** Injectable pool factory (unit tests fake it; default uses createPool). */
export type PoolFactory = (overrides: {
  database: string;
  host?: string;
  port?: number;
  user?: string;
}) => Promise<AgentPoolLike>;

/**
 * Typed failure for a failed-closed agent (identity collision).  Callers
 * translate this into a clear denial — never into empty success.
 */
export class AgentDatabaseFailedClosedError extends Error {
  readonly reason: string;
  constructor(agentId: string, reason: string) {
    super(`[nova-mind-memory] agent '${agentId}' failed closed: ${reason}`);
    this.name = "AgentDatabaseFailedClosedError";
    this.reason = reason;
  }
}

/** Typed failure for an unavailable agent (unreachable/unprovisioned/...). */
export class AgentDatabaseUnavailableError extends Error {
  readonly reason: string;
  constructor(agentId: string, reason: string) {
    super(`[nova-mind-memory] agent '${agentId}' database unavailable: ${reason}`);
    this.name = "AgentDatabaseUnavailableError";
    this.reason = reason;
  }
}

/**
 * Extract the owning agent id from an OpenClaw session key.
 *
 * Keys are agent:<agent>:<kind>:... — including subagent keys
 * (agent:<parent>:subagent:<uuid>), so the FIRST segment is always the
 * parent peer.  Subagents therefore resolve to their parent's database
 * (the C3 requirement); an agentless key resolves to undefined and callers
 * fall back to the gateway default.
 */
export function resolveAgentIdFromSessionKey(
  sessionKey: string | undefined
): string | undefined {
  return sessionKey?.match(/^agent:([^:]+):/)?.[1];
}

/**
 * One probe round-trip answering BOTH questions we must ask the live server:
 * physical identity (system_identifier + database oid — collision key) and
 * pgvector presence.  Single query keeps boot cost one round trip.
 */
const PROBE_SQL = `
  SELECT current_database()::text AS database,
         (SELECT system_identifier::text FROM pg_control_system()) AS system_identifier,
         (SELECT oid::text FROM pg_database WHERE datname = current_database()) AS database_oid,
         (SELECT count(*)::int FROM pg_extension WHERE extname = 'vector') AS vector_ext`;

type EntryStatus = "pending" | "ready" | "degraded" | "unavailable" | "failed-closed";

interface AgentEntry {
  agentId: string;
  database: string;
  pool: AgentPoolLike | null;
  identity: string | null;
  status: EntryStatus;
  /** Machine-readable reason code; never carries DSN or credentials. */
  reason?: string;
  /**
   * Non-fatal search-layer issue (embedding service down, mixed-model
   * rows found): the database itself is healthy, but search quality is
   * degraded.  Health reports the agent as degraded while this is set
   * (TC-430-035/036's degraded-health requirement) and clears it on the
   * next clean search.
   */
  embeddingIssue?: string | null;
}

/** Aggregate health shape: operational fields only, no DSN, no secrets. */
export interface RegistryHealth {
  status: "ready" | "degraded" | "unavailable";
  details: {
    agents: Record<string, { status: EntryStatus; reason?: string }>;
    readyCount: number;
  };
}

/**
 * Classify a connection error into a stable reason code.  3D000 (database
 * does not exist) means the agent was never provisioned; anything else at
 * connection time reads as unreachable.
 */
function classifyConnectionError(err: { code?: string }): string {
  if (err.code === "3D000") return "unprovisioned";
  if (err.code === "ECONNREFUSED" || err.code === "ETIMEDOUT" || err.code === "ENOTFOUND") {
    return "unreachable";
  }
  return "unreachable";
}

export class AgentDbRegistry {
  private readonly entries = new Map<string, AgentEntry>();
  /** agentId -> in-flight probe promise; concurrent callers AWAIT it. */
  private readonly inflightOpens = new Map<string, Promise<AgentEntry>>();
  /** identity -> agentId that claimed it first. */
  private readonly identityClaims = new Map<string, string>();
  private readonly config: Pick<NormalizedPluginConfig, "agentDatabases" | "databaseDefaults">;
  private readonly poolFactory: PoolFactory;
  private readonly log: { warn: (m: string) => void; debug?: (m: string) => void };

  constructor(params: {
    config: Pick<NormalizedPluginConfig, "agentDatabases" | "databaseDefaults">;
    poolFactory?: PoolFactory;
    logger: { warn: (m: string) => void; debug?: (m: string) => void };
  }) {
    this.config = params.config;
    this.log = params.logger;
    // Default factory: the #408 loader path (explicit config object into
    // pg.Pool; zero process.env mutation; secrets never logged).
    this.poolFactory =
      params.poolFactory ??
      (async (overrides) => {
        // createPool returns a full pg.Pool; narrow to the surface we use.
        return (await createPool(overrides)) as unknown as AgentPoolLike;
      });
  }

  /** Resolve the configured database name for an agent (TC-430-033). */
  databaseNameFor(agentId: string): string {
    return resolveAgentDatabaseName(agentId, this.config);
  }

  /**
   * Get or create the registry entry for an agent, probing on first open.
   * NEVER throws for connection/collision problems — the entry's status
   * carries them, so the gateway always finishes booting (TC-430-080/086).
   *
   * WHY the in-flight map: the C4b concurrency probe showed that early
   * callers receiving a still-PENDING entry (pool not yet assigned by the
   * probe) could transiently fail a search with a "no_pool" denial.
   * Concurrent callers now AWAIT the same probe promise instead of
   * observing its intermediate state; settled entries return as before.
   */
  async openForAgent(agentId: string): Promise<AgentEntry> {
    const inflight = this.inflightOpens.get(agentId);
    if (inflight) return inflight;

    let entry = this.entries.get(agentId);
    if (!entry) {
      entry = {
        agentId,
        database: this.databaseNameFor(agentId),
        pool: null,
        identity: null,
        status: "pending",
      };
      this.entries.set(agentId, entry);
    } else if (entry.status !== "pending") {
      return entry;
    }
    // entry is pending (fresh, or left pending by a probe that could not
    // finish): run the probe exactly once for all concurrent callers.
    const opened = this.probe(entry).then(() => entry);
    this.inflightOpens.set(agentId, opened);
    try {
      return await opened;
    } finally {
      this.inflightOpens.delete(agentId);
    }
  }

  /**
   * Run the bootstrap probe for one entry and record the outcome.
   * The pool is kept even on failure: pg.Pool retries connections on the
   * next query, which is what makes mid-session recovery automatic.
   */
  private async probe(entry: AgentEntry): Promise<void> {
    const override = this.config.agentDatabases[entry.agentId];
    let pool: AgentPoolLike;
    try {
      pool = await this.poolFactory({
        database: entry.database,
        host: override?.host ?? this.config.databaseDefaults.host,
        port: override?.port ?? this.config.databaseDefaults.port,
        user: override?.user ?? this.config.databaseDefaults.user,
      });
      entry.pool = pool;
    } catch (err) {
      const e = err as { code?: string; message?: string };
      entry.status = "unavailable";
      // Reason CODE only: err.message may embed a DSN from the driver.
      entry.reason = classifyConnectionError(e);
      this.log.warn(
        `[nova-mind-memory] pool open failed agent=${entry.agentId} reason=${entry.reason}`
      );
      return;
    }

    let row: Record<string, unknown> | undefined;
    try {
      const result = await pool.query(PROBE_SQL);
      row = result.rows?.[0];
    } catch (err) {
      const e = err as { code?: string };
      entry.status = "unavailable";
      entry.reason = classifyConnectionError(e);
      this.log.warn(
        `[nova-mind-memory] probe failed agent=${entry.agentId} reason=${entry.reason}`
      );
      return;
    }

    // pgvector gate before anything else trusts this database (TC-430-082).
    if (Number(row?.vector_ext ?? 0) < 1) {
      entry.status = "unavailable";
      entry.reason = "pgvector_missing";
      this.log.warn(
        `[nova-mind-memory] pgvector extension missing agent=${entry.agentId} ` +
          `(install the 'vector' extension in the agent database)`
      );
      return;
    }

    // Identity collision gate (TC-430-086, release gate).  Keying on the
    // live (system_identifier, db oid) catches host aliases, pooling layers
    // and any other spelling of "same physical database".
    const identity = `${row?.system_identifier}|${row?.database_oid}`;
    entry.identity = identity;
    const claimant = this.identityClaims.get(identity);
    if (claimant !== undefined && claimant !== entry.agentId) {
      // BOTH agents can see each other's data through this pool, so both
      // fail closed — not just the second one discovered.
      entry.status = "failed-closed";
      entry.reason = "same_physical_database";
      const other = this.entries.get(claimant);
      if (other && other.status !== "failed-closed") {
        other.status = "failed-closed";
        other.reason = "same_physical_database";
      }
      this.log.warn(
        `[nova-mind-memory] identity collision agent=${entry.agentId} ` +
          `conflicts_with=${claimant}; both failed closed`
      );
      return;
    }
    this.identityClaims.set(identity, entry.agentId);

    entry.status = "ready";
    entry.reason = undefined;
  }

  /**
   * Check an agent's status, lazily opening it on first use.  Throws the
   * typed failures for closed/unavailable agents so callers can surface a
   * clear denial instead of serving data (or fabricated emptiness).
   */
  async ensureUsable(agentId: string): Promise<AgentEntry> {
    const entry = await this.openForAgent(agentId);
    if (entry.status === "failed-closed") {
      throw new AgentDatabaseFailedClosedError(agentId, entry.reason ?? "failed-closed");
    }
    if (entry.status === "unavailable") {
      throw new AgentDatabaseUnavailableError(agentId, entry.reason ?? "unavailable");
    }
    return entry;
  }

  /**
   * Run one query under the agent's status machine: mid-session failures
   * degrade the entry (TC-430-081) and the next success restores it —
   * pg.Pool reconnects internally, so no gateway restart is involved.
   */
  async withAgent<T>(
    agentId: string,
    fn: (pool: AgentPoolLike) => Promise<T>
  ): Promise<T> {
    const entry = await this.ensureUsable(agentId);
    if (!entry.pool) {
      throw new AgentDatabaseUnavailableError(agentId, "no_pool");
    }
    try {
      const result = await fn(entry.pool);
      if (entry.status === "degraded") {
        entry.status = "ready";
        entry.reason = undefined;
      }
      return result;
    } catch (err) {
      const e = err as { code?: string };
      // Connection-class errors degrade; SQL/logic errors surface unchanged.
      if (e.code && classifyConnectionError(e) === "unreachable" && e.code !== "3D000") {
        entry.status = "degraded";
        entry.reason = "connection_lost";
      }
      throw err;
    }
  }

  /**
   * Record or clear a non-fatal search-layer issue for one agent
   * (TC-430-035/036): set by the C5 search engine when the embedding
   * service is down or mixed-model rows are found; cleared on a clean
   * search so recovery is automatic, like the connection degrade path.
   */
  noteEmbeddingIssue(agentId: string, issue: string | null): void {
    const entry = this.entries.get(agentId);
    if (entry) entry.embeddingIssue = issue;
  }

  /**
   * Aggregate health for ANY authenticated caller (TC-430-006/029):
   * per-agent status codes and counts only — never database names, hosts,
   * DSNs or credentials.  Never throws: health must answer everyone.
   * A ready database with an embeddingIssue reports DEGRADED with the
   * issue as its reason (TC-430-035's "degraded, not healthy" ruling).
   */
  health(): RegistryHealth {
    const agents: RegistryHealth["details"]["agents"] = {};
    let ready = 0;
    let allGood = true;
    let anyKnown = false;
    for (const entry of this.entries.values()) {
      anyKnown = true;
      const degradedByIssue = entry.status === "ready" && entry.embeddingIssue;
      agents[entry.agentId] = {
        status: degradedByIssue ? "degraded" : entry.status,
        ...(degradedByIssue
          ? { reason: entry.embeddingIssue! }
          : entry.reason
            ? { reason: entry.reason }
            : {}),
      };
      if (entry.status === "ready" && !degradedByIssue) ready++;
      if (entry.status !== "ready" || degradedByIssue) allGood = false;
    }
    return {
      status: !anyKnown ? "unavailable" : allGood ? "ready" : ready > 0 ? "degraded" : "unavailable",
      details: { agents, readyCount: ready },
    };
  }

  /** Close every pool (lifecycle tests / plugin close, C12's Area 18). */
  async closeAll(): Promise<void> {
    for (const entry of this.entries.values()) {
      try {
        await entry.pool?.end();
      } catch {
        /* closing is best-effort during shutdown */
      }
    }
    this.entries.clear();
    this.identityClaims.clear();
    this.inflightOpens.clear();
  }
}
