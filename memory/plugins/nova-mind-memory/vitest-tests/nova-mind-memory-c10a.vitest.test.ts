/**
 * nova-mind-memory C10a unit tests (hermetic): the tools-arm flush —
 * plan resolver (TC-430-020/060), slot-ownership guard (TC-430-063),
 * DB-unreachable failure containment (TC-430-064), tool parameter
 * bounds, and the flush-id dedupe contract (TC-430-061 unit half).
 *
 * Live halves (real 095 DDL) live in nova-mind-memory-c10a-live.vitest.test.ts.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * #869 (disclosed assertion-edit helper): unwrap the host's AgentToolResult
 * envelope — { content: [{ type: "text", text }], details } — from a tool
 * execute() result.  Asserts the full host contract (exactly the two keys,
 * iterable non-empty text blocks, JSON round-trip deep-equals details) so
 * migrated assertions run against the real payload.  Mirrors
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
import { readFileSync } from "fs";
import { join } from "path";
import {
  buildFlushToolsPlan,
  createMemoryFlushSaveTool,
  persistFlushNote,
  FLUSH_SAVE_TOOL_NAME,
  FLUSH_SAVE_TOOL_PARAMETERS,
  FLUSH_NOTES_MAX_CHARS,
} from "../src/flush.ts";
import { resolveFlushPlan } from "../src/capability.ts";
import { normalizePluginConfig } from "../src/config.ts";
import { AgentDbRegistry, type AgentPoolLike, type PoolFactory } from "../src/agent-db.js";

function makeRegistry(pool: AgentPoolLike): AgentDbRegistry {
  const factory: PoolFactory = async () => pool;
  return new AgentDbRegistry({
    config: normalizePluginConfig({ agentDatabases: { nova: { database: "nova_memory" } } }),
    poolFactory: factory,
    logger: { warn: vi.fn(), debug: vi.fn() },
  });
}

/** A pool whose every query rejects — the unreachable DB (TC-430-064). */
function makeDeadPool(): AgentPoolLike {
  const q = vi.fn(async () => {
    throw new Error("ECONNREFUSED connect ECONNREFUSED 127.0.0.1:5432");
  });
  return { query: q, end: vi.fn(async () => undefined) } as unknown as AgentPoolLike;
}

describe("nova-mind-memory C10a: tools-arm flush unit", () => {
  beforeEach(() => vi.clearAllMocks());

  // ── TC-430-020/060: the resolver returns OUR tools-arm plan ──
  it("TC-430-020/060: resolveFlushPlan returns the tools-arm plan (persistenceToolNames, no relativePath)", async () => {
    // D2 (QA step-6 defect #2, regression for 1b5f1d0): the resolver MUST
    // be SYNCHRONOUS — the real host calls source.resolve() WITHOUT await
    // (memory-state.ts:410), so an async resolver's PROMISE was silently
    // consumed as the plan (the previously-shipped bug).  The other tests
    // await the result, which masks the sync/async distinction; this
    // assertion is the guard.
    const syncResult = resolveFlushPlan();
    expect(syncResult).not.toBeInstanceOf(Promise);
    const plan = await resolveFlushPlan();
    expect(plan).not.toBeNull();
    // The host's tools-arm discriminator (memory-flush-plan.ts:78-81
    // isToolsMemoryFlushPlan): persistenceToolNames !== undefined.
    expect(plan!.persistenceToolNames).toBeDefined();
    expect(plan!.persistenceToolNames).toEqual([FLUSH_SAVE_TOOL_NAME]);
    // Read-only lookup helpers (registry-contribution-types.ts:216).
    expect(plan!.lookupToolNames).toEqual(["memory_search", "memory_get"]);
    // A tools plan NEVER names a workspace file
    // (registry-contribution-types.ts:213 `relativePath?: never`).
    expect("relativePath" in (plan as object)).toBe(false);
    // The prompt pair the flush run actually uses.
    expect(plan!.prompt.trim().length).toBeGreaterThan(0);
    expect(plan!.systemPrompt.trim().length).toBeGreaterThan(0);
    // Timing deliberately omitted: the host fills it
    // (memory-flush-plan.ts:96-102).
    expect("softThresholdTokens" in (plan as object)).toBe(false);
    expect("forceFlushTranscriptBytes" in (plan as object)).toBe(false);
    expect("reserveTokensFloor" in (plan as object)).toBe(false);
  });

  it("the plan's persistence tool is registered under the exact host-listed name", () => {
    expect(FLUSH_SAVE_TOOL_NAME).toBe("memory_flush_save");
    const built = buildFlushToolsPlan();
    expect(built.persistenceToolNames).toContain(FLUSH_SAVE_TOOL_NAME);
  });

  // ── TC-430-063: the host guard + our deployed slot ownership ──
  it("TC-430-063: deployed config selects nova-mind-memory as slots.memory and memory-core is UNLOADED — no file flush can register", () => {
    const example = JSON.parse(
      readFileSync(join(import.meta.dirname, "..", "config.example.json"), "utf8")
    ) as {
      plugins: {
        slots: Record<string, string>;
        entries: Record<string, unknown>;
      };
    };
    // The two load-bearing lines (config.example.json's own $comment):
    // slots.memory pins the slot to THIS plugin...
    expect(example.plugins.slots.memory).toBe("nova-mind-memory");
    // ...and memory-core is absent from entries ENTIRELY: unloaded, so
    // memory-core's file-based flush plan never registers, and the
    // host's slot-owner guard (memory-flush-plan.ts:83-86) never has a
    // second tools-arm plan to arbitrate.  Our resolver's plan is the
    // one honoured.
    expect(Object.keys(example.plugins.entries)).not.toContain("memory-core");
  });

  it("TC-430-063 (guard simulation): a tools plan from a non-owner is skipped, never an error", () => {
    // The host guard, cited from memory-flush-plan.ts:83-86:
    //   if (isToolsMemoryFlushPlan(resolution.plan) && !resolution.selectedSlotOwner) { log.warn(skip); return null; }
    // Simulated against our plan shape.
    const isToolsMemoryFlushPlan = (plan: object) =>
      (plan as { persistenceToolNames?: unknown }).persistenceToolNames !== undefined;
    const plan = buildFlushToolsPlan() as object;
    const resolution = { pluginId: "some-other-plugin", selectedSlotOwner: undefined, plan };
    // Non-owner: skipped cleanly (null), no throw.
    expect(isToolsMemoryFlushPlan(resolution.plan)).toBe(true);
    const guarded =
      resolution.selectedSlotOwner === undefined ? null : resolution.plan;
    expect(guarded).toBeNull();
    // Owner: honoured.
    const ownerResolution = { ...resolution, selectedSlotOwner: "nova-mind-memory" };
    const honoured =
      ownerResolution.selectedSlotOwner === undefined ? null : ownerResolution.plan;
    expect(honoured).toBe(plan);
  });

  // ── TC-430-064: DB unreachable never blocks, never throws ──
  it("TC-430-064 (unit): an unreachable DB resolves to a clean unavailable result", async () => {
    const registry = makeRegistry(makeDeadPool());
    const result = await persistFlushNote({
      registry,
      agentId: "nova",
      sessionKey: "agent:nova:main",
      flushId: "flush-1",
      notes: "pre-compaction context: decision X because Y; open thread Z",
      deps: { embedFn: async () => [0.1, 0.2] },
    });
    expect(result.status).toBe("unavailable");
    expect(result.flushId).toBe("flush-1");
    // The registry's fail-closed wrap is stable ("database unavailable");
    // the driver detail behind it varies, so the assertion matches the
    // stable surface only.
    expect(result.reason).toMatch(/database unavailable/);
  });

  it("TC-430-064 (tool half): the tool never throws — an unreachable DB surfaces as an error RESULT", async () => {
    const registry = makeRegistry(makeDeadPool());
    const tool = createMemoryFlushSaveTool({
      registry,
      ctx: { agentId: "nova", sessionKey: "agent:nova:main", memoryFlush: { flushId: "flush-1" } },
    });
    // A resolved error result, not a rejection: the host logs it and
    // compaction proceeds (TC-430-064's pass condition).  #869 (disclosed
    // assertion edit): unwrap the envelope first; same semantics on details.
    const deadDetails = expectAgentToolResult<{ status: string; error?: string }>(
      await tool.execute("t1", { notes: "pre-compaction note" })
    );
    expect(deadDetails.status).toBe("error");
    expect(String(deadDetails.error)).toMatch(/unreachable|ECONNREFUSED/);
  });

  // ── Parameter bounds + context guards ──
  it("the tool parameters are bounded and closed (maxLength + additionalProperties:false)", () => {
    const schema = FLUSH_SAVE_TOOL_PARAMETERS as {
      properties: Record<string, { maxLength?: number }>;
      additionalProperties: boolean;
      required: string[];
    };
    expect(schema.additionalProperties).toBe(false);
    expect(schema.required).toEqual(["notes"]);
    expect(schema.properties.notes.maxLength).toBe(FLUSH_NOTES_MAX_CHARS);
    expect(FLUSH_NOTES_MAX_CHARS).toBeLessThanOrEqual(60_000);
  });

  it("outside a flush run (no memoryFlush ctx) the tool refuses with a clean error", async () => {
    let inserted = false;
    const pool = {
      query: vi.fn(async (text: string) => {
        if (text.includes("pg_control_system")) {
          return { rows: [{ database: "x", system_identifier: "1", database_oid: "1", vector_ext: 1 }] };
        }
        if (text.includes("INSERT INTO nova_flush_notes")) {
          inserted = true;
        }
        return { rows: [] };
      }),
      end: vi.fn(async () => undefined),
    } as unknown as AgentPoolLike;
    const tool = createMemoryFlushSaveTool({
      registry: makeRegistry(pool),
      ctx: { agentId: "nova", sessionKey: "agent:nova:main" },
    });
    // #869 (disclosed assertion edit): unwrap the envelope first; the
    // original domain assertions (error shape + zero inserts) are kept.
    const details = expectAgentToolResult<{ status: string; error?: string }>(
      await tool.execute("t1", { notes: "note" })
    );
    expect(details.status).toBe("error");
    expect(String(details.error)).toMatch(/no flush id/);
    expect(inserted).toBe(false);
  });

  it("an empty note is refused without any write (TC-430-061's clean complement)", async () => {
    const pool = {
      query: vi.fn(async (text: string) => {
        if (text.includes("pg_control_system")) {
          return { rows: [{ database: "x", system_identifier: "1", database_oid: "1", vector_ext: 1 }] };
        }
        return { rows: [] };
      }),
      end: vi.fn(async () => undefined),
    } as unknown as AgentPoolLike;
    const result = await persistFlushNote({
      registry: makeRegistry(pool),
      agentId: "nova",
      sessionKey: "agent:nova:main",
      flushId: "flush-empty",
      notes: "   ",
      deps: { embedFn: async () => [0.1] },
    });
    expect(result.status).toBe("skipped");
    expect(pool.query).not.toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO nova_flush_notes"),
      expect.anything()
    );
  });
});