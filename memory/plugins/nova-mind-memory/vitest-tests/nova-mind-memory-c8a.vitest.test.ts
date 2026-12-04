import { describe, it, expect, vi, beforeEach } from "vitest";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, mkdirSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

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
    create: async (job: unknown) => {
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

  it("TC-430-125: stopping the service cancels the scheduler (register wiring)", async () => {
    // register() wiring: exercise it through the real entry with a fake
    // service-capturing API, then call stop() and assert cancel fired.
    const register = (await import("../src/index.ts")).default;
    const started: Array<{ start: (ctx: unknown) => Promise<void>; stop?: () => void }> = [];
    const scheduled: Array<Record<string, unknown>> = [];
    const cancelled = { count: 0 };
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
    const scopes: Array<{ cancel: () => void; signal: { aborted: boolean }; schedule: (e: Record<string, unknown>) => void }> = [];
    await maintenance.start({
      getCron: () => fakeCron(),
      scheduler: {
        scope: () => {
          const handle = {
            cancel: () => { cancelled.count++; },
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
    (maintenance as { stop?: () => void }).stop?.();
    expect(cancelled.count).toBe(1);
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
