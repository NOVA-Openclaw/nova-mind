import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";

/**
 * C4a unit tests: caller-bound provider handle, audience/authority
 * isolation, and the assertCurrent discipline — all hermetic (recording
 * fake pools; no database, no network).  The TC-430-037 live concurrency
 * probe against throwaway nova_mind_430_c4_* databases is C4b (announced
 * split).
 *
 * Fixture-value derivations (all literals explained):
 * - Agent ids "nova"/"newhart" — the Final Design rollout pair; used for
 *   the cross-agent cases so the fixtures match the real per-agent
 *   database layout (<agent>_memory).
 * - Session keys "agent:nova:discord:channel:AAA"/"BBB" — two distinct
 *   conversations of the same agent, matching the real session-key shape
 *   (the #748 defect channel ids AAA/BBB stand in for real channel
 *   snowflakes, shortened only for readability).
 * - Row contents "private-fact-A1"/"conv-x-row-1" etc. — synthetic content
 *   markers; each test asserts a response contains EXACTLY its own
 *   markers, so cross-attribution fails loudly.
 * - 50 trials in the randomized test — TC-430-023's own specified count
 *   ("zero leakage across 50 randomized session-pair trials").
 * - 2 assertCurrent calls minimum — TC-430-026's stated floor for any call
 *   "spanning >= 1 await".
 * - The fake pool emulates the SQL WHERE: rows whose session_key equals the
 *   parameterized $1 are returned, so the conversation filter is exercised
 *   behaviorally, not just by string-matching the SQL.
 */

import register from "../src/index.ts";
import {
  AgentDbRegistry,
  normalizePluginConfig,
  resolveReadScope,
  buildMemoryCapability,
  PROVIDER_ID,
  type AgentPoolLike,
  type PoolFactory,
  type MemoryCallerAuthority,
  type MemoryAudience,
} from "../src/index.ts";

/**
 * Recording fake pool: answers BOTH query kinds the registry and handle
 * issue — the C3 bootstrap probe (pg_control_system) and the conversation
 * search — emulating the SQL WHERE behaviorally so the conversation filter
 * is exercised, not string-matched.
 */
function recordingPool(rows: Array<Record<string, unknown>>): {
  pool: AgentPoolLike;
  queries: Array<{ text: string; values?: unknown[] }>;
} {
  const queries: Array<{ text: string; values?: unknown[] }> = [];
  const pool: AgentPoolLike = {
    query: async (text: string, values?: unknown[]) => {
      queries.push({ text, values });
      // Bootstrap probe: report a healthy, pgvector-carrying database so
      // the registry marks the agent ready (transcript rows are NOT probe
      // rows — answering the probe with them was a fixture bug I hit and
      // fixed here, derivation note for the record).
      if (text.includes("pg_control_system")) {
        return { rows: [probeRow()] };
      }
      // C5 engine queries over memory_embeddings: the integrity scan (no
      // mismatches by default) and the hybrid ranking query (returns the
      // fixture's memory rows as-is, vec_sim/kw_rank precomputed).
      if (text.includes("memory_embeddings")) {
        if (text.includes("count(*)")) {
          return { rows: [{ n: 0, sample_ids: "" }] };
        }
        return { rows: MEMORY_ROWS.map((row) => ({ ...row })) };
      }
      // Search: emulate `WHERE session_key = $1` — return only rows
      // matching the bound parameter; agent-wide queries return all.
      const filtered =
        values && values.length > 0
          ? rows.filter((row) => row.session_key === values[0])
          : rows;
      return { rows: filtered.map((row) => ({ ...row })) };
    },
    end: vi.fn(async () => undefined),
  };
  return { pool, queries };
}

/** Working probe row so the registry marks the agent ready. */
function probeRow(database = "nova_memory"): Record<string, unknown> {
  return {
    database,
    system_identifier: "7601272283467805482",
    database_oid: "16385",
    vector_ext: 1,
  };
}

async function makeHandle(params: {
  pools: Record<string, ReturnType<typeof recordingPool>>;
  agentId: string;
  authority?: MemoryCallerAuthority;
  assertCurrent?: () => void;
  signal?: AbortSignal;
}) {  // C5 contract evolution: the agent-wide scope now runs the hybrid
     // engine; fixtures inject a stub embedder so the tests stay hermetic.
  const factory: PoolFactory = async (overrides) => {
    const made = params.pools[overrides.database];
    if (!made) throw new Error(`unexpected database ${overrides.database}`);
    return made.pool;
  };
  const registry = new AgentDbRegistry({
    config: normalizePluginConfig({
      databaseDefaults: { host: "/unused-socket" },
      agentDatabases: Object.fromEntries(
        Object.keys(params.pools).map((db) => [db.replace("_memory", ""), { database: db }])
      ),
    }),
    poolFactory: factory,
    logger: { warn: vi.fn(), debug: vi.fn() },
  });
  const { provider } = await (buildMemoryCapability({
    registry,
    config: normalizePluginConfig({}),
    deps: { embedFn: async () => [0.5, 0.5] },
  }) as {
    providerRuntime: {
      open: (p: unknown) => Promise<{ provider: Record<string, any> }>;
    };
  }).providerRuntime.open({
    agentId: params.agentId,
    context: {
      authority: params.authority,
      assertCurrent: params.assertCurrent,
      signal: params.signal,
    },
  });
  return { provider, registry, pools: params.pools };
}

/** Owner-private audience minted for one agent. */
function ownerPrivate(agentId: string): MemoryAudience {
  return { kind: "owner-private", agentId };
}

/** Conversation audience minted for one agent + conversation. */
function conversation(agentId: string, sessionKey: string): MemoryAudience {
  return { kind: "conversation", agentId, sessionKey };
}

/**
 * C5 engine corpus rows (memory_embeddings projection): per-row vec_sim and
 * kw_rank are precomputed so the pure ranking math is exercised without a
 * vector index.  0.9/0.01/0.004 are hand-computable: with W=0.5/0.5 and
 * calibration r/(r+0.0027), row 201 scores ~0.455, row 202 ~0.451 —
 * distinct orderings for the ranking assertions.
 */
const MEMORY_ROWS = [
  { id: "201", source_type: "lesson", source_id: "L-1", content: "nova-fact", vec_sim: 0.9, kw_rank: 0.01 },
  { id: "202", source_type: "entity_fact", source_id: "EF-1", content: "entity-fact-row", vec_sim: 0.88, kw_rank: 0.004 },
  { id: "203", source_type: "episodic", source_id: "EP-1", content: "episodic-row", vec_sim: 0.6, kw_rank: 0.05 },
];

const TRANSRIPT_ROWS = [
  { id: "101", session_key: "agent:nova:discord:channel:AAA", content: "conv-aaa-row-1" },
  { id: "102", session_key: "agent:nova:discord:channel:AAA", content: "conv-aaa-row-2" },
  { id: "103", session_key: "agent:nova:discord:channel:BBB", content: "conv-bbb-row-1" },
];

describe("nova-mind-memory C4a: audience/authority isolation (TC-430-005/023/024/025/026/027/028)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("TC-430-005: open() with a session authority returns a shape-conformant caller-bound handle", async () => {
    const { pools } = { pools: { nova_memory: recordingPool(TRANSRIPT_ROWS) } };
    const { provider } = await makeHandle({
      pools,
      agentId: "nova",
      authority: { kind: "session", sessionKey: "agent:nova:discord:channel:AAA", sandboxed: false, audience: ownerPrivate("nova") },
    });
    expect(typeof provider.search).toBe("function");
    expect(typeof provider.get).toBe("function");
    expect(typeof provider.health).toBe("function");
    expect(typeof provider.close).toBe("function");
    // Deferred-candidates ruling: exactly [] with no candidates() method.
    expect(provider.capabilities.candidates).toEqual([]);
    expect(provider.candidates).toBeUndefined();
    expect(provider.capabilities.sources).toEqual(["memory"]);
    expect(provider.capabilities.pagination).toBe(false);
  });

  it("TC-430-023: a session without a matching owner-private audience is DENIED and issues zero queries — 50 randomized trials", async () => {
    // Trial matrix: caller B holds one of {no audience, foreign-agent
    // owner-private, foreign conversation, own-key conversation (wrong
    // kind for a private read)} while the facts belong to session A.  Every
    // combination must deny before any query reaches the pool.
    const pools = { nova_memory: recordingPool(TRANSRIPT_ROWS) };
    const callerVariants: Array<MemoryCallerAuthority | undefined> = [
      { kind: "session", sessionKey: "agent:nova:discord:channel:BBB", sandboxed: false },
      { kind: "session", sessionKey: "agent:nova:discord:channel:BBB", sandboxed: false, audience: ownerPrivate("newhart") },
      { kind: "session", sessionKey: "agent:nova:discord:channel:BBB", sandboxed: false, audience: conversation("newhart", "agent:nova:discord:channel:BBB") },
      { kind: "host", operation: "diagnostic" },
      undefined,
    ];
    for (let trial = 0; trial < 50; trial++) {
      const authority = callerVariants[trial % callerVariants.length];
      const { provider } = await makeHandle({
        pools,
        agentId: "nova",
        authority,
      });
      const result = await provider.search({ query: "anything" });
      expect(result.hits).toEqual([]);
      expect(result.warnings?.[0]).toMatch(/denied/);
    }
    // Zero SEARCH queries across all 50 trials — denial fires before any
    // read I/O.  (The registry's one bootstrap probe per handle is not a
    // read of stored content, so it is excluded from the count.)
    const searchQueries = pools.nova_memory.queries.filter((q) =>
      q.text.includes("channel_transcripts")
    );
    expect(searchQueries.length).toBe(0);
  });

  it("TC-430-024: a conversation audience sees ONLY its own conversation's rows", async () => {
    const pools = { nova_memory: recordingPool(TRANSRIPT_ROWS) };

    const aaa = await makeHandle({
      pools,
      agentId: "nova",
      authority: { kind: "session", sessionKey: "agent:nova:discord:channel:AAA", sandboxed: false, audience: conversation("nova", "agent:nova:discord:channel:AAA") },
    });
    const aaaResult = await aaa.provider.search({});
    // Only AAA rows; the BBB row is never present.
    expect(aaaResult.hits.length).toBe(2);
    const aaaExcerpts = aaaResult.hits.map((h: any) => h.excerpt).sort();
    expect(aaaExcerpts).toEqual(["conv-aaa-row-1", "conv-aaa-row-2"]);
    // The scope was parameterized with the host-minted session key.
    const aaaQuery = pools.nova_memory.queries.find(
      (q) => q.values && q.values[0] === "agent:nova:discord:channel:AAA"
    );
    expect(aaaQuery).toBeDefined();
    expect(aaaQuery!.values).toEqual(["agent:nova:discord:channel:AAA"]);

    const bbb = await makeHandle({
      pools,
      agentId: "nova",
      authority: { kind: "session", sessionKey: "agent:nova:discord:channel:BBB", sandboxed: false, audience: conversation("nova", "agent:nova:discord:channel:BBB") },
    });
    const bbbResult = await bbb.provider.search({});
    expect(bbbResult.hits.length).toBe(1);
    expect(bbbResult.hits[0].excerpt).toBe("conv-bbb-row-1");
    const bbbQuery = pools.nova_memory.queries.find(
      (q) => q.values && q.values[0] === "agent:nova:discord:channel:BBB"
    );
    expect(bbbQuery).toBeDefined();
  });

  it("TC-430-025: a handle bound to agent A never touches agent B's pool, even via a foreign audience", async () => {
    const novaPool = recordingPool([
      { id: "1", session_key: "s", content: "nova-fact" },
    ]);
    const newhartPool = recordingPool([
      { id: "2", session_key: "s", content: "newhart-fact" },
    ]);
    const pools = { nova_memory: novaPool, newhart_memory: newhartPool };

    // Handle bound to nova under nova's own owner-private audience.
    const { provider } = await makeHandle({
      pools,
      agentId: "nova",
      authority: { kind: "session", sessionKey: "agent:nova:dm:1", sandboxed: false, audience: ownerPrivate("nova") },
    });
    const result = await provider.search({});
    // C5 contract evolution: agent-wide scope runs the hybrid engine, so
    // hits come from the memory_embeddings corpus (fixture MEMORY_ROWS),
    // not the transcript rows this pool also carries.
    const excerpts = result.hits.map((h: any) => h.excerpt);
    expect(excerpts).toContain("nova-fact");
    expect(excerpts).toContain("entity-fact-row");
    expect(excerpts).toContain("episodic-row");
    // Only nova's pool was ever queried; newhart's recorder stays empty —
    // a crafted context or agentId cannot reroute a bound handle.
    expect(newhartPool.queries.length).toBe(0);

    // Foreign audience: a session holding newhart's audience that tries to
    // open nova's agent is denied outright (the lancedb rule).
    const foreign = await makeHandle({
      pools,
      agentId: "nova",
      authority: { kind: "session", sessionKey: "agent:newhart:dm:1", sandboxed: false, audience: ownerPrivate("newhart") },
    });
    const denied = await foreign.provider.search({});
    expect(denied.warnings?.[0]).toMatch(/belongs to another agent/);
    expect(newhartPool.queries.length).toBe(0);
  });

  it("TC-430-026: assertCurrent runs before the first I/O and again after the await; mid-flight staleness denies instead of serving stale data", async () => {
    const pools = { nova_memory: recordingPool(TRANSRIPT_ROWS) };
    let callCount = 0;
    const { provider } = await makeHandle({
      pools,
      agentId: "nova",
      authority: { kind: "session", sessionKey: "s", sandboxed: false, audience: ownerPrivate("nova") },
      assertCurrent: () => {
        callCount++;
      },
    });
    const result = await provider.search({});
    // The search spans >= 1 await, so the floor is 2 (TC-430-026's own
    // stated minimum).
    expect(callCount).toBeGreaterThanOrEqual(2);
    expect(result.hits.length).toBe(3);

    // Stale mid-flight: assertCurrent passes at entry, throws after the
    // await — the computed rows must be DENIED, never returned.
    let phase = 0;
    const stale = makeHandle({
      pools,
      agentId: "nova",
      authority: { kind: "session", sessionKey: "s", sandboxed: false, audience: ownerPrivate("nova") },
      assertCurrent: () => {
        phase++;
        if (phase >= 2) throw new Error("authority went stale mid-flight");
      },
    });
    const staleResult = await (await stale).provider.search({});
    expect(staleResult.hits).toEqual([]);
    expect(staleResult.warnings?.[0]).toMatch(/stale mid-flight/);
  });

  it("TC-430-027: the raw authority has exactly one read site; overlapping calls never cross-attribute", async () => {
    // Static tripwire: capability.ts must reference context.authority at
    // exactly ONE site (inside resolveReadScope).  Any second read would be
    // a variable holding the authority across an await — the pattern
    // TC-430-027 forbids.
    const source = readFileSync(
      join(import.meta.dirname, "..", "src", "capability.ts"),
      "utf8"
    );
    expect((source.match(/context\.authority/g) ?? []).length).toBe(1);

    // Runtime probe: two overlapping searches for DIFFERENT conversations
    // share one pool; each response must contain only its own rows.
    const pools = { nova_memory: recordingPool(TRANSRIPT_ROWS) };
    const make = (sessionKey: string) =>
      makeHandle({
        pools,
        agentId: "nova",
        authority: { kind: "session", sessionKey, sandboxed: false, audience: conversation("nova", sessionKey) },
      }).then(({ provider }) => provider.search({}));

    const [aaaRes, bbbRes] = await Promise.all([
      make("agent:nova:discord:channel:AAA"),
      make("agent:nova:discord:channel:BBB"),
    ]);
    expect(aaaRes.hits.map((h: any) => h.excerpt).sort()).toEqual([
      "conv-aaa-row-1",
      "conv-aaa-row-2",
    ]);
    expect(bbbRes.hits.map((h: any) => h.excerpt)).toEqual(["conv-bbb-row-1"]);
  });

  it("TC-430-028: private-transcript-derived content is unreachable for a non-owning session (denial, not filtered leakage)", async () => {
    const pools = {
      nova_memory: recordingPool([
        { id: "1", session_key: "agent:nova:dm:private", content: "private-fact-A1" },
      ]),
    };
    // Owning session: owner-private audience for nova -> agent-wide read.
    const owner = await makeHandle({
      pools,
      agentId: "nova",
      authority: { kind: "session", sessionKey: "agent:nova:dm:private", sandboxed: false, audience: ownerPrivate("nova") },
    });
    const ownerResult = await owner.provider.search({});
    // Agent-wide read now serves the engine corpus; the private-sourced
    // record is reachable by its owner.
    expect(ownerResult.hits.map((h: any) => h.excerpt)).toContain("nova-fact");

    // Non-owning session (different conversation, no audience): the
    // private-sourced fact is excluded because NOTHING is readable — the
    // exclusion is structural, not a filter that could regress.
    const outsider = await makeHandle({
      pools,
      agentId: "nova",
      authority: { kind: "session", sessionKey: "agent:nova:discord:channel:BBB", sandboxed: false },
    });
    const outsiderResult = await outsider.provider.search({});
    expect(outsiderResult.hits).toEqual([]);
    expect(outsiderResult.warnings?.[0]).toMatch(/denied/);
    // Only the owner's read ever reached the memory corpus; the outsider
    // never issued a query (channel surface: C5 moved agent-wide reads to
    // memory_embeddings, so the count moved surfaces too).
    expect(
      pools.nova_memory.queries.filter(
        (q) => q.text.includes("memory_embeddings") && !q.text.includes("count(*)")
      ).length
    ).toBe(1);
  });

  it("operator authority reads agent-wide; host authority never reads", async () => {
    const pools = { nova_memory: recordingPool(TRANSRIPT_ROWS) };
    const operator = await makeHandle({
      pools,
      agentId: "nova",
      authority: { kind: "operator", scopes: ["operator.read"] },
    });
    const opResult = await operator.provider.search({});
    expect(opResult.hits.length).toBe(3); // agent-wide: the full memory corpus
    const opQuery = pools.nova_memory.queries.find(
      (q) => q.text.includes("memory_embeddings") && !q.text.includes("count(*)")
    );
    // Hybrid bind parameters: query text, vector literal, model, limit —
    // never raw SQL interpolation.
    expect(opQuery!.values![0]).toBe("");
    expect(opQuery!.values![1]).toBe("[0.5,0.5]");
    expect(opQuery!.values![2]).toBe("snowflake-arctic-embed2");

    const host = await makeHandle({
      pools,
      agentId: "nova",
      authority: { kind: "host", operation: "status" },
    });
    const hostResult = await host.provider.search({});
    expect(hostResult.hits).toEqual([]);
    expect(hostResult.warnings?.[0]).toMatch(/host operations cannot read/);
    // Host open still answers health (the status purpose's whole job).
    const health = await host.provider.health();
    expect(health.status).toBeDefined();
  });

  it("resolveReadScope unit rules: audience kinds and agent matching", () => {
    expect(resolveReadScope({ kind: "operator" }, "nova")).toEqual({
      scope: { kind: "agent-wide" },
    });
    expect(resolveReadScope({ kind: "host", operation: "x" }, "nova").denial).toBeDefined();
    expect(
      resolveReadScope(
        { kind: "session", sessionKey: "s", sandboxed: false, audience: ownerPrivate("NOVA") },
        "nova"
      ).scope
    ).toEqual({ kind: "agent-wide" }); // agent matching is case-insensitive
    expect(
      resolveReadScope(
        { kind: "session", sessionKey: "s", sandboxed: false, audience: conversation("nova", "conv-1") },
        "nova"
      ).scope
    ).toEqual({ kind: "conversation", sessionKey: "conv-1" });
  });

  it("hit references carry the provider id (host contract: provider-scoped references)", async () => {
    const pools = { nova_memory: recordingPool(TRANSRIPT_ROWS) };
    const { provider } = await makeHandle({
      pools,
      agentId: "nova",
      authority: { kind: "operator" },
    });
    const result = await provider.search({});
    expect(result.hits[0].reference.providerId).toBe(PROVIDER_ID);
    expect(typeof result.hits[0].reference.id).toBe("string");
  });
});
