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

let fixtureRowId = 1;
/** side per source: AGENT rows are local base rows; UNIVERSAL/GLOBAL/DOMAIN
 * rows federate from shared_memory; workflows and the scope clause are
 * generated (the hook anchors them shared-first). */
function sideForSource(source: string): string {
  if (source.startsWith("AGENT")) {
    return "local";
  }
  if (source === "SCOPE") {
    return "shared";
  }
  return "shared";
}
function makeFocusRows(withScope = true, withFocusSpawning = false) {
  const rows: Array<Record<string, unknown>> = [
    { filename: "SOUL.md", content: "soul", source: "AGENT", priority_rank: 10 },
    { filename: "MEMORY.md", content: "memory", source: "AGENT", priority_rank: 20 },
    { filename: "HEARTBEAT.md", content: "hb", source: "AGENT", priority_rank: 30 },
    { filename: "AUTONOMOUS.md", content: "universal", source: "UNIVERSAL", priority_rank: 110 },
    { filename: "SYSTEM_CONTEXT.md", content: "global", source: "GLOBAL", priority_rank: 210 },
    ...(withFocusSpawning ? [{ ...FOCUS_SPAWNING_ROW, priority_rank: 220 }] : []),
    { filename: "TESTING_STANDARDS.md", content: "qa", source: "DOMAIN:Quality Assurance", priority_rank: 310 },
    { filename: "WORKFLOW_SE.md", content: "workflow summary", source: "WORKFLOW:SE-workflow", priority_rank: null },
    ...(withScope
      ? [{ filename: "FOCUS_SCOPE.md", content: "scope clause", source: "SCOPE", priority_rank: 410 }]
      : []),
  ];
  for (const row of rows) {
    if (row.id === undefined) {
      row.id = fixtureRowId++;
    }
    const source = String(row.source);
    row.side =
      source.startsWith("AGENT") ? "local" : source.startsWith("WORKFLOW") ? null : sideForSource(source);
  }
  return rows as any;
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
  placeholderRanks?: Record<string, number>;
  failWith?: { code: string; message: string };
  /** nova-mind#718: agent_domains assignment for a focus-* agent (TC-718-003). */
  agentDomains?: string[];
  /** nova-mind#718: fail ONLY the agent_domains lookup (TC-ADV-004). */
  agentDomainsFailWith?: { code: string; message: string };
  /** nova-mind#718: server NOTICEs the fake client emits for the focus query
   * (TC-718-004: the unknown-domain warning rides a NOTICE, never an error). */
  notices?: string[];
}) {
  const calls: PoolCall[] = [];
  class FakePool {
    constructor(_config: unknown) {}
    on() {}
    async connect() {
      // nova-mind#718: a notice-capable client (an `on` function) so the
      // unknown-domain NOTICE path is exercisable; existing fixtures that
      // never set `notices` get the same behavior as the old `on: undefined`
      // (the listener is simply never invoked).
      let noticeListener: ((notice: { message?: string }) => void) | undefined;
      return {
        on: (_event: string, cb: (notice: { message?: string }) => void) => {
          noticeListener = cb;
        },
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
          if (/file_key = ANY/i.test(sql)) {
            return {
              rows: Object.entries(options.placeholderRanks ?? {}).map(
                ([file_key, priority_rank]) => ({ file_key, priority_rank }),
              ),
            };
          }
          if (/FROM agent_domains/i.test(sql)) {
            if (options.agentDomainsFailWith) {
              const error = new Error(options.agentDomainsFailWith.message) as Error & {
                code: string;
              };
              error.code = options.agentDomainsFailWith.code;
              throw error;
            }
            return {
              rows: (options.agentDomains ?? []).map((domain_topic) => ({ domain_topic })),
            };
          }
          if (/unnest\(abc\.domain_names\)/i.test(sql)) {
            return {
              rows: (options.domains ?? ["Quality Assurance", "Project Management"]).map((d) => ({
                d,
              })),
            };
          }
          // nova-mind#718: the focus SQL emits its unknown-domain NOTICE
          // server-side; the fake client delivers it to the attached
          // listener BEFORE the rows resolve (the hook attaches first, so
          // a synchronous emission lands in `notices`).
          if (options.notices && /get_agent_focus_bootstrap/i.test(sql)) {
            for (const message of options.notices) {
              noticeListener?.({ message });
            }
          }
          // Mimic the real focus SQL: the SCOPE row carries the
          // GENERATED_SCOPE placeholder anchor as its rank.
          const scoped = (options.rows ?? makeFocusRows()).map((row: any) =>
            row?.source === "SCOPE" && options.placeholderRanks?.GENERATED_SCOPE !== undefined
              ? { ...row, priority_rank: options.placeholderRanks.GENERATED_SCOPE }
              : row,
          );
          return { rows: scoped };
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

  it("TC-850-DOMAIN-12: bracket spacing variants all resolve to the same domain list", async () => {
    const { parseFocusLabel } = await importFreshHandler("parse-05");
    assert.deepStrictEqual(parseFocusLabel("Focus[Quality Assurance]"), ["Quality Assurance"]);
    assert.deepStrictEqual(parseFocusLabel("Focus[ Quality Assurance ]"), ["Quality Assurance"]);
    assert.deepStrictEqual(parseFocusLabel("Focus[  Quality Assurance  ]"), ["Quality Assurance"]);
    assert.deepStrictEqual(parseFocusLabel("Focus[\tQuality Assurance\t]"), ["Quality Assurance"]);
    assert.deepStrictEqual(parseFocusLabel("Focus[ A , B ]"), ["A", "B"]);
    // Inner-domain spacing is preserved verbatim (only ends are trimmed).
    assert.deepStrictEqual(parseFocusLabel("Focus[Quality  Assurance]"), ["Quality  Assurance"]);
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

  it("TC-850-MEM-02 (hook half): db:AGENT/MEMORY.md named AGENTS.md survives the root-memory privacy filter", async () => {
    const mod = await importFreshHandler("mem-02");
    const { event } = await runHandler(
      mod,
      { domains: ["Quality Assurance"] },
      { agentId: "nova", sessionKey: SUBAGENT_KEY, sessionLabel: "Focus[Quality Assurance]" },
    );
    const files = bootstrapFilesOf({ event, calls: [] });
    const memory = files.find((file) => file.path === "db:AGENT/MEMORY.md");
    // The root-memory filter keys on name MEMORY.md / resolved workspace
    // path; the db: synthetic path with name AGENTS.md matches neither, so
    // the MEMORY AGENT row survives. (The OpenClaw-side unit over
    // filterRootMemoryBootstrapFiles lives in nova-openclaw#269.)
    assert.ok(memory, "db:AGENT/MEMORY.md must survive for subagent sessions");
    assert.strictEqual(memory.name, "AGENTS.md");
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
describe("nova-mind#850 TC-850-RANK/BUDGET: priority-rank order and model-aware budget (drop-order rework)", { concurrency: false }, () => {
  async function importAssembler(tag: string) {
    return importFreshHandler(tag);
  }

  it("TC-850-RANK-05a: rows load in ascending rank order regardless of input order", async () => {
    const { assembleRankedBootstrap } = await importAssembler("rank-01");
    const files = [
      { path: "db:SCOPE/FOCUS_SCOPE.md", content: "s", priorityRank: 710 },
      { path: "db:AGENT/SOUL.md", content: "a", priorityRank: 10 },
      { path: "db:GLOBAL/G.md", content: "g", priorityRank: 210 },
      { path: "db:DOMAIN:D/D.md", content: "d", priorityRank: 310 },
      { path: "db:UNIVERSAL/U.md", content: "u", priorityRank: 110 },
    ];
    const sized = assembleRankedBootstrap({ files, perFileCap: 20_000, budgetTotal: 180_000 });
    assert.deepStrictEqual(
      sized.files.map((f) => f.path),
      [
        "db:AGENT/SOUL.md",
        "db:UNIVERSAL/U.md",
        "db:GLOBAL/G.md",
        "db:DOMAIN:D/D.md",
        "db:SCOPE/FOCUS_SCOPE.md",
      ],
    );
    assert.deepStrictEqual(sized.dropped, []);
  });

  it("TC-850-RANK-02: NULL-rank rows load AFTER all ranked rows, ordered by id, and are counted for the warning", async () => {
    const { assembleRankedBootstrap } = await importAssembler("rank-02");
    const sized = assembleRankedBootstrap({
      files: [
        { path: "db:AGENT/A.md", content: "a", priorityRank: 10 },
        { path: "db:UNIVERSAL/U2.md", content: "u", priorityRank: null, rowId: 57 },
        { path: "db:UNIVERSAL/U1.md", content: "u", priorityRank: null, rowId: 12 },
        { path: "db:GLOBAL/G.md", content: "g", priorityRank: 210 },
      ],
      perFileCap: 20_000,
      budgetTotal: 180_000,
    });
    assert.deepStrictEqual(
      sized.files.map((f) => f.path),
      ["db:AGENT/A.md", "db:GLOBAL/G.md", "db:UNIVERSAL/U1.md", "db:UNIVERSAL/U2.md"],
    );
    assert.strictEqual(sized.nullRanked, 2);
  });

  it("TC-850-RANK-03: over-budget drops come from the END (highest rank first), whole records only", async () => {
    const { assembleRankedBootstrap } = await importAssembler("rank-03");
    const sized = assembleRankedBootstrap({
      files: [
        { path: "db:AGENT/A.md", content: "a".repeat(40), priorityRank: 10 },
        { path: "db:UNIVERSAL/U.md", content: "u".repeat(10), priorityRank: 110 },
        { path: "db:GLOBAL/G.md", content: "g".repeat(20), priorityRank: 210 },
        { path: "db:DOMAIN:D.md", content: "d".repeat(30), priorityRank: 310 },
        { path: "db:SCOPE/S.md", content: "s".repeat(10), priorityRank: 710 },
      ],
      perFileCap: 20_000,
      budgetTotal: 90,
    });
    // 40 + 10 + 20 = 70; D (30) overflows at 90 -> D and S drop, highest first.
    assert.deepStrictEqual(
      sized.files.map((f) => f.path),
      ["db:AGENT/A.md", "db:UNIVERSAL/U.md", "db:GLOBAL/G.md"],
    );
    assert.deepStrictEqual(
      sized.dropped.map((d) => d.path),
      ["db:DOMAIN:D.md", "db:SCOPE/S.md"],
    );
    for (const file of sized.files) {
      assert.ok(["a".repeat(40), "u".repeat(10), "g".repeat(20)].includes(file.content));
    }
  });

  it("TC-850-RANK-05b: gaps (10, 15, 20) are preserved verbatim — the subset is never re-densified", async () => {
    const { assembleRankedBootstrap } = await importAssembler("rank-04");
    const sized = assembleRankedBootstrap({
      files: [
        { path: "db:AGENT/C.md", content: "c", priorityRank: 20 },
        { path: "db:AGENT/B.md", content: "b", priorityRank: 15 },
        { path: "db:AGENT/A.md", content: "a", priorityRank: 10 },
      ],
      perFileCap: 20_000,
      budgetTotal: 180_000,
    });
    assert.deepStrictEqual(
      sized.files.map((f) => f.path),
      ["db:AGENT/A.md", "db:AGENT/B.md", "db:AGENT/C.md"],
    );
    assert.deepStrictEqual(sized.files.map((f) => f.priorityRank), [10, 15, 20]);
  });

  it("TC-850-RANK-04a: generated placeholders hold ranks end to end (domain list, workflows anchored, scope)", async () => {
    const mod = await importAssembler("rank-05");
    const placeholderRanks = {
      GENERATED_DOMAIN_LIST: 410,
      GENERATED_WORKFLOWS: 610,
      GENERATED_SCOPE: 710,
    };
    const { event } = await runHandler(
      mod,
      { rows: makeFocusRows(true, true), domains: ["Quality Assurance"], placeholderRanks },
      { agentId: "nova", sessionKey: SUBAGENT_KEY, sessionLabel: "Focus[Quality Assurance]" },
    );
    const byPath = new Map(
      bootstrapFilesOf({ event, calls: [] }).map((file) => [file.path, file] as const),
    );
    assert.strictEqual(byPath.get("db:GENERATED/DOMAIN_INDEX.md")?.priorityRank, 410);
    // The workflow summary is anchored at 610 + index (stable path order).
    assert.strictEqual(byPath.get("db:WORKFLOW:SE-workflow/WORKFLOW_SE.md")?.priorityRank, 610);
    // The scope clause carries the SQL-side GENERATED_SCOPE anchor.
    assert.strictEqual(byPath.get("db:SCOPE/FOCUS_SCOPE.md")?.priorityRank, 710);
    // Load order: rank ascending, workflows between DOMAIN and SCOPE.
    const paths = bootstrapFilesOf({ event, calls: [] }).map((file) => file.path);
    assert.ok(
      paths.indexOf("db:WORKFLOW:SE-workflow/WORKFLOW_SE.md") >
        paths.indexOf("db:DOMAIN:Quality Assurance/TESTING_STANDARDS.md"),
    );
    assert.ok(
      paths.indexOf("db:WORKFLOW:SE-workflow/WORKFLOW_SE.md") <
        paths.indexOf("db:SCOPE/FOCUS_SCOPE.md"),
    );
  });

  it("TC-850-RANK-04b: missing placeholder anchors degrade to NULL (load last) with warnings", async () => {
    const mod = await importAssembler("rank-06");
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(String(args[0]));
    try {
      const { event } = await runHandler(
        mod,
        { rows: makeFocusRows(true, true), domains: ["Quality Assurance"], placeholderRanks: {} },
        { agentId: "nova", sessionKey: SUBAGENT_KEY, sessionLabel: "Focus[Quality Assurance]" },
      );
      const paths = bootstrapFilesOf({ event, calls: [] }).map((file) => file.path);
      assert.ok(paths.includes("db:GENERATED/DOMAIN_INDEX.md"));
      assert.ok(warnings.some((w) => w.includes("No GENERATED_DOMAIN_LIST rank anchor")));
      assert.ok(warnings.some((w) => w.includes("No GENERATED_WORKFLOWS rank anchor")));
      assert.ok(warnings.some((w) => w.includes("unranked record")));
    } finally {
      console.warn = originalWarn;
    }
  });

  it("TC-850-RANK-03b: an over-per-file-cap record drops whole and the walk continues", async () => {
    const { assembleRankedBootstrap } = await importAssembler("rank-03b");
    const sized = assembleRankedBootstrap({
      files: [
        { path: "db:AGENT/BIG.md", content: "x".repeat(25_000), priorityRank: 10 },
        { path: "db:UNIVERSAL/U.md", content: "u".repeat(10), priorityRank: 110 },
      ],
      perFileCap: 20_000,
      budgetTotal: 180_000,
    });
    assert.deepStrictEqual(sized.files.map((file) => file.path), ["db:UNIVERSAL/U.md"]);
    assert.deepStrictEqual(sized.dropped, [
      { path: "db:AGENT/BIG.md", rank: 10, chars: 25_000 },
    ]);
  });

  it("TC-850-BUDGET-06: output stays strictly under both OpenClaw caps", async () => {
    const { assembleRankedBootstrap } = await importAssembler("rank-04b");
    const files = Array.from({ length: 30 }, (_, i) => ({
      path: `db:GLOBAL/G${i}.md`,
      content: "g".repeat(15_000),
      priorityRank: 210 + i,
    }));
    const sized = assembleRankedBootstrap({ files, perFileCap: 20_000, budgetTotal: 180_000 });
    const total = sized.files.reduce((sum, file) => sum + file.content.length, 0);
    assert.ok(total <= 180_000);
    assert.ok(sized.files.every((file) => file.content.length < 20_000));
    assert.ok(sized.dropped.length > 0, "the tail must drop loudly, not silently");
  });

  it("TC-850-BUDGET-01: budget = min(per-file cap, total cap, 20% of context_window x CHARS_PER_TOKEN)", async () => {
    const mod = await importAssembler("budget-01");
    const { resolveOpenClawCaps, CHARS_PER_TOKEN, CONTEXT_WINDOW_SHARE } = mod;
    const caps = resolveOpenClawCaps(
      { agents: { defaults: { bootstrapMaxChars: 20_000, bootstrapTotalMaxChars: 180_000 } } },
      "nova",
    );
    assert.deepStrictEqual(caps, { perFile: 20_000, total: 180_000 });
    const windowChars = Math.floor(128_000 * CHARS_PER_TOKEN * CONTEXT_WINDOW_SHARE);
    assert.strictEqual(windowChars, 102_400);
    assert.strictEqual(Math.min(caps.total, windowChars), 102_400);
    const bigWindow = Math.floor(1_000_000 * CHARS_PER_TOKEN * CONTEXT_WINDOW_SHARE);
    assert.strictEqual(Math.min(caps.total, bigWindow), caps.total);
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
    assert.ok(!calls.some((call) => /shared_memory/i.test(call.sql)));
  });

  it("TC-850-BUDGET-03/04: missing view/row and NULL window both degrade to the caps-only budget with the lookup-miss warning", async () => {
    const mod = await importAssembler("budget-03");
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(String(args[0]));
    try {
      const { event } = await runHandler(
        mod,
        { rows: makeFocusRows(false), contextWindow: undefined },
        { agentId: "nova", sessionKey: MAIN_KEY, model: "gpt-5.4", modelProvider: "openai" },
      );
      assert.ok(bootstrapFilesOf({ event, calls: [] }).length > 0, "caps-only budget still delivers");
      assert.ok(
        warnings.some((w) => w.includes("No ai_models context_window for 'openai/gpt-5.4'")),
        "missing window must warn loudly with the model ref",
      );
      assert.ok(
        !warnings.some((w) => w.includes("no resolved model on bootstrap context")),
        "the model-less warning is for the falsy-model path only",
      );
      warnings.length = 0;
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

  it("TC-850-BUDGET-03b (SE #1572 staging symptom): a model-less bootstrap context warns caps-only with the session key", async () => {
    const mod = await importAssembler("budget-03b");
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(String(args[0]));
    try {
      const { event } = await runHandler(
        mod,
        { rows: makeFocusRows(false), contextWindow: 128_000 },
        // No model on the context: nothing to look up, so the 128k window
        // fixture is irrelevant — the handler must warn model-less, not
        // silently use the caps-only path.
        { agentId: "nova", sessionKey: MAIN_KEY },
      );
      assert.ok(bootstrapFilesOf({ event, calls: [] }).length > 0, "model-less budget still delivers");
      assert.ok(
        warnings.some(
          (w) =>
            w.includes("caps-only budget: no resolved model on bootstrap context") &&
            w.includes(`sessionKey=${MAIN_KEY}`),
        ),
        "the model-less run must be loud, with the session key for diagnosis",
      );
    } finally {
      console.warn = originalWarn;
    }
  });

  it("TC-850-RANK-06 (hook half): a constructed federated-vs-peer rank tie is detected, warned, and ordered deterministically", async () => {
    const { assembleRankedBootstrap } = await importAssembler("rank-06");
    const sized = assembleRankedBootstrap({
      // A peer's local row and a federated shared row land on the SAME rank
      // (constructed collision): the per-table unique indexes accept both
      // (they cannot see across the federation boundary).
      files: [
        { path: "db:AGENT/LOCAL_ROW.md", content: "l", priorityRank: 950, side: "local" },
        { path: "db:GLOBAL/FEDERATED_ROW.md", content: "f", priorityRank: 950, side: "shared" },
        { path: "db:AGENT/OTHER.md", content: "o", priorityRank: 10, side: "local" },
      ],
      perFileCap: 20_000,
      budgetTotal: 180_000,
    });
    // Both rows are delivered, deterministically ordered: ties break
    // shared-before-local (RANK-06 corrected rule), then id, then path.
    assert.deepStrictEqual(
      sized.files.map((f) => f.path),
      [
        "db:AGENT/OTHER.md",
        "db:GLOBAL/FEDERATED_ROW.md",
        "db:AGENT/LOCAL_ROW.md",
      ],
    );
    // And the tie is surfaced, not silent.
    assert.deepStrictEqual(sized.rankTies, [
      { rank: 950, paths: ["db:AGENT/LOCAL_ROW.md", "db:GLOBAL/FEDERATED_ROW.md"] },
    ]);
  });

  it("TC-850-RANK-05c (end to end): a focus subset keeps global rank order with gaps, never re-densified", async () => {
    const mod = await importAssembler("rank-05c");
    const placeholderRanks = {
      GENERATED_DOMAIN_LIST: 1090,
      GENERATED_WORKFLOWS: 1300,
      GENERATED_SCOPE: 1400,
    };
    // A focus subset: most of the full sequence's ranks are absent (other
    // agents' rows, unlabeled domains); the delivered ranks keep their
    // GLOBAL values with gaps.
    const rows = [
      { filename: "SOUL.md", content: "soul", source: "AGENT", priority_rank: 460, id: 21 },
      { filename: "AUTONOMOUS.md", content: "u", source: "UNIVERSAL", priority_rank: 690, id: 40 },
      { filename: "CHANNEL_FORMATTING.md", content: "g", source: "GLOBAL", priority_rank: 900, id: 60 },
      { filename: "TESTING_STANDARDS.md", content: "qa", source: "DOMAIN:Quality Assurance", priority_rank: 1190, id: 80 },
      // The real focus SQL emits FOCUS_SCOPE.md in focus mode; the fake pool
      // mints its rank from the GENERATED_SCOPE anchor.
      { filename: "FOCUS_SCOPE.md", content: "scope", source: "SCOPE", priority_rank: null, id: 90 },
    ];
    const { event } = await runHandler(
      mod,
      { rows, domains: ["Quality Assurance"], placeholderRanks },
      { agentId: "nova", sessionKey: SUBAGENT_KEY, sessionLabel: "Focus[Quality Assurance]" },
    );
    const delivered = bootstrapFilesOf({ event, calls: [] });
    assert.deepStrictEqual(
      delivered.map((file) => file.path),
      [
        "db:AGENT/SOUL.md",          // 460
        "db:UNIVERSAL/AUTONOMOUS.md", // 690
        "db:GLOBAL/CHANNEL_FORMATTING.md", // 900
        "db:GENERATED/DOMAIN_INDEX.md", // 1090 (placeholder)
        "db:DOMAIN:Quality Assurance/TESTING_STANDARDS.md", // 1190
        "db:SCOPE/FOCUS_SCOPE.md",   // 1400 (placeholder, SQL-side)
      ],
    );
    // The subset's ranks are the GLOBAL ones — gaps intact, no 1..N compaction.
    const ranks = delivered.map((file) => (file as { priorityRank?: number | null }).priorityRank);
    assert.deepStrictEqual(ranks, [460, 690, 900, 1090, 1190, 1400]);
    assert.ok(ranks.some((rank, i) => i === 0 || rank! > ranks[i - 1]!), "ranks ascend with gaps");
  });

  it("TC-850-BUDGET-05: a binding window shrinks the delivered total below the caps", async () => {
    const mod = await importAssembler("budget-05");
    const rows = [
      ...makeFocusRows(false),
      ...Array.from({ length: 30 }, (_, i) => ({
        filename: `BIG${i}.md`,
        content: "x".repeat(2000),
        source: "GLOBAL",
        priority_rank: 500 + i,
        id: 5000 + i,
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

  /** Seeds ~/.openclaw/bootstrap-fallback/ with the fixed 7-file fallback set. */
  function makeFallbackHome() {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "se1572-fallback-home-"));
    const dir = path.join(home, ".openclaw", "bootstrap-fallback");
    fs.mkdirSync(dir, { recursive: true });
    for (const name of [
      "UNIVERSAL_SEED.md",
      "AGENTS.md",
      "SOUL.md",
      "TOOLS.md",
      "IDENTITY.md",
      "USER.md",
      "HEARTBEAT.md",
    ]) {
      fs.writeFileSync(path.join(dir, name), `fallback ${name} content\n`);
    }
    return home;
  }

  it("FALLBACK-05: a Focus[] subagent in fallback mode NEVER receives HEARTBEAT", async () => {
    const mod = await importFreshHandler("fallback-05");
    const home = makeFallbackHome();
    const { event } = await runHandler(
      mod,
      { failWith: { code: "ECONNREFUSED", message: "connection refused" } },
      { agentId: "nova", sessionKey: SUBAGENT_KEY, sessionLabel: "Focus[Quality Assurance]" },
      home,
    );
    const files = bootstrapFilesOf({ event, calls: [] });
    assert.ok(files.length > 0, "fallback layer still delivers");
    assert.ok(
      !files.some((file) => file.path === "fallback:HEARTBEAT.md"),
      "focus subagent must never receive HEARTBEAT, including in fallback mode",
    );
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("FALLBACK-06b: a named subagent in fallback mode NEVER receives HEARTBEAT", async () => {
    const mod = await importFreshHandler("fallback-06b");
    const home = makeFallbackHome();
    const key = "agent:coder:subagent:11111111-2222-3333-4444-555555555555";
    const { event } = await runHandler(
      mod,
      { failWith: { code: "ECONNREFUSED", message: "connection refused" } },
      { agentId: "coder", sessionKey: key },
      home,
    );
    const files = bootstrapFilesOf({ event, calls: [] });
    assert.ok(files.length > 0, "fallback layer still delivers");
    assert.ok(
      !files.some((file) => file.path === "fallback:HEARTBEAT.md"),
      "named subagent must never receive HEARTBEAT, including in fallback mode",
    );
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("FALLBACK-07: a main session in fallback mode KEEPS HEARTBEAT", async () => {
    const mod = await importFreshHandler("fallback-07");
    const home = makeFallbackHome();
    const { event } = await runHandler(
      mod,
      { failWith: { code: "ECONNREFUSED", message: "connection refused" } },
      { agentId: "nova", sessionKey: MAIN_KEY },
      home,
    );
    const files = bootstrapFilesOf({ event, calls: [] });
    assert.ok(
      files.some((file) => file.path === "fallback:HEARTBEAT.md"),
      "main sessions keep HEARTBEAT in fallback mode",
    );
    fs.rmSync(home, { recursive: true, force: true });
  });
});


// ---------------------------------------------------------------------------
// nova-mind#718: channel-bound focus agents (SE #1673, C3)
// TEST-CASES-ISSUE-718-FOUNDATION.md §3 (TC-718-001..011) + §7
// (TC-ADV-001, TC-ADV-004, TC-ADV-006).
//
// Fixture derivations (every literal explained):
// - host peer: os.userInfo().username read DYNAMICALLY (the deployment
//   convention — the gateway runs as the peer; on this host "nova").
//   Never hardcoded so the suite stays portable to peer hosts.
// - session keys "agent:focus-library:discord:channel:1494184298235039804"
//   and "agent:focus-law:discord:channel:1507316562476924968": REAL
//   channel ids from the focus-library / focus-law route bindings — the
//   exact RouteBindingSchema shapes (channel, not subagent).
// - domain fixtures "Library"/"Research"/"Law"/"Delaware Law"/"Texas Law":
//   the real live-domain spellings (GENERATED/DOMAIN_INDEX.md).
// ---------------------------------------------------------------------------

/** Rows a host-peer focus composition returns: host AGENT rows (with a
 * drifted HEARTBEAT row so its exclusion is asserted, TC-718-001/008),
 * UNIVERSAL/GLOBAL, DOMAIN:Library, and the SCOPE clause. */
function makeFocusAgentRows(withHeartbeat = true): Record<string, unknown>[] {
  return [
    { filename: "SOUL.md", content: "host soul", source: "AGENT", priority_rank: 10, id: 101, side: "local" },
    { filename: "IDENTITY.md", content: "host identity", source: "AGENT", priority_rank: 20, id: 102, side: "local" },
    ...(withHeartbeat
      ? [{ filename: "HEARTBEAT.md", content: "hb", source: "AGENT", priority_rank: 30, id: 103, side: "local" }]
      : []),
    { filename: "AUTONOMOUS.md", content: "universal", source: "UNIVERSAL", priority_rank: 110, id: 104, side: "shared" },
    { filename: "FOCUS_SPAWNING.md", content: "how to spawn a focus thread", source: "GLOBAL", priority_rank: 220, id: 105, side: "shared" },
    { filename: "LIBRARY.md", content: "library domain record", source: "DOMAIN:Library", priority_rank: 310, id: 106, side: "shared" },
    { filename: "FOCUS_SCOPE.md", content: "scope clause", source: "SCOPE", priority_rank: 410, id: 107, side: "shared" },
  ];
}

/** Seeds a fallback home with the fixed 7-file fallback set (#718-local
 * twin of the FALLBACK suite's helper — same derivation). */
function makeFallbackHome718(): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "se1673-fallback-home-"));
  const dir = path.join(home, ".openclaw", "bootstrap-fallback");
  fs.mkdirSync(dir, { recursive: true });
  for (const name of [
    "UNIVERSAL_SEED.md",
    "AGENTS.md",
    "SOUL.md",
    "TOOLS.md",
    "IDENTITY.md",
    "USER.md",
    "HEARTBEAT.md",
  ]) {
    fs.writeFileSync(path.join(dir, name), `fallback ${name} content\n`);
  }
  return home;
}

describe("nova-mind#718: channel-bound focus agents (TC-718-001..011 + TC-ADV-001/004/006)", { concurrency: false }, () => {
  const HOST_PEER = os.userInfo().username;
  const FOCUS_LIBRARY_KEY = "agent:focus-library:discord:channel:1494184298235039804";

  /** Capture console.warn lines while running fn (restored in finally). */
  async function captureWarns(fn: () => Promise<unknown>): Promise<string[]> {
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(String(args[0]));
    try {
      await fn();
    } finally {
      console.warn = originalWarn;
    }
    return warnings;
  }

  it("TC-718-001: channel-bound focus-library composes from the host peer via slug canonicalization (no agent_domains row)", async () => {
    const mod = await importFreshHandler("focus718-001");
    const { event, calls } = await runHandler(
      mod,
      {
        rows: makeFocusAgentRows(true),
        domains: ["Library", "Research", "Law"],
        agentDomains: [],
      },
      { agentId: "focus-library", sessionKey: FOCUS_LIBRARY_KEY },
    );
    // NEVER the primary query for a dedicated focus agent.
    const focusCall = calls.find((call) => call.sql.includes("get_agent_focus_bootstrap"));
    assert.ok(focusCall, "focus composition query is used");
    assert.ok(!calls.some((call) => /get_agent_bootstrap\(\$1\)/.test(call.sql)),
      "the primary query must never fire for a channel-bound focus agent");
    // AGENT rows come from the HOST PEER; the slug canonicalized
    // "library" -> "Library" against the live domain list.
    assert.deepStrictEqual(focusCall!.params, [HOST_PEER, ["Library"]]);
    const files = bootstrapFilesOf({ event, calls });
    const paths = files.map((file) => file.path);
    assert.ok(paths.includes("db:AGENT/SOUL.md"), "host peer SOUL delivered");
    assert.ok(paths.includes("db:AGENT/IDENTITY.md"), "host peer IDENTITY delivered");
    assert.ok(paths.includes("db:DOMAIN:Library/LIBRARY.md"), "Library DOMAIN row delivered");
    assert.ok(paths.includes("db:SCOPE/FOCUS_SCOPE.md"), "FOCUS_SCOPE delivered");
    assert.ok(paths.includes("db:GLOBAL/FOCUS_SPAWNING.md"), "FOCUS_SPAWNING delivered");
    assert.ok(paths.includes("db:GENERATED/DOMAIN_INDEX.md"), "DOMAIN_INDEX delivered");
    assert.ok(!paths.includes("db:AGENT/HEARTBEAT.md"), "no HEARTBEAT on any focus path");
    // Native filenames: the AGENTS.md rename is keyed on the subagent
    // session shape ALONE (nova-mind#852), and this key is channel-bound.
    for (const file of files) {
      assert.strictEqual(file.name, undefined, "channel-bound sessions keep native db: names");
    }
  });

  it("TC-718-002: multi-word hyphenated slugs canonicalize across Wave 1-4 spellings", async () => {
    const mod = await importFreshHandler("focus718-002");
    const liveDomains = [
      "Art Critique", "Blockhenge Infrastructure", "Quality Assurance",
      "Visual Art", "Research", "Law",
    ];
    const cases: Array<[string, string]> = [
      ["focus-art-critique", "Art Critique"],
      ["focus-blockhenge-infrastructure", "Blockhenge Infrastructure"],
      ["focus-quality-assurance", "Quality Assurance"],
      ["focus-visual-art", "Visual Art"],
      ["focus-research", "Research"],
      ["focus-law", "Law"],
    ];
    for (const [agentId, expected] of cases) {
      const { calls } = await runHandler(
        mod,
        { rows: makeFocusAgentRows(false), domains: liveDomains, agentDomains: [] },
        { agentId, sessionKey: `agent:${agentId}:discord:channel:1` },
      );
      const focusCall = calls.find((call) => call.sql.includes("get_agent_focus_bootstrap"));
      assert.ok(focusCall, `focus query used for ${agentId}`);
      assert.deepStrictEqual(focusCall!.params, [HOST_PEER, [expected]],
        `${agentId} canonicalizes to ["${expected}"]`);
    }
  });

  it("TC-718-003: agent_domains assignment beats slug inference (multi-domain focus-law)", async () => {
    const mod = await importFreshHandler("focus718-003");
    const { calls } = await runHandler(
      mod,
      {
        rows: makeFocusAgentRows(false),
        domains: ["Delaware Law", "Law", "Texas Law", "Library"],
        agentDomains: ["Delaware Law", "Law", "Texas Law"],
      },
      { agentId: "focus-law", sessionKey: "agent:focus-law:discord:channel:1507316562476924968" },
    );
    const focusCall = calls.find((call) => call.sql.includes("get_agent_focus_bootstrap"));
    assert.ok(focusCall);
    // Derivation: the SQL orders agent_domains rows by domain_topic, so
    // the assignment arrives alphabetically: Delaware Law, Law, Texas Law
    // — all three legal domains, NOT the slug's single ["Law"].
    assert.deepStrictEqual(focusCall!.params, [HOST_PEER, ["Delaware Law", "Law", "Texas Law"]]);
    const agentDomainsCall = calls.find((call) => /FROM agent_domains/i.test(call.sql));
    assert.ok(agentDomainsCall, "the agent_domains assignment lookup ran");
    assert.strictEqual(agentDomainsCall!.params[0], "focus-law");
  });

  it("TC-718-004: unknown focus-bogus-domain fails closed — NOTICE logged, zero DOMAIN/WORKFLOW rows, never a fallback", async () => {
    const mod = await importFreshHandler("focus718-004");
    const noticeMessage =
      'focus bootstrap for ' + HOST_PEER + ': unknown domain(s) "bogus-domain" — no DOMAIN/WORKFLOW rows were included for them; staying empty rather than falling back to own domains';
    const warnings = await captureWarns(async () => {
      const { event, calls } = await runHandler(
        mod,
        {
          rows: makeFocusAgentRows(false).filter(
            (row) => !String(row.source).startsWith("DOMAIN"),
          ),
          domains: ["Library"],
          agentDomains: [],
          notices: [noticeMessage],
        },
        { agentId: "focus-bogus-domain", sessionKey: "agent:focus-bogus-domain:discord:channel:999" },
      );
      const focusCall = calls.find((call) => call.sql.includes("get_agent_focus_bootstrap"));
      assert.ok(focusCall);
      // NEVER null domains (null would leak host orchestrator domains)
      // and NEVER the primary query.
      assert.deepStrictEqual(focusCall!.params, [HOST_PEER, ["bogus-domain"]]);
      assert.ok(!calls.some((call) => /get_agent_bootstrap\(\$1\)/.test(call.sql)));
      const files = bootstrapFilesOf({ event, calls });
      const paths = files.map((file) => file.path);
      // Zero DOMAIN/WORKFLOW rows: fail closed, no orchestrator leakage.
      assert.ok(!paths.some((p) => p.includes("DOMAIN:")), "no DOMAIN rows leak");
      assert.ok(!paths.some((p) => p.startsWith("db:WORKFLOW:")), "no WORKFLOW rows leak");
      // The sparse composition is NOT mistaken for a DB failure:
      // UNIVERSAL/GLOBAL/host AGENT/SCOPE/DOMAIN_INDEX all delivered.
      assert.ok(paths.includes("db:UNIVERSAL/AUTONOMOUS.md"));
      assert.ok(paths.includes("db:GLOBAL/FOCUS_SPAWNING.md"));
      assert.ok(paths.includes("db:AGENT/SOUL.md"));
      assert.ok(paths.includes("db:SCOPE/FOCUS_SCOPE.md"));
      assert.ok(paths.includes("db:GENERATED/DOMAIN_INDEX.md"));
      assert.ok(!paths.includes("db:AGENT/HEARTBEAT.md"));
    });
    // The server NOTICE is logged through console.warn.
    assert.ok(
      warnings.some((w) => w.includes('unknown domain(s) "bogus-domain"')),
      "the unknown-domain NOTICE is logged",
    );
  });

  it("TC-718-005: filename contract decision table — rename keys on the subagent session shape ALONE", async () => {
    const mod = await importFreshHandler("focus718-005");
    const pool = { rows: makeFocusAgentRows(false), domains: ["Library"], agentDomains: [] };
    // (a) channel-bound focus-library: native names.
    const a = await runHandler(
      mod, pool,
      { agentId: "focus-library", sessionKey: FOCUS_LIBRARY_KEY },
    );
    assert.ok(a.calls.find((c) => c.sql.includes("get_agent_focus_bootstrap")));
    for (const file of bootstrapFilesOf(a)) {
      assert.strictEqual(file.name, undefined, "(a) channel-bound keeps native names");
    }
    // (b) main/direct session of a focus agent: still native names.
    const b = await runHandler(
      mod, pool,
      { agentId: "focus-library", sessionKey: "agent:focus-library:main" },
    );
    assert.ok(b.calls.find((c) => c.sql.includes("get_agent_focus_bootstrap")));
    for (const file of bootstrapFilesOf(b)) {
      assert.strictEqual(file.name, undefined, "(b) main session keeps native names");
    }
    // (c) spawned same-agent focus (nova subagent + Focus[Library] label):
    // AGENTS.md per the #852 allowlist.
    const c = await runHandler(
      mod, pool,
      { agentId: "nova", sessionKey: "agent:nova:subagent:uuid-1", sessionLabel: "Focus[Library]" },
    );
    const cFocus = c.calls.find((call) => call.sql.includes("get_agent_focus_bootstrap"));
    assert.deepStrictEqual(cFocus!.params, ["nova", ["Library"]]);
    for (const file of bootstrapFilesOf(c)) {
      assert.strictEqual(file.name, "AGENTS.md", "(c) subagent sessions rename to AGENTS.md");
    }
    // (d) spawned subagent OF a focus agent: AGENTS.md (isSubagent shape).
    const d = await runHandler(
      mod, pool,
      { agentId: "focus-library", sessionKey: "agent:focus-library:subagent:uuid-2" },
    );
    const dFocus = d.calls.find((call) => call.sql.includes("get_agent_focus_bootstrap"));
    assert.deepStrictEqual(dFocus!.params, [HOST_PEER, ["Library"]]);
    for (const file of bootstrapFilesOf(d)) {
      assert.strictEqual(file.name, "AGENTS.md", "(d) focus-agent subagent renames to AGENTS.md");
    }
  });

  it("TC-718-006: spawned subagent of a focus agent — label beats slug; slug (never NULL) when unlabeled", async () => {
    const mod = await importFreshHandler("focus718-006");
    const pool = { rows: makeFocusAgentRows(false), domains: ["Library", "Research"], agentDomains: [] };
    // (a) explicit Focus[Research] spawn label wins over the slug.
    const a = await runHandler(
      mod, pool,
      {
        agentId: "focus-library",
        sessionKey: "agent:focus-library:subagent:uuid-a",
        sessionLabel: "Focus[Research]",
      },
    );
    const aFocus = a.calls.find((call) => call.sql.includes("get_agent_focus_bootstrap"));
    assert.deepStrictEqual(aFocus!.params, [HOST_PEER, ["Research"]]);
    for (const file of bootstrapFilesOf(a)) {
      assert.strictEqual(file.name, "AGENTS.md");
    }
    // (b) no label anywhere: the slug resolves ["Library"] — NOT null
    // (null would leak the host peer's orchestrator domains) — and the
    // AGENT rows still come from the host peer.
    const home = await makeFakeAgentHome("focus-library", "agent:focus-library:subagent:uuid-b", {
      label: "helpful task without focus marker",
    });
    try {
      const b = await runHandler(
        mod, pool,
        { agentId: "focus-library", sessionKey: "agent:focus-library:subagent:uuid-b" },
        home,
      );
      const bFocus = b.calls.find((call) => call.sql.includes("get_agent_focus_bootstrap"));
      assert.deepStrictEqual(bFocus!.params, [HOST_PEER, ["Library"]]);
      for (const file of bootstrapFilesOf(b)) {
        assert.strictEqual(file.name, "AGENTS.md");
      }
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("TC-718-007: DB-unavailable fallback excludes HEARTBEAT for BOTH focus session shapes", async () => {
    const mod = await importFreshHandler("focus718-007");
    const home = makeFallbackHome718();
    try {
      const warnings = await captureWarns(async () => {
        // (a) channel-bound: native filenames, HEARTBEAT dropped.
        const a = await runHandler(
          mod,
          { failWith: { code: "ECONNREFUSED", message: "connection refused" } },
          { agentId: "focus-library", sessionKey: "agent:focus-library:discord:channel:1494" },
          home,
        );
        const aFiles = bootstrapFilesOf(a);
        assert.ok(aFiles.length > 0, "fallback layer still delivers");
        assert.ok(
          !aFiles.some((file) => file.path === "fallback:HEARTBEAT.md"),
          "(a) channel-bound focus agent never receives fallback HEARTBEAT",
        );
        for (const file of aFiles) {
          assert.strictEqual(file.name, undefined, "(a) fallback files keep native names");
        }
        // (b) subagent: AGENTS.md, HEARTBEAT dropped.
        const b = await runHandler(
          mod,
          { failWith: { code: "ECONNREFUSED", message: "connection refused" } },
          { agentId: "focus-library", sessionKey: "agent:focus-library:subagent:uuid" },
          home,
        );
        const bFiles = bootstrapFilesOf(b);
        assert.ok(bFiles.length > 0);
        assert.ok(
          !bFiles.some((file) => file.path === "fallback:HEARTBEAT.md"),
          "(b) focus-agent subagent never receives fallback HEARTBEAT",
        );
        for (const file of bFiles) {
          assert.strictEqual(file.name, "AGENTS.md", "(b) subagent fallback renames to AGENTS.md");
        }
      });
      assert.ok(
        warnings.some((w) => w.includes("Dropping fallback HEARTBEAT")),
        "the drop is loud in both shapes",
      );
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("TC-718-008: defense-in-depth HEARTBEAT filter strips a drifted row on the channel-bound DB path", async () => {
    const mod = await importFreshHandler("focus718-008");
    const warnings = await captureWarns(async () => {
      const { event } = await runHandler(
        mod,
        { rows: makeFocusAgentRows(true), domains: ["Research"], agentDomains: [] },
        { agentId: "focus-research", sessionKey: "agent:focus-research:discord:channel:1503" },
      );
      const files = bootstrapFilesOf({ event, calls: [] });
      assert.ok(
        !files.some((file) => file.path === "db:AGENT/HEARTBEAT.md"),
        "a drifted HEARTBEAT row never survives the channel-bound focus path",
      );
      assert.ok(files.some((file) => file.path === "db:AGENT/SOUL.md"), "the rest survives");
    });
    assert.ok(
      warnings.some((w) => w.includes("Dropping") && w.includes("HEARTBEAT")),
      "the strip is logged loudly",
    );
  });

  it("TC-718-009: per-agent OpenClaw caps and the model-aware budget apply to focus-library", async () => {
    const mod = await importFreshHandler("focus718-009");
    const { resolveOpenClawCaps, CHARS_PER_TOKEN, CONTEXT_WINDOW_SHARE } = mod;
    const cfg = {
      agents: {
        defaults: { bootstrapTotalMaxChars: 60000 },
        entries: { "focus-library": { bootstrapTotalMaxChars: 2000 } },
      },
    };
    // Derivation: per-file falls to OpenClaw's built-in 20,000 (no
    // bootstrapMaxChars override anywhere); the per-agent entry binds the
    // total at 2,000.
    assert.deepStrictEqual(resolveOpenClawCaps(cfg, "focus-library"), {
      perFile: 20000,
      total: 2000,
    });
    // Budget: min(entry total 2000, 20% * 1,000,000 tok * 4 chars/tok)
    //     = min(2000, 800000) = 2000.
    const windowChars = Math.floor(1_000_000 * CHARS_PER_TOKEN * CONTEXT_WINDOW_SHARE);
    assert.strictEqual(Math.min(2000, windowChars), 2000);
    // Ranked records totaling > 2000: rows 900 chars each at ranks
    // 210,220,230,240 -> 9 + 13 + 900 + 900 = 1822 fit; the tail drops
    // WHOLE from the highest rank (230, 240), one warning per drop, and
    // SOUL/IDENTITY (ranks 10/20) survive intact.
    const rows = [
      { filename: "SOUL.md", content: "host soul", source: "AGENT", priority_rank: 10, id: 201, side: "local" },
      { filename: "IDENTITY.md", content: "host identity", source: "AGENT", priority_rank: 20, id: 202, side: "local" },
      { filename: "G1.md", content: "g".repeat(900), source: "GLOBAL", priority_rank: 210, id: 203, side: "shared" },
      { filename: "G2.md", content: "g".repeat(900), source: "GLOBAL", priority_rank: 220, id: 204, side: "shared" },
      { filename: "G3.md", content: "g".repeat(900), source: "GLOBAL", priority_rank: 230, id: 205, side: "shared" },
      { filename: "G4.md", content: "g".repeat(900), source: "GLOBAL", priority_rank: 240, id: 206, side: "shared" },
    ];
    const warnings = await captureWarns(async () => {
      const { event } = await runHandler(
        mod,
        { rows, domains: ["Library"], agentDomains: [], contextWindow: 1_000_000 },
        {
          agentId: "focus-library",
          sessionKey: FOCUS_LIBRARY_KEY,
          cfg,
          model: "gemini-4-carbon",
          modelProvider: "google",
        },
      );
      const files = bootstrapFilesOf({ event, calls: [] });
      const paths = files.map((file) => file.path);
      assert.ok(paths.includes("db:AGENT/SOUL.md"), "SOUL survives the binding budget");
      assert.ok(paths.includes("db:AGENT/IDENTITY.md"), "IDENTITY survives the binding budget");
      assert.ok(!paths.includes("db:GLOBAL/G3.md"), "rank 230 drops whole from the tail");
      assert.ok(!paths.includes("db:GLOBAL/G4.md"), "rank 240 drops whole from the tail");
    });
    const dropWarnings = warnings.filter((w) => w.includes("budget drop"));
    assert.ok(dropWarnings.some((w) => w.includes("db:GLOBAL/G3.md")), "one warning per drop: G3");
    assert.ok(dropWarnings.some((w) => w.includes("db:GLOBAL/G4.md")), "one warning per drop: G4");
    assert.ok(dropWarnings.every((w) => w.includes("budget 2000")), "the budget is the entry's 2000");
  });

  it("TC-718-010: multi-peer portability — hostPeer follows the peer host identity, never hardcoded", async () => {
    const mod = await importFreshHandler("focus718-010");
    try {
      // Graybeard's gateway: shared DOMAIN records pair with GRAYBEARD's
      // own SOUL/IDENTITY (via the injectable host-peer seam).
      mod.__testing.setHostPeerOverride("graybeard");
      const gb = await runHandler(
        mod,
        { rows: makeFocusAgentRows(false), domains: ["Research"], agentDomains: [] },
        { agentId: "focus-research", sessionKey: "agent:focus-research:discord:channel:1" },
      );
      const gbFocus = gb.calls.find((call) => call.sql.includes("get_agent_focus_bootstrap"));
      assert.deepStrictEqual(gbFocus!.params, ["graybeard", ["Research"]]);
      // Newhart's gateway: same shared records, newhart's AGENT rows.
      mod.__testing.setHostPeerOverride("newhart");
      const nh = await runHandler(
        mod,
        { rows: makeFocusAgentRows(false), domains: ["Research"], agentDomains: [] },
        { agentId: "focus-research", sessionKey: "agent:focus-research:discord:channel:1" },
      );
      const nhFocus = nh.calls.find((call) => call.sql.includes("get_agent_focus_bootstrap"));
      assert.deepStrictEqual(nhFocus!.params, ["newhart", ["Research"]]);
    } finally {
      mod.__testing.setHostPeerOverride(undefined);
    }
    // Default (no override): the OS process user IS the host peer.
    const mod2 = await importFreshHandler("focus718-010-default");
    const def = await runHandler(
      mod2,
      { rows: makeFocusAgentRows(false), domains: ["Research"], agentDomains: [] },
      { agentId: "focus-research", sessionKey: "agent:focus-research:discord:channel:1" },
    );
    const defFocus = def.calls.find((call) => call.sql.includes("get_agent_focus_bootstrap"));
    assert.deepStrictEqual(defFocus!.params, [HOST_PEER, ["Research"]]);
  });

  it("TC-718-011: non-focus ids keep the primary path; SNAP-01/SNAP-02 stay verbatim", async () => {
    const mod = await importFreshHandler("focus718-011");
    const pool = { rows: makeFocusRows(true, false), domains: ["Library"] };
    // (a) plain nova channel session: primary query, HEARTBEAT kept,
    // native names (SNAP-01 parity).
    const a = await runHandler(mod, pool, { agentId: "nova", sessionKey: "agent:nova:discord:channel:123" });
    const primaryA = a.calls.find((call) => call.sql.includes("get_agent_bootstrap($1)"));
    assert.ok(primaryA, "(a) main sessions keep the primary query");
    assert.deepStrictEqual(primaryA!.params, ["nova"]);
    const aPaths = bootstrapFilesOf(a).map((file) => file.path);
    assert.ok(aPaths.includes("db:AGENT/HEARTBEAT.md"), "(a) main sessions keep HEARTBEAT");
    assert.ok(bootstrapFilesOf(a).every((file) => file.name === undefined), "(a) native names");
    // (b) "focus" (no hyphen) and (c) "my-focus-library": NOT focus agents.
    for (const agentId of ["focus", "my-focus-library"]) {
      const r = await runHandler(
        mod, pool,
        { agentId, sessionKey: `agent:${agentId}:discord:channel:5` },
      );
      const primary = r.calls.find((call) => call.sql.includes("get_agent_bootstrap($1)"));
      assert.ok(primary, `(${agentId}) keeps the primary query`);
      assert.ok(
        !r.calls.some((call) => call.sql.includes("get_agent_focus_bootstrap")),
        `(${agentId}) never triggers the focus composition`,
      );
      assert.deepStrictEqual(primary!.params, [agentId]);
    }
    // (d) named cross-agent subagent coder: SNAP-02 verbatim — own rows,
    // NULL domains, AGENTS.md, no HEARTBEAT.
    const d = await runHandler(
      mod, pool,
      { agentId: "coder", sessionKey: "agent:coder:subagent:uuid" },
    );
    const dFocus = d.calls.find((call) => call.sql.includes("get_agent_focus_bootstrap"));
    assert.ok(dFocus, "(d) subagent sessions use the focus composition");
    assert.deepStrictEqual(dFocus!.params, ["coder", null], "(d) SNAP-02 params verbatim");
    const dFiles = bootstrapFilesOf(d);
    for (const file of dFiles) {
      assert.strictEqual(file.name, "AGENTS.md", "(d) SNAP-02 AGENTS.md verbatim");
    }
    assert.ok(
      !dFiles.some((file) => file.path === "db:AGENT/HEARTBEAT.md"),
      "(d) named subagents never carry HEARTBEAT",
    );
  });

  it("TC-ADV-001: malformed focus ids and SQL-injection payloads degrade safely, bound via parameters", async () => {
    const mod = await importFreshHandler("focus718-adv001");
    const liveDomains = ["Library", "Research"];
    // "focus-" and "focus-   ": no slug -> NOT focus agents -> primary
    // path, never an empty/null domain array on the focus query.
    for (const agentId of ["focus-", "focus-   "]) {
      const r = await runHandler(
        mod,
        { rows: makeFocusAgentRows(false), domains: liveDomains, agentDomains: [] },
        { agentId, sessionKey: `agent:${agentId}:discord:channel:7` },
      );
      assert.ok(
        r.calls.some((call) => call.sql.includes("get_agent_bootstrap($1)")),
        `${JSON.stringify(agentId)} keeps the primary path (no empty focus domains)`,
      );
      assert.ok(
        !r.calls.some((call) => call.sql.includes("get_agent_focus_bootstrap")),
        `${JSON.stringify(agentId)} never reaches the focus query`,
      );
      assert.ok(Array.isArray(r.event.context.bootstrapFiles));
    }
    // "focus---": punctuation-only slug -> focus path with the UNMATCHED
    // slug passed through (fail closed server-side via the NOTICE, never
    // an exception, never empty domains).
    const punctuation = await runHandler(
      mod,
      { rows: makeFocusAgentRows(false), domains: liveDomains, agentDomains: [] },
      { agentId: "focus---", sessionKey: "agent:focus---:discord:channel:7" },
    );
    const punctFocus = punctuation.calls.find((call) => call.sql.includes("get_agent_focus_bootstrap"));
    assert.ok(punctFocus, "punctuation slug still uses the focus composition");
    assert.deepStrictEqual(punctFocus!.params, [HOST_PEER, ["--"]]);
    // "FOCUS-LIBRARY": case-insensitive prefix resolves to Library.
    const upper = await runHandler(
      mod,
      { rows: makeFocusAgentRows(false), domains: liveDomains, agentDomains: [] },
      { agentId: "FOCUS-LIBRARY", sessionKey: "agent:FOCUS-LIBRARY:discord:channel:7" },
    );
    const upperFocus = upper.calls.find((call) => call.sql.includes("get_agent_focus_bootstrap"));
    assert.ok(upperFocus, "uppercase prefix is a focus agent");
    assert.deepStrictEqual(upperFocus!.params, [HOST_PEER, ["Library"]]);
    // SQL-injection slug: bound via $1/$2 — the payload rides params,
    // never the SQL text; unknown domain -> fail-closed 0 DOMAIN rows.
    const injection = "focus-'; DROP TABLE agents; --";
    const warnings = await captureWarns(async () => {
      const r = await runHandler(
        mod,
        {
          rows: makeFocusAgentRows(false).filter((row) => !String(row.source).startsWith("DOMAIN")),
          domains: liveDomains,
          agentDomains: [],
          notices: [
            `focus bootstrap for ${HOST_PEER}: unknown domain(s) "'; DROP TABLE agents; --"`,
          ],
        },
        { agentId: injection, sessionKey: `agent:${injection}:discord:channel:7` },
      );
      const injFocus = r.calls.find((call) => call.sql.includes("get_agent_focus_bootstrap"));
      assert.ok(injFocus, "injection-slug agent uses the focus composition");
      assert.deepStrictEqual(injFocus!.params, [HOST_PEER, ["'; DROP TABLE agents; --"]]);
      assert.ok(!injFocus!.sql.includes("DROP TABLE"), "the payload never reaches the SQL text");
      const paths = bootstrapFilesOf(r).map((file) => file.path);
      assert.ok(!paths.some((p) => p.includes("DOMAIN:")), "zero DOMAIN rows for the unknown domain");
      assert.ok(!paths.some((p) => p.startsWith("db:WORKFLOW:")), "zero WORKFLOW rows");
    });
    assert.ok(
      warnings.some((w) => w.includes("DROP TABLE agents")),
      "the unknown-domain NOTICE (carrying the payload verbatim as DATA) is logged",
    );
    // "focus-library:extra": a slug with a colon still binds as one param.
    const colon = await runHandler(
      mod,
      { rows: makeFocusAgentRows(false), domains: liveDomains, agentDomains: [] },
      { agentId: "focus-library:extra", sessionKey: "agent:focus-library:extra:discord:channel:7" },
    );
    const colonFocus = colon.calls.find((call) => call.sql.includes("get_agent_focus_bootstrap"));
    assert.ok(colonFocus);
    assert.deepStrictEqual(colonFocus!.params, [HOST_PEER, ["library:extra"]]);
    assert.ok(!colonFocus!.sql.includes("library:extra"), "the slug binds, never interpolates");
  });

  it("TC-ADV-004: agent_domains lookup failure degrades non-fatally to slug canonicalization", async () => {
    const mod = await importFreshHandler("focus718-adv004");
    const warnings = await captureWarns(async () => {
      const { event, calls } = await runHandler(
        mod,
        {
          rows: makeFocusAgentRows(false),
          domains: ["Library"],
          agentDomainsFailWith: { code: "42P01", message: "relation does not exist" },
        },
        { agentId: "focus-library", sessionKey: FOCUS_LIBRARY_KEY },
      );
      const focusCall = calls.find((call) => call.sql.includes("get_agent_focus_bootstrap"));
      assert.ok(focusCall, "the failure never crashes the bootstrap");
      assert.deepStrictEqual(focusCall!.params, [HOST_PEER, ["Library"]],
        "slug canonicalization (library -> Library) takes over");
      assert.ok(
        !calls.some((call) => /get_agent_bootstrap\(\$1\)/.test(call.sql)),
        "the primary query is never a fallback",
      );
      assert.ok(bootstrapFilesOf({ event, calls }).length > 0, "context still delivers");
    });
    assert.ok(
      warnings.some((w) => w.includes("Auxiliary query failed")),
      "the agent_domains failure is logged as a non-fatal warning",
    );
  });

  it("TC-ADV-006: duplicate/overlapping domain spellings dedupe deterministically", async () => {
    const mod = await importFreshHandler("focus718-adv006");
    // Case 1: a live list carrying BOTH spellings — the exact-match rule
    // keeps the slug verbatim, deterministically (canonicalizeFocusDomains
    // returns the exact match before the fold-key map).
    const r1 = await runHandler(
      mod,
      { rows: makeFocusAgentRows(false), domains: ["Project Management", "project-management"], agentDomains: [] },
      { agentId: "focus-project-management", sessionKey: "agent:focus-project-management:discord:channel:1" },
    );
    const f1 = r1.calls.find((call) => call.sql.includes("get_agent_focus_bootstrap"));
    assert.deepStrictEqual(f1!.params, [HOST_PEER, ["project-management"]],
      "exact live-list match is deterministic");
    // Case 2: an agent_domains assignment with mixed-case duplicates —
    // canonicalization folds both onto "Law" and the handler DEDUPES the
    // domain array (order preserved), so no duplicate selection arises.
    const r2 = await runHandler(
      mod,
      { rows: makeFocusAgentRows(false), domains: ["Law"], agentDomains: ["Law", "law"] },
      { agentId: "focus-law", sessionKey: "agent:focus-law:discord:channel:1" },
    );
    const f2 = r2.calls.find((call) => call.sql.includes("get_agent_focus_bootstrap"));
    assert.deepStrictEqual(f2!.params, [HOST_PEER, ["Law"]],
      "mixed-case duplicates collapse to exactly one domain");
  });
});
