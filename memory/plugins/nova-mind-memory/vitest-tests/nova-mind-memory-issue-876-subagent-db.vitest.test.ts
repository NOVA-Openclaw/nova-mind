import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from "vitest";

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
  resolveReadScope,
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

    // (c) Multi-entry map: the OS user's OWN entry matches, never an
    // arbitrary first key. F-4(b) (Step 6 QA): the map is built
    // DYNAMICALLY around os.userInfo().username so the suite stays
    // correct on every peer host (nova-staging's gateway maps
    // nova-staging, graybeard's maps graybeard) — hardcoding { newhart,
    // nova } assumed the suite runs as nova and failed on staging.
    const osUser = nodeOs.userInfo().username;
    const configC = normalizePluginConfig({
      agentDatabases: {
        newhart: { database: "newhart_memory" },
        [osUser]: { database: `${osUser.replace(/-/g, "_")}_memory` },
      },
    });
    expect(
      resolveDbAgentId({
        agentId: "coder",
        sessionKey: CODER_SUBAGENT_KEY,
        config: configC,
      })
    ).toBe(osUser);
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

// ═══════════════════════════════════════════════════════════════════════════
// C2: caller-surface wiring. The registry method resolveTurnDbAgentId is
// the ONE routing seam; these tests prove all five surfaces route
// through it identically (TC-876-007) and that audience isolation and
// the secret-hygiene contract hold under the split ids.
// ═══════════════════════════════════════════════════════════════════════════

import {
  createMemorySearchTool,
  createMemoryGetTool,
  createIntentTool,
  createMemoryFlushSaveTool,
  fireIntents,
  buildProviderRuntime,
  createPool,
  embedQuery,
  SUPPORTED_EMBEDDING_MODEL,
} from "../src/index.ts";
import { applyRealDdl } from "./helpers/real-ddl.js";
import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";

/**
 * Shape-aware fake pool: answers the registry probe (pg_control_system),
 * INSERT ... RETURNING id, and the intents SELECT; every other query
 * returns empty rows. Records every statement so tests can prove WHICH
 * physical pool executed a surface's SQL.
 */
function sharedPoolFixture(): {
  pool: AgentPoolLike;
  queries: Array<{ sql: string; params: unknown[] }>;
} {
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const pool: AgentPoolLike = {
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params });
      if (/pg_control_system/i.test(sql)) return { rows: [probeRow()] };
      if (/RETURNING id/i.test(sql)) return { rows: [{ id: 1 }] };
      if (/SELECT \* FROM nova_intents/i.test(sql)) return { rows: [] };
      return { rows: [] };
    }) as unknown as AgentPoolLike["query"],
    end: vi.fn(async () => undefined),
  };
  return { pool, queries };
}

/** Registry over the shared-pool fixture with factory-call recording. */
function makeSharedRegistry(): {
  registry: AgentDbRegistry;
  factoryCalls: string[];
  queries: Array<{ sql: string; params: unknown[] }>;
  warns: string[];
} {
  const fixture = sharedPoolFixture();
  const factoryCalls: string[] = [];
  const warns: string[] = [];
  const registry = new AgentDbRegistry({
    config: normalizePluginConfig(HOST_CONFIG),
    poolFactory: async (overrides) => {
      factoryCalls.push(overrides.database);
      if (overrides.database !== "nova_memory") {
        throw new Error(`unexpected database ${overrides.database}`);
      }
      return fixture.pool;
    },
    logger: { warn: (m: string) => warns.push(m), debug: vi.fn() },
  });
  return { registry, factoryCalls, queries: fixture.queries, warns };
}

describe("nova-mind#876 C2: caller-surface parity, isolation & adversarial wiring", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("TC-876-007: all 5 caller surfaces execute SQL against nova_memory for subagent & focus-* turns", async () => {
    // Deterministic hermetic embedder: a nonexistent config path makes
    // loadEmbeddingServiceConfig throw EmbeddingUnavailableError (the
    // c5a pattern), so the search tools degrade to keyword-only without
    // ever reaching the real Ollama service.
    process.env.EMBEDDING_CONFIG_PATH_OVERRIDE = "/nonexistent/embedding-config.json";
    try {
      const { registry, factoryCalls, queries } = makeSharedRegistry();
      const config = normalizePluginConfig({});
      const coderCtx = {
        agentId: "coder",
        sessionKey: CODER_SUBAGENT_KEY,
        memoryAudience: { kind: "owner-private", agentId: "coder" },
      };
      const focusCtx = {
        agentId: "focus-library",
        sessionKey: FOCUS_LIBRARY_CHANNEL_KEY,
        memoryAudience: { kind: "owner-private", agentId: "focus-library" },
      };

      // (1) memory_search from a named subagent turn.
      const search = createMemorySearchTool({ registry, config, ctx: coderCtx });
      const searchResult = (await search.execute("t1", { query: "shared db" })) as {
        details: { results: unknown[]; corpusOutcomes?: Record<string, unknown> };
      };
      expect(Array.isArray(searchResult.details.results)).toBe(true);

      // (2) memory_get from a channel-bound focus-* turn.
      const get = createMemoryGetTool({ registry, ctx: focusCtx });
      await get.execute("t2", { path: "entity_facts:1" });

      // (3) intent create + list from a focus-* turn.
      const intentTool = createIntentTool({ registry, ctx: focusCtx });
      await intentTool.execute("t3", {
        action: "create",
        description: "parity probe intent",
        triggerKeywords: ["parity-probe"],
      });
      await intentTool.execute("t4", { action: "list" });

      // (4) memory_flush_save from a focus-* turn (flush run context).
      const flush = createMemoryFlushSaveTool({
        registry,
        ctx: { ...focusCtx, memoryFlush: { flushId: "se1673-parity-1" } },
      });
      const flushResult = (await flush.execute("t5", { notes: "parity flush note" })) as {
        details: { status?: string };
      };
      expect(flushResult.details.status).toBe("ok");

      // (5) provider runtime open() from a focus-* turn with a matching
      // audience (owner-private focus-library) — agent-wide scope.
      const runtime = buildProviderRuntime({ registry, config });
      const { provider } = await runtime.open({
        agentId: "focus-library",
        context: {
          authority: {
            kind: "session",
            sessionKey: FOCUS_LIBRARY_CHANNEL_KEY,
            sandboxed: false,
            audience: { kind: "owner-private", agentId: "focus-library" },
          },
          assertCurrent: () => undefined,
        },
      });
      await provider.search({ query: "provider parity" });

      // PARITY: every surface routed through the single host pool —
      // factoryCalls contains ONLY ["nova_memory"], never coder_memory
      // or focus_library_memory.
      expect(factoryCalls).toEqual(["nova_memory"]);
      // And each surface really executed SQL (the shared pool saw the
      // search, get, intents and flush statements).
      const sql = queries.map((q) => q.sql).join("\n");
      expect(sql).toMatch(/FROM memory_embeddings/);
      // memory_get addresses the corpus by BOUND source_type (the table
      // name is a SQL constant per get.ts) — prove the get surface ran by
      // its bound parameters, not the SQL text.
      expect(
        queries.some(
          (q) => /FROM memory_embeddings/.test(q.sql) && q.params.includes("entity_facts")
        )
      ).toBe(true);
      expect(sql).toMatch(/INTO nova_intents/);
      expect(sql).toMatch(/INTO nova_flush_notes/);
    } finally {
      delete process.env.EMBEDDING_CONFIG_PATH_OVERRIDE;
    }
  });

  it("TC-876-008: audience isolation holds when dbAgentId !== sessionAgentId (TC-430-025/024 preserved)", async () => {
    // (b) FIRST — the denial rule itself: a focus-library session holding
    // a FOREIGN audience must be denied by resolveReadScope.
    const foreignResolution = resolveReadScope(
      {
        kind: "session",
        sessionKey: FOCUS_LIBRARY_CHANNEL_KEY,
        sandboxed: false,
        audience: { kind: "owner-private", agentId: "newhart" },
      },
      "focus-library"
    );
    expect(foreignResolution.denial).toBe("the memory audience belongs to another agent");

    // Provider-handle enforcement (the C4 surface that denies BEFORE any
    // query, per TC-430-023): shared-pool registry, foreign audience ->
    // denial, zero pool queries, zero rows.
    const { registry, factoryCalls, queries, warns } = makeSharedRegistry();
    const runtime = buildProviderRuntime({ registry, config: normalizePluginConfig({}) });
    const foreign = await runtime.open({
      agentId: "focus-library",
      context: {
        authority: {
          kind: "session",
          sessionKey: FOCUS_LIBRARY_CHANNEL_KEY,
          sandboxed: false,
          audience: { kind: "owner-private", agentId: "newhart" },
        },
        assertCurrent: () => undefined,
      },
    });
    const denied = await foreign.provider.search({ query: "leak probe" });
    expect(denied.warnings?.[0]).toMatch(/belongs to another agent/);
    expect(denied.hits).toEqual([]);
    // Zero rows leaked: the probe opened the host pool (routing) but the
    // denial fired before ANY data query.
    expect(queries.filter((q) => !/pg_control_system/i.test(q.sql))).toEqual([]);
    expect(factoryCalls).toEqual(["nova_memory"]);

    // (a) Matching owner-private audience: allowed agent-wide, queries
    // the host peer's single pool.
    const allowed = await runtime.open({
      agentId: "focus-library",
      context: {
        authority: {
          kind: "session",
          sessionKey: FOCUS_LIBRARY_CHANNEL_KEY,
          sandboxed: false,
          audience: { kind: "owner-private", agentId: "focus-library" },
        },
        assertCurrent: () => undefined,
      },
    });
    const okResult = await allowed.provider.search({ query: "own memory" });
    expect(okResult.warnings ?? []).not.toContain(
      expect.stringMatching(/belongs to another agent/)
    );
    expect(factoryCalls).toEqual(["nova_memory"]);

    // (c) Conversation audience: allowed, scoped to that conversation's
    // session key ONLY (TC-430-024) — the transcript probe binds the
    // session key as $1 on the host pool.
    const conv = await runtime.open({
      agentId: "focus-library",
      context: {
        authority: {
          kind: "session",
          sessionKey: FOCUS_LIBRARY_CHANNEL_KEY,
          sandboxed: false,
          audience: {
            kind: "conversation",
            agentId: "focus-library",
            sessionKey: FOCUS_LIBRARY_CHANNEL_KEY,
          },
        },
        assertCurrent: () => undefined,
      },
    });
    await conv.provider.search({ query: "conversation probe" });
    const transcriptProbe = queries.find((q) => /channel_transcripts/i.test(q.sql));
    expect(transcriptProbe).toBeDefined();
    expect(transcriptProbe!.params[0]).toBe(FOCUS_LIBRARY_CHANNEL_KEY);
    // The denial surfaced exactly once — on the foreign handle's result
    // (already asserted above) — and NEVER on the allowed paths' results,
    // and the registry logger stayed clean (denials are returned to the
    // caller, never logged as pool events).
    expect(
      (okResult.warnings ?? []).some((w: string) => /belongs to another agent/.test(w))
    ).toBe(false);
    expect(warns).toEqual([]);
  });

  it("TC-ADV-005: concurrent cold-boot interleaving coalesces onto ONE poolFactory call with zero collisions", async () => {
    // Async-delayed factory (50ms probe latency) so five cold-boot
    // callers overlap inside openForAgent's probe window.
    const factoryCalls: string[] = [];
    const warns: string[] = [];
    const delayedFactory: PoolFactory = async (overrides) => {
      factoryCalls.push(overrides.database);
      await new Promise((resolve) => setTimeout(resolve, 50));
      if (overrides.database !== "nova_memory") {
        throw new Error(`unexpected database ${overrides.database}`);
      }
      return sharedPoolFixture().pool;
    };
    const registry = new AgentDbRegistry({
      config: normalizePluginConfig(HOST_CONFIG),
      poolFactory: delayedFactory,
      logger: { warn: (m: string) => warns.push(m), debug: vi.fn() },
    });
    const config = normalizePluginConfig({});
    process.env.EMBEDDING_CONFIG_PATH_OVERRIDE = "/nonexistent/embedding-config.json";
    try {
      const coderCtx = { agentId: "coder", sessionKey: CODER_SUBAGENT_KEY };
      const gemCtx = {
        agentId: "gem",
        sessionKey: "agent:gem:subagent:6f2a1111-2222-3333-4444-555555555555",
      };
      const focusResearchCtx = {
        agentId: "focus-research",
        sessionKey: "agent:focus-research:discord:channel:2",
      };
      const focusLibraryCtx = {
        agentId: "focus-library",
        sessionKey: "agent:focus-library:discord:channel:1",
      };

      const search = createMemorySearchTool({ registry, config, ctx: coderCtx });
      const get = createMemoryGetTool({ registry, ctx: focusLibraryCtx });
      const flush = createMemoryFlushSaveTool({
        registry,
        ctx: { ...focusResearchCtx, memoryFlush: { flushId: "se1673-adv5-1" } },
      });

      // Five SIMULTANEOUS cold operations across the resolver's turn
      // shapes: direct host open, search (subagent), get (focus channel),
      // intents (subagent), flush (focus channel).
      await Promise.all([
        registry.openForAgent(
          registry.resolveTurnDbAgentId({ agentId: "nova" })
        ),
        search.execute("c1", { query: "concurrent" }),
        get.execute("c2", { path: "entity_facts:1" }),
        fireIntents({
          registry,
          ctx: {
            trigger: "user",
            agentId: "gem",
            sessionKey: "agent:gem:subagent:6f2a1111-2222-3333-4444-555555555555",
            channelId: "discord",
            conversationId: "adv5",
            senderId: "sender-1",
          },
          promptText: "parity-probe concurrent sweep",
          nowMs: Date.now(),
        }),
        flush.execute("c3", { notes: "concurrent flush note" }),
      ]);

      // All five coalesced onto 1 poolFactory("nova_memory") call.
      expect(factoryCalls).toEqual(["nova_memory"]);
      expect(warns.filter((w) => w.includes("same_physical_database"))).toEqual([]);
      expect(warns.filter((w) => w.includes("no_pool"))).toEqual([]);
      expect(registry.health().status).not.toBe("unavailable");
      await registry.closeAll();
    } finally {
      delete process.env.EMBEDDING_CONFIG_PATH_OVERRIDE;
    }
  });

  it("TC-ADV-008: synthetic canary secret never leaks into logs, health payloads, or error messages", async () => {
    const canary = "CANARY_SECRET_718";
    const logs: string[] = [];
    const factoryCalls: string[] = [];
    const registry = new AgentDbRegistry({
      config: normalizePluginConfig({
        ...HOST_CONFIG,
        databaseDefaults: { password: canary },
      }),
      poolFactory: async (overrides) => {
        factoryCalls.push(overrides.database);
        // Simulate the pre-#876 failure mode on the WRONG target
        // (coder_memory 3D000) to exercise the error/warn path shapes.
        const err = new Error("fake open failure") as Error & { code: string };
        err.code = overrides.database === "nova_memory" ? "X-none" : "3D000";
        if (overrides.database === "nova_memory") return sharedPoolFixture().pool;
        throw err;
      },
      logger: { warn: (m: string) => logs.push(m), debug: vi.fn(), error: (m: string) => logs.push(m) },
    });
    const config = normalizePluginConfig({
      ...HOST_CONFIG,
      databaseDefaults: { password: canary },
    });
    process.env.EMBEDDING_CONFIG_PATH_OVERRIDE = "/nonexistent/embedding-config.json";
    try {
      const coderCtx = { agentId: "coder", sessionKey: CODER_SUBAGENT_KEY };
      const search = createMemorySearchTool({ registry, config, ctx: coderCtx });
      const result = (await search.execute("l1", { query: "canary probe" })) as {
        details: Record<string, unknown>;
      };
      // The envelope may carry a degraded warning — it must never carry
      // the canary or a DSN.
      const serialized = JSON.stringify(result) + logs.join("\n") + JSON.stringify(registry.health());
      expect(serialized).not.toContain(canary);
      expect(serialized).not.toContain("postgres://");
      // Reason codes only (the #408 credential rule), on every warn line.
      for (const line of logs) {
        expect(line).not.toContain(canary);
      }
    } finally {
      delete process.env.EMBEDDING_CONFIG_PATH_OVERRIDE;
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// TC-876-010: LIVE scratch-DB integration (real pg.Pool, real SQL, real
// embedder). Follows the approved c3b-live staging pattern: peer-auth
// socket, throwaway databases prefixed nova_mind_718_nmm_*, created per
// run, swept before and dropped after (WITH FORCE), template1 (which
// carries pgvector) as the default template. NEVER touches production
// databases; skipped entirely when the local cluster socket is absent.
// ═══════════════════════════════════════════════════════════════════════════

const LIVE_SOCKET = "/var/run/postgresql";
const LIVE_AVAILABLE = nodeFs.existsSync(nodePath.join(LIVE_SOCKET, ".s.PGSQL.5432"));
const LIVE_PREFIX = `nova_mind_718_nmm_${process.pid.toString(36)}${Date.now()
  .toString(36)
  .slice(-4)}`;

describe.skipIf(!LIVE_AVAILABLE)("nova-mind#876 live: TC-876-010 real scratch-DB integration", () => {
  let adminPool: AgentPoolLike;
  const createdDatabases: string[] = [];

  /** One admin statement on the peer-auth socket (database postgres). */
  async function adminQuery(sql: string): Promise<Record<string, unknown>[]> {
    const result = await adminPool.query(sql);
    return result.rows ?? [];
  }

  beforeAll(async () => {
    adminPool = (await createPool({
      database: "postgres",
      host: LIVE_SOCKET,
      user: nodeOs.userInfo().username,
    })) as unknown as AgentPoolLike;
    // Pre-run sweep: drop crashed-run leftovers from any previous run.
    const rows = await adminQuery(
      `SELECT datname FROM pg_database WHERE datname LIKE 'nova_mind_718_nmm_%'`
    );
    for (const row of rows) {
      await adminQuery(`DROP DATABASE IF EXISTS "${row.datname}" WITH (FORCE)`);
    }
    // Default template = template1 (carries pgvector — the c3b-live
    // derivation; no CREATE EXTENSION is ever run outside throwaways).
    const name = `${LIVE_PREFIX}_scratch`;
    await adminQuery(`CREATE DATABASE "${name}"`);
    createdDatabases.push(name);
    // Real schema DDL for the surfaces under test, applied the installer
    // way (psql + ON_ERROR_STOP via applyRealDdl).
    await applyRealDdl({
      database: name,
      objects: ["memory_embeddings", "nova_intents", "nova_flush_notes", "memory_type_priorities"],
    });
  }, 120_000);

  afterAll(async () => {
    for (const name of createdDatabases) {
      await adminQuery(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    }
    // In-suite leak proof: zero leftover scratch DBs from this prefix.
    const rows = await adminQuery(
      `SELECT count(*)::int AS n FROM pg_database WHERE datname LIKE 'nova_mind_718_nmm_%'`
    );
    expect(Number((rows[0] as { n?: unknown })?.n ?? 0)).toBe(0);
    await (adminPool as unknown as { end: () => Promise<void> }).end();
  }, 120_000);

  it(
    "TC-876-010: real memory_search / intent / fireIntents / memory_flush_save from nova, coder and focus-library all succeed on the scratch DB",
    async () => {
      const scratchDb = createdDatabases[0];
      const logs: string[] = [];
      const registry = new AgentDbRegistry({
        config: normalizePluginConfig({
          agentDatabases: { nova: { database: scratchDb } },
        }),
        // The plugin's REAL factory (createPool) — no injection.
        poolFactory: async (overrides) =>
          (await createPool(overrides)) as unknown as AgentPoolLike,
        logger: { warn: (m: string) => logs.push(m), debug: vi.fn(), error: (m: string) => logs.push(m) },
      });
      const config = normalizePluginConfig({});
      const factoryDatabases: string[] = [];
      try {
        // Seed ONE real embedding row with the real embedder so the
        // hybrid engine has something to find: vector + keyword halves.
        const vector = await embedQuery("se1673 scratch fixture note about routing parity");
        const seeded = await registry.withAgent("nova", async (pool) => {
          const result = await pool.query(
            `INSERT INTO memory_embeddings (source_type, source_id, content, embedding, embedding_model) ` +
              `VALUES ('lesson', 'SE1673-1', $1, $2::vector, $3) RETURNING id`,
            [
              "se1673 scratch fixture note about routing parity",
              JSON.stringify(vector),
              SUPPORTED_EMBEDDING_MODEL,
            ]
          );
          return (result.rows ?? []).length;
        });
        expect(seeded).toBe(1);

        const contexts = [
          {
            label: "host peer (nova, main)",
            ctx: {
              agentId: "nova",
              sessionKey: "agent:nova:discord:channel:900",
              memoryAudience: { kind: "owner-private", agentId: "nova" },
            },
          },
          {
            label: "named subagent (coder)",
            ctx: {
              agentId: "coder",
              sessionKey: CODER_SUBAGENT_KEY,
              memoryAudience: { kind: "owner-private", agentId: "coder" },
            },
          },
          {
            label: "channel-bound focus-library",
            ctx: {
              agentId: "focus-library",
              sessionKey: FOCUS_LIBRARY_CHANNEL_KEY,
              memoryAudience: { kind: "owner-private", agentId: "focus-library" },
            },
          },
        ];

        for (const { label, ctx } of contexts) {
          // Real memory_search: hybrid engine finds the seeded row.
          const search = createMemorySearchTool({ registry, config, ctx });
          const searchResult = (await search.execute("s1", {
            query: "routing parity",
          })) as { details: { results: Array<{ path?: string; snippet?: string }>; warning?: string } };
          expect(
            searchResult.details.results.length,
            `${label}: hybrid search must find the seeded row`
          ).toBeGreaterThanOrEqual(1);
          expect(searchResult.details.results[0]?.snippet).toMatch(/routing parity/);

          // Real intent create + list.
          const intentTool = createIntentTool({ registry, ctx });
          const created = (await intentTool.execute("s2", {
            action: "create",
            description: `${label} live intent`,
            triggerKeywords: ["live-parity"],
          })) as { details: { id?: string; error?: string } };
          expect(created.details.error).toBeUndefined();
          const listed = (await intentTool.execute("s3", { action: "list" })) as {
            details: { intents: Array<{ description: string }> };
          };
          expect(
            listed.details.intents.some((i) => i.description === `${label} live intent`)
          ).toBe(true);

          // Real fireIntents: the created intent fires on a matching prompt.
          const injected = await fireIntents({
            registry,
            ctx: {
              trigger: "user",
              agentId: String(ctx.agentId),
              sessionKey: String(ctx.sessionKey),
              channelId: "discord",
              conversationId: "tc876-010",
              senderId: "sender-live",
            },
            promptText: "please check live-parity now",
            nowMs: Date.now(),
          });
          // Derivation: the intent's description is `<label> live intent`
          // and the injection line is `Standing intent (created ...): <description>`.
          expect(injected).toMatch(/Standing intent/);
          expect(injected).toMatch(/live intent/);

          // Real memory_flush_save (flush run context).
          const flush = createMemoryFlushSaveTool({
            registry,
            ctx: { ...ctx, memoryFlush: { flushId: `se1673-${label.replace(/\W+/g, "-")}` } },
          });
          const flushResult = (await flush.execute("s4", {
            notes: `${label} live flush note`,
          })) as { details: { status?: string; error?: string } };
          expect(flushResult.details.status).toBe("ok");
        }

        // Registry health: the single scratch pool is ready — zero 3D000,
        // zero unprovisioned warnings across every turn shape.
        const health = registry.health();
        expect(health.status).toBe("ready");
        expect(health.details.readyCount).toBe(1);
        expect(logs.filter((l) => l.includes("unprovisioned"))).toEqual([]);
        expect(logs.filter((l) => l.includes("3D000"))).toEqual([]);
        expect(logs.join("\n")).not.toContain("coder_memory");
        expect(logs.join("\n")).not.toContain("focus_library_memory");
      } finally {
        await registry.closeAll();
      }
    },
    180_000
  );
});


// ═══════════════════════════════════════════════════════════════════════════
// C6 / F-1 (Step 6 QA): the session-key parent must be derived INSIDE
// resolveDbAgentId — the callers' pre-#876
// `ctx.agentId ?? resolveAgentIdFromSessionKey(...)` chains were
// consolidated into the ONE registry seam, so an omitted ctx.agentId
// must recover the agent from the session key instead of collapsing to
// "main" (3D000), and a named-subagent key must still honor its
// explicit agentDatabases override. Plus the /dreaming command's
// sessionKey forwarding (src/index.ts persistence resolution).
// ═══════════════════════════════════════════════════════════════════════════

describe("nova-mind#876 C6/F-1: session-key agent recovery for omitted ctx.agentId", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("F-1(a): { sessionKey: agent:nova:discord:channel:123 } with NO ctx.agentId resolves to nova (never main)", () => {
    const config = normalizePluginConfig(HOST_CONFIG);
    // Derivation: the pre-F-1 resolver returned undefined for an absent
    // agentId (callers fell to "main" -> main_memory 3D000). The
    // session-key parent is "nova", which HOLDS the explicit entry.
    expect(
      resolveDbAgentId({ sessionKey: "agent:nova:discord:channel:123", config })
    ).toBe("nova");
    // And via the registry seam (what every caller uses).
    const { registry } = makeRegistry(HOST_CONFIG, {});
    expect(
      registry.resolveTurnDbAgentId({ sessionKey: "agent:nova:discord:channel:123" })
    ).toBe("nova");
  });

  it("F-1(b): { sessionKey: agent:focus-library:discord:channel:1494 } with NO ctx.agentId redirects to the host peer", () => {
    const config = normalizePluginConfig(HOST_CONFIG);
    // Derivation: the focus-* redirect keys on the DERIVED agent id —
    // pre-F-1 an absent ctx.agentId made the focus detection impossible
    // and the turn collapsed to "main".
    expect(
      resolveDbAgentId({
        sessionKey: "agent:focus-library:discord:channel:1494",
        config,
      })
    ).toBe("nova");
  });

  it("F-1(c): a named-subagent session key with NO ctx.agentId still honors the explicit agentDatabases override", () => {
    // With an explicit coder entry, the DERIVED "coder" wins (override,
    // TC-876-005 semantics) — never redirected to the host peer.
    const configWithOverride = normalizePluginConfig({
      agentDatabases: {
        nova: { database: "nova_memory" },
        coder: { database: "coder_memory" },
      },
    });
    expect(resolveDbAgentId({ sessionKey: CODER_SUBAGENT_KEY, config: configWithOverride })).toBe(
      "coder"
    );
    // Without the override, the same derived id takes the host-peer
    // redirect (the shared-database turn).
    const configWithoutOverride = normalizePluginConfig(HOST_CONFIG);
    expect(
      resolveDbAgentId({ sessionKey: CODER_SUBAGENT_KEY, config: configWithoutOverride })
    ).toBe("nova");
    // Control: no agentId AND no parseable session key stays undefined
    // (the caller's legacy "main" chain owns that turn).
    expect(resolveDbAgentId({ sessionKey: "subagent:uuid-2", config: configWithoutOverride })).toBe(
      "nova"
    );
    expect(resolveDbAgentId({ config: configWithoutOverride })).toBeUndefined();
  });

});
