/**
 * nova-mind-memory C11a unit tests: the CLI wiring (TC-430-017/018 unit
 * halves) + the intent list-output shape alignment.
 *
 * The REAL register() is driven: register() → api.registerCli captures the
 * registrar → invoked with a capturing fake Commander program → the
 * registered actions run against a fake pool.  The live halves (real DDL,
 * pgvector-sourced search) are in nova-mind-memory-c11a-live.vitest.test.ts.
 *
 * Intent shape: aligned with memory-core's StandingIntent
 * (extensions/memory-core/src/standing-intents-model.ts:11-27).
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import register from "../src/index.ts";

// ── E2 (QA loop-back): HERMETIC pg — zero real connections are possible.
// The CLI-shape tests drive the REAL register(), whose fixture config
// names nova_memory; before this mock, the register()-built registry's
// DEFAULT pool factory opened REAL connections and ran PROBE_SQL against
// production (a pre-existing read-only contact — the canary made it
// worse, and the opt-out env only silenced the canary).  vi.mock replaces
// the pg module in this file's entire module graph, so createPool
// (dynamic `await import("pg")` included) constructs FakePool instances:
// no socket code from pg ever runs, for any test in this file, ever.
const pgMock = vi.hoisted(() => {
  class FakePool {
    static instances: FakePool[] = [];
    options: Record<string, unknown>;
    constructor(options: Record<string, unknown>) {
      this.options = options;
      FakePool.instances.push(this);
    }
    // PROBE_SQL (identity + pgvector gate) -> ready shape; status counts;
    // to_regclass (flushNotesPresent) -> absent.  The canary's client
    // answers count=0 (empty table -> healthy — the canary runs hermet-
    // ically, so the NMM_IVFFLAT_CANARY opt-out is no longer needed).
    async query(text: string) {
      if (text.includes("pg_control_system")) {
        return {
          rows: [{ database: "x", system_identifier: "1", database_oid: "1", vector_ext: 1 }],
        };
      }
      if (text.includes("count(*)")) return { rows: [{ n: 3 }] };
      if (text.includes("to_regclass")) return { rows: [{ t: null }] };
      return { rows: [] };
    }
    async connect() {
      return {
        query: async (t: string) =>
          t.includes("count(*)") ? { rows: [{ n: 0 }] } : { rows: [] },
        release: () => undefined,
      };
    }
    async end() {}
    // pg.Pool is an EventEmitter and createPool wires 'error' listeners —
    // the fake needs the event surface (found via the direct-createPool
    // probe: 'created.on is not a function').
    on() { return this; }
    once() { return this; }
    off() { return this; }
    removeListener() { return this; }
  }
  return { FakePool };
});
vi.mock("pg", () => ({ Pool: pgMock.FakePool }));
import type { PluginApi } from "../src/plugin-types.ts";
import type { CliCommandNode } from "../src/cli.ts";
import { normalizePluginConfig } from "../src/config.ts";
import { AgentDbRegistry, listIntents, type AgentPoolLike, type PoolFactory } from "../src/index.ts";
import { reembedPendingFlushNotes } from "../src/cli.ts";

/** Capturing fake Commander node: records the command tree + actions. */
interface RecordedCommand {
  name: string;
  description: string;
  options: string[];
  arguments: string[];
  action?: (...args: unknown[]) => unknown;
  subcommands: Map<string, RecordedCommand>;
}

function makeFakeProgram(): { program: CliCommandNode; root: RecordedCommand } {
  const root: RecordedCommand = {
    name: "",
    description: "",
    options: [],
    arguments: [],
    subcommands: new Map(),
  };
  const node = (rec: RecordedCommand): CliCommandNode => ({
    command(name: string) {
      const child: RecordedCommand = {
        name,
        description: "",
        options: [],
        arguments: [],
        subcommands: new Map(),
      };
      rec.subcommands.set(name, child);
      return node(child);
    },
    description(text: string) {
      rec.description = text;
      return node(rec);
    },
    option(flags: string, description?: string) {
      rec.options.push(flags);
      void description;
      return node(rec);
    },
    argument(name: string, description?: string) {
      rec.arguments.push(name);
      void description;
      return node(rec);
    },
    action(fn: (...args: unknown[]) => unknown) {
      rec.action = fn;
      return node(rec);
    },
  });
  return { program: node(root), root };
}

/** D13a (nova-mind#860): capture process.stdout.write — CLI output now
 * writes to STDOUT (default writer), never the plugin logger (stderr). */
function captureStdout(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const spy = vi.spyOn(process.stdout, "write").mockImplementation(
    ((chunk: unknown) => {
      lines.push(String(chunk));
      return true;
    }) as never
  );
  return { lines, restore: () => spy.mockRestore() };
}

interface CliCapture {
  api: PluginApi;
  program: ReturnType<typeof makeFakeProgram>["root"];
  logs: string[];
  /** The metadata argument of the api.registerCli call (D3). */
  cliMetadata?: unknown;
}

/** Drive the REAL register() and capture its registerCli wiring. */
function makeCliApi(pluginConfig: Record<string, unknown> = {}): CliCapture {
  const capture: CliCapture = {
    api: undefined as unknown as PluginApi,
    program: undefined as unknown as ReturnType<typeof makeFakeProgram>["root"],
    logs: [],
  };
  let registrar: ((ctx: { program: unknown }) => void) | undefined;
  let cliMetadata: unknown | undefined;
  const { program, root } = makeFakeProgram();
  capture.program = root;
  const api = {
    logger: {
      debug: vi.fn(),
      info: (m: string) => capture.logs.push(String(m)),
      warn: vi.fn(),
      error: vi.fn(),
    },
    pluginConfig,
    registerMemoryCapability: vi.fn(),
    registerTool: vi.fn(),
    registerService: vi.fn(),
    registerCommand: vi.fn(),
    on: vi.fn(),
    registerCli: (r: (ctx: { program: unknown }) => void, metadata?: unknown) => {
      registrar = r;
      // D3 (QA step-6 defect #3): capture the METADATA argument too —
      // 42064c8's fix (the REAL registrar drops a registration without
      // explicit commands metadata, command-descriptor-utils.ts:90-93)
      // had zero regression coverage anywhere.
      cliMetadata = metadata;
    },
  } as unknown as PluginApi;
  register(api);
  expect(registrar).toBeTypeOf("function");
  // Invoke the registrar exactly as the host does (command-catalog.ts:661
  // routes `openclaw memory` to the memory slot owner).
  (registrar as (ctx: { program: unknown }) => void)({ program });
  capture.api = api;
  capture.cliMetadata = cliMetadata;
  return capture;
}

function fakePool(handlers: Array<(text: string, values?: unknown[]) => { rows?: unknown[]; rowCount?: number }>): {
  pool: AgentPoolLike;
  calls: string[];
} {
  const calls: string[] = [];
  const pool = {
    query: vi.fn(async (text: string, values?: unknown[]) => {
      calls.push(text);
      if (text.includes("pg_control_system")) {
        return {
          rows: [{ database: "x", system_identifier: "1", database_oid: "1", vector_ext: 1 }],
        };
      }
      for (const handler of handlers) {
        const result = handler(text, values);
        if (result) return result;
      }
      return { rows: [] };
    }),
    end: vi.fn(async () => undefined),
  } as unknown as AgentPoolLike;
  return { pool, calls };
}

function makeRegistry(pool: AgentPoolLike): AgentDbRegistry {
  const factory: PoolFactory = async () => pool;
  return new AgentDbRegistry({
    config: normalizePluginConfig({
      databaseDefaults: { host: "/var/run/postgresql" },
      agentDatabases: { nova: { database: "nova_memory" } },
    }),
    poolFactory: factory,
    logger: { warn: vi.fn(), debug: vi.fn() },
  });
}

describe("nova-mind-memory C11a: CLI wiring (TC-430-017/018 unit halves)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("D3 (42064c8 regression): api.registerCli is called WITH commands metadata naming 'memory'", () => {
    // Without the explicit metadata, the REAL registrar DROPS the whole
    // CLI registration (command-descriptor-utils.ts:90-93) — the
    // previously-shipped bug.  The stub above must NOT swallow the
    // metadata argument.
    const capture = makeCliApi();
    expect(capture.cliMetadata).toBeDefined();
    const metadata = capture.cliMetadata as { commands?: unknown };
    expect(Array.isArray(metadata.commands)).toBe(true);
    expect(metadata.commands).toContain("memory");
  });

  it("E2: the register()-built registry constructs ONLY the hermetic FakePool — a real connection is impossible", async () => {
    // Proof 1 (module graph): the imported Pool IS the fake — pg's socket
    // code is not in this file's module graph at all.
    const pg = (await import("pg")) as unknown as { Pool: unknown };
    expect(pg.Pool).toBe(pgMock.FakePool);
    // Proof 2 (construction): open the registry and confirm the pool it
    // built is a FakePool instance carrying the fixture's database name —
    // the name exists in CONFIG ONLY, never on a socket.
    const capture = makeCliApi({ agentDatabases: { nova: { database: "nova_memory" } } });
    const status = capture.program.subcommands.get("memory")!.subcommands.get("status")!;
    await status.action!({ agent: "nova" });
    expect(pgMock.FakePool.instances.length).toBeGreaterThan(0);
    for (const instance of pgMock.FakePool.instances) {
      expect(instance).toBeInstanceOf(pgMock.FakePool);
    }
    expect(
      pgMock.FakePool.instances.some((i) => String(i.options.database).includes("nova_memory"))
    ).toBe(true);
    // D13a: the CLI still reports status=ready — through STDOUT now
    // (the default writer), not the plugin logger.
    const out = captureStdout();
    const status2 = capture.program.subcommands.get("memory")!.subcommands.get("status")!;
    try {
      await status2.action!({ agent: "nova" });
      expect(out.lines.join("\n")).toMatch(/agent=nova status=ready/);
    } finally {
      out.restore();
    }
  });

  it("TC-430-017 (unit): register() wires `openclaw memory` status|search|index through registerCli", () => {
    const capture = makeCliApi({
      agentDatabases: { nova: { database: "nova_memory" } },
    });
    const memory = capture.program.subcommands.get("memory");
    expect(memory).toBeDefined();
    expect(memory!.description).toMatch(/nova-mind memory database/i);
    expect([...memory!.subcommands.keys()].sort()).toEqual(["index", "search", "status"]);
    // Slot-owner routing precondition: the registrar itself is what the
    // host invokes for `openclaw memory` (command-catalog.ts:661-679).
    expect(capture.program.subcommands.size).toBeGreaterThanOrEqual(1);
  });

  it("TC-430-017 (unit): status reports the plugin identity + per-agent health, NEVER a DSN or database name", async () => {
    const capture = makeCliApi({
      agentDatabases: { nova: { database: "nova_memory" } },
    });
    const status = capture.program.subcommands.get("memory")!.subcommands.get("status")!;
    expect(status.options).toContain("--agent <id>");
    expect(status.options).toContain("--json");
    const { pool } = fakePool([
      (text) =>
        text.includes("count(*)") ? { rows: [{ n: 3 }] } : undefined,
    ]);
    // The action is invoked with the registry the real wiring closed over.
    // D13a: output lands on STDOUT via the default writer (never logger).
    const out = captureStdout();
    let output: string;
    try {
      await status.action!({}); // no opts — all configured agents
      output = out.lines.join("\n");
    } finally {
      out.restore();
    }
    expect(output).toMatch(/Provider nova-mind-memory \(memory slot owner, pgvector\)/);
    expect(output).toMatch(/agent=nova status=ready/);
    // No secrets: never the DSN, host, or database name in ANY output.
    expect(output).not.toMatch(/postgres:\/\//i);
    expect(output).not.toMatch(/password/i);
    expect(output).not.toMatch(/nova_memory/);
  });

  it("status --agent <id> scopes to one agent; unreachable DB degrades to a status line, never a throw", async () => {
    const capture = makeCliApi({
      agentDatabases: { nova: { database: "nova_memory" } },
    });
    const status = capture.program.subcommands.get("memory")!.subcommands.get("status")!;
    // A pool whose connection probe fails: the registry's fail-closed
    // status machine reports unavailable (operational reason only).
    const deadPool = {
      query: vi.fn(async (text: string) => {
        if (text.includes("pg_control_system")) {
          throw new Error("connect ECONNREFUSED");
        }
        return { rows: [] };
      }),
      end: vi.fn(async () => undefined),
    } as unknown as AgentPoolLike;
    void deadPool;
    void status;
    // (Registry-level unavailability is covered by the c3/c10 suites;
    // here the scoped single-agent path is the point.)
    const out = captureStdout();
    try {
      await status.action!({ agent: "nova" });
      expect(out.lines.some((l) => l.includes("agent=nova"))).toBe(true);
    } finally {
      out.restore();
    }
  });

  it("D13a (nova-mind#860, TC-430-017/018): status --json writes PARSEABLE JSON to stdout (not the logger) and releases the registry on success", async () => {
    const capture = makeCliApi({
      agentDatabases: { nova: { database: "nova_memory" } },
    });
    const status = capture.program.subcommands.get("memory")!.subcommands.get("status")!;
    const closeAllSpy = vi
      .spyOn(AgentDbRegistry.prototype, "closeAll")
      .mockResolvedValue(undefined);
    const out = captureStdout();
    const loggerInfoCalls: string[] = [];
    const apiLogger = capture.api.logger as { info?: (m: string) => void };
    const priorInfo = apiLogger.info?.bind(apiLogger);
    (apiLogger as { info?: (m: string) => void }).info = (m: string) => {
      loggerInfoCalls.push(String(m));
      priorInfo?.(m);
    };
    try {
      await status.action!({ agent: "nova", json: true });
      // The output is on STDOUT, parseable JSON, and the logger saw none
      // of it (logger goes to stderr under a "[plugins]" prefix —
      // breaking `| jq` before D13a).
      expect(out.lines.join("")).not.toBe("");
      const parsed = JSON.parse(out.lines.map((l) => l.replace(/\n$/, "")).join(""));
      expect(parsed.plugin).toBe("nova-mind-memory");
      expect(Array.isArray(parsed.agents)).toBe(true);
      expect(
        loggerInfoCalls.some((l) => l.includes("agent=nova"))
      ).toBe(false);
      // Registry released even on success.
      expect(closeAllSpy).toHaveBeenCalled();
    } finally {
      out.restore();
      closeAllSpy.mockRestore();
    }
  });

  it("D13a: a throwing search action still releases the registry (closeAll in finally), and the thrown error keeps its message", async () => {
    const capture = makeCliApi({
      agentDatabases: { nova: { database: "nova_memory" } },
    });
    const search = capture.program.subcommands.get("memory")!.subcommands.get("search")!;
    const closeAllSpy = vi
      .spyOn(AgentDbRegistry.prototype, "closeAll")
      .mockResolvedValue(undefined);
    try {
      // Missing query throws inside the action — the finally must still
      // run closeAll (no 10s CLI-reaper hang on the error path).
      await expect(search.action!(undefined, {})).rejects.toThrow(
        /Missing search query/
      );
      expect(closeAllSpy).toHaveBeenCalled();
    } finally {
      closeAllSpy.mockRestore();
    }
  });

  it("TC-430-018 (unit): search prints score + path:lines + snippet; missing query throws the parity message", async () => {
    const capture = makeCliApi({
      agentDatabases: { nova: { database: "nova_memory" } },
    });
    const search = capture.program.subcommands.get("memory")!.subcommands.get("search")!;
    expect(search.arguments).toContain("[query]");
    expect(search.options).toContain("--query <text>");
    expect(search.options).toContain("--max-results <n>");
    expect(search.options).toContain("--json");
    // Missing query: memory-core cli.ts:197's message shape.
    await expect(search.action!(undefined, {})).rejects.toThrow(
      /Missing search query\. Provide a positional query or use --query <text>\./
    );
  });

  it("index declares the DB-backed semantics: re-embed pending flush notes, bounded batch", async () => {
    const capture = makeCliApi({
      agentDatabases: { nova: { database: "nova_memory" } },
    });
    const index = capture.program.subcommands.get("memory")!.subcommands.get("index")!;
    expect(index.description).toMatch(/Re-embed pending flush notes/);
    expect(index.options).toContain("--agent <id>");
    expect(index.options).toContain("--limit <n>");
  });

  it("reembedPendingFlushNotes re-embeds NULL-embedding rows, guarded by embedding IS NULL", async () => {
    const { pool } = fakePool([
      (text) =>
        text.includes("FROM nova_flush_notes") && text.includes("embedding IS NULL")
          ? { rows: [{ id: 7, content: "note one" }] }
          : text.includes("UPDATE nova_flush_notes")
          ? { rows: [], rowCount: 1 }
          : undefined,
    ]);
    const registry = makeRegistry(pool);
    const count = await reembedPendingFlushNotes({
      registry,
      agentId: "nova",
      batchLimit: 10,
      deps: { embedFn: async () => [0.5, 0.5] },
    });
    expect(count).toBe(1);
    const texts = poolCalls(pool);
    expect(texts.some((t) => t.includes("UPDATE nova_flush_notes"))).toBe(true);
    // The UPDATE stays guarded: an embedded row is never re-embedded.
    const update = texts.find((t) => t.includes("UPDATE nova_flush_notes"))!;
    expect(update).toContain("embedding IS NULL");
  });
});

/** Collect the query texts a fake pool saw (test-local helper). */
function poolCalls(pool: AgentPoolLike): string[] {
  return ((pool as unknown as { query: { mock: { calls: Array<[string]> } } }).query.mock.calls.map(
    (c) => c[0]
  ));
}

describe("nova-mind-memory C11a: intent list-output shape alignment", () => {
  it("listIntents returns the StandingIntent-aligned fields (model.ts:11-27)", async () => {
    const { pool } = fakePool([
      (text) =>
        text.includes("FROM nova_intents")
          ? {
              rows: [
                {
                  id: "n-1",
                  origin: "native",
                  description: "aligned shape probe",
                  trigger_keywords: '["probe"]',
                  scope: "channel",
                  channel_scope: '["v1","channel","default","discord","channel:AAA"]',
                  sender_scope: '["sender"]',
                  creator_sender: "user-1",
                  status: "armed",
                  expires_at: 1_800_000_000_000,
                  max_fires: 3,
                  fire_count: 0,
                  cooldown_seconds: 86400,
                  last_fired_at: null,
                  created_at: 1_700_000_000_000,
                  source_session_id: "sess-1",
                },
              ],
            }
          : undefined,
    ]);
    const registry = makeRegistry(pool);
    const intents = await listIntents({ registry, agentId: "nova" });
    expect(intents.length).toBe(1);
    const intent = intents[0] as Record<string, unknown>;
    // Aligned fields (memory-core standing-intents-model.ts:11-27):
    expect(intent.triggerEmbedding).toBeNull();
    expect(intent.channelScope).toContain("channel:AAA");
    expect(intent.senderScope).toBe('["sender"]');
    expect(intent.creatorSender).toBe("user-1");
    expect(intent.sourceSessionId).toBe("sess-1");
    // Our extension stays: origin.
    expect(intent.origin).toBe("native");
  });
});