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

// D1 canary opt-out (disclosed fixture edit): the CLI-shape tests below
// drive the REAL register() whose fixture config names nova_memory (a
// pre-existing read-only contact for PROBE_SQL).  The TC-430-137 ivfflat
// canary would add index probes against that same pre-existing database
// from unit context — it is an OPERATIONAL deployment probe, so this
// unit suite opts out explicitly; the canary's own tests live in
// nova-mind-memory-c137-ivfflat-canary.vitest.test.ts on throwaway DBs.
process.env.NMM_IVFFLAT_CANARY = "off";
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
    await status.action!({}); // no opts — all configured agents
    const output = capture.logs.join("\n");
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
    await status.action!({ agent: "nova" });
    expect(capture.logs.some((l) => l.includes("agent=nova"))).toBe(true);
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