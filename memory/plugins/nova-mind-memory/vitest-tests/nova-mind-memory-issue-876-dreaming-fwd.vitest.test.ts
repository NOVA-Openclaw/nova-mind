import { describe, it, expect, vi, beforeEach } from "vitest";
import * as nodeOs from "node:os";

/**
 * nova-mind#876 C6/F-1 (Step 6 QA, SE #1673): the /dreaming command's
 * persistence resolution must FORWARD the command ctx's sessionKey into
 * resolveDbAgentId (src/index.ts) — pre-F-1 the call omitted it, so an
 * absent ctx.agentId made the resolver return undefined and the D12
 * fallback chain picked Object.keys(agentDatabases)[0] (an arbitrary
 * first key) instead of the session's own agent.
 *
 * WHY a dedicated file: the /dreaming handler closes over the registry
 * that register() builds INTERNALLY from api.pluginConfig — driving it
 * against the real createPool would open real PostgreSQL pools
 * (production contact, forbidden by the run's hard safety gate). This
 * file mocks ../src/shared/pg-pool.ts (hoisted vi.mock) so the
 * registered plugin's internal registry opens FAKE pools only; the
 * captured createPool overrides.databases ARE the observable routing
 * decision.
 *
 * Fixture derivations:
 * - The discriminating config is a MULTI-ENTRY agentDatabases map whose
 *   FIRST key ("newhart") differs from the session's agent (the OS user):
 *   with the fix, persistence opens the OS user's database; without it,
 *   the first key's (newhart_memory). The map is built dynamically from
 *   os.userInfo().username so the suite stays correct on every peer host
 *   (nova on this host, nova-staging in Step 7 staging runs — the same
 *   F-4(b) portability rule).
 * - The mocked probe answer mirrors pg_control_system's row shape
 *   (system_identifier + database_oid + vector_ext) so the internal
 *   registry's probe transitions the entry to ready and the persistence
 *   INSERT actually runs against the fake pool.
 */

vi.mock("../src/shared/pg-pool.ts", () => ({
  loadPgConfig: vi.fn(() => ({})),
  getPool: vi.fn(async () => ({ query: vi.fn(), end: vi.fn() })),
  closePool: vi.fn(async () => undefined),
  createPool: vi.fn(),
}));

import register from "../src/index.ts";
import { createPool } from "../src/shared/pg-pool.ts";

/** A working probe row (the same shape the c3a unit fixtures use). */
const PROBE_ROW = {
  database: "fixture",
  system_identifier: "7601272283467805482",
  database_oid: "16385",
  vector_ext: 1,
};

describe("nova-mind#876 C6/F-1: /dreaming forwards the session key to the persistence resolver", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("an owner toggle from a session with NO ctx.agentId persists to the SESSION's agent — never the first configured key", async () => {
    const osUser = nodeOs.userInfo().username;
    const osUserDb = `${osUser.replace(/-/g, "_")}_memory`;
    // Multi-entry map: the FIRST key (newhart) is NOT the session's
    // agent — the discriminator that fails if sessionKey is dropped.
    const pluginConfig = {
      agentDatabases: {
        newhart: { database: "newhart_memory" },
        [osUser]: { database: osUserDb },
      },
    };

    const openedDatabases: string[] = [];
    vi.mocked(createPool).mockImplementation(
      async (overrides: { database: string }) => {
        openedDatabases.push(overrides.database);
        return {
          query: vi.fn(async (sql: string) => {
            if (/pg_control_system/i.test(sql)) {
              return { rows: [PROBE_ROW] };
            }
            return { rows: [] };
          }),
          end: vi.fn(async () => undefined),
        } as never;
      }
    );

    // Minimal fake PluginApi: capture the /dreaming command handler.
    const capturedCommands: Array<Record<string, unknown>> = [];
    register({
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      pluginConfig,
      registerMemoryCapability: vi.fn(),
      registerTool: vi.fn(),
      on: vi.fn(),
      registerService: vi.fn(),
      registerCli: vi.fn(),
      registerCommand: (def: Record<string, unknown>) => {
        capturedCommands.push(def);
      },
    } as never);

    const dreaming = capturedCommands.find((def) => def.name === "dreaming") as {
      handler: (ctx: Record<string, unknown>) => Promise<{ text?: string }>;
    };
    expect(dreaming, "the /dreaming command is registered").toBeDefined();

    // Owner toggle from a session whose key names the OS user's agent,
    // with ctx.agentId ABSENT (the F-1 shape).
    const result = await dreaming.handler({
      args: "on",
      senderIsOwner: true,
      sessionKey: `agent:${osUser}:discord:channel:9`,
    });
    expect(result.text).toMatch(/Maintenance enabled/);

    // The persistence write opened the SESSION agent's database —
    // NEVER newhart_memory (the first configured key, which the pre-F-1
    // fallback chain would have picked).
    expect(openedDatabases).toContain(osUserDb);
    expect(openedDatabases).not.toContain("newhart_memory");
  });
});
