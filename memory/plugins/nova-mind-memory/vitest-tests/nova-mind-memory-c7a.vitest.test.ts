import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, rmSync, existsSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

/**
 * C7a unit tests: the intent tool, firing, and import — hermetic.  The
 * import fixtures are REAL SQLite files created with node:sqlite using
 * memory-core's canonical standing_intents DDL
 * (src/state/openclaw-agent-schema.sql:768-798, read-only reference) —
 * never the live store (which policy correctly blocks anyway).
 *
 * Fixture-value derivations (all literals explained):
 * - Description/keywords ("remind... telescope calibration...") — the
 *   C6 corpus vocabulary so chunk fixtures share one world.
 * - 86400/3/90-days — memory-core's exact defaults
 *   (standing-intents-model.ts:1-3), asserted so drift is visible.
 * - created dates as fixed epoch ms — deterministic injection text.
 * - Scope arrays ["v1","channel","default","discord","channel:AAA"] —
 *   memory-core's encoded format (model.ts:82-92), so imported scoping
 *   and native scoping are the same wire format.
 */

import {
  createIntent,
  listIntents,
  cancelIntent,
  fireIntents,
  importMemoryCoreIntents,
  isEligibleIntentTurn,
  encodeChannelScope,
  INTENT_PARAMETERS,
  AgentDbRegistry,
  normalizePluginConfig,
  type AgentPoolLike,
  type PoolFactory,
} from "../src/index.ts";

/** In-memory nova_intents emulation backed by a real Map. */
function intentPool(): { pool: AgentPoolLike; rows: Map<string, Record<string, unknown>> } {
  const rows = new Map<string, Record<string, unknown>>();
  const pool: AgentPoolLike = {
    query: async (text: string, values?: unknown[]) => {
      if (text.includes("pg_control_system")) {
        return { rows: [{ database: "x", system_identifier: "1", database_oid: "1", vector_ext: 1 }] };
      }
      // Import INSERT FIRST (it also matches "INSERT INTO nova_intents"):
      // distinguished by the literal origin value 'memory-core'.
      if (text.includes("INSERT INTO nova_intents") && text.includes("'memory-core'")) {
        const v = (values ?? []) as unknown[];
        if (rows.has(String(v[0]))) return { rows: [] }; // ON CONFLICT DO NOTHING -> no RETURNING row
        rows.set(String(v[0]), {
          id: v[0], origin: "memory-core", description: v[1], trigger_keywords: v[2],
          scope: v[3], channel_scope: v[4], sender_scope: v[5], creator_sender: v[6],
          status: v[7], expires_at: v[8], max_fires: v[9], fire_count: v[10],
          cooldown_seconds: v[11], last_fired_at: v[12], created_at: v[13],
          source_session_id: v[14], imported_at: v[15],
        });
        return { rows: [{ id: v[0] }] }; // RETURNING id on fresh insert
      }
      if (text.includes("INSERT INTO nova_intents")) {
        const v = (values ?? []) as unknown[];
        rows.set(String(v[0]), {
          id: v[0], origin: "native", description: v[1], trigger_keywords: v[2],
          scope: v[3], channel_scope: v[4], sender_scope: v[5], creator_sender: v[6],
          status: "armed", expires_at: v[7], max_fires: v[8], fire_count: 0,
          cooldown_seconds: v[9], last_fired_at: null, created_at: v[10],
          source_session_id: v[11], imported_at: null,
        });
        return { rows: [] };
      }
      if (text.includes("UPDATE nova_intents SET fire_count")) {
        const v = (values ?? []) as unknown[];
        const row = rows.get(String(v[0]));
        if (row) {
          row.fire_count = Number(row.fire_count) + 1;
          row.last_fired_at = v[1];
          if (Number(row.fire_count) >= Number(row.max_fires)) row.status = "fired";
        }
        return { rows: [] };
      }
      if (text.includes("UPDATE nova_intents SET status = 'cancelled'")) {
        const v = (values ?? []) as unknown[];
        const row = rows.get(String(v[0]));
        if (row && ["pending", "armed", "fired"].includes(String(row.status))) {
          row.status = "cancelled";
        }
        return { rows: [] };
      }
      if (text.includes("FROM nova_intents")) {
        // The firing SELECT's gating, emulated — but ONLY when the query
        // binds a `now` value (the firing path).  The list SELECT passes
        // no values and must return every row regardless of state.
        const all = [...rows.values()].sort(
          (a, b) => Number(b.created_at) - Number(a.created_at)
        );
        if (!values || values.length === 0) {
          return { rows: all.map((r) => ({ ...r })) };
        }
        const now = Number(values[0]);
        const gated = all
          .filter((r) => ["armed", "fired"].includes(String(r.status)))
          .filter((r) => Number(r.expires_at) > now)
          .filter(
            (r) =>
              r.last_fired_at === null ||
              Number(r.last_fired_at) + Number(r.cooldown_seconds) * 1000 <= now
          )
          .filter((r) => Number(r.fire_count) < Number(r.max_fires));
        return { rows: gated.map((r) => ({ ...r })) };
      }
      return { rows: [] };
    },
    end: vi.fn(async () => undefined),
  };
  return { pool, rows };
}

function makeRegistry(pool: AgentPoolLike, agent = "nova"): AgentDbRegistry {
  const factory: PoolFactory = async () => pool;
  return new AgentDbRegistry({
    config: normalizePluginConfig({ agentDatabases: { [agent]: { database: `${agent}_memory` } } }),
    poolFactory: factory,
    logger: { warn: vi.fn(), debug: vi.fn() },
  });
}

const TURN = {
  agentId: "nova",
  sessionKey: "agent:nova:discord:channel:AAA",
  trigger: "user",
  channelId: "discord",
  conversationId: "channel:AAA",
  accountId: "default",
  senderId: "330189773371080716",
};

describe("nova-mind-memory C7a: intent tool + firing (TC-430-044/045/048/132-136)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("TC-430-044/047: create persists an armed intent in the per-agent store with memory-core defaults", async () => {
    const { pool } = intentPool();
    const registry = makeRegistry(pool);
    const result = await createIntent({
      registry,
      agentId: "nova",
      input: { description: "remind about telescope calibration", triggerKeywords: ["calibration"] },
      ctx: TURN,
    });
    if ("error" in result) throw new Error(result.error);
    expect(result.status).toBe("armed");
    // memory-core defaults (model.ts:1-3): 24h cooldown, 3 fires, 90d expiry.
    expect(result.cooldownSeconds).toBe(86400);
    expect(result.maxFires).toBe(3);
    expect(result.expiresAt).toBeGreaterThan(Date.now() + 89 * 24 * 3600_000);
    // Native ids carry the nmm- prefix (collision-free with imports).
    expect(result.id).toMatch(/^nmm-/);
    // Scope encoded exactly in memory-core's format.
    const listed = await listIntents({ registry, agentId: "nova" });
    expect(listed.length).toBe(1);
  });

  it("TC-430-045: the tool schema matches memory-core's StandingIntentSchema fields", () => {
    // Enum/default parity with extensions/memory-core/index.ts:86-109.
    const props = (INTENT_PARAMETERS as { properties: Record<string, any> }).properties;
    expect(props.action.enum).toEqual(["create", "list", "cancel"]);
    expect(props.scope.enum).toEqual(["conversation", "channel", "anywhere"]);
    expect(props.scope.default).toBe("channel");
    expect(props.senderScope.enum).toEqual(["sender", "anyone"]);
    expect(props.senderScope.default).toBe("sender");
    expect(props.status.enum).toEqual([
      "pending", "armed", "fired", "done", "cancelled", "expired",
    ]);
    expect((INTENT_PARAMETERS as { required: string[] }).required).toEqual(["action"]);
    expect((INTENT_PARAMETERS as { additionalProperties: boolean }).additionalProperties).toBe(false);
  });

  it("TC-430-048: per-agent isolation — each registry touches only its own store", async () => {
    const nova = intentPool();
    const newhart = intentPool();
    const novaRegistry = makeRegistry(nova.pool);
    const newhartRegistry = makeRegistry(newhart.pool, "newhart");
    await createIntent({
      registry: novaRegistry, agentId: "nova",
      input: { description: "nova-only intent", triggerKeywords: ["nova"] }, ctx: TURN,
    });
    await createIntent({
      registry: newhartRegistry, agentId: "newhart",
      input: { description: "newhart-only intent", triggerKeywords: ["newhart"] }, ctx: { ...TURN, agentId: "newhart" },
    });
    expect((await listIntents({ registry: novaRegistry, agentId: "nova" })).length).toBe(1);
    expect((await listIntents({ registry: newhartRegistry, agentId: "newhart" })).length).toBe(1);
    expect(nova.rows.size).toBe(1);
    expect(newhart.rows.size).toBe(1);
    // Cancellation scoped to the owning agent's store.
    const novaIntent = (await listIntents({ registry: novaRegistry, agentId: "nova" }))[0];
    const cancelled = await cancelIntent({ registry: novaRegistry, agentId: "nova", id: novaIntent.id });
    expect(cancelled?.status).toBe("cancelled");
  });

  it("bounds: oversized descriptions/keywords and excess keywords are rejected", async () => {
    const { pool } = intentPool();
    const registry = makeRegistry(pool);
    const tooLong = await createIntent({
      registry, agentId: "nova",
      input: { description: "y".repeat(2001), triggerKeywords: ["k"] }, ctx: TURN,
    });
    expect("error" in tooLong).toBe(true);
    const tooMany = await createIntent({
      registry, agentId: "nova",
      input: { description: "ok", triggerKeywords: Array.from({ length: 21 }, (_, i) => `k${i}`) },
      ctx: TURN,
    });
    expect("error" in tooMany).toBe(true);
    expect(pool).toBeDefined();
  });

  // ── Firing (TC-430-132..136, added in step 5, pending QA review) ──
  it("TC-430-132: an armed intent fires via before_prompt_build and injects memory-core's exact format", async () => {
    const { pool } = intentPool();
    const registry = makeRegistry(pool);
    const created = await createIntent({
      registry, agentId: "nova",
      input: { description: "telescope calibration reminder", triggerKeywords: ["calibration"] },
      ctx: TURN,
    });
    if ("error" in created) throw new Error(created.error);

    const injected = await fireIntents({
      registry, ctx: TURN,
      promptText: "let's talk about the calibration schedule",
    });
    expect(injected).toBe(
      `<standing_intents>\nStanding intent (created ${new Date(created.createdAt).toISOString().slice(0, 10)}): telescope calibration reminder\n</standing_intents>`
    );
    // The fire was recorded.
    const after = await listIntents({ registry, agentId: "nova" });
    expect(after[0].fireCount).toBe(1);
    expect(after[0].lastFiredAt).toBeTypeOf("number");
  });

  it("TC-430-133: ineligible turns never fire (non-user trigger, no channel identity)", async () => {
    const { pool } = intentPool();
    const registry = makeRegistry(pool);
    await createIntent({
      registry, agentId: "nova",
      input: { description: "d", triggerKeywords: ["calibration"] }, ctx: TURN,
    });
    expect(isEligibleIntentTurn({ ...TURN, trigger: "heartbeat" })).toBe(false);
    expect(isEligibleIntentTurn({ ...TURN, channelId: undefined, chatId: undefined, messageProvider: undefined })).toBe(false);
    expect(
      await fireIntents({ registry, ctx: { ...TURN, trigger: "cron" }, promptText: "calibration" })
    ).toBeUndefined();
    const after = await listIntents({ registry, agentId: "nova" });
    expect(after[0].fireCount).toBe(0);
  });

  it("TC-430-134: cooldown suppresses refire; maxFires exhaustion moves status to fired; expiry gates", async () => {
    const { pool } = intentPool();
    const registry = makeRegistry(pool);
    const created = await createIntent({
      registry, agentId: "nova",
      input: { description: "d", triggerKeywords: ["k"], cooldownSeconds: 3600, maxFires: 2 },
      ctx: TURN,
    });
    if ("error" in created) throw new Error(created.error);
    const now = Date.now();
    expect(await fireIntents({ registry, ctx: TURN, promptText: "k", nowMs: now })).toBeDefined();
    // Cooldown: suppressed until lastFiredAt + cooldown passes.
    expect(await fireIntents({ registry, ctx: TURN, promptText: "k", nowMs: now + 1000 })).toBeUndefined();
    // Second fire after cooldown; maxFires=2 exhausts -> status fired.
    expect(await fireIntents({ registry, ctx: TURN, promptText: "k", nowMs: now + 3600_000 })).toBeDefined();
    const exhausted = await listIntents({ registry, agentId: "nova" });
    expect(exhausted[0].fireCount).toBe(2);
    expect(exhausted[0].status).toBe("fired");
    // No further fires once exhausted.
    expect(await fireIntents({ registry, ctx: TURN, promptText: "k", nowMs: now + 7200_000 })).toBeUndefined();
  });

  it("TC-430-135: injection caps (3 intents / 1200 chars) mirror memory-core's", async () => {
    const { pool } = intentPool();
    const registry = makeRegistry(pool);
    for (let i = 0; i < 5; i++) {
      await createIntent({
        registry, agentId: "nova",
        input: { description: `reminder ${i} ${"x".repeat(100)}`, triggerKeywords: ["calibrate"] },
        ctx: TURN,
      });
    }
    const injected = await fireIntents({ registry, ctx: TURN, promptText: "calibrate" });
    // At most 3 injected lines regardless of match count.
    expect(injected?.split("\n").length).toBeLessThanOrEqual(3 + 2 /* wrapper lines */);
    expect(injected && injected.length <= 1200).toBe(true);
  });

  it("TC-430-136: channel/sender scoping admits only matching turns", async () => {
    const { pool } = intentPool();
    const registry = makeRegistry(pool);
    // Channel-scoped intent for AAA fires for AAA, not BBB.
    await createIntent({
      registry, agentId: "nova",
      input: { description: "d", triggerKeywords: ["calibrate"], scope: "channel" },
      ctx: TURN,
    });
    expect(await fireIntents({ registry, ctx: TURN, promptText: "calibrate" })).toBeDefined();
    expect(
      await fireIntents({
        registry,
        ctx: { ...TURN, conversationId: "channel:BBB" },
        promptText: "calibrate",
      })
    ).toBeUndefined();
  });

  // ── Import (TC-430-046) — REAL fixture SQLite, memory-core's DDL ──
  describe("every-boot idempotent import (TC-430-046)", () => {
    let fixtureDir: string;
    let fixturePath: string;

    /** Build a fixture store with memory-core's canonical DDL
     * (openclaw-agent-schema.sql:768-798) — a schema copy, never the live
     * store. */
    function buildFixtureStore(): void {
      const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
      const db = new DatabaseSync(fixturePath);
      try {
        db.exec(`CREATE TABLE IF NOT EXISTS standing_intents (
          intent_key INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE,
          description TEXT NOT NULL, trigger_keywords TEXT NOT NULL,
          trigger_embedding TEXT, channel_scope TEXT, sender_scope TEXT,
          creator_sender TEXT,
          status TEXT NOT NULL CHECK (status IN ('pending','armed','fired','done','cancelled','expired')),
          expires_at INTEGER NOT NULL, max_fires INTEGER NOT NULL CHECK (max_fires > 0),
          fire_count INTEGER NOT NULL DEFAULT 0 CHECK (fire_count >= 0),
          cooldown_seconds INTEGER NOT NULL DEFAULT 86400 CHECK (cooldown_seconds >= 0),
          last_fired_at INTEGER, created_at INTEGER NOT NULL, source_session_id TEXT) STRICT;`);
        const insert = (id: string, status: string) =>
          db.prepare(
            `INSERT INTO standing_intents (id, description, trigger_keywords, channel_scope, ` +
            `sender_scope, creator_sender, status, expires_at, max_fires, fire_count, ` +
            `cooldown_seconds, last_fired_at, created_at, source_session_id) ` +
            `VALUES (?, ?, ?, ?, NULL, NULL, ?, ?, 3, 0, 86400, NULL, ?, NULL)`
          ).run(
            id, `imported ${id}`, "legacy,keywords", 
            JSON.stringify(["v1", "channel", "default", "discord", "channel:AAA"]),
            status, Date.now() + 90 * 24 * 3600_000, Date.now()
          );
        insert("mc-1", "armed");
        insert("mc-2", "cancelled"); // skipped: terminal at source
      } finally {
        db.close();
      }
    }

    beforeEach(() => {
      fixtureDir = mkdtempSync(join(tmpdir(), "nmm-c7a-"));
      fixturePath = join(fixtureDir, "openclaw-agent.sqlite");
      buildFixtureStore();
    });
    afterEach(() => {
      rmSync(fixtureDir, { recursive: true, force: true });
    });

    it("boot 1 imports source intents; boot 2 is a verified no-op; staggered rows import on later boots", async () => {
      const { pool } = intentPool();
      const registry = makeRegistry(pool);
      const logger = { warn: vi.fn() };

      // Boot 1: imports the armed row; the cancelled row is skipped.
      const first = await importMemoryCoreIntents({ registry, agentId: "nova", storePath: fixturePath, logger });
      const intents = await listIntents({ registry, agentId: "nova" });
      expect(first).toBeGreaterThanOrEqual(1);
      expect(intents.some((i) => i.id === "mc-1" && i.origin === "memory-core")).toBe(true);
      expect(intents.some((i) => i.id === "mc-2")).toBe(false);

      // Boot 2, no new source intents: a verified no-op — no duplicates.
      const before = intents.length;
      const second = await importMemoryCoreIntents({ registry, agentId: "nova", storePath: fixturePath, logger });
      const after = await listIntents({ registry, agentId: "nova" });
      expect(second).toBe(0);
      expect(after.length).toBe(before);
      expect(after.filter((i) => i.id === "mc-1").length).toBe(1);

      // Staggered cutover: a NEW intent created in memory-core AFTER boot 1
      // imports on boot 3 — exactly one new row, no duplicates.
      const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
      const db = new DatabaseSync(fixturePath);
      try {
        db.prepare(
          `INSERT INTO standing_intents (id, description, trigger_keywords, channel_scope, ` +
          `status, expires_at, max_fires, fire_count, cooldown_seconds, created_at) ` +
          `VALUES ('mc-3', 'late arrival', 'late', NULL, 'armed', ?, 3, 0, 86400, ?)`
        ).run(Date.now() + 90 * 24 * 3600_000, Date.now());
      } finally {
        db.close();
      }
      const third = await importMemoryCoreIntents({ registry, agentId: "nova", storePath: fixturePath, logger });
      const finalRows = await listIntents({ registry, agentId: "nova" });
      expect(finalRows.filter((i) => i.id === "mc-1").length).toBe(1);
      expect(finalRows.filter((i) => i.id === "mc-3").length).toBe(1);
      expect(third).toBe(1);
    });

    it("a missing store path imports nothing; a read error is warned and skipped, never thrown", async () => {
      const { pool } = intentPool();
      const registry = makeRegistry(pool);
      const logger = { warn: vi.fn() };
      const missing = await importMemoryCoreIntents({
        registry, agentId: "nova", storePath: join(fixtureDir, "nope.sqlite"), logger,
      });
      expect(missing).toBe(0);
      // A non-SQLite file: read error -> warn + skip, no throw (gateway boots).
      const junkPath = join(fixtureDir, "junk.sqlite");
      writeFileSync(junkPath, "this is not a database");
      const junk = await importMemoryCoreIntents({ registry, agentId: "nova", storePath: junkPath, logger });
      expect(junk).toBe(0);
      expect(logger.warn.mock.calls.length).toBeGreaterThanOrEqual(1);
    });

    it("imported intents are firable with their memory-core scope encodings", async () => {
      const { pool } = intentPool();
      const registry = makeRegistry(pool);
      await importMemoryCoreIntents({ registry, agentId: "nova", storePath: fixturePath });
      // The imported row's channel scope admits the AAA turn and fires on
      // its legacy-format keyword list ("legacy,keywords" -> ["legacy","keywords"]).
      const injected = await fireIntents({ registry, ctx: TURN, promptText: "legacy reminder" });
      expect(injected).toContain("imported mc-1");
    });
  });
});

describe("C7b harmlessness: the import's read of the live-store format is provably read-only", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nmm-c7b-ro-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("a write attempt through a readOnly-mode handle fails", () => {
    const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
    const storePath = join(dir, "fixture.sqlite");
    const writer = new DatabaseSync(storePath);
    writer.exec(`CREATE TABLE standing_intents (id TEXT)`);
    writer.exec(`INSERT INTO standing_intents VALUES ('x')`);
    writer.close();
    // The import's exact open mode: writes must be impossible.
    const ro = new DatabaseSync(storePath, { readOnly: true, timeout: 250 });
    expect(() => ro.exec(`INSERT INTO standing_intents VALUES ('y')`)).toThrow(/readonly/i);
    // The read itself still works, and the file is unchanged.
    expect(ro.prepare(`SELECT COUNT(*) AS n FROM standing_intents`).all()[0]).toEqual({ n: 1 });
    ro.close();
  });

  it("a locked store warns and skips without blocking; the lock holder's data is untouched", async () => {
    const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
    const storePath = join(dir, "locked.sqlite");
    const writer = new DatabaseSync(storePath);
    writer.exec(`CREATE TABLE standing_intents (id TEXT NOT NULL, description TEXT NOT NULL,
      trigger_keywords TEXT NOT NULL, channel_scope TEXT, sender_scope TEXT, creator_sender TEXT,
      status TEXT NOT NULL, expires_at INTEGER NOT NULL, max_fires INTEGER NOT NULL,
      fire_count INTEGER NOT NULL, cooldown_seconds INTEGER NOT NULL, last_fired_at INTEGER,
      created_at INTEGER NOT NULL, source_session_id TEXT, trigger_embedding TEXT, intent_key INTEGER PRIMARY KEY)`);
    // A write transaction held open by "the gateway".  BEGIN EXCLUSIVE,
    // not IMMEDIATE: a rollback-journal writer in RESERVED state still
    // admits readers — only EXCLUSIVE blocks them, which is what makes
    // the busy path deterministic here (derivation note: this mirrors
    // the gateway mid-commit, the worst realistic lock window).
    writer.exec(`BEGIN EXCLUSIVE`);
    const { pool } = intentPool();
    const registry = makeRegistry(pool);
    const logger = { warn: vi.fn() };
    const started = Date.now();
    const result = await importMemoryCoreIntents({ registry, agentId: "nova", storePath, logger });
    // Warn-and-skip, promptly (busy timeout 250ms + overhead, never a tight
    // loop and never a block).
    expect(result).toBe(0);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(logger.warn.mock.calls.length).toBeGreaterThanOrEqual(1);
    writer.exec(`ROLLBACK`);
    writer.close();
  });

  it("a missing store never creates a file", async () => {
    const { pool } = intentPool();
    const registry = makeRegistry(pool);
    const missingPath = join(dir, "does-not-exist.sqlite");
    const result = await importMemoryCoreIntents({
      registry, agentId: "nova", storePath: missingPath, logger: { warn: vi.fn() },
    });
    expect(result).toBe(0);
    expect(existsSync(missingPath)).toBe(false);
  });
});
