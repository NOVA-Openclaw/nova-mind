import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * nova-mind-memory issue #869 unit suite — the AgentToolResult envelope.
 *
 * Covers TC-869-001..007 (envelope across all 4 tools + the two live
 * production-crash consumers simulated hermetically) and TC-869-018
 * (adversarial / malformed / prototype-pollution inputs).  All hermetic:
 * pg is module-mocked and the embedder is stubbed, so no socket ever opens
 * (the c8a/c11a pattern).  Live halves of the gate (real DDL priority
 * ranking, subprocess exit latency, the :18820 gateway) live in the
 * other -live suites and in TC-869-019 — staging-only, per the SE #1668
 * safety gates.
 *
 * Fixture-value derivations (all literals explained, never baked from a
 * run):
 * - PROBE_ROW.system_identifier "1" / database_oid "16385" — synthetic
 *   distinct values; the identity collision gate only compares equality,
 *   and no second agent in these fixtures claims the same pair.
 * - MEMORY_ROWS lesson:L-1 "quantum gyroscope alignment ..." — the
 *   shared vocabulary with the get fixtures so search→get round-trips.
 * - vec_sim 0.9 / kw_rank 0.2 — any finite pair; only the ENVELOPE and
 *   hit SHAPE are asserted here (ranking semantics are c5a's, and DB
 *   priority ranking is TC-869-012's, not this suite's).
 * - SESSION_ROWS id "901", kw_rank 0.1 — keyword-only path (the fixture
 *   reports NO transcript embedding column), score =
 *   0.5 * calibrate(0.1) * 1.0 ≈ 0.4866 > 0, so the hit survives the
 *   `score > 0` filter (derivation: calibrate(0.1) = 0.1 / (0.1 + 0.0027)).
 * - Intent fixture rows are seeded by the REAL createIntent INSERT path
 *   (bind order $1..$12 mirrors intents.ts), never hand-written inserts.
 * - Embedder stub: deterministic 1024-d unit vector (component 0 = 1) —
 *   1024 is the model's fixed width pinned by embedding.ts's dimensions
 *   check; "unit" keeps vectorLiteral() normalization exact.
 */

// Hermeticity proof 1: pg's Pool is a fake — pg's socket code never runs.
vi.mock("pg", () => ({
  Pool: class FakePool {
    options: Record<string, unknown> = {};
    constructor(options?: Record<string, unknown>) {
      this.options = options ?? {};
    }
    async query() {
      throw new Error("hermetic-fake-pool: no real connections");
    }
    async end() {}
    async connect() {
      throw new Error("hermetic-fake-pool: no real connections");
    }
    // WHY on(): createPool registers a pool error listener right after
    // construction — a fake without it makes every openForAgent fail
    // BEFORE entry.pool is set.
    on(_event: string, _listener?: unknown) {
      return this;
    }
  },
}));

// Hermeticity proof 2: the embedder.  The TOOL layer (createMemorySearchTool)
// calls searchMemory WITHOUT deps, so the production embedQuery would try
// config loading + HTTP; the module mock keeps the tool path fully real
// while making the embed deterministic and outage-controllable.  The mock's
// EmbeddingUnavailableError class is the SAME class search.ts's `instanceof`
// checks (the whole module graph here resolves to the mock), so the
// degraded-keyword-only branch is exercised with the real classification.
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
  AgentDatabaseUnavailableError,
  normalizePluginConfig,
  createMemorySearchTool,
  createMemoryGetTool,
  createMemoryFlushSaveTool,
  createIntentTool,
  type AgentPoolLike,
  type PoolFactory,
} from "../src/index.ts";
import { getMemoryRecord, parseMemoryPath } from "../src/get.js";

/**
 * #869 shared unwrap helper (TEST-CASES-ISSUE-869.md §3, verbatim
 * semantics): asserts the FULL host envelope contract — exactly the two
 * keys `content`/`details`, a non-empty iterable text-block array, and a
 * JSON round-trip deep-equal — then returns `details` for the domain
 * assertions.
 */
function expectAgentToolResult<T extends Record<string, unknown>>(res: unknown): T {
  expect(res).toBeTruthy();
  expect(typeof res).toBe("object");
  const envelope = res as { content?: unknown; details?: unknown };
  expect(Object.keys(envelope).sort()).toEqual(["content", "details"]);
  expect(Array.isArray(envelope.content)).toBe(true);
  // Code Mode unwrap contract: content MUST be iterable and non-empty.
  const blocks = [...(envelope.content as Array<{ type: unknown; text: unknown }>)];
  expect(blocks.length).toBeGreaterThanOrEqual(1);
  expect(blocks[0].type).toBe("text");
  expect(typeof blocks[0].text).toBe("string");
  const parsed = JSON.parse(blocks[0].text as string);
  expect(parsed).toEqual(envelope.details);
  return envelope.details as T;
}

/**
 * TC-869-007 harness 1 — the OpenClaw activity recorder's Zod schema
 * (embedded-agent-subscribe.tool-lifecycle.ts:91-97), expressed
 * structurally.  WHY not zod: this package pins no zod dependency; the
 * schema is a plain object with one array-of-literal block and
 * z.unknown() details, so the structural check below mirrors it 1:1
 * (min(1) array, each { type: "text", text: string }).
 * Returns ok=false + a reason instead of throwing, like safeParse.
 */
function simulateHostActivityRecorderValidate(res: unknown): { ok: boolean; reason?: string } {
  if (!res || typeof res !== "object") return { ok: false, reason: "result not an object" };
  const envelope = res as { content?: unknown };
  if (!Array.isArray(envelope.content)) {
    // The exact production failure: issues=details.result.content:invalid_type
    return { ok: false, reason: "details.result.content:invalid_type" };
  }
  if (envelope.content.length < 1) return { ok: false, reason: "content: too_small (min 1)" };
  for (const block of envelope.content) {
    if (!block || typeof block !== "object") {
      return { ok: false, reason: "content block not an object" };
    }
    const b = block as { type?: unknown; text?: unknown };
    if (b.type !== "text") return { ok: false, reason: "content block type != literal 'text'" };
    if (typeof b.text !== "string") return { ok: false, reason: "content block text not a string" };
  }
  return { ok: true };
}

/**
 * TC-869-007 harness 2 — the Code Mode bridge unwrap (verbatim from
 * TEST-CASES-ISSUE-869.md §4): iterates result.content and joins the text
 * blocks.  On the pre-#869 raw payloads this threw
 * `TypeError: w.content is not iterable`.
 */
function simulateCodeModeUnwrap(w: unknown): unknown {
  const blocks: string[] = [];
  for (const block of (w as { content: Iterable<{ type: string; text: string }> }).content) {
    if (block.type === "text") blocks.push(block.text);
  }
  return JSON.parse(blocks.join(""));
}

/**
 * TC-869-006 harness — the host's isToolResultError
 * (src/agents/tool-result-error.ts:49-82), mirrored faithfully (no host
 * import: the production tree is a read-only reference, and the plugin
 * must not depend on it).  Classification rules transcribed verbatim:
 * TOOL_RESULT_FAILURE_STATUSES map + the ok/success/timedOut/error/
 * exitCode override conditions.  Used ONLY to prove the envelope makes
 * failed flush saves classify as failures (the #869 secondary bug).
 */
const TOOL_RESULT_FAILURE_STATUSES = new Map<string, string>([
  ["error", "failed"], ["failed", "failed"], ["failure", "failed"],
  ["timeout", "timed_out"], ["timed_out", "timed_out"],
  ["blocked", "blocked"], ["denied", "blocked"], ["forbidden", "blocked"],
  ["unavailable", "failed"], ["approval-unavailable", "blocked"], ["disabled", "blocked"],
  ["aborted", "cancelled"], ["cancelled", "cancelled"], ["canceled", "cancelled"], ["killed", "cancelled"],
  ["invalid", "failed"],
]);
function simulateIsToolResultError(result: unknown): boolean {
  if (!result || typeof result !== "object") return false;
  const details = (result as { details?: unknown }).details;
  if (!details || typeof details !== "object") return false;
  const d = details as Record<string, unknown>;
  const status = typeof d.status === "string" ? d.status.toLowerCase() : "";
  const statusKind = TOOL_RESULT_FAILURE_STATUSES.get(status);
  const ok = d.ok;
  const success = d.success;
  const timedOut = d.timedOut === true;
  const exitCode = d.exitCode;
  if (
    ok !== false &&
    success !== false &&
    (!statusKind || ok === true || success === true) &&
    !timedOut &&
    !d.error &&
    (status === "completed" || typeof exitCode !== "number" || !Number.isFinite(exitCode) || exitCode === 0)
  ) {
    return false; // resolveToolResultFailureKind === undefined → not an error
  }
  return true;
}

// ── Fixtures ──

const PROBE_ROW = {
  database: "x",
  system_identifier: "869-sysid",
  database_oid: "16385",
  vector_ext: 1,
};

/** Hybrid search fixture rows (HybridRow shape, search.ts). */
const SEARCH_MEMORY_ROWS = [
  {
    id: "me-1",
    source_type: "lesson",
    source_id: "L-1",
    content: "quantum gyroscope alignment calibration lesson",
    vec_sim: 0.9,
    kw_rank: 0.2,
  },
];
const SEARCH_SESSION_ROWS = [
  {
    id: "901",
    content: "session note about calibration measurements",
    vec_sim: null,
    kw_rank: 0.1,
  },
];

/**
 * Recording fake pool serving the search engine's query surface.
 * Handlers are ordered most-specific-first (probe → to_regclass →
 * information_schema → integrity count → hybrid limbs → sessions limb).
 */
function searchPool(): { pool: AgentPoolLike; queries: Array<{ text: string; values?: unknown[] }> } {
  const queries: Array<{ text: string; values?: unknown[] }> = [];
  const pool: AgentPoolLike = {
    query: async (text: string, values?: unknown[]) => {
      queries.push({ text, values });
      if (text.includes("pg_control_system")) return { rows: [PROBE_ROW] };
      // No nova_flush_notes fixture: the pre-095 shape keeps the memory
      // corpus query flush-free (flushNotesPresent → false).
      if (text.includes("to_regclass")) return { rows: [{ t: null }] };
      // No transcript embedding column: sessions take the keyword-only
      // path (sessionsVectorHalf: "skipped-no-transcript-embeddings").
      if (text.includes("information_schema.columns")) return { rows: [] };
      if (text.includes("memory_embeddings") && text.includes("count(*)")) {
        return { rows: [{ n: 0, sample_ids: "" }] };
      }
      if (text.includes("FROM memory_embeddings")) {
        return { rows: SEARCH_MEMORY_ROWS.map((r) => ({ ...r })) };
      }
      if (text.includes("channel_transcripts")) {
        return { rows: SEARCH_SESSION_ROWS.map((r) => ({ ...r })) };
      }
      return { rows: [] };
    },
    end: async () => undefined,
  };
  return { pool, queries };
}

/** Recording fake pool serving the get engine's lookup surface. */
function getPool(options: {
  memoryRows?: Array<Record<string, unknown>>;
  flushRows?: Array<Record<string, unknown>>;
  sessionRows?: Array<Record<string, unknown>>;
}): { pool: AgentPoolLike; queries: Array<{ text: string; values?: unknown[] }> } {
  const queries: Array<{ text: string; values?: unknown[] }> = [];
  const pool: AgentPoolLike = {
    query: async (text: string, values?: unknown[]) => {
      queries.push({ text, values });
      if (text.includes("pg_control_system")) return { rows: [PROBE_ROW] };
      if (text.includes("FROM memory_embeddings")) {
        const [type, id] = values as [string, string];
        return {
          rows: (options.memoryRows ?? []).filter(
            (row) => String(row.source_type) === type && String(row.source_id) === id
          ),
        };
      }
      if (text.includes("FROM nova_flush_notes")) {
        // Bind order from get.ts: $1 agent_id, $2 flush_id.
        const [, flushId] = values as [string, string];
        return {
          rows: (options.flushRows ?? []).filter((row) => String(row.flush_id) === String(flushId)),
        };
      }
      if (text.includes("channel_transcripts")) {
        const [id] = values as [number];
        return {
          rows: (options.sessionRows ?? []).filter((row) => Number(row.id) === Number(id)),
        };
      }
      return { rows: [] };
    },
    end: async () => undefined,
  };
  return { pool, queries };
}

const GET_MEMORY_ROWS = [
  {
    source_type: "lesson",
    source_id: "L-1",
    created_at: "2026-12-01T00:00:00Z",
    confidence: 0.9,
    content: "calibration record line one\nsecond content line",
  },
];
const GET_FLUSH_ROWS = [
  {
    flush_id: "f-1",
    session_key: "agent:nova:main",
    created_at: "2026-12-01T00:00:00Z",
    content: "pre-compaction note content",
  },
];
const GET_SESSION_ROWS = [
  {
    id: "42",
    session_key: "agent:nova:discord:channel:TC869",
    timestamp: "2026-12-01T00:00:00Z",
    role: "user",
    content: "transcript row for the get tool",
  },
];

/** Recording fake pool serving the intent store (in-memory nova_intents). */
function intentPool(options?: { throwOnList?: boolean }): {
  pool: AgentPoolLike;
  rows: Array<Record<string, unknown>>;
} {
  const rows: Array<Record<string, unknown>> = [];
  const pool: AgentPoolLike = {
    query: async (text: string, values?: unknown[]) => {
      if (text.includes("pg_control_system")) return { rows: [PROBE_ROW] };
      if (text.includes("INSERT INTO nova_intents")) {
        // Bind order mirrors intents.ts createIntent's INSERT ($1..$12):
        // $1 id, $2 description, $3 keywords, $4 scope, $5 channel_scope,
        // $6 sender_scope, $7 creator_sender, $8 expires_at, $9 max_fires,
        // $10 cooldown_seconds, $11 created_at(now), $12 source_session_id
        // (values array index = bind number - 1).
        const v = values ?? [];
        rows.push({
          id: v[0],
          origin: "native",
          description: v[1],
          trigger_keywords: v[2],
          scope: v[3],
          channel_scope: v[4],
          sender_scope: v[5],
          creator_sender: v[6],
          status: "armed",
          expires_at: v[7],
          max_fires: v[8],
          fire_count: 0,
          cooldown_seconds: v[9],
          created_at: v[10],
          last_fired_at: null,
          source_session_id: v[11],
        });
        return { rows: [] };
      }
      if (text.includes("UPDATE nova_intents")) {
        const id = values?.[0];
        for (const row of rows) {
          if (String(row.id) === String(id) && ["pending", "armed", "fired"].includes(String(row.status))) {
            row.status = "cancelled";
          }
        }
        return { rows: [] };
      }
      if (text.includes("FROM nova_intents")) {
        if (options?.throwOnList) {
          // TC-869-005 branch 7: the pool itself fails during `list`.
          throw new AgentDatabaseUnavailableError("nova", "fixture list failure");
        }
        const status = values?.[0];
        const matched = status
          ? rows.filter((row) => String(row.status) === String(status))
          : [...rows];
        return { rows: matched.map((row) => ({ ...row })) };
      }
      return { rows: [] };
    },
    end: async () => undefined,
  };
  return { pool, rows };
}

/** Fake pool whose INSERT INTO nova_flush_notes returns `rowCount` rows. */
function flushInsertPool(rowCount: number): AgentPoolLike {
  return {
    query: async (text: string) => {
      if (text.includes("pg_control_system")) return { rows: [PROBE_ROW] };
      if (text.includes("INSERT INTO nova_flush_notes")) {
        // persistFlushNote counts RETURNING rows: 1 = inserted, 0 = deduped.
        return { rows: Array.from({ length: rowCount }, (_, i) => ({ id: i + 1 })) };
      }
      return { rows: [] };
    },
    end: async () => undefined,
  };
}

/** Fake pool that is unreachable (TC-430-064 / TC-869-006 branch 6). */
function deadPool(): AgentPoolLike {
  return {
    query: async () => {
      const err = new Error("connect ECONNREFUSED 127.0.0.1:5432") as Error & { code?: string };
      err.code = "ECONNREFUSED";
      throw err;
    },
    end: async () => undefined,
  };
}

function makeRegistry(pool: AgentPoolLike): AgentDbRegistry {
  const factory: PoolFactory = async () => pool;
  return new AgentDbRegistry({
    config: normalizePluginConfig({
      agentDatabases: { nova: { database: "nova_mind_869_fixture" } },
    }),
    poolFactory: factory,
    logger: { warn: vi.fn(), debug: vi.fn() },
  });
}

/** The per-turn ctx the host hands tool factories (owner-private). */
const OWNER_PRIVATE_CTX = {
  agentId: "nova",
  sessionKey: "agent:nova:discord:channel:TC869",
  channelId: "discord:tc869",
  memoryAudience: { kind: "owner-private", agentId: "nova", sessionKey: "agent:nova:discord:channel:TC869" },
} as Record<string, unknown>;

// ── TC-869-001 ──

describe("TC-869-001: memory_search happy-path AgentToolResult envelope (memory, sessions, all)", () => {
  beforeEach(() => {
    embedHarness.mode = "ok";
    vi.clearAllMocks();
  });

  it("every corpus partition resolves the exact { content, details } envelope with shaped hits", async () => {
    const { pool } = searchPool();
    const registry = makeRegistry(pool);
    const search = createMemorySearchTool({
      registry,
      config: normalizePluginConfig({}),
      ctx: OWNER_PRIVATE_CTX,
    });

    // Partition 1: corpus memory.
    const resMemory = await search.execute("t1", { query: "calibration", corpus: "memory", maxResults: 5 });
    const detailsMemory = expectAgentToolResult<{
      results: Array<Record<string, unknown>>;
      corpusOutcomes: Record<string, unknown>;
    }>(resMemory);
    expect(detailsMemory.corpusOutcomes).toEqual({ memory: "ok" });
    expect(detailsMemory.results.length).toBeGreaterThanOrEqual(1);
    const hit = detailsMemory.results[0];
    // TC-869-001's shaped-hit contract: path/snippet/score/line bounds/corpus.
    expect(Object.keys(hit).sort()).toEqual([
      "corpus", "endLine", "path", "score", "snippet", "startLine",
    ]);
    expect(hit.path).toBe("lesson:L-1");
    expect(typeof hit.score).toBe("number");
    expect(hit.startLine).toBe(1);
    expect(hit.endLine).toBe(1);

    // Partition 2: corpus sessions.
    const resSessions = await search.execute("t2", { query: "calibration", corpus: "sessions" });
    const detailsSessions = expectAgentToolResult<{
      results: Array<Record<string, unknown>>;
      corpusOutcomes: Record<string, unknown>;
    }>(resSessions);
    expect(detailsSessions.corpusOutcomes).toEqual({ sessions: "ok" });
    expect(detailsSessions.results.length).toBeGreaterThanOrEqual(1);
    expect(detailsSessions.results[0].path).toBe("channel_transcripts:901");

    // Partition 3: corpus all — memory + wiki + sessions outcomes.
    const resAll = await search.execute("t3", { query: "calibration", corpus: "all" });
    const detailsAll = expectAgentToolResult<{
      results: Array<Record<string, unknown>>;
      corpusOutcomes: Record<string, unknown>;
    }>(resAll);
    expect(detailsAll.corpusOutcomes).toEqual({
      memory: "ok",
      wiki: "not-registered",
      sessions: "ok",
    });
  });
});

// ── TC-869-002 ──

describe("TC-869-002: memory_search degraded, partial, validation-error and catch-path envelopes (BVA)", () => {
  beforeEach(() => {
    embedHarness.mode = "ok";
    vi.clearAllMocks();
  });

  it("1. embedding outage resolves a keyword-only partial inside the envelope", async () => {
    embedHarness.mode = "down";
    const { pool } = searchPool();
    const registry = makeRegistry(pool);
    const search = createMemorySearchTool({
      registry,
      config: normalizePluginConfig({}),
      ctx: OWNER_PRIVATE_CTX,
    });
    const details = expectAgentToolResult<{
      results: Array<Record<string, unknown>>;
      warning?: string;
    }>(await search.execute("t-outage", { query: "calibration", corpus: "memory" }));
    // TC-430-036's explicit-partial rule: top-level warning, never silent empty.
    expect(String(details.warning)).toMatch(/vector search skipped/);
    // The keyword half still answers through the envelope.
    expect(details.results.length).toBeGreaterThanOrEqual(1);
  });

  it("2. an unregistered corpus resolves an explicit outcome, not a silent empty", async () => {
    const { pool } = searchPool();
    const registry = makeRegistry(pool);
    const search = createMemorySearchTool({
      registry,
      config: normalizePluginConfig({}),
      ctx: OWNER_PRIVATE_CTX,
    });
    const details = expectAgentToolResult<{
      results: Array<Record<string, unknown>>;
      corpusOutcomes: Record<string, unknown>;
      warning?: string;
    }>(await search.execute("t-wiki", { query: "q", corpus: "wiki" }));
    expect(details.corpusOutcomes).toEqual({ wiki: "not-registered" });
    expect(details.results).toEqual([]);
    expect(String(details.warning)).toMatch(/not available in nova-mind-memory/);
  });

  it("3. boundary-valid inputs (query 2000 chars, maxResults 1 and 100) execute without validation warnings", async () => {
    const { pool } = searchPool();
    const registry = makeRegistry(pool);
    const search = createMemorySearchTool({
      registry,
      config: normalizePluginConfig({}),
      ctx: OWNER_PRIVATE_CTX,
    });
    // 2000 = QUERY_MAX_CHARS exactly (tools.ts) — the largest accepted.
    const boundaryQuery = "c".repeat(2000);
    const details = expectAgentToolResult<{
      results: Array<Record<string, unknown>>;
      warning?: string;
    }>(await search.execute("t-2000", { query: boundaryQuery, corpus: "memory", maxResults: 1 }));
    expect(details.warning).toBeUndefined();
    expect(details.results?.length ?? 0).toBeLessThanOrEqual(1);
    // maxResults boundaries: 1 (min) and MAX_RESULTS_CAP (100).
    for (const maxResults of [1, 100]) {
      const res = await search.execute(`t-max-${maxResults}`, {
        query: "calibration",
        corpus: "memory",
        maxResults,
      });
      expectAgentToolResult(res);
    }
  });

  it("4. validation errors degrade to warned empty results with ZERO DB queries", async () => {
    const { pool, queries } = searchPool();
    const registry = makeRegistry(pool);
    const search = createMemorySearchTool({
      registry,
      config: normalizePluginConfig({}),
      ctx: OWNER_PRIVATE_CTX,
    });
    const invalid: Array<Record<string, unknown>> = [
      { query: "" },
      { query: "   " },
      { query: "x".repeat(2001) },
      { query: "q", maxResults: 0 },
      { query: "q", maxResults: 101 },
      { query: "q", maxResults: 1.5 },
      { query: "q", minScore: "0.5" },
      { query: "q", corpus: "bogus" },
      { query: "q", extraField: true },
    ];
    for (const params of invalid) {
      const details = expectAgentToolResult<{
        results: Array<Record<string, unknown>>;
        corpusOutcomes: Record<string, unknown>;
        warning?: string;
      }>(await search.execute("t-invalid", params));
      expect(details.results).toEqual([]);
      expect(details.corpusOutcomes).toEqual({});
      // An ACTIONABLE message: non-empty, names the problem.
      expect(typeof details.warning).toBe("string");
      expect(String(details.warning).length).toBeGreaterThan(0);
    }
    // Parameter validation fires BEFORE any pool I/O (tools.ts's defence
    // in depth: the throw lands in the tool try, before searchMemory).
    expect(queries.length).toBe(0);
  });

  it("5. registry DB failures surface as warned empty results, never rejections", async () => {
    // Unavailable DB: the probe fails closed (fixture pool unavailable).
    const unavailable = new AgentDbRegistry({
      config: normalizePluginConfig({ agentDatabases: { nova: { database: "nova_mind_869_fixture" } } }),
      poolFactory: async () => {
        const err = new Error("fixture pool unavailable") as Error & { code?: string };
        err.code = "ECONNREFUSED";
        throw err;
      },
      logger: { warn: vi.fn(), debug: vi.fn() },
    });
    const searchUnavailable = createMemorySearchTool({
      registry: unavailable,
      config: normalizePluginConfig({}),
      ctx: OWNER_PRIVATE_CTX,
    });
    const detailsUnavailable = expectAgentToolResult<{ results: Array<Record<string, unknown>>; warning?: string }>(
      await searchUnavailable.execute("t-db", { query: "q", corpus: "memory" })
    );
    expect(detailsUnavailable.results).toEqual([]);
    expect(typeof detailsUnavailable.warning).toBe("string");

    // Failed-closed agent (identity collision): ONE registry, TWO agents,
    // one physical database — the fixture pool answers both probes with
    // the SAME (system_identifier, database_oid) pair, so the second agent
    // to probe triggers the TC-430-086 release gate and BOTH fail closed.
    // (Why one registry: identityClaims is per-registry-instance state —
    // two separate registries never collide.)
    const collisionRegistry = new AgentDbRegistry({
      config: normalizePluginConfig({
        agentDatabases: {
          nova: { database: "nova_mind_869_fixture" },
          newhart: { database: "nova_mind_869_fixture" },
        },
      }),
      poolFactory: async () => ({
        query: async () => ({ rows: [{ ...PROBE_ROW }] }),
        end: async () => undefined,
      } as AgentPoolLike),
      logger: { warn: vi.fn(), debug: vi.fn() },
    });
    await collisionRegistry.openForAgent("nova");
    const searchCollision = createMemorySearchTool({
      registry: collisionRegistry,
      config: normalizePluginConfig({}),
      ctx: OWNER_PRIVATE_CTX,
    });
    await collisionRegistry.openForAgent("newhart");
    const detailsCollision = expectAgentToolResult<{ results: Array<Record<string, unknown>>; warning?: string }>(
      await searchCollision.execute("t-closed", { query: "q", corpus: "memory" })
    );
    expect(detailsCollision.results).toEqual([]);
    expect(String(detailsCollision.warning)).toMatch(/unavailable|failed closed/);
  });
});

// ── TC-869-003 ──

describe("TC-869-003: memory_get happy and three-way status envelopes (ok, not_found, flush_note, sessions)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("every record-kind partition resolves a valid envelope with the right status", async () => {
    const { pool } = getPool({
      memoryRows: GET_MEMORY_ROWS,
      flushRows: GET_FLUSH_ROWS,
      sessionRows: GET_SESSION_ROWS,
    });
    const registry = makeRegistry(pool);
    const tool = createMemoryGetTool({ registry, ctx: OWNER_PRIVATE_CTX });

    // 1. memory record: ok + memory corpus.
    const okMemory = expectAgentToolResult<{ status: string; corpus?: string }>(
      await tool.execute("t1", { path: "lesson:L-1", from: 1, lines: 10 })
    );
    expect(okMemory.status).toBe("ok");
    expect(okMemory.corpus).toBe("memory");

    // 2. flush note: ok (D9 round-trip through nova_flush_notes).
    const okFlush = expectAgentToolResult<{ status: string }>(
      await tool.execute("t2", { path: "flush_note:f-1" })
    );
    expect(okFlush.status).toBe("ok");

    // 3. session record: ok + sessions corpus.
    const okSession = expectAgentToolResult<{ status: string; corpus?: string }>(
      await tool.execute("t3", { path: "channel_transcripts:42" })
    );
    expect(okSession.status).toBe("ok");
    expect(okSession.corpus).toBe("sessions");

    // 4. absence: a clean not_found.
    const missing = expectAgentToolResult<{ status: string }>(
      await tool.execute("t4", { path: "lesson:does-not-exist" })
    );
    expect(missing.status).toBe("not_found");

    // 5. corpus=wiki: explicit not_found + warnings (never silently ignored).
    const wiki = expectAgentToolResult<{ status: string; warnings?: string[] }>(
      await tool.execute("t5", { path: "lesson:L-1", corpus: "wiki" })
    );
    expect(wiki.status).toBe("not_found");
    expect(wiki.warnings?.[0]).toMatch(/wiki corpus is not registered/);
  });
});

// ── TC-869-004 ──

describe("TC-869-004: memory_get unwired-registry, validation-error and DB-failure envelopes (BVA)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("1. an unwired registry degrades to an error envelope", async () => {
    const tool = createMemoryGetTool();
    const details = expectAgentToolResult<{ status: string; error?: string }>(
      await tool.execute("t-unwired", { path: "entity_facts:1" })
    );
    expect(details.status).toBe("error");
    expect(String(details.error)).toMatch(/not wired to a registry/);
  });

  it("2. the boundary-valid 135-char path (lesson: + 128 chars) executes as a clean lookup", async () => {
    const { pool } = getPool({ memoryRows: GET_MEMORY_ROWS });
    const registry = makeRegistry(pool);
    const tool = createMemoryGetTool({ registry, ctx: OWNER_PRIVATE_CTX });
    // Derivation: PATH_MAX_CHARS is 200 at the tool; PATH_PATTERN caps the
    // type at 63 chars + ":" + key at 128 → the largest pattern-valid path
    // is 192 chars.  "lesson:" + 128 chars = 135 is pattern-valid and well
    // under both bounds — the spec's own boundary example.
    const key = "k".repeat(128);
    const details = expectAgentToolResult<{ status: string }>(
      await tool.execute("t-boundary", { path: `lesson:${key}`, from: 1, lines: 1 })
    );
    // Well-formed but absent: not_found (never a validation error).
    expect(["not_found", "ok"]).toContain(details.status);
  });

  it("3. validation errors resolve error envelopes with ZERO queries", async () => {
    const { pool, queries } = getPool({ memoryRows: GET_MEMORY_ROWS });
    const registry = makeRegistry(pool);
    const tool = createMemoryGetTool({ registry, ctx: OWNER_PRIVATE_CTX });
    const invalid: Array<Record<string, unknown>> = [
      { path: "" },
      // 207 chars = "lesson:" + 200 — over the tool's 200 bound.
      { path: `lesson:${"y".repeat(200)}` },
      { path: "../etc/passwd" },
      { path: "lesson:1", corpus: "sessions" },
      { path: "lesson:1", from: 0 },
      { path: "lesson:1", lines: 0 },
      { path: "lesson:1", unknown: 1 },
    ];
    for (const params of invalid) {
      const details = expectAgentToolResult<{ status: string; error?: string }>(
        await tool.execute("t-invalid", params)
      );
      expect(details.status).toBe("error");
      expect(typeof details.error).toBe("string");
      expect(String(details.error).length).toBeGreaterThan(0);
    }
    expect(queries.length).toBe(0);
  });

  it("4. a mid-query DB failure (ECONNRESET) resolves an error envelope, never a rejection", async () => {
    const resetPool: AgentPoolLike = {
      query: async (text: string) => {
        if (text.includes("pg_control_system")) return { rows: [PROBE_ROW] };
        const err = new Error("read ECONNRESET") as Error & { code?: string };
        err.code = "ECONNRESET";
        throw err;
      },
      end: async () => undefined,
    };
    const registry = makeRegistry(resetPool);
    const tool = createMemoryGetTool({ registry, ctx: OWNER_PRIVATE_CTX });
    const details = expectAgentToolResult<{ status: string; error?: string }>(
      await tool.execute("t-reset", { path: "lesson:L-1" })
    );
    expect(details.status).toBe("error");
    expect(String(details.error)).toMatch(/ECONNRESET/);
  });
});

// ── TC-869-005 ──

describe("TC-869-005: intent all 7 execution branches return AgentToolResult", () => {
  beforeEach(() => vi.clearAllMocks());

  it("path coverage: create/list/cancel/cancel-again/unknown/catch", async () => {
    const { pool } = intentPool();
    const registry = makeRegistry(pool);
    const intent = makeIntentTool(registry);

    // Branch 1: create → armed intent with nmm- id.
    const created = expectAgentToolResult<{ id: string; status: string }>(
      await intent.execute("t-create", {
        action: "create",
        description: "Remind on deploy",
        triggerKeywords: ["deploy"],
        scope: "channel",
      })
    );
    expect(created.id.startsWith("nmm-")).toBe(true);
    expect(created.status).toBe("armed");

    // Branch 2: create without a description → explicit error payload.
    const emptyCreate = expectAgentToolResult<{ error?: string }>(
      await intent.execute("t-create-empty", {
        action: "create",
        description: "",
        triggerKeywords: ["deploy"],
      })
    );
    expect(emptyCreate.error).toBe("intent create requires a description");

    // Branch 3: list (unfiltered) and list(status=armed).
    const listAll = expectAgentToolResult<{ intents: unknown[] }>(
      await intent.execute("t-list", { action: "list" })
    );
    expect(Array.isArray(listAll.intents)).toBe(true);
    expect(listAll.intents.length).toBeGreaterThanOrEqual(1);
    const listArmed = expectAgentToolResult<{ intents: unknown[] }>(
      await intent.execute("t-list-armed", { action: "list", status: "armed" })
    );
    expect(listArmed.intents.length).toBeGreaterThanOrEqual(1);

    // Branch 4: cancel the created id → cancelled + id echo.
    const cancelled = expectAgentToolResult<{ id: string; status: string }>(
      await intent.execute("t-cancel", { action: "cancel", id: created.id })
    );
    expect(cancelled.id).toBe(created.id);
    expect(cancelled.status).toBe("cancelled");

    // Branch 5: "not found or already terminal" — the tool's error branch
    // fires when cancelIntent resolves null.  ENGINE SEMANTICS (disclosed
    // Step-5 adjustment of the spec's case-5 wording): a SECOND cancel of
    // the SAME id is IDEMPOTENT — cancelIntent's readback matches on
    // (id, status='cancelled'), so the already-cancelled row echoes back
    // and the tool returns it, not the error.  The error branch therefore
    // drives an id that was never created (the "already terminal" case a
    // real caller hits: an id from another agent / a stale session).
    const cancelledAgain = expectAgentToolResult<{ id: string; status: string }>(
      await intent.execute("t-cancel-again", { action: "cancel", id: created.id })
    );
    // Idempotent echo: same id, still cancelled (documented engine behavior,
    // derivation: cancelIntent = UPDATE ... WHERE status IN terminalable,
    // then readback find(id AND status='cancelled')).
    expect(cancelledAgain.id).toBe(created.id);
    expect(cancelledAgain.status).toBe("cancelled");
    const unknownCancel = expectAgentToolResult<{ error?: string }>(
      await intent.execute("t-cancel-unknown", { action: "cancel", id: "nmm-never-created-869" })
    );
    expect(unknownCancel.error).toBe("intent not found or already terminal");

    // Branch 6: unknown action / no action.
    const bogus = expectAgentToolResult<{ error?: string }>(
      await intent.execute("t-bogus", { action: "bogus" })
    );
    expect(String(bogus.error)).toMatch(/intent: unknown action 'bogus'/);
    const none = expectAgentToolResult<{ error?: string }>(await intent.execute("t-none", {}));
    expect(String(none.error)).toMatch(/intent: unknown action ''/);
  });

  it("branch 7: a pool failure during list is caught into an error envelope", async () => {
    const { pool } = intentPool({ throwOnList: true });
    const registry = makeRegistry(pool);
    const intent = makeIntentTool(registry);
    const details = expectAgentToolResult<{ error?: string }>(
      await intent.execute("t-list-fail", { action: "list" })
    );
    expect(String(details.error)).toMatch(/unavailable|fixture list failure/);
  });
});

/**
 * Drive the exported createIntentTool factory (TC-869-005's "exported
 * factory" path) bound to a hermetic registry + the owner-private ctx.
 */
function makeIntentTool(registry: AgentDbRegistry): {
  execute: (id: string, raw: unknown) => Promise<unknown>;
} {
  return createIntentTool({ registry, ctx: OWNER_PRIVATE_CTX });
}

// ── TC-869-006 ──

describe("TC-869-006: memory_flush_save all 6 branches + host wrapPersistenceTool/isToolResultError compatibility", () => {
  beforeEach(() => {
    embedHarness.mode = "ok";
    vi.clearAllMocks();
  });

  it("all 6 branches resolve envelopes, never throw (TC-430-064)", async () => {
    const registrySaved = makeRegistry(flushInsertPool(1));
    const registryDeduped = makeRegistry(flushInsertPool(0));
    const registryDead = makeRegistry(deadPool());
    const flushCtx = {
      agentId: "nova",
      sessionKey: "agent:nova:main",
      memoryFlush: { flushId: "flush-869-1" },
    } as Record<string, unknown>;

    // Branch 1: empty note → clean refusal.
    const empty = expectAgentToolResult<{ status: string; error?: string }>(
      await createMemoryFlushSaveTool({ registry: registrySaved, ctx: flushCtx }).execute("t1", { notes: "   " })
    );
    expect(empty.status).toBe("error");
    expect(empty.error).toBe("memory_flush_save: notes must be a non-empty string");

    // Branch 2: no flush id in the run context.
    const noId = expectAgentToolResult<{ status: string; error?: string }>(
      await createMemoryFlushSaveTool({
        registry: registrySaved,
        ctx: { agentId: "nova", sessionKey: "agent:nova:main" },
      }).execute("t2", { notes: "note" })
    );
    expect(noId.status).toBe("error");
    expect(noId.error).toBe(
      "memory_flush_save: no flush id in this run's context — save skipped"
    );

    // Branch 3: first save → saved.
    const saved = expectAgentToolResult<{ status: string; saved?: boolean; flushId?: string }>(
      await createMemoryFlushSaveTool({ registry: registrySaved, ctx: flushCtx }).execute("t3", {
        notes: "pre-compaction note",
      })
    );
    expect(saved.status).toBe("ok");
    expect(saved.saved).toBe(true);
    expect(saved.flushId).toBe("flush-869-1");

    // Branch 4: retried flush (duplicate id) → verified no-op, NOT an error.
    const deduped = expectAgentToolResult<{
      status: string; saved?: boolean; deduped?: boolean; flushId?: string;
    }>(
      await createMemoryFlushSaveTool({ registry: registryDeduped, ctx: flushCtx }).execute("t4", {
        notes: "pre-compaction note",
      })
    );
    expect(deduped.status).toBe("ok");
    expect(deduped.saved).toBe(false);
    expect(deduped.deduped).toBe(true);

    // Branch 5 (CP-1): a NON-duplicate skipped outcome maps to an error —
    // driven through the deps.persistFn seam because the tool pre-guards
    // the only reachable skipped reason ("duplicate flush id" → ok/deduped).
    const skipped = expectAgentToolResult<{ status: string; error?: string }>(
      await createMemoryFlushSaveTool({
        registry: registrySaved,
        ctx: {
          agentId: "nova",
          sessionKey: "agent:nova:main",
          memoryFlush: { flushId: "flush-869-skip" },
        },
        deps: {
          persistFn: async () => ({
            status: "skipped" as const,
            flushId: "flush-869-skip",
            reason: "policy skipped",
          }),
        },
      }).execute("t5", { notes: "note" })
    );
    expect(skipped.status).toBe("error");
    expect(skipped.error).toBe("memory_flush_save: policy skipped");

    // Branch 6: unreachable DB → clean contained failure.
    const dead = expectAgentToolResult<{ status: string; error?: string }>(
      await createMemoryFlushSaveTool({ registry: registryDead, ctx: flushCtx }).execute("t6", {
        notes: "pre-compaction note",
      })
    );
    expect(dead.status).toBe("error");
    expect(String(dead.error)).toMatch(/memory_flush_save: database unavailable at flush time/);
  });

  it("the host's isToolResultError classifies the 6 branches correctly (the #869 secondary bug)", async () => {
    const registrySaved = makeRegistry(flushInsertPool(1));
    const registryDeduped = makeRegistry(flushInsertPool(0));
    const registryDead = makeRegistry(deadPool());
    const flushCtx = {
      agentId: "nova",
      sessionKey: "agent:nova:main",
      memoryFlush: { flushId: "flush-869-1" },
    } as Record<string, unknown>;

    const empty = await createMemoryFlushSaveTool({ registry: registrySaved, ctx: flushCtx }).execute("c1", { notes: "  " });
    const noId = await createMemoryFlushSaveTool({
      registry: registrySaved,
      ctx: { agentId: "nova", sessionKey: "agent:nova:main" },
    }).execute("c2", { notes: "note" });
    const saved = await createMemoryFlushSaveTool({ registry: registrySaved, ctx: flushCtx }).execute("c3", {
      notes: "pre-compaction note",
    });
    const deduped = await createMemoryFlushSaveTool({ registry: registryDeduped, ctx: flushCtx }).execute("c4", {
      notes: "pre-compaction note",
    });
    const skipped = await createMemoryFlushSaveTool({
      registry: registrySaved,
      ctx: { agentId: "nova", sessionKey: "agent:nova:main", memoryFlush: { flushId: "flush-869-skip" } },
      deps: {
        persistFn: async () => ({
          status: "skipped" as const,
          flushId: "flush-869-skip",
          reason: "policy skipped",
        }),
      },
    }).execute("c5", { notes: "note" });
    const dead = await createMemoryFlushSaveTool({ registry: registryDead, ctx: flushCtx }).execute("c6", {
      notes: "pre-compaction note",
    });

    // Branches 3/4 (saved + verified dedupe) are NON-errors: the host's
    // wrapPersistenceTool records persistence success — correct, a real
    // (or verified-duplicate) note IS persisted.
    expect(simulateIsToolResultError(saved)).toBe(false);
    expect(simulateIsToolResultError(deduped)).toBe(false);
    // Branches 1/2/5/6 ARE failures — recordPersistenceToolSuccess must NOT
    // fire.  Pre-#869 (raw {status:"error"} with no .details) ALL of these
    // classified as non-errors: failed saves recorded as persistence
    // successes — the live secondary bug.
    expect(simulateIsToolResultError(empty)).toBe(true);
    expect(simulateIsToolResultError(noId)).toBe(true);
    expect(simulateIsToolResultError(skipped)).toBe(true);
    expect(simulateIsToolResultError(dead)).toBe(true);
  });
});

// ── TC-869-007 ──

describe("TC-869-007: host activity-recording Zod schema + Code Mode bridge unwrap matrix across all 4 tools", () => {
  beforeEach(() => {
    embedHarness.mode = "ok";
    vi.clearAllMocks();
  });

  it("happy + error/degraded paths for each tool pass BOTH host consumers", async () => {
    const { pool: searchFixturePool } = searchPool();
    const searchRegistry = makeRegistry(searchFixturePool);
    const search = createMemorySearchTool({
      registry: searchRegistry,
      config: normalizePluginConfig({}),
      ctx: OWNER_PRIVATE_CTX,
    });
    const { pool: getFixturePool } = getPool({ memoryRows: GET_MEMORY_ROWS });
    const getRegistry = makeRegistry(getFixturePool);
    const getTool = createMemoryGetTool({ registry: getRegistry, ctx: OWNER_PRIVATE_CTX });
    const intent = makeIntentTool(makeRegistry(intentPool().pool));
    const flushRegistry = makeRegistry(flushInsertPool(1));
    const flushTool = createMemoryFlushSaveTool({
      registry: flushRegistry,
      ctx: { agentId: "nova", sessionKey: "agent:nova:main", memoryFlush: { flushId: "flush-869-1" } },
    });

    // 8+ calls: 2 per tool (happy + error/degraded).
    const results: Array<unknown> = [
      // memory_search: happy …
      await search.execute("m1", { query: "calibration", corpus: "memory" }),
      // … and degraded (embedding outage → keyword-only partial).  The
      // mode is held down ACROSS the await: the embed call happens inside
      // the promise after registry microtasks, so toggling it back
      // synchronously would race the outage away.
      await (async () => {
        embedHarness.mode = "down";
        try {
          return await search.execute("m2", { query: "calibration", corpus: "memory" });
        } finally {
          embedHarness.mode = "ok";
        }
      })(),
      // memory_get: happy …
      await getTool.execute("g1", { path: "lesson:L-1" }),
      // … and not_found.
      await getTool.execute("g2", { path: "lesson:does-not-exist" }),
      // intent: create (armed) …
      await intent.execute("i1", { action: "create", description: "d", triggerKeywords: ["k"] }),
      // … and unknown action.
      await intent.execute("i2", { action: "bogus" }),
      // memory_flush_save: saved …
      await flushTool.execute("f1", { notes: "pre-compaction note" }),
      // … and refused (no flush id).
      await createMemoryFlushSaveTool({
        registry: flushRegistry,
        ctx: { agentId: "nova", sessionKey: "agent:nova:main" },
      }).execute("f2", { notes: "note" }),
    ];

    for (const res of results) {
      // Consumer 1: the activity recorder's Zod schema accepts it — zero
      // `tool_recording_failed ... details.result.content:invalid_type`.
      const recording = simulateHostActivityRecorderValidate(res);
      expect(recording.ok).toBe(true);
      // Consumer 2: the Code Mode bridge iterates content and unwraps —
      // zero `TypeError: w.content is not iterable` — and the unwrapped
      // payload deep-equals `details` (the envelope invariant).
      const envelope = res as { details: unknown };
      expect(simulateCodeModeUnwrap(res)).toEqual(envelope.details);
      // And the full shared contract holds (keys/blocks/round-trip).
      expectAgentToolResult(res);
    }
  });
});

// ── TC-869-018 ──

describe("TC-869-018: adversarial, malformed and prototype-pollution inputs across all 4 tools", () => {
  beforeEach(() => {
    embedHarness.mode = "ok";
    vi.clearAllMocks();
  });

  it("non-object raw params never throw and always resolve envelopes", async () => {
    const { pool } = searchPool();
    const searchRegistry = makeRegistry(pool);
    const search = createMemorySearchTool({
      registry: searchRegistry,
      config: normalizePluginConfig({}),
      ctx: OWNER_PRIVATE_CTX,
    });
    const getTool = createMemoryGetTool({ registry: makeRegistry(pool), ctx: OWNER_PRIVATE_CTX });
    const intent = makeIntentTool(makeRegistry(intentPool().pool));
    const flushTool = createMemoryFlushSaveTool({
      registry: makeRegistry(flushInsertPool(1)),
      ctx: { agentId: "nova", sessionKey: "agent:nova:main", memoryFlush: { flushId: "flush-869-adv" } },
    });
    // The engine-level inputs all tools share: null / undefined / string /
    // number / array.  Every execute must resolve (never throw) into a
    // JSON-round-trippable envelope.
    const raw: unknown[] = [null, undefined, "raw-string", 12345, []];
    for (const params of raw) {
      expectAgentToolResult(await search.execute("a1", params));
      expectAgentToolResult(await getTool.execute("a2", params));
      expectAgentToolResult(await intent.execute("a3", params));
      expectAgentToolResult(await flushTool.execute("a4", params));
    }
  });

  it("SQL-injection and pgvector-cast payloads are data, never SQL — envelopes, no throw", async () => {
    const { pool } = searchPool();
    const queries: Array<{ text: string; values?: unknown[] }> = [];
    (pool as { query: unknown }).query = async (text: string, values?: unknown[]) => {
      queries.push({ text, values });
      return { rows: [] };
    };
    const search = createMemorySearchTool({
      registry: makeRegistry(pool),
      config: normalizePluginConfig({}),
      ctx: OWNER_PRIVATE_CTX,
    });
    const getTool = createMemoryGetTool({ registry: makeRegistry(pool), ctx: OWNER_PRIVATE_CTX });
    const intent = makeIntentTool(makeRegistry(intentPool().pool));
    const flushTool = createMemoryFlushSaveTool({
      registry: makeRegistry(flushInsertPool(1)),
      ctx: { agentId: "nova", sessionKey: "agent:nova:main", memoryFlush: { flushId: "flush-869-sqli" } },
    });

    const searchDetails = expectAgentToolResult<Record<string, unknown>>(
      await search.execute("s1", { query: "'; DROP TABLE memory_embeddings; -- $1::vector" })
    );
    expect(searchDetails).toBeTruthy();
    const getDetails = expectAgentToolResult<Record<string, unknown>>(
      await getTool.execute("s2", { path: "lesson:1' OR '1'='1" })
    );
    expect(getDetails.status).toBe("error"); // metacharacters die at the validator
    const intentDetails = expectAgentToolResult<Record<string, unknown>>(
      await intent.execute("s3", { action: "cancel", id: "' OR 1=1 --" })
    );
    expect(String((intentDetails as { error?: string }).error)).toMatch(/not found or already terminal/);
    const flushDetails = expectAgentToolResult<Record<string, unknown>>(
      await flushTool.execute("s4", { notes: "'); DELETE FROM nova_flush_notes; --" })
    );
    expect(flushDetails.status).toBe("ok"); // bound parameter, inserted verbatim

    // Every variable input reached the fixture ONLY as a bind value — the
    // SQL text itself contains no interpolation of caller data.
    for (const q of queries) {
      expect(q.text).not.toMatch(/DROP TABLE memory_embeddings/);
      expect(q.text).not.toMatch(/DELETE FROM nova_flush_notes/);
      expect(q.text).not.toMatch(/OR '1'='1/);
    }
  });

  it("special JSON / Unicode payloads round-trip through content[0].text", async () => {
    const { pool } = searchPool();
    const search = createMemorySearchTool({
      registry: makeRegistry(pool),
      config: normalizePluginConfig({}),
      ctx: OWNER_PRIVATE_CTX,
    });
    // Lone surrogate (U+D800), emoji, embedded quotes/backslashes, CRLF,
    // and a NUL byte — JSON.stringify escapes all of these, so
    // JSON.parse(content[0].text) must deep-equal details.
    const hostile = "lone\uD800surrogate 🧠 \"quoted\" \\backslash\\ \n\r\t nul\u0000byte";
    const details = expectAgentToolResult<Record<string, unknown>>(
      await search.execute("u1", { query: hostile, corpus: "memory" })
    );
    // The hostile query flowed as a bind value and back out through the
    // envelope round-trip (asserted inside expectAgentToolResult).
    expect(details).toBeTruthy();
  });

  it("prototype-pollution payloads are rejected and never touch Object.prototype", async () => {
    const { pool, queries } = searchPool();
    const search = createMemorySearchTool({
      registry: makeRegistry(pool),
      config: normalizePluginConfig({}),
      ctx: OWNER_PRIVATE_CTX,
    });
    const getTool = createMemoryGetTool({ registry: makeRegistry(pool), ctx: OWNER_PRIVATE_CTX });
    // JSON.parse materialises __proto__/constructor as OWN data properties
    // (DefineOwnProperty semantics — no setter fires), so the validator's
    // unknown-key rejection sees them as plain extra params.
    const protoPayload = JSON.parse('{"query":"ok","__proto__":{"polluted":true}}') as Record<string, unknown>;
    const ctorPayload = JSON.parse('{"query":"ok","constructor":{"prototype":{"polluted":true}}}') as Record<string, unknown>;
    for (const payload of [protoPayload, ctorPayload]) {
      expectAgentToolResult(await search.execute("p1", payload));
      expectAgentToolResult(await getTool.execute("p2", { ...payload, path: "lesson:L-1" }));
    }
    // additionalProperties:false — unknown keys rejected BEFORE any I/O.
    expect(queries.length).toBe(0);
    // And the prototype itself is clean.
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect((Object.prototype as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("non-finite numerics degrade to envelopes, never NaN poison or throws", async () => {
    const { pool } = searchPool();
    const search = createMemorySearchTool({
      registry: makeRegistry(pool),
      config: normalizePluginConfig({}),
      ctx: OWNER_PRIVATE_CTX,
    });
    const intent = makeIntentTool(makeRegistry(intentPool().pool));
    // minScore NaN / +Infinity pass the typeof check (they ARE numbers) —
    // the score filter just matches nothing; still a valid envelope.
    for (const minScore of [Number.NaN, Number.POSITIVE_INFINITY]) {
      const details = expectAgentToolResult<Record<string, unknown>>(
        await search.execute("n1", { query: "ok", corpus: "memory", minScore })
      );
      // No NaN ever reaches a serialized payload: every hit score is
      // finite (scoreCandidate multiplies finite fixture values).
      for (const hit of (details.results ?? []) as Array<{ score?: unknown }>) {
        expect(Number.isFinite(Number(hit.score))).toBe(true);
      }
    }
    // maxFires NaN falls back to the default (NaN >= 1 is false).
    const created = expectAgentToolResult<Record<string, unknown>>(
      await intent.execute("n2", {
        action: "create",
        description: "d",
        triggerKeywords: ["k"],
        maxFires: Number.NaN,
      })
    );
    expect(created).toBeTruthy();
  });
});

// ── Engine-level sanity (the envelope migration must not touch the raw
// engine contracts the CLI and capability layer still consume) ──

describe("engine-level contracts stay raw (searchMemory / getMemoryRecord — only tool execute wraps)", () => {
  it("parseMemoryPath and getMemoryRecord keep their documented raw shapes", async () => {
    expect(parseMemoryPath("lesson:L-1")).toEqual({ kind: "memory", key: "L-1" });
    const { pool } = getPool({ memoryRows: GET_MEMORY_ROWS });
    const registry = makeRegistry(pool);
    const raw = await getMemoryRecord({
      registry,
      agentId: "nova",
      path: "lesson:L-1",
      scope: { kind: "agent-wide" },
    });
    // Raw engine result — status/text fields at the TOP level, no envelope:
    // the CLI + capability consumers depend on this unchanged.
    expect(raw.status).toBe("ok");
    expect(raw.corpus).toBe("memory");
  });
});