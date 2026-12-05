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
// nova-mind#850 focus subagent bootstrap (SE #1572)
// ---------------------------------------------------------------------------

const SUBAGENT_KEY = "agent:nova:subagent:9f8e7d6c-1111-4222-8333-444455556666";
const MAIN_KEY = "agent:nova:discord:channel:15047";

function makeFocusRows() {
  return [
    { filename: "SOUL.md", content: "soul", source: "AGENT" },
    { filename: "MEMORY.md", content: "memory", source: "AGENT" },
    { filename: "TESTING_STANDARDS.md", content: "qa", source: "DOMAIN:Quality Assurance" },
    { filename: "FOCUS_SCOPE.md", content: "scope clause", source: "SCOPE" },
  ];
}

type PoolCall = { sql: string; params: unknown[] };

function makeFakePgPool(
  result: { rows: Record<string, unknown>[] } | { code: string; message: string },
) {
  const calls: PoolCall[] = [];
  class FakePool {
    constructor(_config: unknown) {}
    on() {}
    async connect() {
      return {
        on: undefined,
        async query(sql: string, params: unknown[]) {
          calls.push({ sql, params });
          if ("code" in result) {
            const error = new Error(result.message) as Error & { code: string };
            error.code = result.code;
            throw error;
          }
          return { rows: result.rows };
        },
        release() {},
      };
    }
  }
  return { FakePool, calls };
}

/** Creates a fake HOME with a per-agent session store holding one entry. */
async function makeFakeAgentHome(agentId: string, sessionKey: string, entry: Record<string, unknown>) {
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

async function runHandler(
  mod: FocusHandlerModule,
  poolResult: { rows: Record<string, unknown>[] } | { code: string; message: string },
  context: Record<string, unknown>,
  home?: string,
) {
  const { FakePool, calls } = makeFakePgPool(poolResult);
  mod.__testing.setPoolConstructor(FakePool as unknown as new (...args: any[]) => any);
  mod.__testing.resetPool();
  const originalHome = process.env.HOME;
  if (home) {
    process.env.HOME = home;
  }
  try {
    const event = { type: "agent", action: "bootstrap", sessionKey: context.sessionKey, context };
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

describe("nova-mind#850: parseFocusLabel and subagent detection", { concurrency: false }, () => {
  it("parses single, multi, and whitespace variant labels; rejects non-Focus labels", async () => {
    const { parseFocusLabel, isSubagentSessionKey } = await importFreshHandler("parse-01");
    assert.deepStrictEqual(parseFocusLabel("Focus[Quality Assurance]"), ["Quality Assurance"]);
    assert.deepStrictEqual(parseFocusLabel("Focus[Domain A, Domain B]"), ["Domain A", "Domain B"]);
    assert.deepStrictEqual(parseFocusLabel("Focus[ Domain A , Domain B ]"), ["Domain A", "Domain B"]);
    assert.deepStrictEqual(parseFocusLabel("Focus[A,,B, ]"), ["A", "B"]);
    assert.strictEqual(parseFocusLabel("se1572 spawner probe"), undefined);
    assert.strictEqual(parseFocusLabel(undefined), undefined);
    assert.strictEqual(parseFocusLabel("Focus[]"), undefined);
    assert.strictEqual(isSubagentSessionKey(SUBAGENT_KEY), true);
    assert.strictEqual(isSubagentSessionKey("subagent:legacy-key"), true);
    assert.strictEqual(isSubagentSessionKey(MAIN_KEY), false);
    assert.strictEqual(isSubagentSessionKey(undefined), false);
  });
});

describe("nova-mind#850 TC-850-DELIVER-01/SCOPE-04/MEM-01: subagent delivery shape", { concurrency: false }, () => {
  it("renames every subagent file to AGENTS.md with distinct db: paths and the focus query", async () => {
    const mod = await importFreshHandler("deliver-01");
    const { event, calls } = await runHandler(
      mod,
      { rows: makeFocusRows() },
      { agentId: "nova", sessionKey: SUBAGENT_KEY, sessionLabel: "Focus[Quality Assurance]" },
    );
    // The focus composition query is used with the parsed domains.
    assert.ok(calls[0]!.sql.includes("get_agent_focus_bootstrap"));
    assert.deepStrictEqual(calls[0]!.params, ["nova", ["Quality Assurance"]]);
    const files = event.context.bootstrapFiles as Array<{ name?: string; path: string }>;
    assert.strictEqual(files.length, 4);
    for (const file of files) {
      assert.strictEqual(file.name, "AGENTS.md");
      assert.ok(file.path.startsWith("db:"));
    }
    const paths = new Set(files.map((file) => file.path));
    assert.strictEqual(paths.size, 4, "distinct paths must not collapse");
    assert.ok([...paths].some((p) => p === "db:SCOPE/FOCUS_SCOPE.md"), "scope row survives with its own path");
  });

  it("TC-850-MEM-01: the MEMORY AGENT row is delivered (named AGENTS.md), not dropped", async () => {
    const mod = await importFreshHandler("mem-01");
    const { event } = await runHandler(
      mod,
      { rows: makeFocusRows() },
      { agentId: "nova", sessionKey: SUBAGENT_KEY, sessionLabel: "Focus[Quality Assurance]" },
    );
    const files = event.context.bootstrapFiles as Array<{ name?: string; path: string; content: string }>;
    const memory = files.find((file) => file.path === "db:AGENT/MEMORY.md");
    assert.ok(memory, "MEMORY row must be delivered for subagent sessions");
    assert.strictEqual(memory.name, "AGENTS.md");
    assert.strictEqual(memory.content, "memory");
  });

  it("SNAP-01 (hook half): non-subagent sessions keep the unchanged query and nameless files", async () => {
    const mod = await importFreshHandler("snap-01");
    const { event, calls } = await runHandler(
      mod,
      { rows: makeFocusRows() },
      { agentId: "nova", sessionKey: MAIN_KEY },
    );
    assert.ok(calls[0]!.sql.includes("get_agent_bootstrap($1)"));
    assert.deepStrictEqual(calls[0]!.params, ["nova"]);
    for (const file of event.context.bootstrapFiles as Array<{ name?: string }>) {
      assert.strictEqual(file.name, undefined, "main sessions keep the pre-#850 file shape");
    }
  });
});

describe("nova-mind#850 TC-850-DOMAIN-04..07: label resolution and same-agent detection", { concurrency: false }, () => {
  it("TC-850-DOMAIN-07: sessionLabel absent falls back to the child session entry's stored label", async () => {
    const mod = await importFreshHandler("domain-07");
    const home = await makeFakeAgentHome("nova", SUBAGENT_KEY, {
      label: "Focus[Library]",
      spawnedBy: "agent:nova:discord:channel:15047",
    });
    const { calls } = await runHandler(
      mod,
      { rows: makeFocusRows() },
      { agentId: "nova", sessionKey: SUBAGENT_KEY },
      home,
    );
    assert.deepStrictEqual(calls[0]!.params, ["nova", ["Library"]]);
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("TC-850-DOMAIN-06: context.sessionLabel wins over a stale stored entry label", async () => {
    const mod = await importFreshHandler("domain-06");
    const home = await makeFakeAgentHome("nova", SUBAGENT_KEY, {
      label: "Focus[Stale Renamed Domain]",
      spawnedBy: "agent:nova:discord:channel:15047",
    });
    const { calls } = await runHandler(
      mod,
      { rows: makeFocusRows() },
      { agentId: "nova", sessionKey: SUBAGENT_KEY, sessionLabel: "Focus[Research]" },
      home,
    );
    assert.deepStrictEqual(calls[0]!.params, ["nova", ["Research"]]);
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("TC-850-DOMAIN-05: agreement case is deterministic", async () => {
    const mod = await importFreshHandler("domain-05");
    const home = await makeFakeAgentHome("nova", SUBAGENT_KEY, {
      label: "Focus[Database]",
      spawnedBy: "agent:nova:discord:channel:15047",
    });
    const { calls } = await runHandler(
      mod,
      { rows: makeFocusRows() },
      { agentId: "nova", sessionKey: SUBAGENT_KEY, sessionLabel: "Focus[Database]" },
      home,
    );
    assert.deepStrictEqual(calls[0]!.params, ["nova", ["Database"]]);
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("TC-850-DOMAIN-04: unlabeled same-agent subagent uses the focus query with NULL domains", async () => {
    const mod = await importFreshHandler("domain-04");
    const home = await makeFakeAgentHome("nova", SUBAGENT_KEY, {
      label: "SE task label without focus marker",
      spawnedBy: "agent:nova:discord:channel:15047",
    });
    const { calls } = await runHandler(
      mod,
      { rows: makeFocusRows() },
      { agentId: "nova", sessionKey: SUBAGENT_KEY },
      home,
    );
    assert.ok(calls[0]!.sql.includes("get_agent_focus_bootstrap"));
    assert.deepStrictEqual(calls[0]!.params, ["nova", null]);
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("SNAP-02 (hook half): unlabeled cross-agent named subagent keeps get_agent_bootstrap selection", async () => {
    const mod = await importFreshHandler("snap-02");
    const home = await makeFakeAgentHome("coder", "agent:coder:subagent:1111-2222-3333-444455556666", {
      label: "helpful task",
      spawnedBy: "agent:nova:discord:channel:15047",
    });
    const key = "agent:coder:subagent:1111-2222-3333-444455556666";
    const { calls } = await runHandler(
      mod,
      { rows: makeFocusRows() },
      { agentId: "coder", sessionKey: key },
      home,
    );
    assert.ok(calls[0]!.sql.includes("get_agent_bootstrap($1)"), "named cross-agent selection is byte-identical to today");
    assert.deepStrictEqual(calls[0]!.params, ["coder"]);
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("TC-850-DOMAIN-07 degradation: a broken session store never hangs or throws", async () => {
    const mod = await importFreshHandler("domain-07-broken");
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "se1572-focus-home-"));
    const { event } = await runHandler(
      mod,
      { rows: makeFocusRows() },
      { agentId: "nova", sessionKey: SUBAGENT_KEY },
      home,
    );
    // No label resolvable and spawner unknown: conservative default = today's
    // unchanged selection for the subagent (still delivered, renamed AGENTS.md).
    assert.ok(Array.isArray(event.context.bootstrapFiles));
    fs.rmSync(home, { recursive: true, force: true });
  });
});

describe("nova-mind#850 TC-850-FALLBACK-01..04: DB-unavailable degradation for focus sessions", { concurrency: false }, () => {
  const focusContext = { agentId: "nova", sessionKey: SUBAGENT_KEY, sessionLabel: "Focus[Quality Assurance]" };

  it("FALLBACK-01: ECONNREFUSED degrades to the static fallback layer", async () => {
    const mod = await importFreshHandler("fallback-01");
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "se1572-focus-home-"));
    const { event } = await runHandler(
      mod,
      { code: "ECONNREFUSED", message: "connection refused" },
      focusContext,
      home,
    );
    const files = event.context.bootstrapFiles as Array<{ path: string }>;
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
        { code: "42883", message: "function does not exist" },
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
      await runHandler(mod, { code: "42501", message: "permission denied" }, focusContext, home);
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
      { code: "SOME_NEW_PG_FAILURE", message: "boom" },
      focusContext,
      home,
    );
    assert.ok(Array.isArray(event.context.bootstrapFiles));
    fs.rmSync(home, { recursive: true, force: true });
  });
});
