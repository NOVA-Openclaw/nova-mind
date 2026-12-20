import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import * as os from "os";
import { writeFileSync, rmSync, mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { execFile } from "child_process";
import { promisify } from "util";

/**
 * nova-mind-memory issue #869 LIVE suite — the staging-only halves of
 * TC-869-011 (subprocess natural-exit latency gate, real pg.Pool) and
 * TC-869-012 (real-DDL memory_type_priorities multiplicative ranking).
 *
 * Per the SE #1668 safety gates this file MUST run on the staging
 * environment (ssh nova-staging@localhost): throwaway
 * nova_mind_869_* DBs, pre-sweep + afterAll drop + in-suite count=0,
 * statement_timeout on every pool connection, no template/role changes,
 * ZERO production contact (never nova_memory / peer *_memory /
 * shared_memory / agent_chat), no secrets echoed.
 *
 * Fixture-value derivations (all literals explained):
 * - Priority weights 7.00 / 1.50 / 1.30 / 0.90 (+ entity_fact omitted →
 *   default 1.00): the TEST-CASES-ISSUE-869.md TC-869-012 fixtures,
 *   mirroring the live table's journal_entry=7.00, daily_log=0.90 shape.
 * - The five seed rows share IDENTICAL content ("quantum gyroscope
 *   alignment" + the type name) so one real embed produces one real
 *   1024-d vector for all five: equal vec_sim AND equal ts_rank across
 *   types → baseRelevance equal → hit order == weight order (the
 *   multiplicative-rank derivation: score = baseRelevance * weight).
 * - 5_000 ms exit gate: pg.Pool's idleTimeoutMillis is 30_000 (pg-pool's
 *   default, pinned in shared/pg-pool.ts) — the pre-#869 orphaned-pool
 *   hang measured ~30-37 s; < 5 s proves NO socket outlives the run
 *   while leaving margin for embedder + psql round trips on staging.
 * - 7.78x ratio in TC-869-019's canary (7.0 / 0.9) is NOT re-tested here;
 *   this suite's ratio is 7.0 / 1.00 = 7.0 (journal_entry vs the omitted
 *   entity_fact default), the TC-869-012 shape.
 */

import {
  AgentDbRegistry,
  normalizePluginConfig,
  createPool,
  embedQuery,
  type AgentPoolLike,
  type PoolFactory,
} from "../src/index.ts";
import { applyRealDdl } from "./helpers/real-ddl.js";

const execFileAsync = promisify(execFile);
const SOCKET_HOST = "/var/run/postgresql";
const PREFIX = `nova_mind_869_${process.pid.toString(36)}${Date.now().toString(36).slice(-4)}`;
const PRIO_DB = `${PREFIX}_prio`;
const CLI_DB = `${PREFIX}_cli`;

let adminPool: AgentPoolLike | undefined;
const createdDatabases: string[] = [];

async function adminQuery(sql: string, values?: unknown[]): Promise<Record<string, unknown>[]> {
  const result = await adminPool!.query(sql, values);
  return result.rows ?? [];
}

async function sweepLeftovers(): Promise<void> {
  const rows = await adminQuery(
    `SELECT datname FROM pg_database WHERE datname LIKE 'nova_mind_869_%'`
  );
  for (const row of rows) {
    await adminQuery(`DROP DATABASE IF EXISTS "${row.datname}" WITH (FORCE)`);
  }
}

/** Real statement_timeout'd pool on a throwaway DB (c5b-live convention). */
async function poolOn(database: string): Promise<AgentPoolLike> {
  return (await createPool({
    database,
    host: SOCKET_HOST,
    user: os.userInfo().username,
  })) as unknown as AgentPoolLike;
}

/** Registry bound to a real throwaway DB (poolFactory = createPool). */
function registryOn(database: string): AgentDbRegistry {
  const factory: PoolFactory = async (overrides) =>
    (await createPool({
      ...overrides,
      database: overrides.database ?? database,
      host: SOCKET_HOST,
      user: os.userInfo().username,
    })) as unknown as AgentPoolLike;
  return new AgentDbRegistry({
    config: normalizePluginConfig({
      agentDatabases: { nova: { database } },
    }),
    poolFactory: factory,
    logger: { warn: vi.fn(), debug: vi.fn() },
  });
}

beforeAll(async () => {
  adminPool = await poolOn("postgres");
  await sweepLeftovers();
}, 120_000);

afterEach(async () => {
  // Registries/pools from each test end here — none may leak past it.
});

afterAll(async () => {
  for (const name of createdDatabases) {
    await adminQuery(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  }
  const rows = await adminQuery(
    `SELECT count(*)::int AS n FROM pg_database WHERE datname LIKE 'nova_mind_869_%'`
  );
  await adminPool?.end();
  expect(Number(rows[0]?.n ?? -1)).toBe(0);
}, 120_000);

// ── TC-869-012 (live half) ──

describe("TC-869-012 (live): real-DDL memory_type_priorities multiplicative ranking", () => {
  it(
    "numeric(3,2) weights order five equal-relevance hits exactly by weight",
    async () => {
      await adminQuery(`CREATE DATABASE "${PRIO_DB}"`); // template1 -> pgvector
      createdDatabases.push(PRIO_DB);
      // REAL DDL for both tables from database/schema.sql (extracted
      // programmatically, never retyped — the dc8d81d lesson).
      await applyRealDdl({
        database: PRIO_DB,
        objects: ["memory_embeddings", "memory_type_priorities"],
      });
      const seedPool = await poolOn(PRIO_DB);
      try {
        // The TC-869-012 fixture weights (entity_fact deliberately
        // omitted so it ranks at DEFAULT_TYPE_WEIGHT 1.00).
        const priorities: Array<[string, string]> = [
          ["journal_entry", "7.00"],
          ["workflow", "1.50"],
          ["lesson", "1.30"],
          ["daily_log", "0.90"],
        ];
        for (const [sourceType, priority] of priorities) {
          await seedPool.query(
            `INSERT INTO memory_type_priorities (source_type, priority) VALUES ($1, $2)`,
            [sourceType, priority]
          );
        }
        // One REAL embedding serves all five rows: identical content text
        // → identical real 1024-d vector → identical vec_sim AND kw_rank.
        const vector = await embedQuery("quantum gyroscope alignment");
        const types = ["journal_entry", "workflow", "lesson", "entity_fact", "daily_log"];
        const ids: Record<string, string> = {
          journal_entry: "J-869",
          workflow: "W-869",
          lesson: "L-869",
          entity_fact: "E-869",
          daily_log: "D-869",
        };
        for (const sourceType of types) {
          await seedPool.query(
            `INSERT INTO memory_embeddings ` +
              `(source_type, source_id, content, embedding, embedding_model) ` +
              `VALUES ($1, $2, $3, $4::vector, $5)`,
            [
              sourceType,
              ids[sourceType],
              `quantum gyroscope alignment ${sourceType}`,
              JSON.stringify(vector),
              "snowflake-arctic-embed2",
            ]
          );
        }
      } finally {
        await seedPool.end();
      }

      const registry = registryOn(PRIO_DB);
      try {
        const outcome = await (
          await import("../src/index.ts")
        ).searchMemory({
          registry,
          agentId: "nova",
          query: "quantum gyroscope alignment",
          corpus: "memory",
          config: normalizePluginConfig({}), // NO config overrides
        });
        // Derivation: identical content ⇒ identical real vector ⇒ equal
        // vec_sim and ts_rank ⇒ equal baseRelevance ⇒ hit order == weight
        // order: 7.00 > 1.50 > 1.30 > 1.00 (omitted default) > 0.90.
        expect(outcome.results.map((r) => r.path)).toEqual([
          "journal_entry:J-869",
          "workflow:W-869",
          "lesson:L-869",
          "entity_fact:E-869",
          "daily_log:D-869",
        ]);
        // Derivation: score_i = baseRelevance * weight_i ⇒
        // hit[0]/hit[3] = weight(journal_entry)/weight(entity_fact)
        // = 7.00 / 1.00 = 7.0 (±0.001 for toFixed(4) rounding) — this is
        // exactly the proof TC-869-012 demands: the numeric(3,2) column
        // from the real driver round-trips as a finite parsed number.
        const ratio = outcome.results[0].score / outcome.results[3].score;
        expect(Math.abs(ratio - 7.0)).toBeLessThanOrEqual(0.001);
        for (const hit of outcome.results) {
          expect(Number.isFinite(hit.score)).toBe(true);
        }
      } finally {
        await registry.closeAll();
      }
    },
    240_000
  );
});

// ── TC-869-011 ──

describe("TC-869-011 (live): subprocess natural-exit latency gate (< 5s, no process.exit())", () => {
  const EXIT_GATE_MS = 5_000;

  /**
   * The child script: register(api) TWICE (simulating OpenClaw's multi-load
   * CLI discovery + execution — the Leak 2A scenario), drive one CLI
   * action, invoke every captured onDispose, and NEVER call process.exit()
   * so the event loop drains NATURALLY — one lingering socket (pg.Pool
   * idleTimeoutMillis 30_000) would hold the exit past the gate.
   */
  function childScript(distIndex: string): string {
    return `
import register from ${JSON.stringify(distIndex)};
const disposers = [];
let registrar;
const api = {
  logger: { debug() {}, info() {}, warn() {}, error() {} },
  pluginConfig: { agentDatabases: { nova: { database: process.env.NMM_869_DB } } },
  registerMemoryCapability() {},
  registerTool() {},
  registerService() {},
  registerCommand() {},
  registerCli(r) { registrar = r; },
  on() {},
  lifecycle: { onDispose(fn) { disposers.push(fn); return () => {}; } },
};
// Two loads: CLI metadata discovery + the registrar load that owns the
// action — the exact multi-load shape whose orphaned pools the #869 fix
// removed (neither load runs service.start()).
register(api);
register(api);
const node = () => {
  const self = {
    subcommands: new Map(),
    command(n) {
      let c = self.subcommands.get(n);
      if (!c) { c = node(); self.subcommands.set(n, c); }
      return c;
    },
    description() { return self; },
    option() { return self; },
    argument() { return self; },
    action(fn) { self.action = fn; return self; },
  };
  return self;
};
const program = node();
registrar({ program });
const memory = program.subcommands.get("memory");
const mode = process.argv[2] ?? "status";
if (mode === "status") {
  await memory.subcommands.get("status").action({ agent: "nova", json: true });
} else if (mode === "search") {
  await memory.subcommands.get("search").action("probe", { json: true });
} else {
  await memory.subcommands.get("index").action({});
}
for (const dispose of disposers) await dispose();
// NO process.exit(): exit when the event loop is empty.
`;
  }

  /**
   * Spawn one child run and measure its NATURAL exit wall-clock.
   * @returns exit code, duration ms, and captured stdout.
   */
  async function runChildOnce(
    scriptPath: string,
    mode: string,
    db: string
  ): Promise<{ code: number; durationMs: number; stdout: string }> {
    const start = Date.now();
    const result = await new Promise<{ code: number; stdout: string; stderr: string }>(
      (resolve) => {
        const child = execFile(
          "node",
          [scriptPath, mode],
          { env: { ...process.env, NMM_869_DB: db }, timeout: 60_000 },
          (err, stdout, stderr) => {
            resolve({
              code: err ? ((err as { code?: number }).code ?? 1) : 0,
              stdout: String(stdout),
              stderr: String(stderr),
            });
          }
        );
        void child;
      }
    );
    return { code: result.code, durationMs: Date.now() - start, stdout: result.stdout };
  }

  it(
    "status/search/index child processes exit < 5s with zero lingering connections",
    async () => {
      const pluginDir = join(import.meta.dirname, "..");
      // Build the plugin the way deployments do (npm run build -> dist/),
      // so the child imports the REAL compiled artifact.
      await execFileAsync("node", [
        join(pluginDir, "node_modules", "typescript", "bin", "tsc"),
        "--project",
        pluginDir,
      ]);
      const distIndex = join(pluginDir, "dist", "index.js");

      await adminQuery(`CREATE DATABASE "${CLI_DB}"`);
      createdDatabases.push(CLI_DB);
      // REAL DDL: the status/search/index surface's tables from
      // database/schema.sql + the plugin's real migrations (091 intents,
      // 092/093 maintenance state, 095 flush notes) — the installer path.
      // Dependency closure (extractSchemaDdl selects by object name, so
      // every dep must be requested explicitly): the two enum TYPES are
      // entity_facts' assertion_intent/mutability_class columns; entities
      // is its parent; channel_sessions/channel_transcripts are its
      // source_channel_* inline-FK targets (channel_transcripts in turn
      // FKs to entities + channel_sessions).
      await applyRealDdl({
        database: CLI_DB,
        objects: [
          "assertion_intent_enum",
          "mutability_class_enum",
          "current_agent_id",
          "agents",
          "entities",
          "entity_facts",
          "lessons",
          "memory_embeddings",
          "channel_sessions",
          "channel_transcripts",
        ],
        migrations: [
          "091_nova_intents.sql",
          "092_maintenance_state.sql",
          "093_maintenance_passes.sql",
          "095_flush_notes.sql",
        ],
      });

      const scratch = mkdtempSync(join(tmpdir(), "nmm-869-child-"));
      const scriptPath = join(scratch, "child-869-cli.mjs");
      writeFileSync(scriptPath, childScript(distIndex), "utf8");
      try {
        for (const mode of ["status", "search", "index"]) {
          const run = await runChildOnce(scriptPath, mode, CLI_DB);
          // Pass criteria: exit 0, under the 5s gate — the DURATION asserts
          // already proved no socket outlives the run (the #869 core fix:
          // the pre-fix orphaned pools held exit ~30-37s).
          expect(run.code).toBe(0);
          expect(run.durationMs).toBeLessThan(EXIT_GATE_MS);
          if (mode === "index") {
            // The index action reports per-agent reembed counts (no plugin
            // banner in its output shape — cli.ts).
            expect(run.stdout).toMatch(/reembedded=\d+/);
          } else {
            expect(run.stdout).toContain("nova-mind-memory");
          }
          // And zero connections remain on the throwaway DB.
          const rows = await adminQuery(
            `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1`,
            [CLI_DB]
          );
          expect(Number(rows[0]?.n ?? -1)).toBe(0);
        }
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    },
    240_000
  );
});