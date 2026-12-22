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

import { userInfo } from "os";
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
 * True when a session key belongs to a subagent SPAWN (nova-mind#876).
 *
 * Mirrors the db-bootstrap-context hook's isSubagentSessionKey exactly:
 * 'subagent:' as the whole-key prefix (agentless legacy spawns), or
 * 'agent:<id>:subagent:' (named/same-agent spawns).  Channel-bound keys
 * (agent:<id>:discord:channel:...) are deliberately NOT subagent-shaped —
 * OpenClaw's RouteBindingSchema binds a dedicated agent to a channel and
 * that agent is a first-class session, not a spawn (nova-mind#718).
 *
 * @param sessionKey  raw ctx.sessionKey (undefined/null tolerated)
 * @returns true only for the two spawn key shapes
 */
export function isSubagentTurnSessionKey(sessionKey: unknown): boolean {
  if (typeof sessionKey !== "string") return false;
  const key = sessionKey.trim();
  return /^subagent:/i.test(key) || /^agent:[^:\s]+:subagent:/i.test(key);
}

/**
 * True for dedicated focus-agent ids (nova-mind#718/#876): 'focus-<slug>'.
 *
 * Channel-bound focus agents (focus-library, focus-research, ...) own no
 * <agent>_memory database of their own — they are same-brain domain
 * threads of the host peer — so their memory turns route to the host
 * peer's database.  Case-insensitive prefix; 'focus' alone (no hyphen)
 * and non-prefixed ids (my-focus-library) do NOT match.
 *
 * @param agentId  raw ctx.agentId (undefined/non-string tolerated)
 * @returns true only for the focus-<slug> family
 */
export function isFocusAgentId(agentId: unknown): boolean {
  return typeof agentId === "string" && /^focus-/i.test(agentId.trim());
}

/**
 * Resolve the HOST PEER whose database subagent/focus turns share
 * (nova-mind#876, TC-876-006 decision table).
 *
 * The host peer is the peer whose gateway process is running this plugin.
 * Resolution order (each rule only fires when it identifies a peer):
 *   1. injectedHostPeer — explicit test/override seam, always wins;
 *   2. the OS process user when it HOLDS an explicit agentDatabases entry
 *      (the deployed shape: nova's gateway maps { nova: nova_memory });
 *   3. databaseDefaults.user — deployed configs spell the peer as the PG
 *      connection user (same <user>_memory convention; TC-876-006b);
 *   4. a single-entry agentDatabases map — unambiguous host peer
 *      (TC-876-006a);
 *   5. the OS process user by convention (no entry — <user>_memory).
 *
 * WHY osUser-before-defaultsUser for mapped configs (rule 2 before 3):
 * in every deployed config both spell the SAME peer; when they ever
 * disagree the process identity is the more fundamental fact (the
 * gateway runs as that unix user), so it wins the mapped-entry match.
 * Multi-entry maps (TC-876-006c) resolve via rule 2 — the osUser entry —
 * never by arbitrary first-key order.
 *
 * @param config           normalized plugin config
 * @param injectedHostPeer optional explicit override (tests / host hook)
 * @returns the host peer agent id, or undefined when nothing identifies one
 */
export function resolveHostPeerDbAgent(
  config: Pick<NormalizedPluginConfig, "agentDatabases" | "databaseDefaults">,
  injectedHostPeer?: string
): string | undefined {
  if (typeof injectedHostPeer === "string" && injectedHostPeer.trim()) {
    return injectedHostPeer.trim();
  }
  const osUser = userInfo().username;
  // WHY Object.hasOwn here too: same prototype-chain class of bug as
  // resolveAgentDatabaseName (TC-ADV-002) — never trust a bare lookup on
  // config-derived records.
  if (Object.hasOwn(config.agentDatabases, osUser)) {
    return osUser;
  }
  const defaultUser =
    typeof config.databaseDefaults.user === "string" && config.databaseDefaults.user.trim()
      ? config.databaseDefaults.user.trim()
      : undefined;
  if (defaultUser) return defaultUser;
  const keys = Object.keys(config.agentDatabases);
  if (keys.length === 1) return keys[0];
  if (osUser && osUser.trim()) return osUser;
  return undefined;
}

/**
 * Context-aware DB routing id (nova-mind#876): the agent id the
 * AgentDbRegistry must key on for one tool/hook/capability turn.
 *
 * WHY a separate resolver instead of changing resolveAgentIdFromSessionKey:
 * TC-430-031/033 pin the DIRECT lookups verbatim (resolveAgentDatabaseName,
 * registry.databaseNameFor, resolveAgentIdFromSessionKey) — those keep
 * peer convention semantics.  Only the CALLER-level routing gains the
 * host-peer redirect, and only for turns that cannot own a database:
 *   - subagent spawn sessions (named coder/gem or same-agent nova), and
 *   - dedicated focus-* agents (channel-bound or spawned, nova-mind#718).
 *
 * Decision order:
 *   0. F-1 (Step 6 QA): when params.agentId is absent/blank, the agent id
 *      is DERIVED from the session key (resolveAgentIdFromSessionKey) —
 *      the callers' pre-#876 fallback chains were consolidated into this
 *      ONE seam, so an omitted ctx.agentId must not collapse to "main".
 *   1. An EXPLICIT agentDatabases entry for the (given or derived) agent
 *      id always wins (Object.hasOwn) — a provisioned subagent/focus
 *      agent with its own mapping keeps it (TC-876-005), and the host
 *      peer itself is a no-op.
 *   2. Otherwise, when the turn is subagent-shaped OR focus-*: redirect
 *      to the host peer (TC-876-001/002/009) — resolved BEFORE any registry
 *      call, so subagents and focus agents reuse the host peer's single
 *      entry/pool and can never trigger the TC-430-086 physical-identity
 *      collision gate against their own host.
 *   3. All other turns keep the legacy (given or derived) agent id
 *      (undefined only when BOTH agentId and a parseable session-key
 *      agent segment are absent — callers keep their ?? "main" chain).
 *
 * Fail-open rule: when no host peer can be identified, the redirect is
 * SKIPPED (legacy behavior, a loud 3D000 unprovisioned) — never invent a
 * routing target (a wrong silent redirect is worse than a loud miss).
 *
 * @param params.agentId    raw ctx.agentId (any shape tolerated)
 * @param params.sessionKey raw ctx.sessionKey (any shape tolerated)
 * @param params.config     normalized plugin config
 * @param params.hostPeer   optional host-peer override (tests / host hook)
 * @returns the DB-owning agent id for registry calls, or undefined to let
 *          the caller's legacy fallback chain decide
 */
export function resolveDbAgentId(params: {
  agentId?: unknown;
  sessionKey?: unknown;
  config: Pick<NormalizedPluginConfig, "agentDatabases" | "databaseDefaults">;
  hostPeer?: string;
}): string | undefined {
  const config = params.config;
  // F-1 (Step 6 QA): normalize the session key FIRST and derive the
  // agent id from it when params.agentId is absent/blank. Callers dropped
  // their pre-#876 `ctx.agentId ?? resolveAgentIdFromSessionKey(...)`
  // chains in favor of this ONE seam, so the session-key parent must be
  // recovered HERE — otherwise an omitted ctx.agentId collapses to
  // "main" (3D000) even for a perfectly well-formed agent-scoped key,
  // and a named subagent key (agent:coder:subagent:<uuid>) would skip
  // its explicit agentDatabases override check.
  const sessionKey =
    typeof params.sessionKey === "string" ? params.sessionKey.trim() : undefined;
  const raw = params.agentId;
  const agentId =
    (typeof raw === "string" && raw.trim() ? raw.trim() : undefined) ??
    resolveAgentIdFromSessionKey(sessionKey);
  // 1. Explicit mapping wins — including the host peer's own turns.
  if (agentId !== undefined && Object.hasOwn(config.agentDatabases, agentId)) {
    return agentId;
  }
  const subagentTurn = isSubagentTurnSessionKey(sessionKey);
  const focusAgent = isFocusAgentId(agentId);
  if (!subagentTurn && !focusAgent) {
    // 3. Legacy behavior for every non-shared turn (TC-430-031/033 keep
    // peer convention semantics on their direct lookups).
    return agentId;
  }
  // 2. Shared-database turn: redirect to the host peer.
  const hostPeer = resolveHostPeerDbAgent(config, params.hostPeer);
  if (hostPeer === undefined) {
    return agentId;
  }
  return hostPeer;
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
  /**
   * TC-430-137: the ivfflat canary's degraded reason (degenerate index
   * centroids from an empty-table CREATE INDEX — the C14 deploy finding),
   * or null when the canary found the index healthy.  Set once per
   * process per database at open time; health() reports it like
   * embeddingIssue (degraded, with remediation in the reason).
   */
  ivfflatDegraded?: string | null;
  /**
   * G2 (F3 observability): a non-fatal reflection-stall notice set by
   * pass 3 when candidates sit pending because NO REVIEWER is wired
   * (api.runtime.llm absent — the F3 'never auto-accepted' rule means
   * they stall indefinitely).  health() reports it as a DETAIL FIELD,
   * never a degraded status: the existing degraded cases
   * (embeddingIssue, ivfflatDegraded) impair CORE SEARCH QUALITY, while
   * a reflection stall leaves search/get/facts fully functional —
   * degrading the aggregate would overstate and page operators on a
   * healthy core.  Cleared by a cycle that leaves no such pendings.
   */
  reflectionStall?: string | null;
}

/** Aggregate health shape: operational fields only, no DSN, no secrets. */
export interface RegistryHealth {
  status: "ready" | "degraded" | "unavailable";
  details: {
    agents: Record<string, {
      status: EntryStatus;
      reason?: string;
      /** G2: non-fatal reflection-stall notice (F3's no-reviewer case). */
      reflectionStall?: string;
    }>;
    readyCount: number;
  };
}

/**
 * TC-430-137 — the ivfflat canary.  An ivfflat index CREATEd on an EMPTY
 * table has degenerate centroids: the plugin's own KNN shape
 * (ORDER BY embedding <=> $q LIMIT k, the C14 split) then returns ZERO
 * rows on a non-empty table while the sequential scan returns the right
 * ones (measured live during C14).  The canary is a ONE-TIME, READ-ONLY
 * binary probe at pool-creation (open) time, cached PER PROCESS per
 * database: if the table holds embedded rows but a forced index scan
 * (enable_seqscan=off inside a transaction, ROLLBACKed) returns nothing,
 * health() reports the agent DEGRADED with a reason naming the index and
 * the remediation.  It NEVER writes, NEVER reindexes, and FAILS OPEN on
 * any probe error (a missing table, a permission failure, or an empty
 * table is never degraded — an empty table has nothing to index).
 */
const ivfflatCanaryCache = new Map<string, string | null>();

export const IVFFLAT_CANARY_INDEX = "idx_memory_embeddings_vector";

function ivfflatCanaryReason(): string {
  return (
    `ivfflat_index_degenerate: a forced index scan on ${IVFFLAT_CANARY_INDEX} returned ` +
    `no rows on a non-empty table (degenerate centroids from an empty-table CREATE ` +
    `INDEX) — remediation: REINDEX INDEX CONCURRENTLY ${IVFFLAT_CANARY_INDEX}`
  );
}

/**
 * Deterministically perturb a pgvector text literal (first component
 * x1.05, renormalized) — the canary's user-shaped near query.  Returns ""
 * for unparseable input (the probe then skips, fail-open).
 */
export function perturbVectorLiteral(literal: string): string {
  const body = literal.trim().replace(/^\[/, "").replace(/\]$/, "");
  if (!body) return "";
  const parts = body.split(",").map((p) => Number(p.trim()));
  if (parts.length === 0 || parts.some((p) => !Number.isFinite(p))) return "";
  parts[0] = parts[0] * 1.05;
  const norm = Math.sqrt(parts.reduce((acc, v) => acc + v * v, 0));
  const scale = norm > 0 ? 1 / norm : 1;
  return `[${parts.map((v) => (v * scale).toFixed(6)).join(",")}]`;
}

/**
 * The canary's decision core, exported for DETERMINISTIC unit tests:
 * degraded ⟺ the table holds embedded rows AND the sequential path
 * answers the probe query AND the index path returns nothing for it.
 * Every other combination is healthy (including a table that is empty or
 * a query the seq path cannot answer — nothing to protect).
 */
export function decideIvfflatCanary(
  embeddedRowCount: number,
  indexHits: number,
  seqHits: number
): string | null {
  if (embeddedRowCount <= 0) return null;
  if (indexHits > 0) return null;
  if (seqHits <= 0) return null;
  return ivfflatCanaryReason();
}

interface PgClientLike {
  query: (sql: string, values?: unknown[]) => Promise<{ rows?: unknown[] }>;
  release: () => void;
}

async function probeIvfflatCanary(
  pool: AgentPoolLike,
  database: string
): Promise<string | null> {
  // Explicit opt-out (NMM_IVFFLAT_CANARY=off): the canary is an
  // OPERATIONAL deployment probe; unit-shaped fixtures that name
  // pre-existing databases (e.g. c11a's CLI-shape tests, whose fixture
  // config names nova_memory — a pre-existing read-only contact) opt
  // out rather than adding index probes on databases they do not own.
  if (process.env.NMM_IVFFLAT_CANARY === "off") {
    ivfflatCanaryCache.set(database, null);
    return null;
  }
  const cached = ivfflatCanaryCache.get(database);
  if (cached !== undefined) return cached;
  let reason: string | null = null;
  try {
    const client = await (
      pool as unknown as { connect: () => Promise<PgClientLike> }
    ).connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL enable_seqscan = off");
      const counted = await client.query(
        `SELECT count(*)::int AS n FROM memory_embeddings WHERE embedding IS NOT NULL`
      );
      const n = Number((counted.rows ?? [])[0] !== undefined ? ((counted.rows as Array<{ n?: unknown }>)[0]?.n) : 0);
      if (n > 0) {
        // The probe query is a USER-SHAPED near query: an existing row's
        // embedding with a deterministic perturbation, bound as a
        // parameter (pgvector's KNN index path only engages for a
        // constant-or-PARAMETER comparison — a subquery operand
        // silently defeats it).  WHY near, not far: a member-shaped
        // query can NEVER false-positive — the member row lives, by
        // ivfflat construction, in the list whose centroid is NEAREST
        // to it, so the probe's own list is always among the probed
        // lists on a functioning index (measured at 30-row and 2,000-row
        // scales, empty-built AND reindexed).  A FAR query, by contrast,
        // false-positives on small HEALTHY indexes (measured: a 30-row
        // REINDEXed corpus returns zero rows for a maximally-far query —
        // empty duplicate centroid lists) — unacceptable for a fresh
        // install.  The canary fires exactly when the user-visible
        // symptom is present: the index path returns NOTHING where the
        // sequential path answers the same query (the C14-observed
        // failure).  The empty-built defect itself is a centroid-draw
        // LOTTERY (8 corpus/query constructions measured; only one
        // historical draw produced the symptom — even the exact C14
        // real-embedding corpus reproduces as non-firing), so the live
        // DEGENERATE scenario is not deterministically constructible;
        // the decision core is therefore exported for deterministic
        // unit tests (decideIvfflatCanary).
        const sample = await client.query(
          `SELECT embedding::text AS v FROM memory_embeddings
           WHERE embedding IS NOT NULL LIMIT 1`
        );
        const memberVector = String(
          ((sample.rows ?? []) as Array<{ v?: unknown }>)[0]?.v ?? ""
        );
        const probeQuery = perturbVectorLiteral(memberVector);
        if (probeQuery) {
          await client.query("SET LOCAL ivfflat.probes = 10");
          const indexRows = await client.query(
            `SELECT 1 AS hit FROM memory_embeddings
             WHERE embedding IS NOT NULL
             ORDER BY embedding <=> $1::vector
             LIMIT 1`,
            [probeQuery]
          );
          const indexHits = (indexRows.rows ?? []).length;
          let seqHits = 1;
          if (indexHits === 0) {
            // Only pay the cross-check when the index path came up empty.
            await client.query("SET LOCAL enable_indexscan = off");
            await client.query("SET LOCAL enable_bitmapscan = off");
            const seqRows = await client.query(
              `SELECT 1 AS hit FROM memory_embeddings
               WHERE embedding IS NOT NULL
               ORDER BY embedding <=> $1::vector
               LIMIT 1`,
              [probeQuery]
            );
            seqHits = (seqRows.rows ?? []).length;
          }
          reason = decideIvfflatCanary(n, indexHits, seqHits);
        }
      }
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      // pg's release() returns VOID — never chain .catch on it (the
      // undefined.catch TypeError was swallowed by the fail-open catch,
      // silently turning every probe 'healthy' — found by the manual
      // repro: identical SQL detected the degenerate index, the in-code
      // probe did not).
      try {
        client.release();
      } catch {
        /* best-effort release */
      }
    }
  } catch {
    // Fail open: a probe that cannot run never degrades health.
    reason = null;
  }
  ivfflatCanaryCache.set(database, reason);
  return reason;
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

/**
 * How long a per-agent `memory_type_priorities` load stays fresh (#869
 * Area 3, TC-869-014).  WHY a TTL at all: the weights are read on the
 * hybrid ranking path, and a per-SEARCH round trip would add ~1 RTT to
 * every memory_search; one load per agent per minute is ~zero overhead
 * while still picking up live weight edits within the TTL window.
 */
export const TYPE_PRIORITIES_TTL_MS = 60_000;

export class AgentDbRegistry {
  private readonly entries = new Map<string, AgentEntry>();
  /** agentId -> in-flight probe promise; concurrent callers AWAIT it. */
  private readonly inflightOpens = new Map<string, Promise<AgentEntry>>();
  /** identity -> agentId that claimed it first. */
  private readonly identityClaims = new Map<string, string>();
  /**
   * #869 Area 3 (TC-869-014): per-agent `memory_type_priorities` weights
   * + load time for the TTL.  Keyed by agentId — weights are per-AGENT
   * (each <agent>_memory carries its own table), so cross-agent isolation
   * is by construction.  Cleared by closeAll().
   */
  private readonly typePriorities = new Map<
    string,
    { value: Record<string, number>; loadedAt: number }
  >();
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
   * Resolve the DB-OWNING agent id for one session turn (nova-mind#876):
   * the id every registry call (openForAgent/withAgent) must key on.
   *
   * WHY a registry method and not a bare helper call at each surface: the
   * registry already owns the normalized config, so every caller routes
   * through ONE seam — the redirect rules can never drift between tools,
   * intents, flush and the provider runtime (TC-876-007's parity).
   * Semantics are resolveDbAgentId's decision order (explicit mapping
   * wins; subagent/focus turns redirect to the host peer); the "main"
   * fallback preserves each caller's legacy chain for agentless,
   * non-subagent turns.
   *
   * @param params.agentId    raw ctx.agentId (any shape tolerated)
   * @param params.sessionKey raw ctx.sessionKey (any shape tolerated)
   * @param params.hostPeer   optional host-peer override (tests / hook)
   * @returns the DB-owning agent id (never undefined)
   */
  resolveTurnDbAgentId(params: {
    agentId?: unknown;
    sessionKey?: unknown;
    hostPeer?: string;
  }): string {
    return (
      resolveDbAgentId({
        agentId: params.agentId,
        sessionKey: params.sessionKey,
        hostPeer: params.hostPeer,
        config: this.config,
      }) ?? "main"
    );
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

    // TC-430-137: the one-time ivfflat canary at pool-creation time.
    // Cached per process per database — later opens (including new
    // registries for the same database) reuse the probe result.
    try {
      entry.ivfflatDegraded = await probeIvfflatCanary(
        entry.pool as unknown as AgentPoolLike,
        entry.database
      );
    } catch {
      entry.ivfflatDegraded = null;
    }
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
   * G2: record or clear the reflection-stall notice (pass 3 sets it
   * when candidates pend on a missing reviewer; a cycle that leaves no
   * such pendings clears it — recovery is automatic, like the
   * embedding-issue path).
   */
  noteReflectionStall(agentId: string, issue: string | null): void {
    const entry = this.entries.get(agentId);
    if (entry) entry.reflectionStall = issue;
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
    let anyIssueDegraded = false;
    for (const entry of this.entries.values()) {
      anyKnown = true;
      const issue = entry.embeddingIssue ?? entry.ivfflatDegraded ?? null;
      const degradedByIssue = entry.status === "ready" && issue;
      agents[entry.agentId] = {
        status: degradedByIssue ? "degraded" : entry.status,
        ...(degradedByIssue
          ? { reason: issue! }
          : entry.reason
            ? { reason: entry.reason }
            : {}),
        // G2: the stall is a DETAIL field, never a status change.
        ...(entry.reflectionStall ? { reflectionStall: entry.reflectionStall } : {}),
      };
      if (degradedByIssue) anyIssueDegraded = true;
      if (entry.status === "ready" && !degradedByIssue) ready++;
      if (entry.status !== "ready" || degradedByIssue) allGood = false;
    }
    // Aggregate: an issue-DEGRADED agent is operational (search works;
    // quality/latency impaired — TC-430-035's "degraded, not healthy"
    // ruling, extended by the TC-430-137 canary).  'unavailable' must
    // mean NOTHING is usable, so an all-degraded registry reads
    // 'degraded', not 'unavailable' (fixed with the canary: the
    // single-agent registry — the common shape — otherwise reported
    // its own canary finding as 'unavailable', hiding the remediation).
    return {
      status: !anyKnown
        ? "unavailable"
        : allGood
          ? "ready"
          : ready > 0 || anyIssueDegraded
            ? "degraded"
            : "unavailable",
      details: { agents, readyCount: ready },
    };
  }

  /**
   * #869 Area 3 (TC-869-012..015): load the agent's live
   * `memory_type_priorities` weights with a per-agent TTL cache.
   *
   * WHY per-row validation (TC-869-015's c4a trap): hermetic catch-all
   * fake pools answer unrecognized SELECTs with unrelated fixture rows,
   * and node-pg returns `numeric` columns as STRINGS unless cast — the
   * SQL casts `priority::float8`, but the loader still coerces via
   * Number() and rejects non-finite/negative/blank rows instead of
   * poisoning ranking with NaN (NaN comparisons would silently reorder
   * or drop every weighted hit).
   *
   * WHY degrade to {} on ANY failure: a missing table (42P01, pre-schema
   * DB), a permission denial (42501) or an unreachable DB must never
   * break search — omitted types rank at DEFAULT_TYPE_WEIGHT (1.0) and
   * health() stays READY (a priorities-read failure impairs nothing
   * core: TC-869-015 explicitly requires "ready", not degraded).
   *
   * @returns the DB-backed weights ONLY (config overrides merge in the
   *          caller — search.ts — so the cache holds raw DB truth).
   */
  async typePrioritiesFor(agentId: string): Promise<Record<string, number>> {
    const cached = this.typePriorities.get(agentId);
    // Date.now() per read: vi.useFakeTimers() controls it (TC-869-014's
    // TTL-refresh step), and closeAll() drops the cache outright.
    if (cached && Date.now() - cached.loadedAt < TYPE_PRIORITIES_TTL_MS) {
      return cached.value;
    }
    let value: Record<string, number> = {};
    try {
      value = await this.withAgent(agentId, async (pool: AgentPoolLike) => {
        // WHY the catch lives INSIDE the callback (TC-869-015): withAgent's
        // own catch DEGRADES the entry on connection-class failures —
      // and classifyConnectionError buckets ANY err.code (42P01 missing
        // table, 42501 permission) into "unreachable" — which would flip
        // health() to degraded/unavailable for a PRIORITIES-READ failure.
        // A priorities read is pure metadata: its failure must leave the
        // entry's status machine untouched, so the error dies here.
        try {
          const result = await pool.query(
            `SELECT source_type, priority::float8 AS priority FROM memory_type_priorities`
          );
          const weights: Record<string, number> = {};
          for (const row of (result.rows ?? []) as Array<Record<string, unknown>>) {
            if (typeof row.source_type !== "string" || row.source_type.trim().length === 0) {
              continue; // malformed fixture row: ignore, never rank on it
            }
            const priority = Number(row.priority);
            if (
              row.priority === null ||
              row.priority === undefined ||
              !Number.isFinite(priority) ||
              priority < 0
            ) {
              continue;
            }
            weights[row.source_type] = priority;
          }
          return weights;
        } catch {
          // 42P01 / 42501 / anything: degrade to {} INSIDE the callback so
          // withAgent still sees a SUCCESS and the entry stays ready.
          return {};
        }
      });
    } catch {
      // Unreachable DB (withAgent threw): degrade to {} — same rule.
    }
    this.typePriorities.set(agentId, { value, loadedAt: Date.now() });
    return value;
  }

  /**
   * Close every pool (lifecycle tests / plugin close, C12's Area 18).
   *
   * #869 (Leak 2B fix, TC-869-010): drain the IN-FLIGHT opens BEFORE
   * ending pools.  An openForAgent paused inside poolFactory/probe while
   * closeAll runs would otherwise finish AFTER this.entries.clear(),
   * leaving a fully-open pg.Pool referenced only by its orphaned entry
   * — never ended (the 30s idleTimeoutMillis was the only thing that
   * eventually reclaimed it).  Awaiting the in-flight probes first
   * guarantees every pool lands in this.entries in time to be ended here.
   */
  async closeAll(): Promise<void> {
    const inflight = [...this.inflightOpens.values()];
    this.inflightOpens.clear();
    await Promise.allSettled(inflight);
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
    this.typePriorities.clear();
  }
}
