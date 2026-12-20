import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * nova-mind-memory issue #869 unit suite — CLI pool hygiene + DB-backed
 * memory_type_priorities (hermetic halves of TC-869-008..015).
 *
 * Covered here:
 * - TC-869-008: cli.ts `finally { await registry.closeAll(); }` on every
 *   status/search/index sub-case (12 paths), including every thrown path.
 * - TC-869-009: register(api) CLI-load hygiene — ZERO eager pools from bare
 *   registration across the 3 simulated OpenClaw CLI loads, api.lifecycle
 *   .onDispose teardown, and service.start()/stop() gateway lifecycle
 *   (with the CP-2 async drain so an un-fixed eager open cannot hide).
 * - TC-869-010: AgentDbRegistry.closeAll() drains IN-FLIGHT opens (the
 *   gated poolFactory race) — no orphaned pools.
 * - TC-869-012/013/015 (hermetic halves): multiplicative DB-weight
 *   ranking at equal relevance, the config-override decision table, and
 *   graceful degradation on 42P01/42501/malformed rows.
 * - TC-869-014: per-agent priority cache — 1 load per TTL window,
 *   cross-agent isolation, TTL refresh, sessions-only skip.
 *
 * The LIVE halves (real-DDL numeric(3,2) ranking, subprocess natural-exit
 * latency, :18820) are in nova-mind-memory-issue-869-live.vitest.test.ts —
 * staging-only per the SE #1668 safety gates.
 *
 * Fixture-value derivations (all literals explained, never baked):
 * - PROBE_ROW values are synthetic; the identity gate only compares
 *   equality within one registry.
 * - Priority weights 7.00 / 1.50 / 1.30 / 0.90 / 4.50 / 2.00 / 2.50 are the
 *   TEST-CASES-ISSUE-869.md fixtures (mirroring the live production
 *   table's journal_entry=7.00, daily_log=0.90 conventions).
 * - Priority rows are returned as STRINGS ("7.00") to reproduce node-pg's
 *   numeric-column behavior without the ::float8 cast; the loader must
 *   coerce (TC-869-012's driver trap).
 * - Hybrid rows carry IDENTICAL vec_sim (0.8) + kw_rank (0.1) across types
 *   so baseRelevance is equal and score order == weight order (the
 *   multiplicative-rank derivation: score = relevance * weight).
 * - The 0-vs-30s exit assertion lives in the live subprocess suite; here
 *   the pool counts ARE the hygiene proof (CP-2's drain prevents a
 *   vacuous synchronous pass).
 */

// Hermeticity: pg's Pool is an instance-tracking fake — createdPools /
// endedPools prove the #869 lifecycle claims (no socket ever opens).
const poolHarness = vi.hoisted(() => ({
  created: [] as unknown[],
  ended: [] as unknown[],
}));
vi.mock("pg", () => ({
  Pool: class FakePool {
    options: Record<string, unknown> = {};
    constructor(options?: Record<string, unknown>) {
      this.options = options ?? {};
      poolHarness.created.push(this);
    }
    async query() {
      throw new Error("hermetic-fake-pool: no real connections");
    }
    async end() {
      poolHarness.ended.push(this);
    }
    async connect() {
      throw new Error("hermetic-fake-pool: no real connections");
    }
    // WHY on(): createPool (shared/pg-pool.ts) registers a pool error
    // listener right after construction — without this member the factory
    // throws and the registry marks the agent unavailable with NO pool
    // set, which would silently void the pool-count assertions.
    on(_event: string, _listener?: unknown) {
      return this;
    }
  },
}));

// Hermeticity: deterministic embedder (1024-d unit vector), outage-
// controllable; the mock class identity matches search.ts's instanceof.
const embedHarness = vi.hoisted(() => ({ mode: "ok" as "ok" | "down" }));
vi.mock("../src/embedding.ts", () => {
  class EmbeddingUnavailableError extends Error {
    constructor(detail: string) {
      super(`[nova-mind-memory] embedding service unavailable: ${detail}`);
      this.name = "EmbeddingUnavailableError";
    }
  }
  class EmbeddingModelMismatchError extends Error {
    constructor(found: string) {
      super(`[nova-mind-memory] embedding model must be "snowflake-arctic-embed2", config says "${found}" — there is no fallback model (AC1)`);
      this.name = "EmbeddingModelMismatchError";
    }
  }
  return {
    EmbeddingUnavailableError,
    EmbeddingModelMismatchError,
    loadEmbeddingServiceConfig: (): never => {
      throw new EmbeddingUnavailableError("hermetic suite: no embedding service");
    },
    embedQuery: async (_text: string): Promise<number[]> => {
      if (embedHarness.mode === "down") {
        throw new EmbeddingUnavailableError("hermetic suite: simulated outage");
      }
      const v = new Array<number>(1024).fill(0);
      v[0] = 1;
      return v;
    },
  };
});

import {
  AgentDbRegistry,
  normalizePluginConfig,
  searchMemory,
  type AgentPoolLike,
  type PoolFactory,
} from "../src/index.ts";
import { registerMemoryCli, type CliCommandNode } from "../src/cli.js";
import register, { type PluginApi } from "../src/index.ts";
import { TYPE_PRIORITIES_TTL_MS } from "../src/agent-db.js";

beforeEach(() => {
  embedHarness.mode = "ok";
  poolHarness.created.length = 0;
  poolHarness.ended.length = 0;
  vi.clearAllMocks();
});

// ── Minimal Commander-shaped capture (the cli.ts coding surface) ──

interface FakeCommand {
  name: string;
  subcommands: Map<string, FakeCommand>;
  action?: (...args: unknown[]) => unknown;
}

/** Self-parenting fake node: command() nests under THIS node. */
function makeCommand(name: string): FakeCommand & CliCommandNode {
  const self: FakeCommand & Record<string, unknown> = {
    name,
    subcommands: new Map(),
    command(n: string) {
      let child = self.subcommands.get(n) as FakeCommand & CliCommandNode | undefined;
      if (!child) {
        child = makeCommand(n);
        self.subcommands.set(n, child);
      }
      return child;
    },
    description() {
      return self as never;
    },
    option() {
      return self as never;
    },
    argument() {
      return self as never;
    },
    action(fn: (...args: unknown[]) => unknown) {
      self.action = fn;
      return self as never;
    },
  };
  return self as FakeCommand & CliCommandNode;
}

/** A Commander-like fake program root (registerMemoryCli nests under it). */
function fakeProgram(): CliCommandNode {
  return makeCommand("root");
}

/**
 * CP-2 (mandatory): drain pending async work before counting pools —
 * the un-fixed register(api) fires `void openForAgent(...)`, whose
 * createPool dynamically awaits `import("pg")`; a synchronous count
 * would pass vacuously against the broken code.  Two setImmediate
 * rounds + a timer tick outrun every promise chain the registration
 * path can build without real I/O.
 */
async function drainAsyncWork(): Promise<void> {
  for (let i = 0; i < 2; i++) {
    await new Promise<void>((r) => setImmediate(r));
  }
  await new Promise<void>((r) => setTimeout(r, 1));
}

/** Working probe row so a fixture pool marks its agent ready. */
const PROBE_ROW = {
  database: "x",
  system_identifier: "869-sysid",
  database_oid: "16385",
  vector_ext: 1,
};

/** A talking fixture pool with per-query handler hooks. */
function fixturePool(handlers: {
  onPriorities?: (text: string) => { rows?: unknown[] } | never;
  onHybrid?: (text: string) => { rows?: unknown[] };
  flushNotesPresent?: boolean;
}): { pool: AgentPoolLike; prioritiesQueries: { count: number } } {
  const prioritiesQueries = { count: 0 };
  const pool: AgentPoolLike = {
    query: async (text: string, values?: unknown[]) => {
      if (text.includes("pg_control_system")) return { rows: [PROBE_ROW] };
      if (text.includes("memory_type_priorities")) {
        prioritiesQueries.count++;
        return handlers.onPriorities?.(text) ?? { rows: [] };
      }
      if (text.includes("to_regclass")) {
        // flushNotesPresent drives buildHybridSql's flush-note limbs.
        return { rows: handlers.flushNotesPresent ? [{ t: "nova_flush_notes" }] : [{ t: null }] };
      }
      if (text.includes("information_schema.columns")) return { rows: [] };
      if (text.includes("memory_embeddings") && text.includes("count(*)")) {
        return { rows: [{ n: 0, sample_ids: "" }] };
      }
      if (text.includes("FROM memory_embeddings") || text.includes("nova_flush_notes")) {
        return handlers.onHybrid?.(text) ?? { rows: [] };
      }
      void values;
      return { rows: [] };
    },
    end: async () => undefined,
  };
  return { pool, prioritiesQueries };
}

/** Searchable pool bound through a registry (fixturePool via poolFactory). */
function searchRegistry(
  pool: AgentPoolLike,
  agents: Record<string, string> = { nova: "nova_mind_869_fixture" }
): AgentDbRegistry {
  const factory: PoolFactory = async () => pool;
  return new AgentDbRegistry({
    config: normalizePluginConfig({
      agentDatabases: Object.fromEntries(
        Object.entries(agents).map(([id, database]) => [id, { database }])
      ),
    }),
    poolFactory: factory,
    logger: { warn: vi.fn(), debug: vi.fn() },
  });
}

/** One equal-relevance hybrid row per source type (equal vec_sim/kw_rank). */
function hybridRow(sourceType: string, sourceId: string): Record<string, unknown> {
  return {
    id: `me-${sourceType}`,
    source_type: sourceType,
    source_id: sourceId,
    content: `quantum gyroscope alignment ${sourceType}`,
    vec_sim: 0.8,
    kw_rank: 0.1,
  };
}

// ── TC-869-008 ──

describe("TC-869-008: cli.ts finally pool teardown across status/search/index (12 sub-cases)", () => {
  it("closeAll is awaited exactly once per CLI action invocation on every path", async () => {
    const talkingPool: AgentPoolLike = {
      query: async (text: string) => {
        if (text.includes("pg_control_system")) return { rows: [PROBE_ROW] };
        if (text.includes("to_regclass")) return { rows: [{ t: null }] };
        if (text.includes("information_schema.columns")) return { rows: [] };
        if (text.includes("memory_type_priorities")) return { rows: [] };
        if (text.includes("count(*)")) return { rows: [{ n: 0, sample_ids: "" }] };
        if (text.includes("FROM memory_embeddings")) {
          return { rows: [hybridRow("lesson", "L-1")] };
        }
        if (text.includes("channel_transcripts")) {
          return {
            rows: [
              {
                id: "901",
                content: "staging session note about calibration",
                vec_sim: null,
                kw_rank: 0.1,
              },
            ],
          };
        }
        // index's pending-rows SELECT + UPDATE.
        if (text.includes("nova_flush_notes") && text.includes("SELECT")) {
          return { rows: [{ id: 1, content: "pending flush note" }] };
        }
        return { rows: [] };
      },
      end: async () => undefined,
    };
    const unreachablePool: AgentPoolLike = {
      query: async () => {
        const err = new Error("connect ECONNREFUSED 127.0.0.1:5432") as Error & { code?: string };
        err.code = "ECONNREFUSED";
        throw err;
      },
      end: async () => undefined,
    };

    const withCli = async (
      pool: AgentPoolLike | "unreachable",
      agentDatabases: Record<string, string>,
      drive: (
        cli: import("../src/cli.js").CliCommandNode
      ) => Promise<void>
    ) => {
      const registry =
        pool === "unreachable"
          ? new AgentDbRegistry({
              config: normalizePluginConfig({
                agentDatabases: Object.fromEntries(
                  Object.entries(agentDatabases).map(([id, database]) => [id, { database }])
                ),
              }),
              poolFactory: async () => {
                throw Object.assign(new Error("fixture pool unavailable"), { code: "ECONNREFUSED" });
              },
              logger: { warn: vi.fn(), debug: vi.fn() },
            })
          : searchRegistry(pool, agentDatabases);
      const spy = vi.spyOn(registry, "closeAll");
      const lines: string[] = [];
      const program = fakeProgram();
      registerMemoryCli({
        program,
        config: normalizePluginConfig({
          agentDatabases: Object.fromEntries(
            Object.entries(agentDatabases).map(([id, database]) => [id, { database }])
          ),
        }),
        registry,
        stdout: (line) => lines.push(line),
      });
      await drive(program);
      return { spy, lines };
    };

    // status: 4 paths.
    const status = (cli: import("../src/cli.js").CliCommandNode) => {
      const memory = (cli as unknown as FakeCommand).subcommands.get("memory")!;
      return memory.subcommands.get("status")!;
    };
    await withCli(talkingPool, { nova: "nova_mind_869_fixture" }, async (cli) => {
      await status(cli).action!({}); // (a) default text
    }).then(({ spy }) => expect(spy).toHaveBeenCalledTimes(1));
    await withCli(talkingPool, { nova: "nova_mind_869_fixture" }, async (cli) => {
      await status(cli).action!({ json: true }); // (b) --json
    }).then(({ spy }) => expect(spy).toHaveBeenCalledTimes(1));
    await withCli(talkingPool, { nova: "n", newhart: "nh" }, async (cli) => {
      await status(cli).action!({ agent: "nova" }); // (c) --agent nova
    }).then(({ spy }) => expect(spy).toHaveBeenCalledTimes(1));
    await withCli("unreachable", { nova: "nova_mind_869_fixture" }, async (cli) => {
      const { lines } = { lines: [] as string[] };
      void lines;
      await status(cli).action!({}); // (d) unreachable DB (degrades, no throw)
    }).then(({ spy }) => expect(spy).toHaveBeenCalledTimes(1));

    // search: 5 paths.
    const search = (cli: import("../src/cli.js").CliCommandNode) => {
      const memory = (cli as unknown as FakeCommand).subcommands.get("memory")!;
      return memory.subcommands.get("search")!;
    };
    await withCli(talkingPool, { nova: "nova_mind_869_fixture" }, async (cli) => {
      await search(cli).action!("staging", {}); // (a) valid positional query
    }).then(({ spy }) => expect(spy).toHaveBeenCalledTimes(1));
    await withCli(talkingPool, { nova: "nova_mind_869_fixture" }, async (cli) => {
      await search(cli).action!("staging", { json: true }); // (b) --json
    }).then(({ spy }) => expect(spy).toHaveBeenCalledTimes(1));
    await withCli(talkingPool, { nova: "nova_mind_869_fixture" }, async (cli) => {
      // (c) missing query throws AFTER entering the try — closeAll still runs.
      await expect(search(cli).action!(undefined, {})).rejects.toThrow(/Missing search query/);
    }).then(({ spy }) => expect(spy).toHaveBeenCalledTimes(1));
    await withCli(talkingPool, {}, async (cli) => {
      // (d) 0 configured agents throws "No agent configured" — still once.
      await expect(search(cli).action!("q", {})).rejects.toThrow(/No agent configured/);
    }).then(({ spy }) => expect(spy).toHaveBeenCalledTimes(1));
    const boomPool: AgentPoolLike = {
      query: async (text: string) => {
        if (text.includes("pg_control_system")) return { rows: [PROBE_ROW] };
        throw new Error("boom: unexpected engine failure");
      },
      end: async () => undefined,
    };
    await withCli(boomPool, { nova: "nova_mind_869_fixture" }, async (cli) => {
      // (e) searchMemory unexpected error propagates — closeAll still once.
      await expect(search(cli).action!("staging", {})).rejects.toThrow(/boom/);
    }).then(({ spy }) => expect(spy).toHaveBeenCalledTimes(1));

    // index: 3 paths.
    const index = (cli: import("../src/cli.js").CliCommandNode) => {
      const memory = (cli as unknown as FakeCommand).subcommands.get("memory")!;
      return memory.subcommands.get("index")!;
    };
    await withCli(talkingPool, { nova: "nova_mind_869_fixture" }, async (cli) => {
      // (a) valid re-embed batch: pending row claimed, re-embedded, UPDATEd.
      await index(cli).action!({});
    }).then(({ spy }) => expect(spy).toHaveBeenCalledTimes(1));
    await withCli(unreachablePool, { nova: "nova_mind_869_fixture" }, async (cli) => {
      // (b) ECONNREFUSED -> classified db_unreachable, output not a throw.
      await index(cli).action!({});
    }).then(({ spy, lines }) => {
      expect(spy).toHaveBeenCalledTimes(1);
      expect(lines.join(" ")).toMatch(/reason=db_unreachable/);
    });
    await withCli(talkingPool, {}, async (cli) => {
      // (c) 0 configured agents — "nothing to index" path.
      await index(cli).action!({});
    }).then(({ spy, lines }) => {
      expect(spy).toHaveBeenCalledTimes(1);
      expect(lines.join(" ")).toMatch(/no agents configured/);
    });
  });
});

// ── TC-869-009 ──

describe("TC-869-009: register(api) CLI-load hygiene + lifecycle.onDispose teardown (3 simulated loads)", () => {
  it("zero eager pools from bare register; lazy CLI open; onDispose + service.stop close everything", async () => {
    const AGENTS = {
      nova: { database: "nova_mind_869_fixture_nova" },
      newhart: { database: "nova_mind_869_fixture_newhart" },
    };

    interface Load {
      disposers: Array<() => void | Promise<void>>;
      services: Array<{ start: (ctx: unknown) => Promise<void>; stop?: () => Promise<void> }>;
      registrar?: (ctx: { program: unknown }) => void;
    }

    const makeApi = (load: Load): PluginApi =>
      ({
        logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        pluginConfig: { agentDatabases: AGENTS },
        registerMemoryCapability: vi.fn(),
        registerTool: vi.fn(),
        registerService: (service: { start: (ctx: unknown) => Promise<void>; stop?: () => void }) => {
          load.services.push(service);
        },
        registerCommand: vi.fn(),
        registerCli: (r: (ctx: { program: unknown }) => void) => {
          load.registrar = r;
        },
        on: vi.fn(),
        lifecycle: {
          onDispose: (fn: () => void | Promise<void>) => {
            load.disposers.push(fn);
            return () => {};
          },
        },
      }) as unknown as PluginApi;

    const loads: Load[] = [
      { disposers: [], services: [] },
      { disposers: [], services: [] },
      { disposers: [], services: [] },
    ];

    // Simulate OpenClaw's 3 CLI plugin loads of one `openclaw memory`
    // invocation: (1) cli-metadata discovery, (2) the subcommand registrar
    // (owns the cli.ts action), (3) the pre-action scope load. None of them
    // runs service.start().
    for (const load of loads) {
      register(makeApi(load));
    }
    // CP-2: drain before counting — an un-fixed eager `void openForAgent`
    // resolves its dynamic `import("pg")` within this window.
    for (const load of loads) void load;
    await drainAsyncWork();
    await drainAsyncWork();

    // Step 2 (the core #869 claim): registration alone opened NOTHING.
    expect(poolHarness.created.length).toBe(0);

    // Step 3: drive load #2's CLI program — `status --agent nova` opens
    // ONLY nova's pool (lazy first use), then its action's finally ends it.
    const program = fakeProgram();
    loads[1].registrar!({ program });
    const memory = (program as unknown as FakeCommand).subcommands.get("memory")!;
    const statusCmd = memory.subcommands.get("status")!;
    const lines: string[] = [];
    const spy = vi.spyOn(process.stdout, "write").mockImplementation(
      ((chunk: unknown) => {
        lines.push(String(chunk));
        return true;
      }) as never
    );
    try {
      await statusCmd.action!({ agent: "nova", json: true });
    } finally {
      spy.mockRestore();
    }
    expect(lines.join("")).toContain("nova-mind-memory");
    // Exactly ONE pool opened (nova's), and the action's finally ended it.
    expect(poolHarness.created.length).toBe(1);
    await drainAsyncWork();
    expect(poolHarness.ended.length).toBe(1);

    // Invoke every load's captured onDispose — CLI-mode teardown.
    for (const load of loads) {
      for (const dispose of load.disposers) {
        await dispose();
      }
    }
    await drainAsyncWork();
    // Zero unclosed pools: every created pool was ended.
    expect(poolHarness.ended.length).toBe(poolHarness.created.length);

    // Step 4 (gateway lifecycle): service.start (NO getCron) runs the
    // background warmup / state hydration / intent import — fire-and-
    // forget, no throw on the FakePool's unreachable DBs (TC-430-080) —
    // and service.stop closes every pool.
    const before = poolHarness.created.length;
    const service = loads[0].services[0];
    await service.start({}); // ctx without getCron: warmup still runs
    await drainAsyncWork();
    expect(poolHarness.created.length).toBeGreaterThan(before); // warmup ran
    await service.stop?.();
    await drainAsyncWork();
    expect(poolHarness.ended.length).toBe(poolHarness.created.length); // 0 orphans
  });
});

// ── TC-869-010 ──

describe("TC-869-010: closeAll() drains in-flight opens (gated poolFactory race)", () => {
  it("an in-flight openForAgent paused in poolFactory lands its pool in closeAll's end loop", async () => {
    let resolveGate: (() => void) | undefined;
    const gate = new Promise<void>((r) => {
      resolveGate = r;
    });
    const created: AgentPoolLike[] = [];
    const ended: AgentPoolLike[] = [];
    const registry = new AgentDbRegistry({
      config: normalizePluginConfig({
        agentDatabases: { nova: { database: "nova_mind_869_race" } },
      }),
      poolFactory: async () => {
        // Pool creation is gated: openForAgent stays IN FLIGHT inside here.
        await gate;
        const pool: AgentPoolLike = {
          query: async () => ({ rows: [PROBE_ROW] }),
          end: async () => {
            ended.push(pool);
          },
        };
        created.push(pool);
        return pool;
      },
      logger: { warn: vi.fn(), debug: vi.fn() },
    });

    const opening = registry.openForAgent("nova"); // in-flight inside factory
    const closing = registry.closeAll(); // BEFORE the gate resolves
    resolveGate!();
    const settled = await Promise.allSettled([opening, closing]);
    expect(settled[0].status).toBe("fulfilled");
    expect(settled[1].status).toBe("fulfilled");

    // The pool minted by the in-flight open WAS ended by closeAll —
    // no orphaned socket (the pre-#869 closeAll cleared entries without
    // draining, leaving this pool unowned with idleTimeoutMillis 30s).
    expect(created.length).toBe(1);
    expect(ended.length).toBe(1);
    expect(ended[0]).toBe(created[0]);
    // And nothing remains registered: a fresh open starts a new entry.
    const health = registry.health();
    expect(health.status).toBe("unavailable"); // no known entries remain
  });
});

// ── TC-869-012 (hermetic half) ──

describe("TC-869-012 (hermetic): DB weights rank multiplicatively at equal similarity", () => {
  it("numeric-string priorities from the DB order five equal-relevance hits exactly by weight", async () => {
    // Weights per TEST-CASES-ISSUE-869.md: journal_entry 7.00, workflow
    // 1.50, lesson 1.30, daily_log 0.90; entity_fact deliberately omitted
    // → default 1.00.  Returned as STRINGS to reproduce node-pg's numeric
    // column behavior (the ::float8 cast normally converts; the loader
    // must survive the un-cast shape too — the TC-869-012 driver trap).
    const prioritiesRows = [
      { source_type: "journal_entry", priority: "7.00" },
      { source_type: "workflow", priority: "1.50" },
      { source_type: "lesson", priority: "1.30" },
      { source_type: "daily_log", priority: "0.90" },
    ];
    const hybridRows = [
      hybridRow("journal_entry", "J-1"),
      hybridRow("workflow", "W-1"),
      hybridRow("lesson", "L-1"),
      hybridRow("entity_fact", "E-1"),
      hybridRow("daily_log", "D-1"),
    ];
    const { pool } = fixturePool({
      onPriorities: () => ({ rows: prioritiesRows }),
      onHybrid: () => ({ rows: hybridRows.map((r) => ({ ...r })) }),
    });
    const registry = searchRegistry(pool);
    const outcome = await searchMemory({
      registry,
      agentId: "nova",
      query: "quantum gyroscope alignment",
      corpus: "memory",
      config: normalizePluginConfig({}), // no config overrides
    });
    // Derivation: all five rows carry IDENTICAL vec_sim + kw_rank, so
    // baseRelevance is equal and hit order == weight order:
    // 7.00 > 1.50 > 1.30 > 1.00 (default) > 0.90.
    expect(outcome.results.map((r) => r.path)).toEqual([
      "journal_entry:J-1",
      "workflow:W-1",
      "lesson:L-1",
      "entity_fact:E-1",
      "daily_log:D-1",
    ]);
    // Derivation: score_i = baseRelevance * weight_i, so the ratio
    // hit[0]/hit[3] = weight(journal_entry)/weight(entity_fact)
    // = 7.00 / 1.00 = 7.0 (±0.001 for the toFixed(4) rounding).
    const ratio = outcome.results[0].score / outcome.results[3].score;
    expect(Math.abs(ratio - 7.0)).toBeLessThanOrEqual(0.001);
    // No NaN ever reached a score (the numeric-string trap held).
    for (const hit of outcome.results) {
      expect(Number.isFinite(hit.score)).toBe(true);
    }
  });
});

// ── TC-869-013 ──

describe("TC-869-013: config.memoryTypePriorities overrides DB weights (decision table)", () => {
  const ROWS = [hybridRow("journal_entry", "J-1"), hybridRow("entity_fact", "E-1")];

  async function rankWith(opts: {
    dbRows: Array<Record<string, unknown>>;
    configOverrides: Record<string, number>;
  }): Promise<{ paths: string[]; ratioFirstOverLast: number }> {
    const { pool } = fixturePool({
      onPriorities: () => ({ rows: opts.dbRows }),
      onHybrid: () => ({ rows: ROWS.map((r) => ({ ...r })) }),
    });
    const registry = searchRegistry(pool);
    const outcome = await searchMemory({
      registry,
      agentId: "nova",
      query: "quantum gyroscope alignment",
      corpus: "memory",
      config: normalizePluginConfig({ memory_type_priorities: opts.configOverrides }),
    });
    return {
      paths: outcome.results.map((r) => r.path),
      ratioFirstOverLast: outcome.results[0].score / outcome.results[outcome.results.length - 1].score,
    };
  }

  it("D1: DB weight used when config omits the type", async () => {
    const { paths, ratioFirstOverLast } = await rankWith({
      dbRows: [{ source_type: "journal_entry", priority: "7.00" }],
      configOverrides: {},
    });
    expect(paths[0]).toBe("journal_entry:J-1");
    // 7.00 / 1.00 (entity_fact default) = 7.0.
    expect(Math.abs(ratioFirstOverLast - 7.0)).toBeLessThanOrEqual(0.001);
  });

  it("D2: config weight used when DB omits the type (flush_note 2.5)", async () => {
    // The flush keyword limb carries source_type 'flush_note' rows
    // (buildHybridSql flushKeywordLimb); nova_flush_notes "exists" so the
    // limb joins the UNION (to_regclass -> truthy), and the union answers
    // one flush_note row + one entity_fact row at equal relevance.
    const flushRow = hybridRow("flush_note", "F-1");
    const entityRow = hybridRow("entity_fact", "E-1");
    const { pool } = fixturePool({
      flushNotesPresent: true,
      onPriorities: () => ({ rows: [] }), // DB omits flush_note
      // The UNION query text carries the memory limbs AND the flush-note
      // limbs in ONE string, so serve BOTH rows for every hybrid query.
      onHybrid: () => ({ rows: [{ ...flushRow }, { ...entityRow }] }),
    });
    const registry = searchRegistry(pool);
    const outcome = await searchMemory({
      registry,
      agentId: "nova",
      query: "quantum gyroscope alignment",
      corpus: "memory",
      config: normalizePluginConfig({ memory_type_priorities: { flush_note: 2.5 } }),
    });
    expect(outcome.results[0].path).toBe("flush_note:F-1");
    // Derivation: 2.5 (config) / 1.00 (entity_fact default) = 2.5.
    const ratio = outcome.results[0].score / outcome.results[1].score;
    expect(Math.abs(ratio - 2.5)).toBeLessThanOrEqual(0.001);
  });

  it("D3: config overrides DB (lesson 3.0 beats DB 1.30)", async () => {
    const rows = [hybridRow("lesson", "L-1"), hybridRow("workflow", "W-1")];
    const dbRows = [
      { source_type: "lesson", priority: "1.30" },
      { source_type: "workflow", priority: "2.00" },
    ];
    const { pool } = fixturePool({
      onPriorities: () => ({ rows: dbRows }),
      onHybrid: () => ({ rows: rows.map((r) => ({ ...r })) }),
    });
    const registry = searchRegistry(pool);
    const outcome = await searchMemory({
      registry,
      agentId: "nova",
      query: "quantum gyroscope alignment",
      corpus: "memory",
      config: normalizePluginConfig({ memory_type_priorities: { lesson: 3.0 } }),
    });
    // Config 3.0 beats DB workflow 2.00: lesson first.
    expect(outcome.results[0].path).toBe("lesson:L-1");
    // 3.0 / 2.00 = 1.5.
    const ratio = outcome.results[0].score / outcome.results[1].score;
    expect(Math.abs(ratio - 1.5)).toBeLessThanOrEqual(0.001);
  });

  it("D4: config 0.0 overrides DB 0.90 and filters the type out (score > 0)", async () => {
    const rows = [hybridRow("daily_log", "D-1"), hybridRow("entity_fact", "E-1")];
    const dbRows = [{ source_type: "daily_log", priority: "0.90" }];
    const { pool } = fixturePool({
      onPriorities: () => ({ rows: dbRows }),
      onHybrid: () => ({ rows: rows.map((r) => ({ ...r })) }),
    });
    const registry = searchRegistry(pool);
    const outcome = await searchMemory({
      registry,
      agentId: "nova",
      query: "quantum gyroscope alignment",
      corpus: "memory",
      config: normalizePluginConfig({ memory_type_priorities: { daily_log: 0.0 } }),
    });
    // Zero weight → score 0 → excluded by the score > 0 filter.
    expect(outcome.results.map((r) => r.path)).toEqual(["entity_fact:E-1"]);
  });

  it("D5: neither DB nor config → DEFAULT_TYPE_WEIGHT 1.0", async () => {
    const rows = [hybridRow("workflow", "W-1"), hybridRow("entity_fact", "E-1")];
    const { pool } = fixturePool({
      onPriorities: () => ({ rows: [] }),
      onHybrid: () => ({ rows: rows.map((r) => ({ ...r })) }),
    });
    const registry = searchRegistry(pool);
    const outcome = await searchMemory({
      registry,
      agentId: "nova",
      query: "quantum gyroscope alignment",
      corpus: "memory",
      config: normalizePluginConfig({}),
    });
    // DB has workflow 2.00 (seeded) but D5 wants BOTH omitted for the
    // default-weight proof — re-seed: this case's pool had no DB rows, so
    // workflow ALSO ranks at default 1.0: equal weights → tie-order by
    // relevance only; assert BOTH present and equal-weight (ratio 1.0).
    expect(outcome.results.length).toBe(2);
    const ratio = outcome.results[0].score / outcome.results[1].score;
    expect(Math.abs(ratio - 1.0)).toBeLessThanOrEqual(0.001);
  });
});

// ── TC-869-014 ──

describe("TC-869-014: per-agent priority cache (TTL, isolation, sessions skip)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("5 searches = 1 priorities load; cross-agent isolation; TTL refresh; sessions skip", async () => {
    // Per-agent fixture pools keyed by the DATABASE the poolFactory was
    // asked for — nova's DB and newhart's DB carry different lesson rows.
    const novaPriorities = [{ source_type: "lesson", priority: "1.30" }];
    const newhartPriorities = [{ source_type: "lesson", priority: "4.50" }];
    const prioritiesQueryCount = { nova: 0, newhart: 0 };

    const makePool = (agentId: "nova" | "newhart"): AgentPoolLike => ({
      query: async (text: string) => {
        // WHY distinct database_oid per agent: one registry, two agents —
        // identical (system_identifier, database_oid) rows would trip the
        // identity-collision gate (TC-430-086) and fail BOTH closed.
        if (text.includes("pg_control_system")) {
          return {
            rows: [
              {
                ...PROBE_ROW,
                database_oid: agentId === "nova" ? "16385" : "16386",
              },
            ],
          };
        }
        if (text.includes("to_regclass")) return { rows: [{ t: null }] };
        if (text.includes("information_schema.columns")) return { rows: [] };
        if (text.includes("count(*)") && text.includes("memory_embeddings")) {
          return { rows: [{ n: 0, sample_ids: "" }] };
        }
        if (text.includes("memory_type_priorities")) {
          prioritiesQueryCount[agentId]++;
          return {
            rows: agentId === "nova" ? novaPriorities : newhartPriorities,
          };
        }
        if (text.includes("FROM memory_embeddings")) {
          return {
            rows: [hybridRow("lesson", "L-1"), hybridRow("entity_fact", "E-1")],
          };
        }
        if (text.includes("channel_transcripts")) {
          return {
            rows: [{ id: "901", content: "note", vec_sim: null, kw_rank: 0.1 }],
          };
        }
        return { rows: [] };
      },
      end: async () => undefined,
    });

    const registry = new AgentDbRegistry({
      config: normalizePluginConfig({
        agentDatabases: {
          nova: { database: "nova_mind_869_cache" },
          newhart: { database: "newhart_mind_869_cache" },
        },
      }),
      poolFactory: async (overrides) =>
        overrides.database === "nova_mind_869_cache"
          ? makePool("nova")
          : makePool("newhart"),
      logger: { warn: vi.fn(), debug: vi.fn() },
    });

    // Fake timers control Date.now() — the TTL window is deterministic.
    vi.useFakeTimers();

    // Step 2: 5 consecutive nova searches → exactly ONE priorities load.
    for (let i = 0; i < 5; i++) {
      await searchMemory({
        registry,
        agentId: "nova",
        query: "quantum gyroscope alignment",
        corpus: "memory",
        config: normalizePluginConfig({}),
      });
    }
    expect(prioritiesQueryCount.nova).toBe(1);

    // Step 3: newhart's own load — strict per-agent isolation.
    const newhartOutcome = await searchMemory({
      registry,
      agentId: "newhart",
      query: "quantum gyroscope alignment",
      corpus: "memory",
      config: normalizePluginConfig({}),
    });
    expect(prioritiesQueryCount.newhart).toBe(1);
    expect(prioritiesQueryCount.nova).toBe(1); // nova's cache untouched
    // Derivation: newhart lesson=4.50 vs nova lesson=1.30 — different
    // ranking by the ISOLATED cache: lesson first for newhart (4.50),
    // entity_fact first for nova (1.30 < ... wait, both above default 1.0).
    expect(newhartOutcome.results[0].path).toBe("lesson:L-1");
    const novaOutcome = await searchMemory({
      registry,
      agentId: "nova",
      query: "quantum gyroscope alignment",
      corpus: "memory",
      config: normalizePluginConfig({}),
    });
    // Derivation: nova's lesson weight 1.30 > entity_fact default 1.00 —
    // lesson still first for nova, but at a DIFFERENT ratio (1.30),
    // proving each agent reads its own DB's weights.
    expect(novaOutcome.results[0].path).toBe("lesson:L-1");
    const novaRatio = novaOutcome.results[0].score / novaOutcome.results[1].score;
    expect(Math.abs(novaRatio - 1.3)).toBeLessThanOrEqual(0.001);
    const newhartRatio = newhartOutcome.results[0].score / newhartOutcome.results[1].score;
    expect(Math.abs(newhartRatio - 4.5)).toBeLessThanOrEqual(0.001);

    // Step 4: advance past the TTL, mutate nova's weight, reload.
    vi.advanceTimersByTime(TYPE_PRIORITIES_TTL_MS + 1_000);
    novaPriorities.length = 0;
    novaPriorities.push({ source_type: "lesson", priority: "2.20" });
    const refreshed = await searchMemory({
      registry,
      agentId: "nova",
      query: "quantum gyroscope alignment",
      corpus: "memory",
      config: normalizePluginConfig({}),
    });
    expect(prioritiesQueryCount.nova).toBe(2); // TTL expired → reload
    const refreshedRatio = refreshed.results[0].score / refreshed.results[1].score;
    // Derivation: 2.20 / 1.00 = 2.2 — the live DB edit landed.
    expect(Math.abs(refreshedRatio - 2.2)).toBeLessThanOrEqual(0.001);

    // Step 5: a sessions-only search on a FRESH agent issues NO
    // priorities query (wantsMemory false → loader never runs).
    const freshCountBefore = prioritiesQueryCount.nova;
    await searchMemory({
      registry,
      agentId: "newhart",
      query: "staging note",
      corpus: "sessions",
      config: normalizePluginConfig({}),
    });
    expect(prioritiesQueryCount.nova).toBe(freshCountBefore);
    expect(prioritiesQueryCount.newhart).toBe(1); // sessions-only added none
  });
});

// ── TC-869-015 ──

describe("TC-869-015: graceful degradation on missing table / permission / malformed rows", () => {
  async function searchWithPool(
    pool: AgentPoolLike
  ): Promise<{ outcome: Awaited<ReturnType<typeof searchMemory>>; registry: AgentDbRegistry }> {
    const registry = searchRegistry(pool);
    const outcome = await searchMemory({
      registry,
      agentId: "nova",
      query: "quantum gyroscope alignment",
      corpus: "memory",
      config: normalizePluginConfig({}),
    });
    return { outcome, registry };
  }

  it("42P01 (missing table) degrades to defaults: hits at 1.0, health READY, no throw", async () => {
    const pool: AgentPoolLike = {
      query: async (text: string) => {
        if (text.includes("pg_control_system")) return { rows: [PROBE_ROW] };
        if (text.includes("to_regclass")) return { rows: [{ t: null }] };
        if (text.includes("information_schema.columns")) return { rows: [] };
        if (text.includes("count(*)")) return { rows: [{ n: 0, sample_ids: "" }] };
        if (text.includes("memory_type_priorities")) {
          const err = new Error('relation "memory_type_priorities" does not exist') as Error & {
            code?: string;
          };
          err.code = "42P01";
          throw err;
        }
        return { rows: [hybridRow("lesson", "L-1"), hybridRow("entity_fact", "E-1")] };
      },
      end: async () => undefined,
    };
    const { outcome, registry } = await searchWithPool(pool);
    // Degrade to {} + config ({}): both types rank at default 1.0 — tie.
    expect(outcome.results.length).toBe(2);
    const ratio = outcome.results[0].score / outcome.results[1].score;
    expect(Math.abs(ratio - 1.0)).toBeLessThanOrEqual(0.001);
    // TC-869-015's hard requirement: health stays READY, not degraded.
    expect(registry.health().status).toBe("ready");
  });

  it("42501 (permission denied) degrades identically", async () => {
    const pool: AgentPoolLike = {
      query: async (text: string) => {
        if (text.includes("pg_control_system")) return { rows: [PROBE_ROW] };
        if (text.includes("to_regclass")) return { rows: [{ t: null }] };
        if (text.includes("information_schema.columns")) return { rows: [] };
        if (text.includes("count(*)")) return { rows: [{ n: 0, sample_ids: "" }] };
        if (text.includes("memory_type_priorities")) {
          const err = new Error("permission denied for table memory_type_priorities") as Error & {
            code?: string;
          };
          err.code = "42501";
          throw err;
        }
        return { rows: [hybridRow("lesson", "L-1")] };
      },
      end: async () => undefined,
    };
    const { registry } = await searchWithPool(pool);
    expect(registry.health().status).toBe("ready");
  });

  it("malformed catch-all rows are ignored; valid_type keeps 2.5; zero NaN scores", async () => {
    // The c4a recordingPool trap: an unrecognized SELECT (no values) gets
    // answered with unrelated fixture rows.  The loader must validate every
    // row instead of poisoning the weights with NaN.
    const malformedRows = [
      { id: "101", session_key: "s", content: "c" },
      { source_type: "", priority: 2 },
      { source_type: "lesson", priority: "not-a-number" },
      { source_type: "event", priority: -5 },
      { source_type: "valid_type", priority: "2.50" },
    ];
    const pool: AgentPoolLike = {
      query: async (text: string) => {
        if (text.includes("pg_control_system")) return { rows: [PROBE_ROW] };
        if (text.includes("to_regclass")) return { rows: [{ t: null }] };
        if (text.includes("information_schema.columns")) return { rows: [] };
        if (text.includes("count(*)")) return { rows: [{ n: 0, sample_ids: "" }] };
        if (text.includes("memory_type_priorities")) return { rows: malformedRows.map((r) => ({ ...r })) };
        return {
          rows: [hybridRow("valid_type", "V-1"), hybridRow("entity_fact", "E-1")],
        };
      },
      end: async () => undefined,
    };
    const { outcome, registry } = await searchWithPool(pool);
    // valid_type survives with 2.5; every malformed row was dropped.
    expect(outcome.results[0].path).toBe("valid_type:V-1");
    const ratio = outcome.results[0].score / outcome.results[1].score;
    // Derivation: 2.50 / 1.00 (entity_fact default) = 2.5.
    expect(Math.abs(ratio - 2.5)).toBeLessThanOrEqual(0.001);
    for (const hit of outcome.results) {
      expect(Number.isFinite(hit.score)).toBe(true);
    }
    expect(registry.health().status).toBe("ready");
  });
});