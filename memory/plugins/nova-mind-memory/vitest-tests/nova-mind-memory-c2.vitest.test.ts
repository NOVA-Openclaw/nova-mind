import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, readFileSync, existsSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import * as os from "os";

/**
 * Skeleton tests for nova-mind-memory (SE #1509 C2).
 *
 * Covers TC-430-001, 004, 015 (shape half), 012, 033, 043, 079, 113, 114,
 * 118 at the unit level.  The real-loader/gateway-boot variants of the
 * shape tests land with the C12/C13 dual-run harness.  No test touches a
 * database: pg is mocked and $HOME is redirected, so nothing here reaches
 * production or staging Postgres (per the SE #1509 DB rule, DB-touching
 * tests are staging-only and start with C3).
 *
 * Fixture-value derivations (all literals explained):
 * - "nova_memory"/"newhart_memory"/"victoria_memory" — real per-agent DB
 *   names from the Final Design rollout list (AC4/AC5); used to prove the
 *   override map and the <agent>_memory convention interact correctly.
 * - "lesson": 3.0, "entity_fact": 1.0, "episodic": 0.5 — the non-identity
 *   weight triple from TC-430-038's own example, reused so the default-weight
 *   test (TC-430-043) and the later ranking test share one vocabulary.
 * - "psychic_type" — a deliberately unknown type name proving an omitted/
 *   unconfigured type ranks at default 1.0 rather than being excluded.
 * - pg fixture values (host "pg-test-host", port 6543, user "pgtest",
 *   password "pg-test-secret", database "nova_memory") — synthetic; the
 *   password literal is asserted present in the Pool constructor args (its
 *   one legitimate destination) and asserted ABSENT from every captured
 *   log line (TC-430-113/114's negative half).
 * - "snowflake-arctic-embed2" — the only supported model (AC1); the wrong-
 *   model test uses "text-embedding-3-large" as a plausible-but-rejected
 *   alternative.
 * - Host source path default "/home/nova/nova-openclaw-production" — the
 *   pinned 11.10 contract tree (TEST-CASES-ISSUE-430.md §Pinned artifacts);
 *   OPENCLAW_HOST_SRC_OVERRIDE lets CI point the TC-430-012 lookup at the
 *   12.2 mirror leg.
 */

// The Pool mock implementation must be a REGULAR function (not an arrow):
// pg-pool.ts constructs it with `new`, and arrow functions are not
// constructable — vitest 5 surfaces that as "is not a constructor".

/**
 * #869 (disclosed assertion-edit helper): unwrap the host's AgentToolResult
 * envelope — { content: [{ type: "text", text }], details } — from a tool
 * execute() result.  Asserts the full host contract (exactly the two keys,
 * iterable non-empty text blocks, JSON round-trip deep-equals details) so
 * every migrated domain assertion below still runs against the real
 * payload, just one level down.  Mirrors TEST-CASES-ISSUE-869.md §3.
 */
function expectAgentToolResult<T extends Record<string, unknown>>(res: unknown): T {
  expect(res).toBeTruthy();
  expect(typeof res).toBe("object");
  const envelope = res as { content?: unknown; details?: unknown };
  expect(Object.keys(envelope).sort()).toEqual(["content", "details"]);
  expect(Array.isArray(envelope.content)).toBe(true);
  // Code Mode unwrap contract: content MUST be iterable and non-empty text blocks.
  const blocks = [...(envelope.content as Array<{ type: unknown; text: unknown }>)];
  expect(blocks.length).toBeGreaterThanOrEqual(1);
  expect(blocks[0].type).toBe("text");
  expect(typeof blocks[0].text).toBe("string");
  const parsed = JSON.parse(blocks[0].text as string);
  expect(parsed).toEqual(envelope.details);
  return envelope.details as T;
}
vi.mock("pg", () => ({
  Pool: vi.fn().mockImplementation(function () {
    return {
      on: vi.fn(),
      end: vi.fn().mockResolvedValue(undefined),
    };
  }),
}));

import { Pool } from "pg";
import register, {
  normalizePluginConfig,
  resolveAgentDatabaseName,
  resolveTypeWeight,
  buildMemoryCapability,
  buildPromptSection,
  createMemorySearchTool,
  AgentDbRegistry,
  createMemoryGetTool,
  loadPgConfig,
  getPool,
  closePool,
  SUPPORTED_EMBEDDING_MODEL,
  DEFAULT_TYPE_WEIGHT,
  type PluginApi,
} from "../src/index.ts";

interface Captured {
  capabilities: any[];
  tools: Array<{ names: readonly string[] }>;
  logs: { info: string[]; error: string[]; debug: string[]; warn: string[] };
  // C11: the captured CLI registrars (fixture plumbing).
  cliRegistrars: Array<(ctx: {
    program: unknown;
    config: Record<string, unknown>;
    workspaceDir?: string;
    logger: unknown;
  }) => void>;
}

function makeFakeApi(pluginConfig: Record<string, unknown> = {}): {
  api: PluginApi;
  captured: Captured;
} {
  const captured: Captured = {
    capabilities: [],
    tools: [],
    logs: { info: [], error: [], debug: [], warn: [] },
    hooks: {},
    services: [],
    commands: [],
    cliRegistrars: [] as Array<(ctx: {
      program: unknown;
      config: Record<string, unknown>;
      workspaceDir?: string;
      logger: unknown;
    }) => void>,
  };
  const api: PluginApi = {
    logger: {
      debug: (m: string) => captured.logs.debug.push(m),
      info: (m: string) => captured.logs.info.push(m),
      warn: (m: string) => captured.logs.warn.push(m),
      error: (m: string) => captured.logs.error.push(m),
    },
    pluginConfig,
    registerMemoryCapability: (capability) => {
      captured.capabilities.push(capability);
    },
    registerTool: (_create, meta) => {
      captured.tools.push(meta);
    },
    // C7 fixture plumbing: register() now subscribes to
    // before_prompt_build (intent firing); capture handlers like the
    // memory-extract suite does.  No assertions depend on this member —
    // it exists so register() completes.
    on(hook: string, handler: unknown) {
      captured.hooks[hook] = handler;
    },
    // C8 fixture plumbing: register() now registers the maintenance
    // service and the /dreaming command.  Captured — and the C8-fix
    // /dreaming test below INVOKES the captured command handler
    // (that is the point of the fix).
    registerService: (service: unknown) => {
      captured.services.push(service);
    },
    registerCommand: (command: unknown) => {
      captured.commands.push(command);
    },
    // C11 fixture plumbing: register() now registers the memory CLI;
    // capture the registrar so the c11a suite drives the REAL wiring.
    registerCli: (registrar: unknown) => {
      captured.cliRegistrars.push(registrar as (ctx: {
        program: unknown;
        config: Record<string, unknown>;
        workspaceDir?: string;
        logger: unknown;
      }) => void);
    },
  };
  return { api, captured };
}

function makeHomeDir(): string {
  return mkdtempSync(join(tmpdir(), "nova-mind-memory-c2-"));
}

function writePostgresJson(
  homeDir: string,
  config: Record<string, unknown>
): void {
  const dir = join(homeDir, ".openclaw");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "postgres.json"), JSON.stringify(config));
}

function cleanupHomeDir(homeDir: string): void {
  try {
    rmSync(homeDir, { recursive: true, force: true });
  } catch {}
}

/** Snapshot of every PG*-family env key, for TC-430-113 byte comparison. */
function pgEnvSnapshot(): Record<string, string | undefined> {
  const snap: Record<string, string | undefined> = {};
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PG")) snap[key] = process.env[key];
  }
  return snap;
}

describe("nova-mind-memory C2 skeleton (TC-430-001/004/015/012/033/043/079/113/114/118)", () => {
  let originalHome: string | undefined;
  let homeDir: string;

  beforeEach(() => {
    originalHome = process.env.HOME;
    homeDir = makeHomeDir();
    process.env.HOME = homeDir;
    // Clear PG* env so tests are hermetic against the host's real env.
    for (const key of Object.keys(process.env)) {
      if (key.startsWith("PG")) delete process.env[key];
    }
    vi.mocked(Pool).mockClear();
  });

  afterEach(() => {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    cleanupHomeDir(homeDir);
  });

  // ── TC-430-001: manifest declares kind "memory" and a valid cliCommands ──
  it("TC-430-001: manifest declares kind memory and a memory cliCommand with subcommands", () => {
    const manifest = JSON.parse(
      readFileSync(
        join(import.meta.dirname, "..", "openclaw.plugin.json"),
        "utf8"
      )
    );
    expect(manifest.kind).toBe("memory");
    const cli = (manifest.cliCommands ?? []).find(
      (c: any) => c.name === "memory"
    );
    expect(cli).toBeDefined();
    expect(cli.hasSubcommands).toBe(true);
    // configSchema present and object-typed (host manifest loader contract).
    expect(manifest.configSchema?.type).toBe("object");
  });

  // ── TC-430-004 / TC-430-015 (shape half): all eight keys own-enumerable ──
  it("TC-430-004/015: registerMemoryCapability payload carries all eight keys as own-enumerable properties", () => {
    const { api, captured } = makeFakeApi();
    register(api);

    expect(captured.capabilities.length).toBe(1);
    const capability = captured.capabilities[0];

    // The eight committed keys — Object.keys must be a SUPERSET.  This is
    // the ruling-C defence: a present key (even undefined-valued `runtime`)
    // shadows a memory-core sidecar value; an omitted key would fall through.
    const expectedKeys = [
      "providerRuntime",
      "runtime",
      "promptBuilder",
      "providerFlushPlanResolver",
      "recallToolNames",
      "deterministicRecallToolName",
      "supportsPrivateTranscriptRecall",
      "publicArtifacts",
    ];
    for (const key of expectedKeys) {
      expect(Object.prototype.hasOwnProperty.call(capability, key)).toBe(true);
    }
    expect(Object.keys(capability)).toEqual(
      expect.arrayContaining(expectedKeys)
    );

    // Field values committed by the Final Design.
    expect(capability.recallToolNames).toEqual(["memory_search", "memory_get"]);
    expect(capability.deterministicRecallToolName).toBe("memory_search");
    expect(capability.supportsPrivateTranscriptRecall).toBe(true);
    // `runtime` is deliberately present-but-undefined (providerRuntime is
    // the active surface); assert the shadowing intent, not just presence.
    expect("runtime" in capability).toBe(true);
    expect(capability.runtime).toBeUndefined();
    expect(typeof capability.providerRuntime.open).toBe("function");
    expect(typeof capability.promptBuilder).toBe("function");
    expect(typeof capability.providerFlushPlanResolver).toBe("function");
  });

  // ── C8 fix loop item 2 (the LOW finding): flint could not find
  //    /dreaming actually registered.  This drives the REAL register()
  //    and INVOKES the captured command handler end-to-end. ──
  it("C8 fix item 2: register() wires the real /dreaming command — status/on/off drive the live handler", async () => {
    const { api, captured } = makeFakeApi();
    register(api);

    // The command is REGISTERED by register() itself — not just
    // referenced by test fixtures (flint's finding).
    expect(captured.commands.length).toBe(1);
    const cmd = captured.commands[0] as {
      name: string;
      description: string;
      acceptsArgs: boolean;
      exposeSenderIsOwner: boolean;
      handler: (ctx: { args?: string; senderIsOwner?: boolean }) => Promise<{ text: string }>;
    };
    expect(cmd.name).toBe("dreaming");
    expect(cmd.acceptsArgs).toBe(true);
    expect(cmd.exposeSenderIsOwner).toBe(true);

    // Drive the REAL handler: status reports the default (enabled).
    const status = await cmd.handler({ args: "status", senderIsOwner: true });
    expect(status.text).toMatch(/nova-mind-memory maintenance: enabled/);
    expect(status.text).toMatch(/last cycle never/);

    // Owner off → disabled, and the follow-up status agrees.
    const off = await cmd.handler({ args: "off", senderIsOwner: true });
    expect(off.text).toMatch(/Maintenance disabled\./);
    const statusOff = await cmd.handler({ args: "status", senderIsOwner: true });
    expect(statusOff.text).toMatch(/nova-mind-memory maintenance: disabled/);

    // Non-owner toggle → rejected, state unchanged (dreaming-command
    // owner gating, memory-core dreaming-command.ts:63-68).
    const nonOwner = await cmd.handler({ args: "on", senderIsOwner: false });
    expect(nonOwner.text).toMatch(/requires owner status/);
    const statusStillOff = await cmd.handler({ args: "", senderIsOwner: true });
    expect(statusStillOff.text).toMatch(/nova-mind-memory maintenance: disabled/);

    // Owner on → re-enabled.
    const on = await cmd.handler({ args: "on", senderIsOwner: true });
    expect(on.text).toMatch(/Maintenance enabled\./);
    const statusOn = await cmd.handler({ args: "status", senderIsOwner: true });
    expect(statusOn.text).toMatch(/nova-mind-memory maintenance: enabled/);
  });

  it("TC-430-004/020: publicArtifacts.listArtifacts resolves to [] and the flush resolver returns the C10 TOOLS plan", async () => {
    const { api, captured } = makeFakeApi();
    register(api);
    const capability = captured.capabilities[0];

    await expect(capability.publicArtifacts.listArtifacts({})).resolves.toEqual(
      []
    );
    // C10 (disclosed assertion edit — the C2-era null stub is replaced):
    // the resolver now returns the tools-arm plan — persistence through
    // OUR memory_flush_save tool, never a workspace file
    // (registry-contribution-types.ts:213 relativePath?: never).
    const plan = (await capability.providerFlushPlanResolver({})) as {
      persistenceToolNames?: readonly string[];
      lookupToolNames?: readonly string[];
      relativePath?: string;
    };
    expect(plan).not.toBeNull();
    expect(plan!.persistenceToolNames).toEqual(["memory_flush_save"]);
    expect(plan!.lookupToolNames).toEqual(["memory_search", "memory_get"]);
    expect(plan!.relativePath).toBeUndefined();
  });

  it("TC-430-005 (shape smoke): providerRuntime.open returns a conformant handle for the skeleton", async () => {
    const { api, captured } = makeFakeApi();
    register(api);
    const { provider } = await captured.capabilities[0].providerRuntime.open({
      agentId: "nova",
      context: { agentId: "nova" },
    });

    expect(typeof provider.search).toBe("function");
    expect(typeof provider.get).toBe("function");
    expect(typeof provider.health).toBe("function");
    expect(typeof provider.close).toBe("function");
    // Deferred-candidates ruling: exactly [] with NO candidates() method.
    expect(provider.capabilities.candidates).toEqual([]);
    expect((provider as any).candidates).toBeUndefined();
    // Health answers every caller, honestly, in the skeleton.
    const health = await provider.health();
    expect(health.status).toBe("unavailable");
  });

  // ── Exact-name tool registration (names checked further by C12) ──
  it("registers memory_search and memory_get under exactly those names", async () => {
    const { api, captured } = makeFakeApi();
    register(api);

    const names = captured.tools.flatMap((t) => [...t.names]);
    expect(names).toContain("memory_search");
    expect(names).toContain("memory_get");
    expect(names).not.toContain("memory_recall");

    // C5 contract evolution: memory_search is no longer a stub — it runs
    // the hybrid engine.  With no registry behind this throwaway instance
    // the engine fails closed and the tool degrades gracefully into an
    // explicit warning result (recoverable, not a throw).
    const brokenRegistry = new AgentDbRegistry({
      config: normalizePluginConfig({}),
      poolFactory: async () => {
        throw new Error("fixture pool unavailable");
      },
      logger: { warn: () => undefined },
    });
    const search = createMemorySearchTool({
      registry: brokenRegistry,
      config: normalizePluginConfig({}),
    });
    const got = createMemoryGetTool();
    // #869 (disclosed assertion edit): the tools now resolve the host's
    // { content, details } envelope — unwrap it and keep every domain
    // assertion on `details` (same semantics, no assertion weakened).
    const searchDetails = expectAgentToolResult<{
      results: unknown[];
      corpusOutcomes: Record<string, unknown>;
      warning?: string;
    }>(await search.execute("t1", { query: "anything" }));
    expect(searchDetails).toMatchObject({
      results: [],
      corpusOutcomes: {},
      warning: expect.any(String),
    });
    // C6 contract evolution (disclosed): memory_get is real now.  In this
    // throwaway context it has no registry, which is a WIRING error — not
    // an absence — so the graceful degradation is status=error.
    const getDetails = expectAgentToolResult<{ status: string; error?: string }>(
      await got.execute("t2", { path: "entity_facts:1" })
    );
    expect(getDetails).toMatchObject({
      status: "error",
      error: expect.stringMatching(/not wired/),
    });
  });

  // ── TC-430-012: core-tool-facts entries exist for these exact names ──
  it("TC-430-012: host core-tool-facts has pluginBuilt entries for memory_search/memory_get by name", () => {
    const hostSrc =
      process.env.OPENCLAW_HOST_SRC_OVERRIDE ||
      "/home/nova/nova-openclaw-production";
    const factsPath = join(hostSrc, "src", "agents", "core-tool-facts.ts");
    if (!existsSync(factsPath)) {
      // On a host without the pinned tree this lookup is skipped, not
      // faked — CI's dual-run legs run where the tree exists.
      return;
    }
    const facts = readFileSync(factsPath, "utf8");
    // The real table shape is a tuple list inside the "memory" coreTools
    // group (src/agents/core-tool-facts.ts:94-97):
    //   ["memory_search", { pluginBuilt: true }]
    //   ["memory_get", { replay: "both", pluginBuilt: true }]
    // Matching by NAME here is exactly TC-430-012's point: the entries are
    // keyed by tool name, not plugin id, so this plugin reuses them for free
    // because it registers the same names memory-core did.
    expect(facts).toMatch(/\["memory_search",\s*\{[^}]*pluginBuilt:\s*true/);
    expect(facts).toMatch(/\["memory_get",\s*\{[^}]*replay:\s*"both"[^}]*pluginBuilt:\s*true/);
  });

  // ── TC-430-033: agent→DB mapping is a first-class config key ──
  it("TC-430-033: configSchema declares agentDatabases and resolution honors overrides + convention", () => {
    const manifest = JSON.parse(
      readFileSync(
        join(import.meta.dirname, "..", "openclaw.plugin.json"),
        "utf8"
      )
    );
    expect(
      manifest.configSchema.properties.agentDatabases
    ).toBeDefined();

    const config = normalizePluginConfig({
      agentDatabases: { nova: { database: "nova_memory" } },
    });
    // Explicit override wins; omitted agents fall to <agent>_memory.
    expect(resolveAgentDatabaseName("nova", config)).toBe("nova_memory");
    expect(resolveAgentDatabaseName("newhart", config)).toBe("newhart_memory");
    expect(resolveAgentDatabaseName("victoria", config)).toBe("victoria_memory");
  });

  // ── TC-430-043: omitted type gets documented default 1.0 ──
  it("TC-430-043: an omitted memory type ranks at the documented default weight, never excluded", () => {
    const config = normalizePluginConfig({
      memory_type_priorities: { lesson: 3.0, entity_fact: 1.0, episodic: 0.5 },
    });
    expect(resolveTypeWeight("lesson", config.memoryTypePriorities)).toBe(3.0);
    expect(resolveTypeWeight("episodic", config.memoryTypePriorities)).toBe(0.5);
    // "psychic_type" is unconfigured: default weight, still searchable.
    expect(resolveTypeWeight("psychic_type", config.memoryTypePriorities)).toBe(
      DEFAULT_TYPE_WEIGHT
    );
    expect(DEFAULT_TYPE_WEIGHT).toBe(1.0);
  });

  // ── TC-430-079: wrong-typed values rejected with actionable errors ──
  it("TC-430-079: wrong-typed config values are rejected at load time, parametrized", () => {
    const cases: Array<{ config: Record<string, unknown>; needle: string }> = [
      // memory_type_priorities as a string instead of an object.
      {
        config: { memory_type_priorities: "lesson" },
        needle: '"memory_type_priorities" must be an object',
      },
      // dreaming.enabled as string "false" — the classic truthy footgun.
      {
        config: { dreaming: { enabled: "false" } },
        needle: '"dreaming.enabled" must be a boolean',
      },
      // Non-numeric weight for a declared type.
      {
        config: { memory_type_priorities: { lesson: "high" } },
        needle: '"memory_type_priorities.lesson" must be a finite number',
      },
      // agentDatabases as a number.
      {
        config: { agentDatabases: 42 },
        needle: '"agentDatabases" must be an object',
      },
      // Per-agent entry missing the database name.
      {
        config: { agentDatabases: { nova: { host: "db" } } },
        needle: '"agentDatabases.nova.database" must be a non-empty string',
      },
      // Port as a string.
      {
        config: { databaseDefaults: { port: "6543" } },
        needle: '"databaseDefaults.port" must be a finite number',
      },
      // Embedding model other than the single supported one (AC1).
      {
        config: { embedding: { model: "text-embedding-3-large" } },
        needle: `"embedding.model" must be "${SUPPORTED_EMBEDDING_MODEL}"`,
      },
    ];
    for (const { config, needle } of cases) {
      expect(() => normalizePluginConfig(config)).toThrow(needle);
    }
    // And register() rethrows rather than booting half-configured.
    const { api, captured } = makeFakeApi({
      dreaming: { enabled: "false" },
    });
    expect(() => register(api)).toThrow();
    expect(captured.capabilities.length).toBe(0);
    expect(captured.logs.error.some((m) => m.includes("must be a boolean"))).toBe(
      true
    );
  });

  // ── TC-430-113/114/118: the #408 credential loader ──
  it("TC-430-113: module load + pool creation never mutates process.env PG* keys", async () => {
    writePostgresJson(homeDir, {
      host: "pg-test-host",
      port: 6543,
      database: "nova_memory",
      user: "pgtest",
      password: "pg-test-secret",
    });
    const before = pgEnvSnapshot();

    await getPool();
    await closePool();

    expect(pgEnvSnapshot()).toEqual(before);
    // Explicitly: no PGPASSWORD was injected.
    expect(process.env.PGPASSWORD).toBeUndefined();
  });

  it("TC-430-114: pg.Pool receives an explicit config object from postgres.json, never env defaults", async () => {
    writePostgresJson(homeDir, {
      host: "pg-test-host",
      port: 6543,
      database: "nova_memory",
      user: "pgtest",
      password: "pg-test-secret",
    });

    await getPool();
    await closePool();

    expect(vi.mocked(Pool)).toHaveBeenCalledTimes(1);
    const ctorArgs = vi.mocked(Pool).mock.calls[0][0] as Record<string, unknown>;
    // Explicit-object construction: every field came from the config file.
    expect(ctorArgs.host).toBe("pg-test-host");
    expect(ctorArgs.port).toBe(6543);
    expect(ctorArgs.database).toBe("nova_memory");
    expect(ctorArgs.user).toBe("pgtest");
    // The password's one legitimate destination: the constructor argument.
    expect(ctorArgs.password).toBe("pg-test-secret");
  });

  it("TC-430-118: loader follows the turn-context postgres.json convention (ENV > file > defaults)", () => {
    writePostgresJson(homeDir, {
      host: "pg-test-host",
      database: "nova_memory",
    });
    const config = loadPgConfig();
    // File values applied for unset fields.
    expect(config.host).toBe("pg-test-host");
    expect(config.database).toBe("nova_memory");
    // House defaults: port 5432, user = OS user (memory/lib/pg-env.ts).
    expect(config.port).toBe(5432);
    expect(config.user).toBe(os.userInfo().username);

    // ENV wins over the file when set (read-only; never written back).
    process.env.PGDATABASE = "graybeard_memory";
    try {
      expect(loadPgConfig().database).toBe("graybeard_memory");
    } finally {
      delete process.env.PGDATABASE;
    }
  });

  it("never logs credentials: no log line carries the password or an assembled DSN", async () => {
    writePostgresJson(homeDir, {
      host: "pg-test-host",
      password: "pg-test-secret",
    });
    const errors: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    };
    try {
      await getPool();
      await closePool();
    } finally {
      console.error = originalError;
    }
    for (const line of errors) {
      expect(line).not.toContain("pg-test-secret");
      expect(line).not.toContain("postgres://");
    }
  });

  // ── promptBuilder structure (content fidelity TC-430-128..130 land in C11) ──
  it("promptBuilder emits the section only when a memory tool is available, with no memory-core file phrasing", () => {
    const withTools = buildPromptSection({
      availableTools: new Set(["memory_search", "memory_get"]),
    });
    expect(withTools.length).toBeGreaterThan(0);
    expect(withTools[0]).toBe("## Memory Recall");
    const joined = withTools.join("\n");
    // TC-430-130's negative half, enforced from day one.
    expect(joined).not.toContain("MEMORY.md");
    expect(joined).not.toContain("USER.md");
    expect(joined).not.toContain("memory/");

    const withoutTools = buildPromptSection({
      availableTools: new Set(["web_search"]),
    });
    expect(withoutTools).toEqual([]);
  });
});
