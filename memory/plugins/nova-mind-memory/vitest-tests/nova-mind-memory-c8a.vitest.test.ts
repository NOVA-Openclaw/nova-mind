import { describe, it, expect, vi, beforeEach } from "vitest";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, mkdirSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

// D12 hermetic guard: the /dreaming handler test drives the REAL
// register() with a configured agent, whose boot loop calls
// openForAgent (probe) — vi.mock keeps every pg Pool in this file's
// module graph a fake that fail-closes on first query, so no socket
// code from pg ever runs here (the c11a E2 pattern).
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
  },
}));

/**
 * C8a unit tests: the maintenance scheduler framework — hermetic.
 * Live tests (throwaway nova_mind_430_c8_* DBs, real advisory locks)
 * are C8b.  Per the dc8d81d lesson, the single-flight SQL also runs
 * against real Postgres in C8b.
 *
 * Fixture-value derivations (all literals explained):
 * - The fake lock client answers pg_try_advisory_lock with the FIRST
 *   invocation's configurable result; a second concurrent invocation
 *   (TC-430-109's scenario) sees locked=false on its own client.
 * - 0 3 * * * is memory-core's dreaming default (dreaming.ts:17) — the
 *   cron default asserted so cadence parity is visible.
 * - The fake cron store is a plain array; the reconcile tests assert
 *   exactly the dreaming-cron.ts:189-269 semantics (create/patch/prune
 *   by OUR declaration key only — never memory-core's).
 * - MEMORY.md/DREAMS.md/memory-daily fixtures: the on-disk guard
 *   (TC-430-056) snapshots mtime+hash around a full cycle.
 */

import {
  runMaintenanceCycle,
  getMaintenanceState,
  buildMaintenanceCronJob,
  reconcileMaintenanceCron,
  MAINTENANCE_DECLARATION_KEY,
  MAINTENANCE_CRON_NAME,
  DEFAULT_MAINTENANCE_CRON,
  PASS_ORDER,
  AgentDbRegistry,
  normalizePluginConfig,
  type AgentPoolLike,
  type PoolFactory,
  type MaintenanceLockClient,
} from "../src/index.ts";

function registryPool(): AgentPoolLike {
  return {
    query: async () => ({
      rows: [{ database: "x", system_identifier: "1", database_oid: "1", vector_ext: 1 }],
    }),
    end: vi.fn(async () => undefined),
  };
}

function makeRegistry(): AgentDbRegistry {
  const factory: PoolFactory = async () => registryPool();
  return new AgentDbRegistry({
    config: normalizePluginConfig({ agentDatabases: { nova: { database: "nova_memory" } } }),
    poolFactory: factory,
    logger: { warn: vi.fn(), debug: vi.fn() },
  });
}

/** Fake dedicated lock client whose try_lock result is configurable. */
function lockClient(options: { locked: boolean }): {
  client: MaintenanceLockClient;
  queries: string[];
} {
  const queries: string[] = [];
  const client: MaintenanceLockClient = {
    query: async (text: string) => {
      queries.push(text);
      if (text.includes("pg_try_advisory_lock")) {
        return { rows: [{ locked: options.locked }] };
      }
      return { rows: [] };
    },
    release: vi.fn(),
  };
  return { client, queries };
}

/** In-memory cron store implementing the four reconcile operations. */
function fakeCron(seed: Array<Record<string, unknown>> = []) {
  const jobs = [...seed];
  return {
    jobs,
    list: async () => jobs.map((j) => ({ ...j })),
    // D4 (nova-mind#860): the REAL CronService exposes add(...) — the
    // fake previously modeled create(...), which never existed on the
    // host, hiding the params.cron.create runtime TypeError.
    add: async (job: unknown) => {
      jobs.push({ ...(job as Record<string, unknown>), id: `job-${jobs.length + 1}` });
    },
    update: async (id: unknown, patch: Record<string, unknown>) => {
      const job = jobs.find((j) => j.id === id);
      if (job) Object.assign(job, patch);
    },
    remove: async (id: unknown) => {
      const at = jobs.findIndex((j) => j.id === id);
      if (at >= 0) jobs.splice(at, 1);
    },
  };
}

describe("nova-mind-memory C8a: maintenance scheduler (TC-430-049/050/051/056/057/058/109/125)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("TC-430-051: the four passes execute in the documented order with markers recorded", async () => {
    const registry = makeRegistry();
    const { client } = lockClient({ locked: true });
    const order: string[] = [];
    const result = await runMaintenanceCycle({
      registry,
      agentId: "nova",
      deps: {
        pool: { connect: async () => client },
        passes: {
          sweep: async () => (order.push("sweep"), "swept 0"),
          dedupe: async () => (order.push("dedupe"), "deduped 0"),
          reflect: async () => (order.push("reflect"), "reflected 0"),
          promote: async () => (order.push("promote"), "promoted 0"),
          // C9c: the fifth pass (intents terminalization) joins the order.
          intents: async () => (order.push("intents"), "intents 0"),
        },
      },
    });
    expect(result.ran).toBe(true);
    // C9c: the cycle is FIVE passes now (intents terminalization last).
    expect(order).toEqual(["sweep", "dedupe", "reflect", "promote", "intents"]);
    expect(result.passes.map((p) => p.pass)).toEqual([...PASS_ORDER]);
    // Each marker carries timing + a detail line; a later pass sees the
    // cycle's own sequence (the cross-pass visibility seam for C9).
    expect(result.passes[0].detail).toBe("swept 0");
    expect(result.passes[3].startedAt).toBeGreaterThanOrEqual(result.passes[0].endedAt);
  });

  it("TC-430-109: an overlapping invocation exits cleanly without interleaving (advisory lock on a dedicated client)", async () => {
    const registry = makeRegistry();
    const { client: first } = lockClient({ locked: true });
    const { client: second, queries: secondQueries } = lockClient({ locked: false });
    const running = runMaintenanceCycle({
      registry,
      agentId: "nova",
      deps: { pool: { connect: async () => first }, passes: { sweep: async () => {
        await new Promise((r) => setTimeout(r, 50));
        return "slow sweep";
      } } },
    });
    // The overlapping cycle: try_lock returns false on ITS client.
    const overlap = await runMaintenanceCycle({
      registry,
      agentId: "nova",
      deps: { pool: { connect: async () => second } },
    });
    expect(overlap.ran).toBe(false);
    expect(overlap.reason).toBe("already-running");
    expect(overlap.passes).toEqual([]);
    // Its ONLY lock interaction was the try (never a blocking lock, never a pass).
    expect(secondQueries.filter((q) => q.includes("pg_try_advisory_lock")).length).toBe(1);
    expect(secondQueries.some((q) => q.includes("pg_advisory_lock("))).toBe(false);
    const firstResult = await running;
    expect(firstResult.ran).toBe(true);
    expect(firstResult.passes.length).toBe(5);
  });

  it("the lock is released on every path, including pass failure", async () => {
    const registry = makeRegistry();
    const { client, queries } = lockClient({ locked: true });
    await expect(
      runMaintenanceCycle({
        registry,
        agentId: "nova",
        deps: {
          pool: { connect: async () => client },
          passes: { sweep: async () => { throw new Error("pass exploded"); } },
        },
      })
    ).rejects.toThrow(/pass exploded/);
    // Unlock + release ran in the finally block despite the throw.
    expect(queries.some((q) => q.includes("pg_advisory_unlock"))).toBe(true);
    expect(client.release).toHaveBeenCalled();
  });

  it("TC-430-057/058: /dreaming state reports the plugin's maintenance and on/off toggles control it", async () => {
    const registry = makeRegistry();
    const state = getMaintenanceState(registry);
    expect(state.enabled).toBe(true);
    expect(state.lastCycleAt).toBeNull();
    // Run a cycle: the state now reports it (the /dreaming status line's
    // source — register() wires the command to this same state).
    const { client } = lockClient({ locked: true });
    await runMaintenanceCycle({ registry, agentId: "nova", deps: { pool: { connect: async () => client } } });
    expect(getMaintenanceState(registry).lastCycleAt).toBeTypeOf("number");
    // Disabled state: no cycle runs — and it never even checks out the
    // lock client (the pre-connect enabled check is the first statement).
    state.enabled = false;
    let connects = 0;
    const skipped = await runMaintenanceCycle({
      registry, agentId: "nova",
      deps: { pool: { connect: async () => { connects++; throw new Error("unreachable"); } } },
    });
    expect(skipped.ran).toBe(false);
    expect(connects).toBe(0);
  });

  it("TC-430-049/050: reconcile is idempotent by OUR declaration key and never touches memory-core's", async () => {
    const cron = fakeCron([
      // A foreign job that must never be listed, patched or removed.
      { id: "mc-job", declarationKey: "memory-core:memory-dreaming-promotion", name: "Memory Dreaming Promotion" },
    ]);
    const desired = buildMaintenanceCronJob(DEFAULT_MAINTENANCE_CRON);
    // Three boots in a row: added, then noop, then noop — one job.
    expect((await reconcileMaintenanceCron({ cron, desired })).status).toBe("added");
    expect((await reconcileMaintenanceCron({ cron, desired })).status).toBe("noop");
    expect((await reconcileMaintenanceCron({ cron, desired })).status).toBe("noop");
    expect(cron.jobs.filter((j) => j.declarationKey === MAINTENANCE_DECLARATION_KEY).length).toBe(1);
    // memory-core's job untouched: still present, unpatched.
    expect(cron.jobs.some((j) => j.id === "mc-job")).toBe(true);

    // A drifted schedule is patched; our own duplicates are pruned.
    cron.jobs.push({ ...cron.jobs[1], id: "dup" });
    const drifted = buildMaintenanceCronJob("*/6 * * * *");
    const result = await reconcileMaintenanceCron({ cron, desired: drifted });
    expect(result.status).toBe("updated");
    expect(result.removed).toBe(1);
    const ours = cron.jobs.filter((j) => j.declarationKey === MAINTENANCE_DECLARATION_KEY);
    expect(ours.length).toBe(1);
    expect((ours[0].schedule as { expr: string }).expr).toBe("*/6 * * * *");
    // The job definition carries the memory-core shape (dreaming-cron
    // 105-127): isolated, now, agentTurn token, no delivery.
    expect(ours[0].sessionTarget).toBe("isolated");
    expect(ours[0].payload).toMatchObject({ kind: "agentTurn", lightContext: true });
    expect(ours[0].delivery).toEqual({ mode: "none" });
    expect(ours[0].name).toBe(MAINTENANCE_CRON_NAME);
  });

  it("TC-430-125 (D2, 2026.12.13 SDK): stop() AWAITS schedulerHandle.stop() and registry.closeAll(); cancel undefined is safe", async () => {
    // register() wiring: exercise it through the real entry with a fake
    // service-capturing API, then call stop() and assert cancel fired.
    const register = (await import("../src/index.ts")).default;
    const started: Array<{ start: (ctx: unknown) => Promise<void>; stop?: () => void }> = [];
    const scheduled: Array<Record<string, unknown>> = [];
    const stopped = { count: 0 };
    const api = {
      logger: { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined },
      pluginConfig: {},
      registerMemoryCapability: () => undefined,
      registerTool: () => undefined,
      registerCommand: () => undefined,
      // C11 fixture plumbing: register() registers the memory CLI.
      registerCli: () => undefined,
      on: () => undefined,
      registerService: (service: { start: (ctx: unknown) => Promise<void>; stop?: () => void }) => {
        started.push(service);
      },
    };
    register(api as never);
    const maintenance = started.find((s) => (s as { id?: string }).id === undefined || true);
    expect(started.length).toBeGreaterThanOrEqual(1);
    // D2: the scope mock matches the REAL 12.13 SDK
    // (service-scheduler.types.ts): ASYNC stop(), NO cancel member at all
    // (cancel lives on schedule() handles) — proving the fallback path
    // is safe when cancel is undefined.
    const scopes: Array<{ stop: () => Promise<void>; signal: { aborted: boolean }; schedule: (e: Record<string, unknown>) => void }> = [];
    await maintenance.start({
      getCron: () => fakeCron(),
      scheduler: {
        scope: () => {
          const handle = {
            stop: async () => { stopped.count++; },
            signal: { aborted: false },
            schedule: (entry: Record<string, unknown>) => scheduled.push(entry),
          };
          scopes.push(handle);
          return handle;
        },
        schedule: (entry: Record<string, unknown>) => scheduled.push(entry),
        signal: { aborted: false },
      },
    });
    expect(scheduled.length).toBe(1); // the periodic reconcile
    // D2: stop() is now async — await it, then prove BOTH halves of the
    // fix fired: the SDK's async stop() AND registry.closeAll().  The
    // closeAll spy is on the prototype because register() builds its own
    // registry internally.
    const closeAllSpy = vi
      .spyOn(AgentDbRegistry.prototype, "closeAll")
      .mockResolvedValue(undefined);
    const stopResult = (maintenance as { stop?: () => Promise<void> }).stop?.();
    expect(stopResult).toBeInstanceOf(Promise);
    await stopResult;
    expect(stopped.count).toBe(1);
    expect(closeAllSpy).toHaveBeenCalledTimes(1);
    expect(scopes[0]).not.toHaveProperty("cancel"); // cancel undefined: zero errors
    closeAllSpy.mockRestore();
  });

  it("D4 (nova-mind#860): AGENT_SELECTION_REQUIRED from cron.add is a clean owner-required outcome, never a thrown startup error", async () => {
    // The REAL CronService.add throws an AGENT_SELECTION_REQUIRED error
    // code when the multi-agent host cannot pick the agent
    // (dreaming-cron.ts:247-252 parity).
    const cron = {
      list: async () => [] as Array<Record<string, unknown>>,
      add: async () => {
        throw Object.assign(new Error("agent selection required"), {
          code: "AGENT_SELECTION_REQUIRED",
        });
      },
      update: async () => undefined,
      remove: async () => undefined,
    };
    const desired = buildMaintenanceCronJob(DEFAULT_MAINTENANCE_CRON);
    const logged: string[] = [];
    const result = await reconcileMaintenanceCron({
      cron,
      desired,
      logger: { info: (m: string) => logged.push(m) },
    });
    expect(result.status).toBe("owner-required");
    expect(result.removed).toBe(0);
    expect(logged.join(" ")).toMatch(/owner-required/);
    // Any OTHER error code still throws (the boot must not swallow
    // genuine cron failures).
    const cron2 = {
      ...cron,
      add: async () => {
        throw Object.assign(new Error("genuine failure"), { code: "OTHER" });
      },
    };
    await expect(
      reconcileMaintenanceCron({ cron: cron2, desired })
    ).rejects.toThrow(/genuine failure/);
  });

  it("R4-1 (nova-mind#860): a REJECTING schedulerHandle.stop() still clears the handle and releases the registry", async () => {
    // R4-1: teardown runs in a finally — the stop()/cancel rejection must
    // not skip the handle clear or registry.closeAll (D2's guarantee on
    // the failure path).
    const register = (await import("../src/index.ts")).default;
    const started: Array<{ start: (ctx: unknown) => Promise<void>; stop?: () => unknown }> = [];
    const api = {
      logger: { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined },
      pluginConfig: {},
      registerMemoryCapability: () => undefined,
      registerTool: () => undefined,
      registerCommand: () => undefined,
      registerCli: () => undefined,
      on: () => undefined,
      registerService: (service: { start: (ctx: unknown) => Promise<void>; stop?: () => unknown }) => {
        started.push(service);
      },
    };
    register(api as never);
    const maintenance = started.find((s) => (s as { id?: string }).id === undefined || true);
    expect(started.length).toBeGreaterThanOrEqual(1);
    const closeAllSpy = vi
      .spyOn(AgentDbRegistry.prototype, "closeAll")
      .mockResolvedValue(undefined);
    try {
      await maintenance.start({
        getCron: () => ({ list: async () => [], add: async () => undefined, update: async () => undefined, remove: async () => undefined }),
        scheduler: {
          scope: () => ({
            // R4-1: the SDK stop() REJECTS here.
            stop: async () => {
              throw new Error("scheduler teardown exploded");
            },
            signal: { aborted: false },
            schedule: () => undefined,
          }),
          schedule: () => undefined,
          signal: { aborted: false },
        },
      });
      const stopResult = (maintenance as { stop?: () => Promise<void> }).stop?.();
      expect(stopResult).toBeInstanceOf(Promise);
      // The SDK rejection propagates (never swallowed) — but only AFTER
      // the finally already ran teardown.
      await expect(stopResult).rejects.toThrow(/scheduler teardown exploded/);
      expect(closeAllSpy).toHaveBeenCalledTimes(1);
      // A second stop() is a clean no-op (handle already cleared).
      closeAllSpy.mockClear();
      await (maintenance as { stop?: () => Promise<void> }).stop?.();
      expect(closeAllSpy).toHaveBeenCalledTimes(1); // still closeAll — idempotent, zero errors
    } finally {
      closeAllSpy.mockRestore();
    }
  });

  it("D12 (nova-mind#860): /dreaming persists to the REAL agent (agentDatabases nova-staging, no main) and reports a COHERENT post-toggle status", async () => {
    // D12: the persistence agentId must resolve ctx.agentId first, then
    // the first configured agentDatabases key — the hardcoded "main"
    // probed an unprovisioned agent on staging/peer hosts.
    const register = (await import("../src/index.ts")).default;
    const commands: Array<{
      name: string;
      requiredScopes?: string[];
      handler: (ctx: {
        args?: string;
        senderIsOwner?: boolean;
        agentId?: string;
      }) => Promise<{ text: string }>;
    }> = [];
    const api = {
      logger: { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined },
      pluginConfig: {
        // Staging shape: NO "main" key — only nova-staging.
        agentDatabases: { "nova-staging": { database: "nova_staging_memory" } },
      },
      registerMemoryCapability: () => undefined,
      registerTool: () => undefined,
      registerService: () => undefined,
      registerCli: () => undefined,
      on: () => undefined,
      registerCommand: (cmd: (typeof commands)[number]) => {
        commands.push(cmd);
      },
    };
    // Hermetic: the boot-loop intent import must probe a scratch path,
    // never the live ~/.openclaw/agents store (the C7b policy rule).
    const priorStore = process.env.NMM_INTENTS_STORE_PATH_OVERRIDE;
    process.env.NMM_INTENTS_STORE_PATH_OVERRIDE = join(
      tmpdir(),
      "nmm-s1-d12-no-store.sqlite"
    );
    register(api as never);
    const dreaming = commands.find((c) => c.name === "dreaming");
    expect(dreaming).toBeDefined();
    // Spy on the registry prototype: register() builds its own registry.
    const persistSpy = vi
      .spyOn(AgentDbRegistry.prototype, "withAgent")
      // eslint-disable-next-line @typescript/no-explicit-any
      .mockResolvedValue(undefined as never);
    try {
      const off = await dreaming!.handler({ args: "off", senderIsOwner: true });
      // Persistence followed the REAL configured agent, never "main".
      const calls = persistSpy.mock.calls.map((c) => String(c[0]));
      expect(calls.some((c) => c.includes("nova-staging"))).toBe(true);
      expect(calls.some((c) => c === "main")).toBe(false);
      // Coherent statusLine: computed AFTER the toggle (enabled=false).
      expect(off.text).toMatch(/^Maintenance disabled\./);
      expect(off.text).toMatch(/maintenance: disabled/);
      expect(off.text).not.toMatch(/maintenance: enabled/);
      // on: re-enables and reports enabled coherently.
      const on = await dreaming!.handler({ args: "on", senderIsOwner: true });
      expect(on.text).toMatch(/^Maintenance enabled\./);
      expect(on.text).toMatch(/maintenance: enabled/);
    } finally {
      persistSpy.mockRestore();
      if (priorStore === undefined) {
        delete process.env.NMM_INTENTS_STORE_PATH_OVERRIDE;
      } else {
        process.env.NMM_INTENTS_STORE_PATH_OVERRIDE = priorStore;
      }
    }
  });

  it("TC-430-056: a full cycle writes nothing to MEMORY.md, DREAMS.md or memory/*.md", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "nmm-c8a-guard-"));
    const onDisk = ["MEMORY.md", "DREAMS.md", "memory/2026-12-04.md"];
    for (const rel of onDisk) {
      const p = join(workspace, rel);
      if (rel.includes("/") && !existsSync(join(workspace, rel.split("/")[0]))) {
        mkdirSync(join(workspace, rel.split("/")[0]), { recursive: true });
      }
      writeFileSync(p, `fixture content for ${rel}\n`);
    }
    const snapshot = () =>
      onDisk.map((rel) => {
        const p = join(workspace, rel);
        return existsSync(p) ? `${rel}:${readFileSync(p, "utf8")}` : `${rel}:absent`;
      });
    const before = snapshot();
    const registry = makeRegistry();
    const { client } = lockClient({ locked: true });
    await runMaintenanceCycle({
      registry,
      agentId: "nova",
      deps: { pool: { connect: async () => client } },
    });
    expect(snapshot()).toEqual(before); // byte-identical, no mtimes changed content
    rmSync(workspace, { recursive: true, force: true });
  });
});
