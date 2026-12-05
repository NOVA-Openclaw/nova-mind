/**
 * Unit tests for bootstrap-context hook handler internals.
 *
 * Covers the two cheap gaps flagged in QA desk review for nova-mind#488:
 *   TC-19: synchronous getPool() constructor throw is caught in loadFromDatabase()
 *   TC-02: pg-env.ts import failure with no override keeps the hardcoded fallback config
 *
 * Also covers nova-mind#640: the pool must have an 'error' listener attached
 * at construction time so an idle-client error (e.g. a postgres restart)
 * does not hit Node's unhandled-'error'-event default (throw / process exit).
 *
 * Run: npx tsx --test cognition/focus/bootstrap-context/hook/handler.test.ts
 */

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";

const FALLBACK_CONFIG = {
  host: "localhost",
  port: 5432,
  database: "nova_memory",
  user: os.userInfo().username,
};

function makeTempHome(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "bootstrap-handler-test-"));
}

describe("TC-19: loadFromDatabase catches synchronous getPool() throw", { concurrency: false }, () => {
  it("returns { ok: false, files: [] } when the Pool constructor throws", async () => {
    const { __testing } = await import("./handler.ts?tc=19");

    __testing.setPoolConstructor(
      class {
        constructor() {
          throw new Error("synchronous pool death");
        }
      } as unknown as new (...args: any[]) => any,
    );

    const result = await __testing.loadFromDatabase("scout");
    assert.deepStrictEqual(result, { ok: false, files: [] });
  });
});

describe("nova-mind#640: pool 'error' event does not crash the process", { concurrency: false }, () => {
  it("getPool() attaches an 'error' listener so an idle-client error is swallowed, not thrown", async () => {
    const { __testing } = await import("./handler.ts?tc=640");

    // Minimal stand-in for pg.Pool: a real EventEmitter so we can exercise
    // Node's actual unhandled-'error' semantics. If getPool() does not
    // attach a listener, emitting 'error' below throws synchronously and
    // fails this test (mirroring the real crash: unhandled 'error' ->
    // throw -> process exit).
    class FakePool extends EventEmitter {
      constructor(_config: unknown) {
        super();
      }
    }

    __testing.setPoolConstructor(
      FakePool as unknown as new (...args: any[]) => any,
    );
    __testing.resetPool();

    const pool = __testing.getPool();

    // This is the actual regression check: with no listener attached,
    // EventEmitter#emit('error', ...) throws the emitted error synchronously
    // when there are zero listeners. assert.doesNotThrow proves the fix.
    assert.doesNotThrow(() => {
      (pool as unknown as EventEmitter).emit(
        "error",
        new Error("terminating connection due to administrator command"),
      );
    });
  });
});

describe("TC-02: pg-env.ts unavailable with no override uses hardcoded fallback", { concurrency: false }, () => {
  let tmpHome: string;
  let originalHome: string | undefined;

  before(() => {
    originalHome = process.env.HOME;
    tmpHome = makeTempHome();
    process.env.HOME = tmpHome;
  });

  after(() => {
    if (originalHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = originalHome;
    }
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  it("keeps the literal fallback pgConfig when pg-env.ts cannot be loaded", async () => {
    const { __testing } = await import("./handler.ts?tc=02");
    assert.deepStrictEqual(__testing.getPgConfig(), FALLBACK_CONFIG);
  });
});

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// nova-mind#850 focus subagent bootstrap (SE #1572, test-design-v3 FINAL)
// ---------------------------------------------------------------------------

const SUBAGENT_KEY = "agent:nova:subagent:9f8e7d6c-1111-4222-8333-444455556666";
const MAIN_KEY = "agent:nova:discord:channel:15047";

const FOCUS_SPAWNING_ROW = {
  filename: "FOCUS_SPAWNING.md",
  content: "how to spawn a focus thread",
  source: "GLOBAL",
};

function makeFocusRows(withScope = true, withFocusSpawning = false) {
  return [
    { filename: "SOUL.md", content: "soul", source: "AGENT" },
    { filename: "MEMORY.md", content: "memory", source: "AGENT" },
    { filename: "HEARTBEAT.md", content: "hb", source: "AGENT" },
    { filename: "AUTONOMOUS.md", content: "universal", source: "UNIVERSAL" },
    { filename: "SYSTEM_CONTEXT.md", content: "global", source: "GLOBAL" },
    ...(withFocusSpawning ? [FOCUS_SPAWNING_ROW] : []),
    { filename: "TESTING_STANDARDS.md", content: "qa", source: "DOMAIN:Quality Assurance" },
    { filename: "WORKFLOW_SE.md", content: "workflow summary", source: "WORKFLOW:SE-workflow" },
    ...(withScope
      ? [{ filename: "FOCUS_SCOPE.md", content: "scope clause", source: "SCOPE" }]
      : []),
  ];
}

type PoolCall = { sql: string; params: unknown[] };

/**
 * Fake pg pool routing by SQL shape: the bootstrap/focus function, the live
 * domain list, and the ai_models window lookup each get their own fixture
 * payloads.
 */
function makeFakePgPool(options: {
  rows?: Record<string, unknown>[];
  domains?: string[];
  contextWindow?: number | null;
  failWith?: { code: string; message: string };
}) {
  const calls: PoolCall[] = [];
  class FakePool {
    constructor(_config: unknown) {}
    on() {}
    async connect() {
      return {
        on: undefined,
        async query(sql: string, params: unknown[]) {
          calls.push({ sql, params });
          if (options.failWith) {
            const error = new Error(options.failWith.message) as Error & { code: string };
            error.code = options.failWith.code;
            throw error;
          }
          if (/FROM ai_models/i.test(sql)) {
            return {
              rows:
                options.contextWindow === undefined
                  ? []
                  : [{ context_window: options.contextWindow }],
            };
          }
          if (/unnest\(abc\.domain_names\)/i.test(sql)) {
            return {
              rows: (options.domains ?? ["Quality Assurance", "Project Management"]).map((d) => ({
                d,
              })),
            };
          }
          return { rows: options.rows ?? makeFocusRows() };
        },
        release() {},
      };
    }
  }
  return { FakePool, calls };
}

/** Creates a fake HOME with a per-agent session store holding one entry. */
async function makeFakeAgentHome(
  agentId: string,
  sessionKey: string,
  entry: Record<string, unknown>,
) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "se1572-focus-home-"));
  const storeDir = path.join(home, ".openclaw", "agents", agentId, "agent");
  fs.mkdirSync(storeDir, { recursive: true });
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path.join(storeDir, "openclaw-agent.sqlite"));
  db.exec("CREATE TABLE session_nodes (session_key TEXT PRIMARY KEY, entry_json TEXT)");
  db.prepare("INSERT INTO session_nodes (session_key, entry_json) VALUES (?, ?)").run(
    sessionKey,
    JSON.stringify(entry),
  );
  db.close();
  return home;
}

async function importFreshHandler(tag: string) {
  return import(`./handler.ts?focus=${tag}`);
}

type FocusHandlerModule = Awaited<ReturnType<typeof importFreshHandler>>;

type RunHandlerResult = { event: Record<string, any>; calls: PoolCall[] };

async function runHandler(
  mod: FocusHandlerModule,
  poolOptions: Parameters<typeof makeFakePgPool>[0],
  context: Record<string, unknown>,
  home?: string,
): Promise<RunHandlerResult> {
  const { FakePool, calls } = makeFakePgPool(poolOptions);
  mod.__testing.setPoolConstructor(FakePool as unknown as new (...args: any[]) => any);
  mod.__testing.resetPool();
  const originalHome = process.env.HOME;
  if (home) {
    process.env.HOME = home;
  }
  try {
    const event = {
      type: "agent",
      action: "bootstrap",
      sessionKey: context.sessionKey,
      context: { ...context },
    };
    await mod.default(event);
    return { event, calls };
  } finally {
    if (originalHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = originalHome;
    }
  }
}

function bootstrapFilesOf(result: RunHandlerResult) {
  return result.event.context.bootstrapFiles as Array<{
    name?: string;
    path: string;
    content: string;
  }>;
}

// ---------------------------------------------------------------------------
// TC-850-DOMAIN-08..12: label parsing (v3 rules) and canonicalization
// ---------------------------------------------------------------------------
describe("nova-mind#850: parseFocusLabel and domain canonicalization (v3)", { concurrency: false }, () => {
  it("parses single, multi, and whitespace variants; rejects non-Focus labels", async () => {
    const { parseFocusLabel } = await importFreshHandler("parse-01");
    assert.deepStrictEqual(parseFocusLabel("Focus[Quality Assurance]"), ["Quality Assurance"]);
    assert.deepStrictEqual(parseFocusLabel("Focus[Domain A, Domain B]"), ["Domain A", "Domain B"]);
    assert.deepStrictEqual(parseFocusLabel("Focus[ Domain A , Domain B ]"), ["Domain A", "Domain B"]);
    assert.deepStrictEqual(parseFocusLabel("Focus[A,,B, ]"), ["A", "B"]);
    assert.strictEqual(parseFocusLabel("se1572 spawner probe"), undefined);
    assert.strictEqual(parseFocusLabel(undefined), undefined);
    assert.strictEqual(parseFocusLabel("Focus[]"), undefined, "TC-850-DOMAIN-11: empty brackets = no label");
    assert.strictEqual(parseFocusLabel("Focus[ ]"), undefined);
  });

  it("TC-850-DOMAIN-08/09: case-insensitive marker; FIRST occurrence only, rest is free text", async () => {
    const { parseFocusLabel } = await importFreshHandler("parse-02");
    // Case-insensitive 'Focus[' (DOMAIN-08: label casing).
    assert.deepStrictEqual(parseFocusLabel("focus[rehearsal planning]"), ["rehearsal planning"]);
    assert.deepStrictEqual(parseFocusLabel("FOCUS[QA]"), ["QA"]);
    // First occurrence wins; a second Focus[...] is free text (DOMAIN-09).
    assert.deepStrictEqual(parseFocusLabel("Deploy Focus[QA] today, then Focus[Research] later"), [
      "QA",
    ]);
    // Non-bracketed mentions are not focus labels.
    assert.strictEqual(parseFocusLabel("focus on QA quality"), undefined);
  });

  it("TC-850-DOMAIN-10: canonicalization folds case, hyphens, underscores, and spaces", async () => {
    const { canonicalizeFocusDomains } = await importFreshHandler("parse-03");
    const known = ["Project Management", "Quality Assurance", "Rehearsal Planning"];
    assert.deepStrictEqual(
      canonicalizeFocusDomains(["project-management"], known),
      ["Project Management"],
    );
    assert.deepStrictEqual(canonicalizeFocusDomains(["rehearsal planning"], known), [
      "Rehearsal Planning",
    ]);
    assert.deepStrictEqual(canonicalizeFocusDomains(["QUALITY  assurance"], known), [
      "Quality Assurance",
    ]);
    // Unknown domains pass through unchanged (SQL finds nothing; warning fires).
    assert.deepStrictEqual(canonicalizeFocusDomains(["Typo Domain"], known), ["Typo Domain"]);
  });

  it("subagent detection mirrors OpenClaw's key shapes", async () => {
    const { isSubagentSessionKey } = await importFreshHandler("parse-04");
    assert.strictEqual(isSubagentSessionKey(SUBAGENT_KEY), true);
    assert.strictEqual(isSubagentSessionKey("subagent:legacy-key"), true);
    assert.strictEqual(isSubagentSessionKey(MAIN_KEY), false);
    assert.strictEqual(isSubagentSessionKey(undefined), false);
  });
});

// ---------------------------------------------------------------------------
// TC-850-DELIVER-01/SCOPE-04/MEM-01: subagent delivery shape (#852 fix)
// ---------------------------------------------------------------------------
describe("nova-mind#850 TC-850-DELIVER-01/SCOPE-04/MEM-01: subagent delivery shape", { concurrency: false }, () => {
  it("renames every subagent file to AGENTS.md with distinct db: paths and the focus query", async () => {
    const mod = await importFreshHandler("deliver-01");
    const { event, calls } = await runHandler(
      mod,
      { rows: makeFocusRows(true, true), domains: ["Quality Assurance"] },
      { agentId: "nova", sessionKey: SUBAGENT_KEY, sessionLabel: "Focus[Quality Assurance]" },
    );
    const bootstrapCall = calls.find((call) => call.sql.includes("get_agent_focus_bootstrap"));
    assert.ok(bootstrapCall, "focus composition query is used");
    assert.deepStrictEqual(bootstrapCall!.params, ["nova", ["Quality Assurance"]]);
    const files = bootstrapFilesOf({ event, calls });
    for (const file of files) {
      assert.strictEqual(file.name, "AGENTS.md");
      assert.ok(file.path.startsWith("db:"));
    }
    const paths = new Set(files.map((file) => file.path));
    assert.strictEqual(paths.size, files.length, "distinct paths must not collapse");
    assert.ok(paths.has("db:SCOPE/FOCUS_SCOPE.md"), "scope row survives with its own path");
    // HEARTBEAT never survives for a subagent (v3 rule).
    assert.ok(!paths.has("db:AGENT/HEARTBEAT.md"), "no subagent path may carry HEARTBEAT");
    // Discovery is delivered to a labeled focus thread.
    assert.ok(paths.has("db:GENERATED/DOMAIN_INDEX.md"), "labeled focus receives the domain index");
    assert.ok(paths.has("db:GLOBAL/FOCUS_SPAWNING.md"), "labeled focus receives FOCUS_SPAWNING");
  });

  it("TC-850-MEM-01: the MEMORY AGENT row is delivered (named AGENTS.md), not dropped", async () => {
    const mod = await importFreshHandler("mem-01");
    const { event } = await runHandler(
      mod,
      { domains: ["Quality Assurance"] },
      { agentId: "nova", sessionKey: SUBAGENT_KEY, sessionLabel: "Focus[Quality Assurance]" },
    );
    const files = bootstrapFilesOf({ event, calls: [] });
    const memory = files.find((file) => file.path === "db:AGENT/MEMORY.md");
    assert.ok(memory, "MEMORY row must be delivered for subagent sessions");
    assert.strictEqual(memory.name, "AGENTS.md");
    assert.strictEqual(memory.content, "memory");
  });

  it("SNAP-01 (hook half): non-subagent sessions keep the unchanged query, HEARTBEAT, and nameless files", async () => {
    const mod = await importFreshHandler("snap-01");
    const { event, calls } = await runHandler(
      mod,
      { rows: makeFocusRows(true, true) },
      { agentId: "nova", sessionKey: MAIN_KEY },
    );
    const bootstrapCall = calls.find((call) => call.sql.includes("get_agent_bootstrap($1)"));
    assert.ok(bootstrapCall, "main sessions keep the primary query");
    assert.deepStrictEqual(bootstrapCall!.params, ["nova"]);
    const files = bootstrapFilesOf({ event, calls });
    for (const file of files) {
      assert.strictEqual(file.name, undefined, "main sessions keep the pre-#850 file shape");
    }
    const paths = files.map((file) => file.path);
    assert.ok(paths.includes("db:AGENT/HEARTBEAT.md"), "main sessions keep HEARTBEAT (same row set)");
    assert.ok(paths.includes("db:GLOBAL/FOCUS_SPAWNING.md"), "main sessions receive discovery");
    assert.ok(paths.includes("db:GENERATED/DOMAIN_INDEX.md"), "main sessions receive the domain index");
  });
});

// ---------------------------------------------------------------------------
// TC-850-DOMAIN-04..07 + FALLBACK-06: label resolution, no-label rule
// ---------------------------------------------------------------------------
describe("nova-mind#850 TC-850-DOMAIN-04..07/FALLBACK-06: label resolution and the no-label rule", { concurrency: false }, () => {
  it("TC-850-DOMAIN-07: sessionLabel absent falls back to the child session entry's stored label", async () => {
    const mod = await importFreshHandler("domain-07");
    const home = await makeFakeAgentHome("nova", SUBAGENT_KEY, {
      label: "Focus[Library]",
    });
    const { calls } = await runHandler(
      mod,
      { domains: ["Library"] },
      { agentId: "nova", sessionKey: SUBAGENT_KEY },
      home,
    );
    const focusCall = calls.find((call) => call.sql.includes("get_agent_focus_bootstrap"));
    assert.deepStrictEqual(focusCall!.params, ["nova", ["Library"]]);
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("TC-850-DOMAIN-06: context.sessionLabel wins over a stale stored entry label", async () => {
    const mod = await importFreshHandler("domain-06");
    const home = await makeFakeAgentHome("nova", SUBAGENT_KEY, {
      label: "Focus[Stale Renamed Domain]",
    });
    const { calls } = await runHandler(
      mod,
      { domains: ["Research"] },
      { agentId: "nova", sessionKey: SUBAGENT_KEY, sessionLabel: "Focus[Research]" },
      home,
    );
    const focusCall = calls.find((call) => call.sql.includes("get_agent_focus_bootstrap"));
    assert.deepStrictEqual(focusCall!.params, ["nova", ["Research"]]);
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("TC-850-DOMAIN-05: agreement case is deterministic", async () => {
    const mod = await importFreshHandler("domain-05");
    const home = await makeFakeAgentHome("nova", SUBAGENT_KEY, { label: "Focus[Database]" });
    const { calls } = await runHandler(
      mod,
      { domains: ["Database"] },
      { agentId: "nova", sessionKey: SUBAGENT_KEY, sessionLabel: "Focus[Database]" },
      home,
    );
    const focusCall = calls.find((call) => call.sql.includes("get_agent_focus_bootstrap"));
    assert.deepStrictEqual(focusCall!.params, ["nova", ["Database"]]);
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("TC-850-DOMAIN-04/FALLBACK-06: no label (or unreadable entry) still uses the focus query with NULL domains — never the named-agent path", async () => {
    const mod = await importFreshHandler("domain-04");
    const home = await makeFakeAgentHome("nova", SUBAGENT_KEY, {
      label: "SE task label without focus marker",
    });
    const { calls, event } = await runHandler(
      mod,
      { rows: makeFocusRows(false), domains: ["Quality Assurance"] },
      { agentId: "nova", sessionKey: SUBAGENT_KEY },
      home,
    );
    const focusCall = calls.find((call) => call.sql.includes("get_agent_focus_bootstrap"));
    assert.ok(focusCall, "unlabeled subagents use get_agent_focus_bootstrap");
    assert.deepStrictEqual(focusCall!.params, ["nova", null]);
    assert.ok(!calls.some((call) => /get_agent_bootstrap\(\$1\)/.test(call.sql)),
      "the plain named-agent query must never fire for a subagent session");
    const files = bootstrapFilesOf({ event, calls });
    const paths = files.map((file) => file.path);
    assert.ok(!paths.includes("db:AGENT/HEARTBEAT.md"), "no HEARTBEAT for any subagent");
    assert.ok(!paths.includes("db:GLOBAL/FOCUS_SPAWNING.md"), "unlabeled subagents get no discovery");
    assert.ok(!paths.includes("db:GENERATED/DOMAIN_INDEX.md"), "unlabeled subagents get no domain index");
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("TC-850-FALLBACK-06: a BROKEN session store degrades to the no-label default, not the named-agent path", async () => {
    const mod = await importFreshHandler("fallback-06");
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "se1572-focus-home-"));
    const { calls } = await runHandler(
      mod,
      { rows: makeFocusRows(false), domains: ["Quality Assurance"] },
      { agentId: "nova", sessionKey: SUBAGENT_KEY },
      home,
    );
    const focusCall = calls.find((call) => call.sql.includes("get_agent_focus_bootstrap"));
    assert.ok(focusCall, "failed label read must fall back to focus fn with NULL domains");
    assert.deepStrictEqual(focusCall!.params, ["nova", null]);
    assert.ok(!calls.some((call) => /get_agent_bootstrap\(\$1\)/.test(call.sql)));
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("SNAP-02 (hook half, v3 rule): a named cross-agent subagent also uses the focus query — own rows minus HEARTBEAT", async () => {
    const mod = await importFreshHandler("snap-02");
    const home = await makeFakeAgentHome("coder", "agent:coder:subagent:1111-2222-3333-444455556666", {
      label: "helpful task",
    });
    const key = "agent:coder:subagent:1111-2222-3333-444455556666";
    const { calls, event } = await runHandler(
      mod,
      { rows: makeFocusRows(false), domains: ["Quality Assurance"] },
      { agentId: "coder", sessionKey: key },
      home,
    );
    const focusCall = calls.find((call) => call.sql.includes("get_agent_focus_bootstrap"));
    assert.ok(focusCall, "v3: every subagent session is served by the focus composition");
    assert.deepStrictEqual(focusCall!.params, ["coder", null]);
    assert.ok(
      !bootstrapFilesOf({ event, calls }).some((file) => file.path === "db:AGENT/HEARTBEAT.md"),
      "named subagents never carry HEARTBEAT",
    );
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("TC-850-DOMAIN-08/10 (end to end): lower-case and hyphenated labels are canonicalized before the SQL query", async () => {
    const mod = await importFreshHandler("domain-08");
    const domains = ["Quality Assurance", "Project Management"];
    const { calls } = await runHandler(
      mod,
      { domains },
      { agentId: "nova", sessionKey: SUBAGENT_KEY, sessionLabel: "focus[project-management]" },
    );
    const focusCall = calls.find((call) => call.sql.includes("get_agent_focus_bootstrap"));
    assert.deepStrictEqual(focusCall!.params, ["nova", ["Project Management"]]);
  });

  it("TC-850-DOMAIN-09 (end to end): only the first Focus[...] occurrence drives the query", async () => {
    const mod = await importFreshHandler("domain-09");
    const { calls } = await runHandler(
      mod,
      { domains: ["Quality Assurance", "Research"] },
      {
        agentId: "nova",
        sessionKey: SUBAGENT_KEY,
        sessionLabel: "Deploy Focus[Research] today, then Focus[Quality Assurance] later",
      },
    );
    const focusCall = calls.find((call) => call.sql.includes("get_agent_focus_bootstrap"));
    assert.deepStrictEqual(focusCall!.params, ["nova", ["Research"]]);
  });
});

// ---------------------------------------------------------------------------
// TC-850-TIER-01..04 + TC-850-BUDGET-01..05: tier order and budget (pure units)
// ---------------------------------------------------------------------------
describe("nova-mind#850 TC-850-TIER/BUDGET: tier order and model-aware budget", { concurrency: false }, () => {
  async function importAssembler(tag: string) {
    const mod = await importFreshHandler(tag);
    return mod;
  }

  it("TC-850-TIER-01: rows are ordered AGENT, UNIVERSAL, GLOBAL, DOMAIN_INDEX, DOMAIN, WORKFLOW, SCOPE", async () => {
    const { assembleTieredBootstrap } = await importAssembler("tier-01");
    const files = makeFocusRows(true, true).map((row) => ({
      path: `db:${row.source}/${row.filename}`,
      content: row.content,
    }));
    files.push({ path: "db:GENERATED/DOMAIN_INDEX.md", content: "domain index" });
    // Reverse the input to prove the sort, not the input order, decides.
    const sized = assembleTieredBootstrap({
      files: files.reverse(),
      perFileCap: 20_000,
      budgetTotal: 180_000,
    });
    assert.deepStrictEqual(
      sized.files.map((file) => file.path),
      [
        "db:AGENT/HEARTBEAT.md",
        "db:AGENT/MEMORY.md",
        "db:AGENT/SOUL.md",
        "db:UNIVERSAL/AUTONOMOUS.md",
        "db:GLOBAL/FOCUS_SPAWNING.md",
        "db:GLOBAL/SYSTEM_CONTEXT.md",
        "db:GENERATED/DOMAIN_INDEX.md",
        "db:DOMAIN:Quality Assurance/TESTING_STANDARDS.md",
        "db:WORKFLOW:SE-workflow/WORKFLOW_SE.md",
        "db:SCOPE/FOCUS_SCOPE.md",
      ],
    );
    assert.deepStrictEqual(sized.dropped, []);
  });

  it("TC-850-TIER-02: the same tier order applies to a main session's rows (path-shape independent)", async () => {
    const { assembleTieredBootstrap } = await importAssembler("tier-02");
    const sized = assembleTieredBootstrap({
      files: [
        { path: "db:WORKFLOW:X/W.md", content: "w" },
        { path: "db:GLOBAL/G.md", content: "g" },
        { path: "db:DOMAIN:D/D.md", content: "d" },
        { path: "db:AGENT/A.md", content: "a" },
        { path: "db:UNIVERSAL/U.md", content: "u" },
      ],
      perFileCap: 100,
      budgetTotal: 1000,
    });
    assert.deepStrictEqual(
      sized.files.map((file) => file.path),
      [
        "db:AGENT/A.md",
        "db:UNIVERSAL/U.md",
        "db:GLOBAL/G.md",
        "db:DOMAIN:D/D.md",
        "db:WORKFLOW:X/W.md",
      ],
    );
  });

  it("TC-850-TIER-03: budget exhausted mid-tail drops whole records only, each logged by the caller", async () => {
    const { assembleTieredBootstrap } = await importAssembler("tier-03");
    const sized = assembleTieredBootstrap({
      files: [
        { path: "db:AGENT/A.md", content: "a".repeat(40), },
        { path: "db:UNIVERSAL/U.md", content: "u".repeat(10) },
        { path: "db:GLOBAL/G1.md", content: "g".repeat(20) },
        { path: "db:GLOBAL/G2.md", content: "g".repeat(20) },
        { path: "db:DOMAIN:D/D1.md", content: "d".repeat(30) },
        { path: "db:WORKFLOW:X/W.md", content: "w".repeat(10) },
      ],
      perFileCap: 20_000,
      budgetTotal: 90,
    });
    // 40 + 10 + 20 = 70; G2 (20) would hit 90 exactly... it fits; D1 (30)
    // overflows at 90 -> D1 and W drop whole.
    assert.deepStrictEqual(
      sized.files.map((file) => file.path),
      ["db:AGENT/A.md", "db:UNIVERSAL/U.md", "db:GLOBAL/G1.md", "db:GLOBAL/G2.md"],
    );
    assert.deepStrictEqual(
      sized.dropped.map((drop) => drop.path),
      ["db:DOMAIN:D/D1.md", "db:WORKFLOW:X/W.md"],
    );
    // Whole records only: nothing is cut mid-text.
    for (const file of sized.files) {
      assert.ok(["a".repeat(40), "u".repeat(10), "g".repeat(20)].includes(file.content));
    }
  });

  it("TC-850-TIER-03: an over-per-file-cap record drops whole and the walk continues", async () => {
    const { assembleTieredBootstrap } = await importAssembler("tier-03b");
    const sized = assembleTieredBootstrap({
      files: [
        { path: "db:AGENT/BIG.md", content: "x".repeat(25_000) },
        { path: "db:UNIVERSAL/U.md", content: "u".repeat(10) },
      ],
      perFileCap: 20_000,
      budgetTotal: 180_000,
    });
    assert.deepStrictEqual(sized.files.map((file) => file.path), ["db:UNIVERSAL/U.md"]);
    assert.deepStrictEqual(sized.dropped, [
      { path: "db:AGENT/BIG.md", tier: "AGENT", chars: 25_000 },
    ]);
  });

  it("TC-850-TIER-04: output stays strictly under both OpenClaw caps in every boundary case", async () => {
    const { assembleTieredBootstrap } = await importAssembler("tier-04");
    const files = Array.from({ length: 30 }, (_, i) => ({
      path: `db:GLOBAL/G${i}.md`,
      content: "g".repeat(15_000),
    }));
    const sized = assembleTieredBootstrap({
      files,
      perFileCap: 20_000,
      budgetTotal: 180_000,
    });
    const total = sized.files.reduce((sum, file) => sum + file.content.length, 0);
    assert.ok(total <= 180_000);
    assert.ok(sized.files.every((file) => file.content.length < 20_000));
    assert.ok(sized.dropped.length > 0, "the tail must drop loudly, not silently");
  });

  it("TC-850-BUDGET-01: budget = min(per-file cap, total cap, 20% of context_window x CHARS_PER_TOKEN)", async () => {
    const mod = await importAssembler("budget-01");
    const { resolveOpenClawCaps, CHARS_PER_TOKEN, CONTEXT_WINDOW_SHARE } = mod;
    // Caps from cfg mirror OpenClaw: this gateway's 20000/180000.
    const caps = resolveOpenClawCaps(
      { agents: { defaults: { bootstrapMaxChars: 20_000, bootstrapTotalMaxChars: 180_000 } } },
      "nova",
    );
    assert.deepStrictEqual(caps, { perFile: 20_000, total: 180_000 });
    // A small 128k-token window binds: 0.2 * 128000 * 4 = 102400 < 180000.
    const windowChars = Math.floor(128_000 * CHARS_PER_TOKEN * CONTEXT_WINDOW_SHARE);
    assert.strictEqual(windowChars, 102_400);
    assert.strictEqual(Math.min(caps.total, windowChars), 102_400);
    // A 1M-token window does not bind: 800000 > 180000 (the OpenClaw cap wins).
    const bigWindow = Math.floor(1_000_000 * CHARS_PER_TOKEN * CONTEXT_WINDOW_SHARE);
    assert.strictEqual(Math.min(caps.total, bigWindow), caps.total);
    // Per-agent overrides beat defaults (mirroring OpenClaw).
    const overridden = resolveOpenClawCaps(
      {
        agents: {
          defaults: { bootstrapMaxChars: 20_000, bootstrapTotalMaxChars: 180_000 },
          entries: { nova: { bootstrapMaxChars: 10_000, bootstrapTotalMaxChars: 90_000 } },
        },
      },
      "nova",
    );
    assert.deepStrictEqual(overridden, { perFile: 10_000, total: 90_000 });
    // OpenClaw built-in defaults when nothing is configured.
    assert.deepStrictEqual(resolveOpenClawCaps({}, "nova"), { perFile: 20_000, total: 60_000 });
  });

  it("TC-850-BUDGET-02: the window is read via ai_models in the agent's own DB only (no shared_memory, no registry file)", async () => {
    const mod = await importAssembler("budget-02");
    const { calls } = await runHandler(
      mod,
      { rows: makeFocusRows(false), contextWindow: 128_000 },
      {
        agentId: "nova",
        sessionKey: MAIN_KEY,
        model: "gpt-5.4",
        modelProvider: "openai",
      },
    );
    const windowCall = calls.find((call) => /FROM ai_models/i.test(call.sql));
    assert.ok(windowCall, "the ai_models lookup runs");
    assert.strictEqual(windowCall!.params[0], "openai/gpt-5.4");
    // Only unqualified ai_models — never shared_memory.*, never a file read.
    assert.ok(!calls.some((call) => /shared_memory/i.test(call.sql)));
  });

  it("TC-850-BUDGET-03/04: missing view/row and NULL window both degrade to the caps-only budget with a warning", async () => {
    const mod = await importAssembler("budget-03");
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(String(args[0]));
    try {
      // contextWindow undefined -> zero rows returned (missing view or model).
      const { event } = await runHandler(
        mod,
        { rows: makeFocusRows(false), contextWindow: undefined },
        { agentId: "nova", sessionKey: MAIN_KEY, model: "gpt-5.4", modelProvider: "openai" },
      );
      assert.ok(bootstrapFilesOf({ event, calls: [] }).length > 0, "caps-only budget still delivers");
      assert.ok(
        warnings.some((w) => w.includes("caps-only budget")),
        "missing window must warn loudly",
      );
      warnings.length = 0;
      // NULL window: same code path.
      const { event: nullEvent } = await runHandler(
        mod,
        { rows: makeFocusRows(false), contextWindow: null },
        { agentId: "nova", sessionKey: MAIN_KEY, model: "gpt-5.4", modelProvider: "openai" },
      );
      assert.ok(bootstrapFilesOf({ event: nullEvent, calls: [] }).length > 0);
      assert.ok(warnings.some((w) => w.includes("caps-only budget")));
    } finally {
      console.warn = originalWarn;
    }
  });

  it("TC-850-BUDGET-05: a binding window shrinks the delivered total below the caps", async () => {
    const mod = await importAssembler("budget-05");
    // 8192-token local model -> 0.2 * 8192 * 4 = 6553 chars budget.
    const rows = [
      ...makeFocusRows(false),
      ...Array.from({ length: 30 }, (_, i) => ({
        filename: `BIG${i}.md`,
        content: "x".repeat(2000),
        source: "GLOBAL",
      })),
    ] as any;
    const { event } = await runHandler(
      mod,
      { rows, contextWindow: 8192 },
      {
        agentId: "nova",
        sessionKey: MAIN_KEY,
        model: "tiny-local",
        modelProvider: "ollama",
      },
    );
    const files = bootstrapFilesOf({ event, calls: [] });
    const total = files.reduce((sum, file) => sum + file.content.length, 0);
    assert.ok(total <= 6553, `total ${total} must stay under the window-derived budget 6553`);
  });
});

// ---------------------------------------------------------------------------
// TC-850-DISCOVER-02..05: generated domain list and delivery rules
// ---------------------------------------------------------------------------
describe("nova-mind#850 TC-850-DISCOVER: FOCUS_SPAWNING + generated domain list", { concurrency: false }, () => {
  it("TC-850-DISCOVER-02: the domain index is generated from the live domain list, fresh per bootstrap", async () => {
    const mod = await importFreshHandler("discover-02");
    const { event } = await runHandler(
      mod,
      { rows: makeFocusRows(false), domains: ["Alpha Domain", "Beta Domain"] },
      { agentId: "nova", sessionKey: MAIN_KEY },
    );
    const index = bootstrapFilesOf({ event, calls: [] }).find(
      (file) => file.path === "db:GENERATED/DOMAIN_INDEX.md",
    );
    assert.ok(index, "domain index generated");
    assert.ok(index.content.includes("- Alpha Domain"));
    assert.ok(index.content.includes("- Beta Domain"));
    assert.ok(index.content.includes("recommended_model_for_domain"));
  });

  it("TC-850-DISCOVER-03: main sessions receive both FOCUS_SPAWNING and the generated list", async () => {
    const mod = await importFreshHandler("discover-03");
    const { event } = await runHandler(
      mod,
      { rows: makeFocusRows(false, true), domains: ["Alpha Domain"] },
      { agentId: "nova", sessionKey: MAIN_KEY },
    );
    const paths = bootstrapFilesOf({ event, calls: [] }).map((file) => file.path);
    assert.ok(paths.includes("db:GLOBAL/FOCUS_SPAWNING.md"));
    assert.ok(paths.includes("db:GENERATED/DOMAIN_INDEX.md"));
  });

  it("TC-850-DISCOVER-04: labeled focus threads receive both", async () => {
    const mod = await importFreshHandler("discover-04");
    const { event } = await runHandler(
      mod,
      { rows: makeFocusRows(true, true), domains: ["Quality Assurance"] },
      { agentId: "nova", sessionKey: SUBAGENT_KEY, sessionLabel: "Focus[Quality Assurance]" },
    );
    const paths = bootstrapFilesOf({ event, calls: [] }).map((file) => file.path);
    assert.ok(paths.includes("db:GLOBAL/FOCUS_SPAWNING.md"));
    assert.ok(paths.includes("db:GENERATED/DOMAIN_INDEX.md"));
  });

  it("TC-850-DISCOVER-05: unlabeled subagents receive neither", async () => {
    const mod = await importFreshHandler("discover-05");
    const { event } = await runHandler(
      mod,
      { rows: makeFocusRows(false, true), domains: ["Quality Assurance"] },
      { agentId: "nova", sessionKey: SUBAGENT_KEY },
    );
    const paths = bootstrapFilesOf({ event, calls: [] }).map((file) => file.path);
    assert.ok(!paths.includes("db:GLOBAL/FOCUS_SPAWNING.md"));
    assert.ok(!paths.includes("db:GENERATED/DOMAIN_INDEX.md"));
  });

  it("TC-850-DISCOVER-01 (seed): the FOCUS_SPAWNING seed references recommended_model_for_domain", async () => {
    const seed = fs.readFileSync(
      path.join(import.meta.dirname, "..", "sql", "seed-focus-spawning.sql"),
      "utf-8",
    );
    assert.ok(seed.includes("FOCUS_SPAWNING"));
    assert.ok(seed.includes("recommended_model_for_domain"));
    assert.ok(seed.includes("WHERE NOT EXISTS"), "idempotent re-run guard");
    assert.ok(seed.toLowerCase().includes("focus["), "label convention documented");
  });
});

// ---------------------------------------------------------------------------
// TC-850-FALLBACK-01..04: DB-unavailable degradation for subagent sessions
// ---------------------------------------------------------------------------
describe("nova-mind#850 TC-850-FALLBACK-01..04: DB-unavailable degradation", { concurrency: false }, () => {
  const focusContext = { agentId: "nova", sessionKey: SUBAGENT_KEY, sessionLabel: "Focus[Quality Assurance]" };

  it("FALLBACK-01: ECONNREFUSED degrades to the static fallback layer", async () => {
    const mod = await importFreshHandler("fallback-01");
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "se1572-focus-home-"));
    const { event } = await runHandler(
      mod,
      { failWith: { code: "ECONNREFUSED", message: "connection refused" } },
      focusContext,
      home,
    );
    const files = bootstrapFilesOf({ event, calls: [] });
    assert.ok(files.length > 0);
    assert.ok(files.every((file) => file.path.startsWith("emergency:") || file.path.startsWith("fallback:")));
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("FALLBACK-02: 42883 keeps the specific function-not-found warning", async () => {
    const mod = await importFreshHandler("fallback-02");
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "se1572-focus-home-"));
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(String(args[0]));
    try {
      const { event } = await runHandler(
        mod,
        { failWith: { code: "42883", message: "function does not exist" } },
        { agentId: "nova", sessionKey: MAIN_KEY },
        home,
      );
      assert.ok(
        warnings.some((w) => w.includes("Function get_agent_bootstrap not found")),
        "legacy warning string must survive for non-focus sessions",
      );
      assert.ok(Array.isArray(event.context.bootstrapFiles));
    } finally {
      console.warn = originalWarn;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("FALLBACK-03: 42501 surfaces through the existing permission branch", async () => {
    const mod = await importFreshHandler("fallback-03");
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "se1572-focus-home-"));
    const errors: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => errors.push(String(args[0]));
    try {
      await runHandler(mod, { failWith: { code: "42501", message: "permission denied" } }, focusContext, home);
      assert.ok(errors.some((e) => e.includes("Permission denied")));
    } finally {
      console.error = originalError;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("FALLBACK-04: an unrecognized error still degrades instead of propagating", async () => {
    const mod = await importFreshHandler("fallback-04");
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "se1572-focus-home-"));
    const { event } = await runHandler(
      mod,
      { failWith: { code: "SOME_NEW_PG_FAILURE", message: "boom" } },
      focusContext,
      home,
    );
    assert.ok(Array.isArray(event.context.bootstrapFiles));
    fs.rmSync(home, { recursive: true, force: true });
  });
});
