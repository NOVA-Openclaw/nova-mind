/**
 * nova-mind-memory C9c unit tests (hermetic fakes): pass 5 — standing-intent
 * sweep / terminalization against `nova_intents` (migration 091).
 *
 * Memory-core semantics (cited in intent-sweep.ts):
 * - EXPIRE: pending/armed/fired + expires_at <= now -> expired
 *   (standing-intents-kernel.ts:66-72).
 * - RE-ARM: fired + cooldown elapsed + fires left + not expired -> armed
 *   (kernel:74-102); eligibility arithmetic is JS-side (kernel:100-101).
 * - Terminal done/cancelled/expired are never touched; the sweep never
 *   sets fired/done and never bumps fire_count (that is the fire path,
 *   kernel:294-320).
 * - Idempotent: a second sweep transitions nothing (TC-430-108-style).
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { runIntentSweepPass } from "../src/intent-sweep.ts";
import { normalizePluginConfig } from "../src/config.ts";
import { AgentDbRegistry, type AgentPoolLike, type PoolFactory } from "../src/agent-db.js";

interface FakeIntent {
  id: string;
  status: string;
  expires_at: number;
  max_fires: number;
  fire_count: number;
  cooldown_seconds: number;
  last_fired_at: number | null;
  created_at: number;
}

/** Fake nova_intents store: two UPDATEs + one SELECT from the pass. */
function makeIntentPool(options: {
  intents: FakeIntent[];
  emitted?: string[];
}): AgentPoolLike {
  const emitted = (options.emitted ??= []);
  const q = vi.fn(async (text: string, values?: unknown[]) => {
    emitted.push(text);
    if (text.includes("pg_control_system")) {
      return {
        rows: [{ database: "x", system_identifier: "1", database_oid: "1", vector_ext: 1 }],
      };
    }
    if (text.includes("UPDATE nova_intents SET status = 'expired'")) {
      // Apply the expire to the fake store (bounded by the subselect).
      const nowMs = Number((values as unknown[])[1]);
      const limit = Number((values as unknown[])[2]);
      const victims = options.intents
        .filter(
          (i) =>
            ["pending", "armed", "fired"].includes(i.status) &&
            i.expires_at <= nowMs
        )
        .sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : 1))
        .slice(0, limit);
      for (const v of victims) v.status = "expired";
      return { rows: [], rowCount: victims.length };
    }
    if (text.includes("SELECT id, expires_at, max_fires, fire_count")) {
      const nowMs = Number((values as unknown[])[0]);
      const rows = options.intents
        .filter(
          (i) =>
            i.status === "fired" &&
            i.expires_at > nowMs &&
            i.fire_count < i.max_fires
        )
        .map((i) => ({
          id: i.id,
          expires_at: i.expires_at,
          max_fires: i.max_fires,
          fire_count: i.fire_count,
          cooldown_seconds: i.cooldown_seconds,
          last_fired_at: i.last_fired_at,
        }));
      return { rows };
    }
    if (text.includes("UPDATE nova_intents SET status = 'armed'")) {
      const ids = new Set((values as unknown[])[0] as string[]);
      let n = 0;
      for (const i of options.intents) {
        if (ids.has(i.id) && i.status === "fired") {
          i.status = "armed";
          n++;
        }
      }
      return { rows: [], rowCount: n };
    }
    return { rows: [] };
  });
  return { query: q, end: vi.fn(async () => undefined) } as unknown as AgentPoolLike;
}

function makeRegistry(pool: AgentPoolLike): AgentDbRegistry {
  const factory: PoolFactory = async () => pool;
  return new AgentDbRegistry({
    config: normalizePluginConfig({ agentDatabases: { nova: { database: "nova_memory" } } }),
    poolFactory: factory,
    logger: { warn: vi.fn(), debug: vi.fn() },
  });
}

const NOW = 1_700_000_000_000;
const DAY = 86_400_000;

describe("nova-mind-memory C9c: pass 5 — intent sweep unit", () => {
  beforeEach(() => vi.clearAllMocks());

  function seed(): FakeIntent[] {
    return [
      // Expirable: pending + past deadline.
      { id: "i-pending-past", status: "pending", expires_at: NOW - DAY, max_fires: 3, fire_count: 0, cooldown_seconds: 3600, last_fired_at: null, created_at: NOW - 2 * DAY },
      // Expirable: armed + past deadline.
      { id: "i-armed-past", status: "armed", expires_at: NOW - 1000, max_fires: 3, fire_count: 0, cooldown_seconds: 3600, last_fired_at: null, created_at: NOW - 2 * DAY },
      // Alive: armed + future deadline.
      { id: "i-armed-future", status: "armed", expires_at: NOW + DAY, max_fires: 3, fire_count: 0, cooldown_seconds: 3600, last_fired_at: null, created_at: NOW - DAY },
      // Re-armable: fired, future deadline, fires left, cooldown ELAPSED.
      { id: "i-fired-ready", status: "fired", expires_at: NOW + DAY, max_fires: 3, fire_count: 1, cooldown_seconds: 60, last_fired_at: NOW - 120_000, created_at: NOW - DAY },
      // Not re-armable: cooldown NOT elapsed (60s window, fired 10s ago).
      { id: "i-fired-waiting", status: "fired", expires_at: NOW + DAY, max_fires: 3, fire_count: 1, cooldown_seconds: 60, last_fired_at: NOW - 10_000, created_at: NOW - DAY },
      // Not re-armable: fires exhausted (fire_count = max_fires).
      { id: "i-fired-exhausted", status: "fired", expires_at: NOW + DAY, max_fires: 2, fire_count: 2, cooldown_seconds: 60, last_fired_at: NOW - 120_000, created_at: NOW - DAY },
      // Terminal: never touched.
      { id: "i-done", status: "done", expires_at: NOW - DAY, max_fires: 3, fire_count: 3, cooldown_seconds: 3600, last_fired_at: NOW - DAY, created_at: NOW - 2 * DAY },
      { id: "i-cancelled", status: "cancelled", expires_at: NOW - DAY, max_fires: 3, fire_count: 0, cooldown_seconds: 3600, last_fired_at: null, created_at: NOW - 2 * DAY },
      { id: "i-expired", status: "expired", expires_at: NOW - DAY, max_fires: 3, fire_count: 0, cooldown_seconds: 3600, last_fired_at: null, created_at: NOW - 2 * DAY },
      // Expirable: fired + PAST deadline (expires before any re-arm).
      { id: "i-fired-expired", status: "fired", expires_at: NOW - 1000, max_fires: 3, fire_count: 1, cooldown_seconds: 60, last_fired_at: NOW - 120_000, created_at: NOW - DAY },
    ];
  }

  it("expire + re-arm: pending/armed/fired past deadline expire; cooldown-elapsed fired re-arm", async () => {
    const intents = seed();
    const emitted: string[] = [];
    const pool = makeIntentPool({ intents, emitted });
    const detail = await runIntentSweepPass({
      registry: makeRegistry(pool),
      agentId: "nova",
      nowMs: NOW,
    });
    expect(detail).toBe("intents expired 3 rearmed 1");
    expect(intents.find((i) => i.id === "i-pending-past")!.status).toBe("expired");
    expect(intents.find((i) => i.id === "i-armed-past")!.status).toBe("expired");
    expect(intents.find((i) => i.id === "i-fired-expired")!.status).toBe("expired");
    // Alive rows untouched by the expire.
    expect(intents.find((i) => i.id === "i-armed-future")!.status).toBe("armed");
    // Re-arm: only the ready one.
    expect(intents.find((i) => i.id === "i-fired-ready")!.status).toBe("armed");
    expect(intents.find((i) => i.id === "i-fired-waiting")!.status).toBe("fired");
    // Exhausted stays fired (fire_count = max_fires, kernel:91 filter).
    expect(intents.find((i) => i.id === "i-fired-exhausted")!.status).toBe("fired");
    // Terminal rows byte-identical.
    expect(intents.find((i) => i.id === "i-done")!.status).toBe("done");
    expect(intents.find((i) => i.id === "i-cancelled")!.status).toBe("cancelled");
    expect(intents.find((i) => i.id === "i-expired")!.status).toBe("expired");
    // Never a fire-side write: no fire_count, no last_fired_at, no done.
    const updates = emitted.filter((t) => t.includes("UPDATE nova_intents")).join(" ");
    expect(updates).not.toMatch(/fire_count/);
    expect(updates).not.toMatch(/last_fired_at/);
    expect(updates).not.toMatch(/'done'/);
  });

  it("TC-430-108 (unit): a second sweep transitions nothing — idempotent", async () => {
    const intents = seed();
    const pool = makeIntentPool({ intents });
    const registry = makeRegistry(pool);
    await runIntentSweepPass({ registry, agentId: "nova", nowMs: NOW });
    const snapshot = intents.map((i) => `${i.id}=${i.status}`).join(",");
    const again = await runIntentSweepPass({
      registry,
      agentId: "nova",
      nowMs: NOW,
    });
    expect(again).toBe("intents expired 0 rearmed 0");
    expect(intents.map((i) => `${i.id}=${i.status}`).join(",")).toBe(snapshot);
  });

  it("batch bounded: only the first batchLimit expirable rows transition", async () => {
    const intents = seed();
    const pool = makeIntentPool({ intents });
    const detail = await runIntentSweepPass({
      registry: makeRegistry(pool),
      agentId: "nova",
      nowMs: NOW,
      batchLimit: 2,
    });
    // 3 expirable rows exist; the batch limit bounds the UPDATE to 2.
    expect(detail).toBe("intents expired 2 rearmed 1");
  });
});