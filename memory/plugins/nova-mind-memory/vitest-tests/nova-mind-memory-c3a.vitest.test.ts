import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * C3a unit tests: the per-agent database registry with a FAKE pool factory.
 *
 * Hermetic by construction — no real pool, no database, no network.  The
 * live staging-DB variants (TC-430-030/031/032/080/081/082/086 against
 * throwaway databases on the staging cluster) are C3b, deliberately split
 * at this seam per the SE #1509 chunk-budget rule.
 *
 * Fixture-value derivations (all literals explained):
 * - system identifier "7601272283467805482" — the real value this host's
 *   staging cluster reports via pg_control_system() (verified read-only,
 *   2026-12-04); reusing the real shape keeps the collision fixtures
 *   representative instead of synthetic-looking.
 * - database oids "16385"/"16390" — plausible fresh-cluster oids for
 *   throwaway databases; distinct values so the control case (two different
 *   DBs) cannot collide.
 * - error codes "3D000" (undefined_database), "ECONNREFUSED",
 *   "57P01" (admin shutdown — a mid-session connection loss) — real
 *   PostgreSQL/driver codes, each exercising a distinct classification
 *   branch.
 * - agent ids nova/newhart/graybeard/victoria — the Final Design rollout
 *   list (AC4/AC5).
 * - session key "agent:coder:subagent:4774c341-..." — a REAL subagent key
 *   shape from this very SE run, proving the parent-extraction rule on the
 *   exact format the host produces.
 */

import {
  AgentDbRegistry,
  AgentDatabaseFailedClosedError,
  AgentDatabaseUnavailableError,
  resolveAgentIdFromSessionKey,
  normalizePluginConfig,
  type PoolFactory,
  type AgentPoolLike,
} from "../src/index.ts";

/** Build a fake pool answering the probe with the given row. */
function fakePool(
  probeRow: Record<string, unknown>,
  failWith?: { code: string }
): { pool: AgentPoolLike; query: ReturnType<typeof vi.fn> } {
  const query = vi.fn(async () => {
    if (failWith) {
      const err = new Error("fake connection failure") as Error & { code: string };
      err.code = failWith.code;
      throw err;
    }
    return { rows: [probeRow] };
  });
  const pool: AgentPoolLike = {
    query,
    end: vi.fn(async () => undefined),
  };
  return { pool, query };
}

/** A working probe row for one physical database. */
function probeRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    database: "nova_memory",
    system_identifier: "7601272283467805482",
    database_oid: "16385",
    vector_ext: 1,
    ...overrides,
  };
}

function makeRegistry(
  config: Record<string, unknown>,
  poolsByDatabase: Record<string, { pool: AgentPoolLike; query: ReturnType<typeof vi.fn> }>,
  openFailures: Record<string, { code: string }> = {}
): { registry: AgentDbRegistry; factoryCalls: string[] } {
  const factoryCalls: string[] = [];
  const factory: PoolFactory = async (overrides) => {
    factoryCalls.push(overrides.database);
    const failure = openFailures[overrides.database];
    if (failure) {
      const err = new Error("fake open failure") as Error & { code: string };
      err.code = failure.code;
      throw err;
    }
    const made = poolsByDatabase[overrides.database];
    if (!made) throw new Error(`unexpected database ${overrides.database}`);
    return made.pool;
  };
  const registry = new AgentDbRegistry({
    config: normalizePluginConfig(config),
    poolFactory: factory,
    logger: { warn: vi.fn(), debug: vi.fn() },
  });
  return { registry, factoryCalls };
}

describe("nova-mind-memory C3a: per-agent DB registry (TC-430-006/029/031/032/080/081/082/086 unit half)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("TC-430-031: each agent resolves to its own database via override map and convention", async () => {
    const { registry } = makeRegistry(
      { agentDatabases: { nova: { database: "nova_memory" } } },
      {
        // newhart/graybeard/victoria resolve by the <agent>_memory
        // convention (no override entries) — the C3b live tests give them
        // throwaway databases via the same mechanism.
        newhart_memory: fakePool(probeRow({ database: "newhart_memory", database_oid: "16390" })),
        graybeard_memory: fakePool(probeRow({ database: "graybeard_memory", database_oid: "16391" })),
        victoria_memory: fakePool(probeRow({ database: "victoria_memory", database_oid: "16392" })),
      }
    );
    expect(registry.databaseNameFor("nova")).toBe("nova_memory");
    expect(registry.databaseNameFor("newhart")).toBe("newhart_memory");
    expect(registry.databaseNameFor("graybeard")).toBe("graybeard_memory");
    expect(registry.databaseNameFor("victoria")).toBe("victoria_memory");

    // Distinct physical identities -> all three open ready, no collisions.
    for (const agent of ["newhart", "graybeard", "victoria"]) {
      const entry = await registry.openForAgent(agent);
      expect(entry.status).toBe("ready");
    }
    const health = registry.health();
    expect(health.status).toBe("ready");
    expect(health.details.readyCount).toBe(3);
  });

  it("subagents resolve to their parent peer's database", () => {
    // Real subagent key shape from this SE run: the FIRST segment is the
    // parent agent, so registry consumers key on the parent's <agent>_memory.
    expect(
      resolveAgentIdFromSessionKey("agent:coder:subagent:4774c341-9f66-44f3-905c-5103426cb4d7")
    ).toBe("coder");
    expect(resolveAgentIdFromSessionKey("agent:nova:discord:channel:123")).toBe("nova");
    expect(resolveAgentIdFromSessionKey(undefined)).toBeUndefined();
  });

  it("TC-430-086: same PHYSICAL database under different config strings fails BOTH agents closed (release gate)", async () => {
    // Two agents, differently-spelled configs, one live identity: the probe
    // result collides even though no config string is equal.
    const shared = probeRow({ database: "shared_db", database_oid: "16385" });
    const { registry } = makeRegistry(
      {
        agentDatabases: {
          // agentA: default port omitted; agentB: port spelled explicitly —
          // different config tuples, same physical target.
          agentA: { database: "shared_db" },
          agentB: { database: "shared_db", port: 5432 },
        },
      },
      { shared_db: fakePool(shared) }
    );

    const a = await registry.openForAgent("agentA");
    expect(a.status).toBe("ready");

    const b = await registry.openForAgent("agentB");
    // Release-gate semantics: BOTH agents fail closed, not just the late
    // discoverer — each pool can see the other's data.
    expect(b.status).toBe("failed-closed");
    expect(b.reason).toBe("same_physical_database");
    expect(a.status).toBe("failed-closed");
    expect(a.reason).toBe("same_physical_database");

    // Consumers get typed denials, never blended data.
    await expect(registry.ensureUsable("agentA")).rejects.toBeInstanceOf(
      AgentDatabaseFailedClosedError
    );
    await expect(registry.ensureUsable("agentB")).rejects.toBeInstanceOf(
      AgentDatabaseFailedClosedError
    );

    // Health reports the affected agents unhealthy (aggregate, per-agent).
    const health = registry.health();
    expect(health.status).toBe("unavailable");
    expect(health.details.readyCount).toBe(0);
  });

  it("TC-430-086 control: two DIFFERENT physical databases do not collide", async () => {
    const { registry } = makeRegistry(
      {
        agentDatabases: {
          agentA: { database: "db_one" },
          agentB: { database: "db_two" },
        },
      },
      {
        db_one: fakePool(probeRow({ database: "db_one", database_oid: "16385" })),
        db_two: fakePool(probeRow({ database: "db_two", database_oid: "16390" })),
      }
    );
    expect((await registry.openForAgent("agentA")).status).toBe("ready");
    expect((await registry.openForAgent("agentB")).status).toBe("ready");
    expect(registry.health().status).toBe("ready");
  });

  it("TC-430-082: a database without the pgvector extension reports a clear, specific error", async () => {
    const { registry } = makeRegistry(
      { agentDatabases: { nova: { database: "no_vector_db" } } },
      { no_vector_db: fakePool(probeRow({ vector_ext: 0 })) }
    );
    const entry = await registry.openForAgent("nova");
    expect(entry.status).toBe("unavailable");
    expect(entry.reason).toBe("pgvector_missing");
    await expect(registry.ensureUsable("nova")).rejects.toThrow(/pgvector/i);
  });

  it("TC-430-032: an unprovisioned agent fails closed with a clear error, never a crash", async () => {
    // 3D000 = undefined_database: the <agent>_memory database was never
    // created.  The registry records it; the caller gets a typed failure.
    const { registry } = makeRegistry(
      { agentDatabases: { ghost: { database: "ghost_memory" } } },
      {},
      { ghost_memory: { code: "3D000" } }
    );
    const entry = await registry.openForAgent("ghost");
    expect(entry.status).toBe("unavailable");
    expect(entry.reason).toBe("unprovisioned");
    await expect(registry.ensureUsable("ghost")).rejects.toBeInstanceOf(
      AgentDatabaseUnavailableError
    );
  });

  it("TC-430-080: an unreachable database at boot degrades to a status, never a throw", async () => {
    const { registry } = makeRegistry(
      { agentDatabases: { nova: { database: "dead_db" } } },
      {},
      { dead_db: { code: "ECONNREFUSED" } }
    );
    // openForAgent RESOLVES (does not reject) — the gateway always
    // finishes booting; the status carries the failure.
    const entry = await registry.openForAgent("nova");
    expect(entry.status).toBe("unavailable");
    expect(entry.reason).toBe("unreachable");
  });

  it("TC-430-081: mid-session loss degrades; the next success restores without restart", async () => {
    // 57P01 = admin_shutdown: the server went away mid-session.
    const { pool, query } = fakePool(probeRow());
    let failNext = false;
    query.mockImplementation(async () => {
      if (failNext) {
        const err = new Error("server closed") as Error & { code: string };
        err.code = "57P01";
        failNext = false;
        throw err;
      }
      return { rows: [probeRow()] };
    });
    const factory: PoolFactory = async () => pool;
    const registry = new AgentDbRegistry({
      config: normalizePluginConfig({ agentDatabases: { nova: { database: "nova_memory" } } }),
      poolFactory: factory,
      logger: { warn: vi.fn(), debug: vi.fn() },
    });

    await registry.openForAgent("nova");
    await registry.withAgent("nova", async (p) => p.query("SELECT 1"));

    failNext = true;
    await expect(registry.withAgent("nova", async (p) => p.query("SELECT 1"))).rejects.toThrow();
    const entry = await registry.openForAgent("nova");
    expect(entry.status).toBe("degraded");
    expect(entry.reason).toBe("connection_lost");

    // Recovery is automatic on the next successful call — pg.Pool already
    // re-established the connection; no gateway restart involved.
    await registry.withAgent("nova", async (p) => p.query("SELECT 1"));
    expect((await registry.openForAgent("nova")).status).toBe("ready");
  });

  it("TC-430-029/116: health is aggregate-only — no database names, hosts, DSNs or secrets", async () => {
    const { registry } = makeRegistry(
      {
        agentDatabases: {
          healthy: { database: "healthy_memory" },
          dead: { database: "dead_memory" },
        },
      },
      { healthy_memory: fakePool(probeRow({ database: "healthy_memory" })) },
      { dead_memory: { code: "ECONNREFUSED" } }
    );
    await registry.openForAgent("healthy");
    await registry.openForAgent("dead");

    const health = registry.health();
    expect(health.status).toBe("degraded"); // one ready, one not
    const serialized = JSON.stringify(health);
    // Operational fields only: the fixture database names must NOT appear.
    expect(serialized).not.toContain("healthy_memory");
    expect(serialized).not.toContain("dead_memory");
    expect(serialized).not.toContain("postgres://");
    expect(serialized).not.toContain("password");
    // Per-agent entries exist with status codes.
    expect(health.details.agents.healthy.status).toBe("ready");
    expect(health.details.agents.dead.status).toBe("unavailable");
    expect(health.details.agents.dead.reason).toBe("unreachable");
  });

  it("health answers when nothing is open yet (fresh boot, no configured agents)", () => {
    const { registry } = makeRegistry({}, {});
    const health = registry.health();
    expect(health.status).toBe("unavailable");
    expect(health.details.readyCount).toBe(0);
    // Health must never throw for any caller — empty registry included.
    expect(() => registry.health()).not.toThrow();
  });
});
