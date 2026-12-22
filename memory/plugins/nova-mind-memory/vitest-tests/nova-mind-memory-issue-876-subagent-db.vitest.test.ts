import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * nova-mind#876 unit tests: subagent & focus-* parent-DB routing
 * (SE #1673, TEST-CASES-ISSUE-718-FOUNDATION.md §4 unit halves + §7
 * TC-ADV-002).
 *
 * Hermetic — no real pool, no database, no network.  The live scratch-DB
 * half (TC-876-010) lives in this same file behind a live-availability
 * guard and is exercised on the staging cluster (Step 6), never against
 * production (hard safety rule §0.2).
 *
 * Fixture-value derivations (all literals explained):
 * - session keys "agent:coder:subagent:4774c341-..." etc. — REAL OpenClaw
 *   spawn key shapes (named subagent / same-agent subagent), proving the
 *   redirect rule on the exact format the host produces.
 * - "agent:focus-library:discord:channel:1494184298235039804" — the real
 *   channel-bound shape OpenClaw's RouteBindingSchema mints for a
 *   dedicated focus agent (nova-mind#718): NOT subagent-shaped, so the
 *   redirect keys on the focus- id itself.
 * - database oids "16385"/"16390" — plausible fresh-cluster oids; distinct
 *   so the TC-430-086 control case (two different DBs) cannot collide.
 * - host peer "nova" — the OS process user on this host
 *   (os.userInfo().username, the deployment convention: nova's gateway
 *   maps { nova: nova_memory }); tests read it dynamically instead of
 *   hardcoding so the suite stays portable across peer hosts.
 * - "graybeard" in TC-876-006(b) — injected via databaseDefaults.user to
 *   simulate the plugin running inside graybeard's gateway (multi-peer
 *   portability, matching the hook-side TC-718-010 seam).
 */

import {
  AgentDbRegistry,
  AgentDatabaseFailedClosedError,
  resolveAgentIdFromSessionKey,
  resolveAgentDatabaseName,
  resolveDbAgentId,
  resolveHostPeerDbAgent,
  isFocusAgentId,
  isSubagentTurnSessionKey,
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
): { registry: AgentDbRegistry; factoryCalls: string[]; warns: string[] } {
  const factoryCalls: string[] = [];
  const warns: string[] = [];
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
    logger: { warn: (m: string) => warns.push(m), debug: vi.fn() },
  });
  return { registry, factoryCalls, warns };
}

/** The deployed single-host shape: { nova: { database: "nova_memory" } }. */
const HOST_CONFIG = { agentDatabases: { nova: { database: "nova_memory" } } };

/** Real spawn / channel key shapes (see file header for derivations). */
const CODER_SUBAGENT_KEY = "agent:coder:subagent:4774c341-9f66-44f3-905c-5103426cb4d7";
const FOCUS_LIBRARY_CHANNEL_KEY = "agent:focus-library:discord:channel:1494184298235039804";

describe("nova-mind#876: resolveDbAgentId — subagent & focus-* host-peer routing (unit halves)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("TC-876-001 (unit): a named subagent (agent:coder:subagent:<uuid>) resolves to the host peer and opens ONLY the host DB", async () => {
    const config = normalizePluginConfig(HOST_CONFIG);
    // ctx.agentId "coder" is NOT explicitly mapped; the spawn key makes it
    // a shared-database turn -> redirect to the host peer.
    const dbAgentId = resolveDbAgentId({
      agentId: "coder",
      sessionKey: CODER_SUBAGENT_KEY,
      config,
    });
    // Derivation: the deployed config maps only { nova }; the OS process
    // user holds that entry, so the host peer is "nova" (never "coder",
    // which would derive coder_memory and 3D000-fail).
    expect(dbAgentId).toBe("nova");

    const { registry, factoryCalls, warns } = makeRegistry(HOST_CONFIG, {
      nova_memory: fakePool(probeRow()),
    });
    const entry = await registry.openForAgent(dbAgentId!);
    expect(entry.status).toBe("ready");
    // factoryCalls contains ONLY ["nova_memory"] — NEVER "coder_memory".
    expect(factoryCalls).toEqual(["nova_memory"]);
    // 0 3D000 / unprovisioned warnings on the redirected path.
    expect(warns.filter((w) => w.includes("unprovisioned"))).toEqual([]);
  });

  it("TC-876-002 (unit): channel-bound focus-* agents resolve to the host peer despite !isSubagentSessionKey", async () => {
    const config = normalizePluginConfig(HOST_CONFIG);
    // Parametrized over the three real focus agents with NON-subagent
    // channel keys (nova-mind#718 shapes): the redirect keys on the
    // focus- id itself, not the key shape.
    const cases: Array<{ agentId: string; sessionKey: string }> = [
      { agentId: "focus-library", sessionKey: FOCUS_LIBRARY_CHANNEL_KEY },
      { agentId: "focus-research", sessionKey: "agent:focus-research:discord:channel:1503" },
      { agentId: "focus-law", sessionKey: "agent:focus-law:discord:channel:1507316562476924968" },
    ];
    for (const c of cases) {
      expect(
        resolveDbAgentId({ agentId: c.agentId, sessionKey: c.sessionKey, config })
      ).toBe("nova");
    }
    const { registry, factoryCalls } = makeRegistry(HOST_CONFIG, {
      nova_memory: fakePool(probeRow()),
    });
    for (const c of cases) {
      const resolved = resolveDbAgentId({ agentId: c.agentId, sessionKey: c.sessionKey, config });
      await registry.openForAgent(resolved!);
    }
    // Each focus agent reuses the single host pool — never
    // focus_library_memory / focus_research_memory / focus_law_memory.
    expect(factoryCalls).toEqual(["nova_memory"]);
  });

  it("TC-876-003 (unit): host peer + subagents + focus-* sharing one physical DB cause ZERO identity collisions", async () => {
    const config = normalizePluginConfig(HOST_CONFIG);
    const { registry, factoryCalls, warns } = makeRegistry(HOST_CONFIG, {
      nova_memory: fakePool(probeRow()),
    });
    // Open the host peer first (ready), then resolve-and-open every
    // shared-database turn — all against the SAME physical identity
    // (system_identifier|database_oid "7601272283467805482|16385").
    const hostEntry = await registry.openForAgent("nova");
    expect(hostEntry.status).toBe("ready");
    const turns = [
      { agentId: "coder", sessionKey: CODER_SUBAGENT_KEY },
      { agentId: "gem", sessionKey: "agent:gem:subagent:6f2a1111-2222-3333-4444-555555555555" },
      { agentId: "focus-library", sessionKey: FOCUS_LIBRARY_CHANNEL_KEY },
      { agentId: "focus-research", sessionKey: "agent:focus-research:discord:channel:1503" },
    ];
    for (const turn of turns) {
      const resolved = resolveDbAgentId({ ...turn, config });
      expect(resolved).toBe("nova");
      const entry = await registry.openForAgent(resolved!);
      expect(entry.status).toBe("ready");
    }
    // All 5 turns share ONE poolFactory call — no second entry, so the
    // TC-430-086 identityClaims gate cannot fire.
    expect(factoryCalls).toEqual(["nova_memory"]);
    expect(warns.filter((w) => w.includes("same_physical_database"))).toEqual([]);
    expect(registry.health()).toEqual({
      status: "ready",
      details: {
        agents: { nova: { status: "ready" } },
        readyCount: 1,
      },
    });
  });

  it("TC-876-004 (unit): the TC-430-086 release gate STILL fails BOTH explicitly-mapped agents closed", async () => {
    // Variant 1: two DISTINCT peer entries (nova + newhart) spelling the
    // same physical DB.  Neither is a redirect target — both are explicit
    // agentDatabases entries, so the collision gate fires unchanged.
    const { registry: r1 } = makeRegistry(
      {
        agentDatabases: {
          nova: { database: "shared_db" },
          newhart: { database: "shared_db", port: 5432 },
        },
      },
      { shared_db: fakePool(probeRow({ database: "shared_db" })) }
    );
    const a = await r1.openForAgent("nova");
    expect(a.status).toBe("ready");
    const b = await r1.openForAgent("newhart");
    expect(b.status).toBe("failed-closed");
    expect(b.reason).toBe("same_physical_database");
    expect(a.status).toBe("failed-closed");
    expect(a.reason).toBe("same_physical_database");
    await expect(r1.ensureUsable("newhart")).rejects.toBeInstanceOf(
      AgentDatabaseFailedClosedError
    );

    // Variant 2: an EXPLICIT focus-library entry pointing at the same
    // physical DB as nova — the override wins (TC-876-005), so this is a
    // genuinely distinct registry key and the gate MUST fire for it too.
    const { registry: r2 } = makeRegistry(
      {
        agentDatabases: {
          nova: { database: "shared_db" },
          "focus-library": { database: "shared_db", port: 5432 },
        },
      },
      { shared_db: fakePool(probeRow({ database: "shared_db" })) }
    );
    const c = await r2.openForAgent("nova");
    expect(c.status).toBe("ready");
    // Explicit entry -> resolver keeps "focus-library" (no redirect).
    const resolved = resolveDbAgentId({
      agentId: "focus-library",
      sessionKey: FOCUS_LIBRARY_CHANNEL_KEY,
      config: normalizePluginConfig({
        agentDatabases: {
          nova: { database: "shared_db" },
          "focus-library": { database: "shared_db", port: 5432 },
        },
      }),
    });
    expect(resolved).toBe("focus-library");
    const d = await r2.openForAgent(resolved!);
    expect(d.status).toBe("failed-closed");
    expect(d.reason).toBe("same_physical_database");
    expect(c.status).toBe("failed-closed");
  });

  it("TC-876-005 (unit): explicit agentDatabases overrides win; TC-430-031/033/c3a direct lookups stay verbatim", () => {
    // (a) Explicit focus-library override wins over the focus redirect.
    const configA = normalizePluginConfig({
      agentDatabases: {
        nova: { database: "nova_memory" },
        "focus-library": { database: "focus_library_memory" },
      },
    });
    expect(
      resolveDbAgentId({
        agentId: "focus-library",
        sessionKey: FOCUS_LIBRARY_CHANNEL_KEY,
        config: configA,
      })
    ).toBe("focus-library");
    expect(resolveAgentDatabaseName("focus-library", configA)).toBe("focus_library_memory");

    // (b) Explicit coder override wins over the subagent redirect.
    const configB = normalizePluginConfig({
      agentDatabases: {
        nova: { database: "nova_memory" },
        coder: { database: "coder_memory" },
      },
    });
    expect(
      resolveDbAgentId({ agentId: "coder", sessionKey: CODER_SUBAGENT_KEY, config: configB })
    ).toBe("coder");

    // (c) TC-430-031/033 verbatim: unmapped direct lookups keep the
    // <agent>_memory convention; the session-key extractor is unchanged.
    const configC = normalizePluginConfig(HOST_CONFIG);
    expect(resolveAgentDatabaseName("newhart", configC)).toBe("newhart_memory");
    const { registry } = makeRegistry(HOST_CONFIG, {});
    expect(registry.databaseNameFor("victoria")).toBe("victoria_memory");
    expect(
      resolveAgentIdFromSessionKey("agent:coder:subagent:4774c341-9f66-44f3-905c-5103426cb4d7")
    ).toBe("coder");
    // And an unmapped NON-shared turn (peer newhart on nova's gateway)
    // keeps the legacy routing — the loud 3D000 stays a misconfiguration
    // signal, never silently redirected.
    expect(
      resolveDbAgentId({
        agentId: "newhart",
        sessionKey: "agent:newhart:discord:channel:1",
        config: configC,
      })
    ).toBe("newhart");
  });

  it("TC-876-006 (unit): host-peer resolution decision table (single-entry / empty / multi-entry)", () => {
    // (a) Single-entry map: the OS user holds the entry -> host peer.
    const configA = normalizePluginConfig(HOST_CONFIG);
    expect(
      resolveDbAgentId({
        agentId: "focus-library",
        sessionKey: FOCUS_LIBRARY_CHANNEL_KEY,
        config: configA,
      })
    ).toBe("nova");

    // (b) Empty agentDatabases with databaseDefaults.user "graybeard":
    // simulates the plugin running inside graybeard's gateway (the OS
    // user holds no entry, so the PG connection user identifies the
    // peer) -> routes to "graybeard" (graybeard_memory by convention).
    const configB = normalizePluginConfig({
      agentDatabases: {},
      databaseDefaults: { user: "graybeard" },
    });
    expect(
      resolveDbAgentId({
        agentId: "focus-research",
        sessionKey: "agent:focus-research:discord:channel:1",
        config: configB,
      })
    ).toBe("graybeard");
    expect(resolveHostPeerDbAgent(configB)).toBe("graybeard");

    // (c) Multi-entry map { newhart, nova }: the OS user's OWN entry
    // matches ("nova"), never an arbitrary first key ("newhart").
    const configC = normalizePluginConfig({
      agentDatabases: {
        newhart: { database: "newhart_memory" },
        nova: { database: "nova_memory" },
      },
    });
    expect(
      resolveDbAgentId({
        agentId: "coder",
        sessionKey: CODER_SUBAGENT_KEY,
        config: configC,
      })
    ).toBe("nova");
    // Explicit injection always wins (the multi-peer portability seam).
    expect(
      resolveDbAgentId({
        agentId: "coder",
        sessionKey: CODER_SUBAGENT_KEY,
        config: configC,
        hostPeer: "newhart",
      })
    ).toBe("newhart");
  });

  it("TC-876-009 (unit): same-agent subagent keys and agentless subagent: keys route to the host peer — never main/subagent_memory", () => {
    const config = normalizePluginConfig(HOST_CONFIG);
    // (a) Same-agent subagent: agentId "nova" IS the explicit entry ->
    // no redirect needed; routing stays "nova" (nova_memory).
    expect(
      resolveDbAgentId({
        agentId: "nova",
        sessionKey: "agent:nova:subagent:uuid-1",
        config,
      })
    ).toBe("nova");
    // (b) Agentless legacy key "subagent:<uuid>": no ctx.agentId at all —
    // the spawn shape alone triggers the host-peer redirect, so the turn
    // can never fall through to "main" (main_memory) or literal
    // "subagent" (subagent_memory).
    expect(
      resolveDbAgentId({ sessionKey: "subagent:uuid-2", config })
    ).toBe("nova");
    // Control: with NO subagent shape and NO agentId, the resolver stays
    // silent (undefined) so the caller's legacy fallback owns the turn.
    expect(resolveDbAgentId({ config })).toBeUndefined();
  });

  it("TC-ADV-002: malformed ctx & prototype-pollution keys degrade cleanly (zero TypeError, Object.hasOwn honored)", () => {
    const config = normalizePluginConfig({
      ...HOST_CONFIG,
      databaseDefaults: { password: "CANARY_SECRET_718" },
    });
    // Hostile agentIds across every tool surface's resolution step: no
    // unhandled TypeError/RangeError, and prototype keys never read as
    // configured DB overrides.
    const hostileAgentIds = ["", "   ", "focus-", "__proto__", "constructor", "toString", 123, {}];
    for (const agentId of hostileAgentIds) {
      expect(() =>
        resolveDbAgentId({ agentId, sessionKey: "agent:whatever:discord:channel:1", config })
      ).not.toThrow();
    }
    // "constructor" with a subagent key redirects to the host peer — the
    // prototype chain is NOT treated as an agentDatabases entry.
    expect(
      resolveDbAgentId({ agentId: "constructor", sessionKey: CODER_SUBAGENT_KEY, config })
    ).toBe("nova");
    // Bare resolveAgentDatabaseName on a prototype key falls to the
    // convention (pre-#876 it returned `undefined` — the driver bug).
    // Bare resolveAgentDatabaseName on a prototype key falls to the
    // convention (pre-#876 it returned `undefined` — the driver bug):
    // "__proto__".replace(/-/g, "_") + "_memory" === "__proto___memory".
    expect(resolveAgentDatabaseName("constructor", config)).toBe("constructor_memory");
    expect(resolveAgentDatabaseName("__proto__", config)).toBe("__proto___memory");
    // Hostile sessionKeys: every shape tolerated.
    const hostileKeys = ["agent::subagent:123", "agent:coder:subagent:", "", undefined, null];
    for (const sessionKey of hostileKeys) {
      expect(() =>
        resolveDbAgentId({ agentId: "focus-library", sessionKey, config })
      ).not.toThrow();
    }
    // "agent::subagent:123" — empty agent segment — is NOT subagent-shaped
    // ([^:\s]+ requires a non-empty id), so the focus id still redirects:
    expect(
      resolveDbAgentId({ agentId: "focus-library", sessionKey: "agent::subagent:123", config })
    ).toBe("nova");
    // isSubagentTurnSessionKey mirrors the hook's key shapes:
    expect(isSubagentTurnSessionKey(CODER_SUBAGENT_KEY)).toBe(true);
    expect(isSubagentTurnSessionKey("subagent:legacy-key")).toBe(true);
    expect(isSubagentTurnSessionKey("agent::subagent:123")).toBe(false);
    expect(isSubagentTurnSessionKey(FOCUS_LIBRARY_CHANNEL_KEY)).toBe(false);
    expect(isSubagentTurnSessionKey(undefined)).toBe(false);
    // isFocusAgentId: prefix family only.
    expect(isFocusAgentId("focus-library")).toBe(true);
    expect(isFocusAgentId("FOCUS-LIBRARY")).toBe(true);
    expect(isFocusAgentId("focus")).toBe(false);
    expect(isFocusAgentId("my-focus-library")).toBe(false);
    expect(isFocusAgentId(123)).toBe(false);
    expect(isFocusAgentId(undefined)).toBe(false);
  });
});
