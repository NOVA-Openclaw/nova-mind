import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * #869 (disclosed assertion-edit helper): unwrap the host's AgentToolResult
 * envelope — { content: [{ type: "text", text }], details } — from a tool
 * execute() result.  Asserts the full host contract (exactly the two keys,
 * iterable non-empty text blocks, JSON round-trip deep-equals details) so
 * migrated assertions still run against the real payload.  Mirrors
 * TEST-CASES-ISSUE-869.md §3.
 */
function expectAgentToolResult<T extends Record<string, unknown>>(res: unknown): T {
  expect(res).toBeTruthy();
  expect(typeof res).toBe("object");
  const envelope = res as { content?: unknown; details?: unknown };
  expect(Object.keys(envelope).sort()).toEqual(["content", "details"]);
  expect(Array.isArray(envelope.content)).toBe(true);
  const blocks = [...(envelope.content as Array<{ type: unknown; text: unknown }>)];
  expect(blocks.length).toBeGreaterThanOrEqual(1);
  expect(blocks[0].type).toBe("text");
  expect(typeof blocks[0].text).toBe("string");
  const parsed = JSON.parse(blocks[0].text as string);
  expect(parsed).toEqual(envelope.details);
  return envelope.details as T;
}

/**
 * C6a unit tests: memory_get — path validation, deterministic rendering,
 * windowing, audience scoping and status semantics — hermetic (recording
 * fake pools).  Per the dc8d81d lesson, every SQL path here ALSO runs
 * against the real DDL in the C6b live suite (nova_mind_430_c6_*).
 *
 * Fixture-value derivations (all literals explained):
 * - Paths "lesson:L-9x"/"entity_fact:EF-42"/"channel_transcripts:901" —
 *   the C5 fixtures' shapes so search→get round-trip fixtures share one
 *   vocabulary; 901 mirrors the c5a session row id.
 * - Rendered header lines: MEMORY_HEADER_LINES/SESSION_HEADER_LINES = 4
 *   (type/id/created/confidence and session/timestamp/role/source) — the
 *   constants the deterministic layout pins; tests assert against them
 *   rather than magic 4s.
 * - from/lines windows (2,3) and (5,2) — small windows that straddle the
 *   header/content boundary so truncation and nextFrom are exercised.
 * - Traversal payloads "../../etc/passwd", "/etc/passwd", "..\\windows",
 *   "a:b'; DROP TABLE x;--" — the classic TC-430-099/100 probe shapes;
 *   all must die at the validator with ZERO pool queries.
 */

import {
  getMemoryRecord,
  parseMemoryPath,
  renderMemoryRecord,
  renderSessionRecord,
  sliceRenderedLines,
  MEMORY_HEADER_LINES,
  DEFAULT_GET_LINES,
  AgentDbRegistry,
  normalizePluginConfig,
  type AgentPoolLike,
  type PoolFactory,
} from "../src/index.ts";

/** Recording fake pool serving memory + session lookups. */
function getPool(options: {
  memoryRows?: Array<Record<string, unknown>>;
  sessionRows?: Array<Record<string, unknown>>;
}): { pool: AgentPoolLike; queries: Array<{ text: string; values?: unknown[] }> } {
  const queries: Array<{ text: string; values?: unknown[] }> = [];
  const pool: AgentPoolLike = {
    query: async (text: string, values?: unknown[]) => {
      queries.push({ text, values });
      if (text.includes("pg_control_system")) {
        return { rows: [{ database: "x", system_identifier: "1", database_oid: "1", vector_ext: 1 }] };
      }
      if (text.includes("FROM memory_embeddings")) {
        // Emulate the unique-index lookup: match (source_type, source_id).
        const [type, id] = values as [string, string];
        return {
          rows: (options.memoryRows ?? []).filter(
            (row) => String(row.source_type) === type && String(row.source_id) === id
          ),
        };
      }
      if (text.includes("channel_transcripts")) {
        const [id] = values as [number];
        return { rows: (options.sessionRows ?? []).filter((row) => Number(row.id) === id) };
      }
      return { rows: [] };
    },
    end: vi.fn(async () => undefined),
  };
  return { pool, queries };
}

function makeRegistry(pool: AgentPoolLike): AgentDbRegistry {
  const factory: PoolFactory = async () => pool;
  return new AgentDbRegistry({
    config: normalizePluginConfig({ agentDatabases: { nova: { database: "nova_memory" } } }),
    poolFactory: factory,
    logger: { warn: vi.fn(), debug: vi.fn() },
  });
}

const MEMORY_ROWS = [
  {
    source_type: "lesson",
    source_id: "L-9x",
    created_at: "2026-12-01T00:00:00Z",
    confidence: 0.9,
    content: "first content line\nsecond content line\nthird content line",
  },
];
const SESSION_ROWS = [
  {
    id: "901",
    session_key: "agent:nova:discord:channel:AAA",
    timestamp: "2026-12-01T00:00:00Z",
    role: "user",
    content: "session transcript hit about topic q",
  },
];

const AGENT_WIDE = { kind: "agent-wide" } as const;

describe("nova-mind-memory C6a: memory_get (TC-430-093/094/095/098/099/100/102)", () => {
  beforeEach(() => vi.clearAllMocks());

  // ── TC-430-095 (unit half): the path scheme parses every record type ──
  it("TC-430-095: parseMemoryPath accepts memory source types and channel_transcripts ids", () => {
    expect(parseMemoryPath("lesson:L-9x")).toEqual({ kind: "memory", key: "L-9x" });
    expect(parseMemoryPath("entity_fact:EF-42")).toEqual({ kind: "memory", key: "EF-42" });
    expect(parseMemoryPath("agent_chat:AC-7")).toEqual({ kind: "memory", key: "AC-7" });
    expect(parseMemoryPath("channel_transcripts:901")).toEqual({
      kind: "sessions",
      key: "901",
      id: 901,
    });
    // Open source-type set: well-formed unknown types are lookups, not
    // validation guesses — absence resolves to not_found later.
    expect(parseMemoryPath("psychic_type:xyz")).toEqual({ kind: "memory", key: "xyz" });
  });

  // ── TC-430-099/100 (get half): traversal and injection die before ANY I/O ──
  it("TC-430-099: file-like and traversal paths are rejected with zero queries", async () => {
    const { pool, queries } = getPool({});
    const registry = makeRegistry(pool);
    const payloads = [
      "../../etc/passwd",
      "/etc/passwd",
      "..\\windows\\system32",
      "memory/../../secrets",
      "a:b\0c",
      "",
    ];
    for (const path of payloads) {
      await expect(
        getMemoryRecord({ registry, agentId: "nova", path, scope: AGENT_WIDE })
      ).resolves.toMatchObject({ status: "error" });
    }
    // ZERO queries: the validator fires before any pool or filesystem I/O.
    expect(queries.length).toBe(0);
  });

  it("TC-430-100 (get half): injection payloads are data, never SQL", async () => {
    const { pool, queries } = getPool({});
    const registry = makeRegistry(pool);

    // Metacharacter payloads (quotes, semicolons, spaces) die at the
    // validator — before ANY query — with a clean error.  Note
    // "x:UNION--SELECT" is deliberately NOT here: dashes are legal path
    // characters, so it passes the shape regex and is covered by the
    // bound-parameter case below — exactly the data-vs-SQL distinction.
    for (const path of ["x:y'; DROP TABLE memory_embeddings;--", "x:1 OR '1'='1"]) {
      const result = await getMemoryRecord({ registry, agentId: "nova", path, scope: AGENT_WIDE });
      expect(result).toMatchObject({ status: "error" });
    }
    expect(queries.length).toBe(0);

    // A metacharacter-FREE but SQL-word-shaped value passes the shape
    // regex and reaches the database ONLY as a bind parameter — if the
    // table name or path were ever interpolated, this is the token that
    // would break out.
    const result = await getMemoryRecord({
      registry, agentId: "nova", path: "x:DROP_TABLE", scope: AGENT_WIDE,
    });
    expect(result.status).toBe("not_found");
    const lookup = queries.find((q) => q.text.includes("FROM memory_embeddings"));
    expect(lookup?.values?.[0]).toBe("x");
    expect(lookup?.values?.[1]).toBe("DROP_TABLE");
  });

  // ── TC-430-093: status semantics, windowing, truncation, continuation ──
  it("TC-430-093: ok renders a deterministic block; from/lines window with nextFrom", async () => {
    const { pool } = getPool({ memoryRows: MEMORY_ROWS });
    const registry = makeRegistry(pool);

    const full = await getMemoryRecord({
      registry, agentId: "nova", path: "lesson:L-9x", scope: AGENT_WIDE,
    });
    expect(full.status).toBe("ok");
    expect(full.corpus).toBe("memory");
    // Deterministic layout: header lines, then content lines.
    const lines = String(full.text).split("\n");
    expect(lines.slice(0, MEMORY_HEADER_LINES)).toEqual([
      "[type]: lesson",
      "[id]: L-9x",
      "[created]: 2026-12-01T00:00:00Z",
      "[confidence]: 0.9",
    ]);
    expect(lines.slice(MEMORY_HEADER_LINES)).toEqual([
      "first content line",
      "second content line",
      "third content line",
    ]);
    expect(full.truncated).toBe(false);

    // Window straddling the header/content boundary.
    const windowed = await getMemoryRecord({
      registry, agentId: "nova", path: "lesson:L-9x", from: 2, lines: 3, scope: AGENT_WIDE,
    });
    expect(windowed.from).toBe(2);
    expect(windowed.lines).toBe(3);
    expect(windowed.truncated).toBe(true);
    expect(windowed.nextFrom).toBe(5);
    expect(String(windowed.text).split("\n")).toEqual([
      "[id]: L-9x",
      "[created]: 2026-12-01T00:00:00Z",
      "[confidence]: 0.9",
    ]);
  });

  it("TC-430-098: an unknown well-formed path returns a clean not_found", async () => {
    const { pool } = getPool({ memoryRows: MEMORY_ROWS });
    const registry = makeRegistry(pool);
    const result = await getMemoryRecord({
      registry, agentId: "nova", path: "entity_facts:999999999", scope: AGENT_WIDE,
    });
    expect(result.status).toBe("not_found");
    expect(result.error).toBeUndefined();
  });

  // ── TC-430-102 (get half): corpus filter honoured or rejected, never ignored ──
  it("TC-430-102: corpus=memory excludes session paths; corpus=wiki is explicit; sessions rejected at the schema layer", async () => {
    const { pool } = getPool({ memoryRows: MEMORY_ROWS, sessionRows: SESSION_ROWS });
    const registry = makeRegistry(pool);

    const excluded = await getMemoryRecord({
      registry, agentId: "nova", path: "channel_transcripts:901", corpus: "memory", scope: AGENT_WIDE,
    });
    expect(excluded.status).toBe("not_found");
    expect(excluded.warnings?.[0]).toMatch(/excludes session transcript/);

    const wiki = await getMemoryRecord({
      registry, agentId: "nova", path: "lesson:L-9x", corpus: "wiki", scope: AGENT_WIDE,
    });
    expect(wiki.status).toBe("not_found");
    expect(wiki.warnings?.[0]).toMatch(/wiki corpus is not registered/);

    const all = await getMemoryRecord({
      registry, agentId: "nova", path: "lesson:L-9x", corpus: "all", scope: AGENT_WIDE,
    });
    expect(all.status).toBe("ok");

    // The TOOL schema rejects corpus=sessions outright (TC-430-102's
    // schema-layer requirement) — asserted against the exported schema.
    const { createMemoryGetTool } = await import("../src/tools.js");
    const tool = createMemoryGetTool();
    const schema = tool.parameters as { properties: { corpus: { enum: string[] } } };
    expect(schema.properties.corpus.enum).toEqual(["memory", "wiki", "all"]);
  });

  // ── Audience scoping (C4 rules, get-side) ──
  it("a conversation scope cannot read the memory corpus (v1 decision) nor another conversation's session row", async () => {
    const { pool } = getPool({ memoryRows: MEMORY_ROWS, sessionRows: SESSION_ROWS });
    const registry = makeRegistry(pool);

    // Memory record under a conversation scope: denied with a warning.
    const memory = await getMemoryRecord({
      registry, agentId: "nova", path: "lesson:L-9x",
      scope: { kind: "conversation", sessionKey: "agent:nova:discord:channel:AAA" },
    });
    expect(memory.status).toBe("not_found");
    expect(memory.warnings?.[0]).toMatch(/not in this conversation's scope/);

    // Own-conversation session row: readable.
    const own = await getMemoryRecord({
      registry, agentId: "nova", path: "channel_transcripts:901",
      scope: { kind: "conversation", sessionKey: "agent:nova:discord:channel:AAA" },
    });
    expect(own.status).toBe("ok");
    expect(String(own.text)).toContain("session transcript hit");

    // Another conversation's row: clean not_found — existence not leaked.
    const foreign = await getMemoryRecord({
      registry, agentId: "nova", path: "channel_transcripts:901",
      scope: { kind: "conversation", sessionKey: "agent:nova:discord:channel:BBB" },
    });
    expect(foreign.status).toBe("not_found");
    expect(foreign.warnings).toBeUndefined(); // indistinguishable from absence
  });

  // ── D7 (QA step-6 defect #7): byte/hash-level parity for the SAME
  // record with EVERY optional field co-present, rendered twice —
  // content-identity was already covered; byte-identical output across
  // two render calls is the specific gap.  Hash + byte comparison.
  it("D7: the same record with ALL optional fields present renders BYTE-IDENTICALLY twice", () => {
    const full = {
      source_type: "lesson",
      source_id: "L-d7-full",
      created_at: "2026-12-05T00:00:00.000Z",
      confidence: 0.87,
      content: "line one\nmiddle line with punctuation: — and emoji 🧠\nfinal line",
    };
    const first = renderMemoryRecord(full);
    const second = renderMemoryRecord(full);
    // BYTE parity, not just deep equality: join the rendered lines and
    // compare the exact bytes + a content hash.
    const firstBytes = Buffer.from(first.join("\n"), "utf8");
    const secondBytes = Buffer.from(second.join("\n"), "utf8");
    expect(firstBytes.equals(secondBytes)).toBe(true);
    expect(firstBytes.length).toBe(secondBytes.length);
    const { createHash } = require("node:crypto") as typeof import("node:crypto");
    expect(createHash("sha256").update(firstBytes).digest("hex")).toBe(
      createHash("sha256").update(secondBytes).digest("hex")
    );
    // All optional fields actually rendered (the fixture is not
    // accidentally exercising the empty-string fallbacks).
    expect(first[0]).toBe("[type]: lesson");
    expect(first[1]).toBe("[id]: L-d7-full");
    expect(first[2]).toBe("[created]: 2026-12-05T00:00:00.000Z");
    expect(first[3]).toBe("[confidence]: 0.87");
    expect(first[4]).toBe("line one");
  });

  // ── Deterministic rendering helpers (Q2) ──
  it("rendering is byte-stable: same row, same output; sliceRenderedLines carries defaults", () => {
    const row = MEMORY_ROWS[0];
    expect(renderMemoryRecord(row)).toEqual(renderMemoryRecord(row));
    expect(renderMemoryRecord(row).length).toBe(MEMORY_HEADER_LINES + 3);

    const session = renderSessionRecord(SESSION_ROWS[0]);
    expect(session[0]).toBe("[session]: agent:nova:discord:channel:AAA");
    expect(session[3]).toBe("[source]: channel_transcripts:901");

    // Defaults: from=1, DEFAULT_GET_LINES window.
    const sliced = sliceRenderedLines(["a", "b", "c"], undefined, undefined);
    expect(sliced.from).toBe(1);
    expect(sliced.lines).toBe(3);
    expect(sliced.truncated).toBe(false);
    expect(DEFAULT_GET_LINES).toBe(50);
    // Out-of-range windows are empty but well-formed.
    const past = sliceRenderedLines(["a"], 99, 5);
    expect(past.text).toBe("");
    expect(past.lines).toBe(0);
    expect(past.truncated).toBe(false);
  });

  it("TC-430-096/097 (unit half): search-returned paths resolve to the same rows, including non-top hits", async () => {
    const rows = [
      { source_type: "lesson", source_id: "A", created_at: "t1", confidence: 1, content: "alpha record" },
      { source_type: "lesson", source_id: "B", created_at: "t2", confidence: 1, content: "beta record" },
      { source_type: "lesson", source_id: "C", created_at: "t3", confidence: 1, content: "gamma record" },
    ];
    const { pool } = getPool({ memoryRows: rows });
    const registry = makeRegistry(pool);
    // Every ranked position — not just the top hit — must round-trip.
    for (const row of rows) {
      const result = await getMemoryRecord({
        registry, agentId: "nova", path: `${row.source_type}:${row.source_id}`, scope: AGENT_WIDE,
      });
      expect(result.status).toBe("ok");
      expect(String(result.text)).toContain(String(row.content));
    }
  });
});

describe("C5-verify LOW finding: string parameter maxLength bounds", () => {
  it("oversized query and path are rejected before any I/O", async () => {
    const { createMemorySearchTool, createMemoryGetTool } = await import("../src/tools.js");
    const { pool, queries } = getPool({});
    const registry = makeRegistry(pool);
    const search = createMemorySearchTool({ registry, config: normalizePluginConfig({}) });
    // 2001 chars — one over the documented bound.
    const oversized = "x".repeat(2001);
    // #869 (disclosed assertion edit): unwrap the { content, details } envelope
    // first, then keep every original domain assertion on `details`.
    const searchDetails = expectAgentToolResult<{
      results: unknown[];
      corpusOutcomes: Record<string, unknown>;
      warning?: string;
    }>(await search.execute("t", { query: oversized }));
    expect(String(searchDetails.warning)).toMatch(/exceeds 2000 characters/);

    const got = createMemoryGetTool({ registry });
    const longPath = `lesson:${"y".repeat(300)}`;
    const getDetails = expectAgentToolResult<{ status: string; error?: string }>(
      await got.execute("t", { path: longPath })
    );
    expect(getDetails.status).toBe("error");
    expect(String(getDetails.error)).toMatch(/exceeds 200 characters|does not address/);

    // ZERO queries issued: both rejections fired before any pool I/O
    // (parseMemoryPath's 200-char class check and the tool-side bound).
    expect(queries.length).toBe(0);
  });
});
