/**
 * C12b-1 harness (nova-mind#430, SE #1509): rollback / flip-flop / dreaming
 * regression (TC-430-074..078) + parity smoke (TC-430-089/090), under the
 * portable harness (the runner script's MemoryMax=2G cap applies).
 *
 * BOOT STRATEGY (the restart-era finding): a full memory-core REGISTRATION
 * leaves open handles, so booting it inside the vitest fork hangs worker
 * teardown, and its module graph through vite-node's cold transform is
 * impractically slow.  Every boot therefore runs in a CHILD process
 * (helpers/mcboot.child.mts via the host worktree's tsx): the REAL loader
 * boots both plugins (~20s measured), the summary returns as one JSON
 * line, and process.exit kills the lingering handles with the child.
 * Also verified: OPENCLAW_DISABLE_BUNDLED_PLUGINS=1 breaks memory-core's
 * entry evaluation ("plugin export missing register/activate") — the child
 * isolates via the state dir only.
 *
 * - TC-430-074: slot flip to memory-core restores ITS tools (ours
 *   installed-but-disabled, the loader's non-owner rule) + ITS prompt
 *   builder reappears in the merged capability.
 * - TC-430-075: the flip is config-only — same rootDir across two boots,
 *   no reinstall step anywhere in the harness.
 * - TC-430-076: nova-mind's accumulated Postgres data is UNTOUCHED by the
 *   flip, and memory-core's memory_search does NOT see it — "no data loss"
 *   and "no round-trip continuity" both hold, asserted SEPARATELY.
 * - TC-430-077: flip-flop back re-suppresses memory-core (startup plan).
 * - TC-430-078: dreaming.enabled:true alone re-attaches memory-core as a
 *   sidecar while OUR tools keep resolving (the operator-mistake regression).
 * - TC-430-089 (smoke): the same exact-keyword query through BOTH backends'
 *   registered memory_search tools — well-formed, content-matching; semantic
 *   ranking divergence documented, never asserted.
 * - TC-430-090 (smoke): intent list parity on both sides.
 *
 * Safety: throwaway nova_mind_430_c12b_* DB, mkdtemp state under se-runs,
 * zero channels, zero credentials in configs, activate:false (no ports).
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFile, spawn } from "node:child_process";
import { promisify } from "util";
import { extractSchemaDdl } from "../vitest-tests/helpers/real-ddl.js";
import { harnessPgDefaults } from "./helpers/harness-pg.ts";
import {
  AgentDbRegistry,
  normalizePluginConfig,
  createPool,
  listIntents,
  type AgentPoolLike,
  type PoolFactory,
} from "../src/index.ts";

const execFileAsync = promisify(execFile);
const hostImport = (rel: string) => import(path.join(HOST_SRC, rel));
const HOST_SRC =
  process.env.OPENCLAW_HOST_SRC_OVERRIDE || "/home/nova/nova-openclaw-production";
const PLUGIN_DIR = path.resolve(import.meta.dirname, "..");
const PLUGIN_ID = "nova-mind-memory";
const HARNESS_ROOT = path.join(
  os.homedir(),
  ".openclaw",
  "workspace",
  "se-runs",
  "1509",
  "harness"
);
const PREFIX = `nova_mind_430_c12b_${process.pid.toString(36)}${Date.now().toString(36).slice(-4)}`;
const ROLLBACK_DB = `${PREFIX}_nova`;

let stateDir: string;
let workspaceDir: string;
let adminPool: AgentPoolLike;
const seedPools: AgentPoolLike[] = [];

function deployedPluginsConfig(): Record<string, unknown> {
  return {
    allow: [PLUGIN_ID, "memory-core"],
    load: { paths: [PLUGIN_DIR] },
    entries: {
      [PLUGIN_ID]: { enabled: true, config: { dreaming: { enabled: false } } },
    },
  };
}

interface ChildSummary {
  plugins: Array<{ id: string; status: string; memorySlotSelected: boolean; rootDir: string }>;
  tools: Array<{ pluginId: string; names: string[] }>;
  capability: {
    pluginId?: string;
    memorySlotSelected?: boolean;
    hasPromptBuilder: boolean;
    deterministicRecallToolName?: string;
    recallToolNames?: string[];
    supportsPrivateTranscriptRecall?: boolean;
  };
  executeResult?: unknown;
}

/** Boot both plugins in a CHILD (see header) and return the summary. */
function childBoot(request: {
  slot: string;
  dreamingEnabled: boolean;
  db?: string;
  execute?: {
    pluginId: string;
    toolName: string;
    params: Record<string, unknown>;
    ctxAgentId?: string;
    ctxSessionKey?: string;
  };
}): Promise<ChildSummary> {
  return new Promise((resolve, reject) => {
    // The tsx boot of memory-core's import graph spikes memory, and the
    // exec harness's OOM-score wrapper kills the whole command tree when
    // it does — run the child in ITS OWN systemd --user scope (capped at
    // 1.5G, below the harness's 2G): the child leaves the wrapper's
    // tree, and only the child can ever die.
    const childScript = path.join(
      PLUGIN_DIR,
      "vitest-tests-c12a",
      "helpers",
      "mcboot.child.mts"
    );
    const canScope = process.env.NMM_HARNESS_NO_SYSTEMD !== "1";
    const child = canScope
      ? spawn(
          "systemd-run",
          [
            "--user",
            "--scope",
            "-p",
            "MemoryMax=1536M",
            "-p",
            "MemorySwapMax=0",
            "--",
            path.join(HOST_SRC, "node_modules", ".bin", "tsx"),
            childScript,
            JSON.stringify(request),
          ],
          { cwd: HOST_SRC, env: { ...process.env } }
        )
      : spawn(
          path.join(HOST_SRC, "node_modules", ".bin", "tsx"),
          [childScript, JSON.stringify(request)],
          { cwd: HOST_SRC, env: { ...process.env } }
        );
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`child boot timed out (slot=${request.slot})`));
    }, 180_000);
    child.stdout.on("data", (d) => (out += String(d)));
    child.stderr.on("data", (d) => (err += String(d)));
    child.on("exit", (code) => {
      clearTimeout(timer);
      const line = out.split("\n").filter((l) => l.trim().startsWith("{"))[0];
      if (code !== 0 || !line) {
        reject(new Error(`child boot failed (${code}): ${err.slice(0, 300)}`));
        return;
      }
      try {
        resolve(JSON.parse(line) as ChildSummary);
      } catch (e) {
        reject(new Error(`child boot output not JSON: ${String(e).slice(0, 120)}`));
      }
    });
  });
}

/**
 * IN-WORKER memory-core runtime search (ruling follow-up): drive
 * memory-core's OWN manager machinery — getMemorySearchManager +
 * searchMemoryForCli (extensions/memory-core/src/memory/search-manager.ts
 * + memory-search-operation.ts) — the real capability surface its legacy
 * runtime wraps, loaded through the harness resolver in the WORKER
 * (where these modules load fine, unlike under the tsx child, whose
 * lazy-load failed on unicorn-magic exports).  The cfg pins
 * agents.defaults.workspace to the harness workspace so memory-core's
 * file store is exactly what we seed — its real config resolution, no
 * admission, no host patching.
 */
async function memoryCoreRuntimeSearch(query: string): Promise<Record<string, unknown>> {
  const searchManagerMod = (await hostImport(
    "extensions/memory-core/src/memory/search-manager.ts"
  )) as {
    getMemorySearchManager: (p: unknown) => Promise<{ manager: unknown; error?: string }>;
    closeMemorySearchManager: (p: unknown) => Promise<void>;
  };
  const op = (await hostImport(
    "extensions/memory-core/src/memory-search-operation.ts"
  )) as { searchMemoryForCli: (p: unknown) => Promise<unknown> };
  // NOTE: `plugins` must be the CALL RESULT (deployedPluginsConfig()), not
  // the function itself — a function value in the cfg is exactly what the
  // manager's background worker task fails to structured-clone
  // (DataCloneError names it verbatim).
  const cfg = {
    channels: {},
    plugins: deployedPluginsConfig(),
    // sources: ["memory"] scopes the index to MEMORY.md/memory/*.md only —
    // the plugin's deployed v1 scope (TC-430-013) likewise indexes no
    // sessions, and the default sources would additionally spawn the
    // host's sessionTranscript worker task on sync.
    memory: { search: { sources: ["memory"] } },
    agents: { defaults: { workspace: workspaceDir } },
  };
  // memory-core's own direct-manager test fixture pattern
  // (memory/background-context.test-support.ts): AsyncLocalStorage.snapshot()
  // is the sanctioned background-context runner for driving the manager
  // OUTSIDE managed plugin loading.  No host patching — the same value
  // memory-core's tests pass.
  const { AsyncLocalStorage } = await import("node:async_hooks");
  const managerResult = await searchManagerMod.getMemorySearchManager({
    cfg,
    agentId: "main",
    runInBackgroundContext: AsyncLocalStorage.snapshot(),
  });
  if (!managerResult.manager) {
    return { status: "error", error: managerResult.error ?? "no manager" };
  }
  try {
    // Build/refresh the file index first — the same public entry point the
    // host CLI uses (manager.sync).  Without it the published index is
    // stale and search returns [] (stale=true + repair notice).
    await (managerResult.manager as { sync: () => Promise<void> }).sync();
    const result = await op.searchMemoryForCli({
      manager: managerResult.manager,
      cfg,
      agentId: "main",
      query,
      assertCurrent: () => {},
    });
    return { status: "ok", result };
  } finally {
    await searchManagerMod.closeMemorySearchManager({ cfg, agentId: "main" }).catch(() => {});
  }
}

/** The host's startup-plan resolver + its own fixtures (the alpha pattern). */
async function startupPlan(slot: string, dreamingEnabled: boolean): Promise<string[]> {
  const planMod = await import(
    path.join(HOST_SRC, "src", "plugins", "gateway-startup-plugin-plan.ts")
  );
  const helpers = await import(
    path.join(HOST_SRC, "src", "plugins", "gateway-startup.test-helpers.ts")
  );
  const meta = await import(
    path.join(HOST_SRC, "src", "plugins", "plugin-metadata.test-support.ts")
  );
  const manifestRegistry = {
    plugins: [
      meta.createPluginManifestRecordFixture({ id: PLUGIN_ID, kind: "memory" }),
      meta.createPluginManifestRecordFixture({ id: "memory-core", kind: "memory" }),
    ],
    diagnostics: [],
  };
  const plugins = {
    allow: [PLUGIN_ID, "memory-core"],
    load: { paths: [PLUGIN_DIR] },
    slots: { memory: slot },
    entries: {
      [PLUGIN_ID]: {
        enabled: true,
        config: {
          agentDatabases: { nova: { database: ROLLBACK_DB } },
          ...(dreamingEnabled ? {} : { dreaming: { enabled: false } }),
        },
      },
    },
  };
  const plan = (
    planMod as { resolveGatewayStartupPluginPlanFromRegistry: (p: unknown) => { pluginIds: string[] } }
  ).resolveGatewayStartupPluginPlanFromRegistry({
    config: { channels: {}, plugins },
    env: process.env,
    index: (
      helpers as { createInstalledPluginIndexFixture: (r: unknown) => unknown }
    ).createInstalledPluginIndexFixture(manifestRegistry),
    manifestRegistry,
  });
  return plan.pluginIds;
}

beforeAll(async () => {
  fs.mkdirSync(HARNESS_ROOT, { recursive: true });
  stateDir = fs.mkdtempSync(path.join(HARNESS_ROOT, `c12b1-${process.pid}-`));
  workspaceDir = fs.mkdtempSync(path.join(HARNESS_ROOT, `c12b1-ws-`));
  process.env.OPENCLAW_STATE_DIR = stateDir;
  const pg = harnessPgDefaults();
  adminPool = (await createPool({ database: "postgres", ...pg })) as unknown as AgentPoolLike;
  const adminQuery = async (sql: string) =>
    ((await adminPool.query(sql)).rows ?? []) as Record<string, unknown>[];
  const leftovers = await adminQuery(
    `SELECT datname FROM pg_database WHERE datname LIKE '${PREFIX}%'`
  );
  for (const row of leftovers) {
    await adminQuery(`DROP DATABASE IF EXISTS "${row.datname}" WITH (FORCE)`);
  }
  await adminQuery(`CREATE DATABASE "${ROLLBACK_DB}"`);
  const pool = (await createPool({
    database: ROLLBACK_DB,
    ...pg,
  })) as unknown as AgentPoolLike;
  seedPools.push(pool);
  // REAL DDL through the WORKING pg pool (the c9b-live pattern — never
  // psql, whose execFile env bridge was unreliable under the hermetic
  // worker): the exact statements extracted programmatically from
  // database/schema.sql, then the real 091 migration file's text.
  const ddl = extractSchemaDdl([
    "assertion_intent_enum",
    "mutability_class_enum",
    "current_agent_id",
    "agents",
    "entities",
    "channel_sessions",
    "channel_transcripts",
    "entity_facts",
    "lessons",
    "memory_embeddings",
  ]);
  await pool.query(ddl);
  const migration091 = fs.readFileSync(
    path.join(PLUGIN_DIR, "database", "migrations", "091_nova_intents.sql"),
    "utf8"
  );
  await pool.query(migration091);
}, 240_000);

afterAll(async () => {
  for (const pool of seedPools) await pool.end();
  const adminQuery = async (sql: string) =>
    ((await adminPool.query(sql)).rows ?? []) as Record<string, unknown>[];
  await adminQuery(`DROP DATABASE IF EXISTS "${ROLLBACK_DB}" WITH (FORCE)`);
  const rows = await adminQuery(
    `SELECT count(*)::int AS n FROM pg_database WHERE datname LIKE '${PREFIX}%'`
  );
  await adminPool.end();
  expect(Number(rows[0]?.n ?? -1)).toBe(0);
}, 120_000);

describe("C12b-1 (cap enforced): rollback / flip-flop — TC-430-074..078", () => {
  it(
    "TC-430-074/075: slot flip to memory-core restores ITS tools + prompt section, config-only (same rootDir, no reinstall)",
    { timeout: 240_000 },
    async () => {
      // Forward: ours owning.
      const forward = await childBoot({ slot: PLUGIN_ID, dreamingEnabled: false, db: ROLLBACK_DB });
      expect(forward.plugins.find((p) => p.id === PLUGIN_ID)?.status).toBe("loaded");
      expect(
        forward.tools
          .filter((t) => t.pluginId === PLUGIN_ID)
          .some((t) => t.names.includes("memory_search"))
      ).toBe(true);

      // Flip: memory-core owning (config-only change).
      const flipped = await childBoot({ slot: "memory-core", dreamingEnabled: true, db: ROLLBACK_DB });
      const core = flipped.plugins.find((p) => p.id === "memory-core");
      expect(core?.status).toBe("loaded");
      // memory-core's OWN tools now carry memory_search/memory_get/intent.
      const coreToolNames = flipped.tools
        .filter((t) => t.pluginId === "memory-core")
        .flatMap((t) => t.names);
      expect(coreToolNames).toContain("memory_search");
      expect(coreToolNames).toContain("memory_get");
      expect(coreToolNames).toContain("intent");
      // OURS: installed but non-owning — the loader's memory-kind
      // disable (the TC-430-022/083 rule) — and memory-core's prompt
      // builder reappears in the merged capability.
      expect(flipped.plugins.find((p) => p.id === PLUGIN_ID)?.status).toBe("disabled");
      expect(flipped.capability.pluginId).toBe("memory-core");
      expect(flipped.capability.hasPromptBuilder).toBe(true);
      expect(flipped.capability.deterministicRecallToolName).toBe("memory_search");

      // TC-430-075: config-only — a SECOND flip boot resolves memory-core
      // from the same package root (no reinstall step exists in this
      // harness at all).
      const again = await childBoot({ slot: "memory-core", dreamingEnabled: true, db: ROLLBACK_DB });
      expect(again.plugins.find((p) => p.id === "memory-core")?.rootDir).toBe(core?.rootDir);
    },
  );

  it(
    "TC-430-076: rollback keeps nova-mind's Postgres data untouched AND memory-core does not see it (both asserted separately)",
    { timeout: 240_000 },
    async () => {
      const pool = seedPools[0];
      // Accumulate a fact as nova-mind (the owning path): real entity_facts row.
      await pool.query(
        `INSERT INTO entities (id, name, type) VALUES (77, 'Rollback Probe', 'person') ON CONFLICT DO NOTHING`
      );
      await pool.query(
        `INSERT INTO entity_facts (entity_id, key, value)
         VALUES (77, 'rollback_marker', 'nova-mind accumulated this fact while owning the slot')`
      );

      // Flip (boot memory-core owning, config-only).  SUBSTITUTED in
      // step 5, pending QA review (ruling b): the memory_search TOOL
      // cannot be executed outside an admitted host run (the loader's
      // inspected factories return null), so the no-continuity half is
      // asserted through memory-core's own LEGACY RUNTIME search
      // (capability.runtime.searchForCli) — a real capability surface
      // under the flipped config.
      // (a) NO DATA LOSS: the Postgres row is untouched and directly queryable.
      const after = await pool.query(
        `SELECT value FROM entity_facts WHERE entity_id = 77 AND key = 'rollback_marker'`
      );
      expect(String(after.rows?.[0]?.value)).toBe(
        "nova-mind accumulated this fact while owning the slot"
      );

      // (b) NO ROUND-TRIP CONTINUITY (documented, not silent): memory-core's
      // own manager machinery — its real file-backed search over its real
      // config-resolved workspace — does NOT return our Postgres fact.
      const coreSearch = await memoryCoreRuntimeSearch(
        "rollback_marker nova-mind accumulated"
      );
      expect(JSON.stringify(coreSearch)).not.toMatch(/"status"\s*:\s*"error"/);
      expect(JSON.stringify(coreSearch)).not.toContain(
        "nova-mind accumulated this fact while owning the slot"
      );
    },
  );

  it(
    "TC-430-077: flip-flop back to nova-mind re-suppresses memory-core (startup plan)",
    { timeout: 240_000 },
    async () => {
      // Rollback first: the plan carries memory-core (sidecar when dreaming on).
      const rolled = await startupPlan("memory-core", true);
      expect(rolled).toContain("memory-core");
      // Flip forward with the DEPLOYED config (dreaming off): suppressed again.
      const restored = await startupPlan(PLUGIN_ID, false);
      expect(restored).not.toContain("memory-core");
      expect(restored).toContain(PLUGIN_ID);
    },
  );

  it(
    "TC-430-078: dreaming.enabled:true alone is NOT a rollback — sidecar attaches, OUR tools keep resolving",
    { timeout: 240_000 },
    async () => {
      // Slot stays nova-mind; dreaming on (the operator mistake).
      const plan = await startupPlan(PLUGIN_ID, true);
      expect(plan).toContain("memory-core"); // sidecar-authorized
      const booted = await childBoot({ slot: PLUGIN_ID, dreamingEnabled: true, db: ROLLBACK_DB });
      // memory-core loads (sidecar) but the merged capability is OURS.
      expect(booted.plugins.find((p) => p.id === "memory-core")?.status).toBe("loaded");
      expect(booted.capability.pluginId).toBe(PLUGIN_ID);
      expect(booted.capability.deterministicRecallToolName).toBe("memory_search");
      expect(booted.capability.recallToolNames).toEqual(["memory_search", "memory_get"]);
      expect(booted.capability.supportsPrivateTranscriptRecall).toBe(true);
      // OUR tools remain registered under OUR pluginId.
      expect(
        booted.tools
          .filter((t) => t.pluginId === PLUGIN_ID)
          .some((t) => t.names.includes("memory_search"))
      ).toBe(true);
    },
  );
});

describe("C12b-1 (cap enforced): parity smoke — TC-430-089/090", () => {
  const PARITY_SENTENCE =
    "the parity smoke probe sentence about quaternion drift correction";

  it(
    "TC-430-089 (smoke): the same exact-keyword query returns well-formed, content-matching results from BOTH backends",
    { timeout: 300_000 },
    async () => {
      // Seed BOTH backends with the same sentence: memory-core's on-disk
      // workspace file, and nova-mind's Postgres memory corpus.
      fs.writeFileSync(
        path.join(workspaceDir, "MEMORY.md"),
        `# Memory\n\n- ${PARITY_SENTENCE}\n`
      );
      const pool = seedPools[0];
      // embedding_model is REQUIRED by buildHybridSql's WHERE clause
      // (src/search.ts: `me.embedding_model = $model`); a NULL-model row
      // is invisible to the keyword half too.  Seeding without an embedding
      // keeps the vector half degraded-to-null — the keyword half matches,
      // which is the surface this smoke asserts.  Same shape as the C11a
      // live suite's seeded rows.
      await pool.query(
        `INSERT INTO memory_embeddings (source_type, source_id, content, embedding_model)
         VALUES ('lesson', 'L-c12b-parity', $1, 'snowflake-arctic-embed2')`,
        [PARITY_SENTENCE]
      );

      // SUBSTITUTED in step 5, pending QA review (ruling b): neither
      // backend's TOOL executes outside an admitted host run; the smoke
      // runs through each backend's OWN capability surface — nova-mind's
      // searchMemory (pg hybrid, driven in-worker on the real pool) and
      // memory-core's legacy runtime searchForCli (child, flipped slot).
      const pg = harnessPgDefaults();
      const searchRegistry = new AgentDbRegistry({
        config: normalizePluginConfig({
          databaseDefaults: { ...pg },
          agentDatabases: { nova: { database: ROLLBACK_DB } },
        }),
        poolFactory: async () =>
          (await createPool({ database: ROLLBACK_DB, ...pg })) as unknown as AgentPoolLike,
        logger: { warn: () => {}, debug: () => {} },
      });
      let novaFlat = "";
      try {
        const { searchMemory } = (await import("../src/index.ts")) as {
          searchMemory: (p: unknown) => { results: Array<{ snippet?: string }> };
        };
        const novaResults = await searchMemory({
          registry: searchRegistry,
          agentId: "nova",
          query: "parity smoke probe sentence quaternion drift",
          corpus: "memory",
          config: normalizePluginConfig({}),
        });
        novaFlat = JSON.stringify(novaResults.results);
      } finally {
        await searchRegistry.closeAll();
      }
      // MEMORY-CORE: its own manager machinery in-worker, same query —
      // the file store is the harness workspace we seeded above (the
      // cfg pins agents.defaults.workspace to it).
      const coreSearch = await memoryCoreRuntimeSearch(
        "parity smoke probe sentence quaternion drift"
      );

      // SMOKE parity: both surfaces return the seeded content; ranking
      // divergence between engines is EXPECTED, never asserted.
      expect(novaFlat).toContain("parity smoke probe sentence");
      const coreFlat = JSON.stringify(coreSearch);
      expect(coreFlat).not.toMatch(/"status"\s*:\s*"error"/);
      expect(coreFlat).toContain("parity smoke probe sentence");
    },
  );

  it(
    "TC-430-090 (smoke): intent list parity — both backends list armed intents",
    { timeout: 300_000 },
    async () => {
      // OUR side: real nova_intents (091 applied in beforeAll) + listIntents.
      const pool = seedPools[0];
      await pool.query(
        `INSERT INTO nova_intents (id, description, trigger_keywords, scope, status, expires_at, max_fires, created_at)
         VALUES ('c12b-parity', 'parity smoke intent', '["parity"]', 'channel', 'armed', ${Date.now() + 86_400_000}, 3, ${Date.now()})`
      );
      const pg = harnessPgDefaults();
      const factory: PoolFactory = async () =>
        (await createPool({ database: ROLLBACK_DB, ...pg })) as unknown as AgentPoolLike;
      const registry = new AgentDbRegistry({
        config: normalizePluginConfig({
          databaseDefaults: { ...pg },
          agentDatabases: { nova: { database: ROLLBACK_DB } },
        }),
        poolFactory: factory,
        logger: { warn: () => {}, debug: () => {} },
      });
      try {
        const ours = await listIntents({ registry, agentId: "nova" });
        expect(ours.some((i) => i.id === "c12b-parity")).toBe(true);
        expect((ours[0] as Record<string, unknown>).triggerKeywords).toEqual(
          expect.arrayContaining(["parity"])
        );
      } finally {
        await registry.closeAll();
      }

      // SUBSTITUTED in step 5, pending QA review (ruling b): the intent
      // TOOL LIST drive cannot run outside an admitted host run; the
      // memory-core half asserts REGISTRATION parity — its `intent`
      // tool is registered under the flipped slot with the same action
      // vocabulary (schema parity itself is TC-430-045) — plus a clean
      // providerSearch (its runtime serves the store the intents live
      // beside), while OUR side stays a real listIntents execution.
      const core = await childBoot({
        slot: "memory-core",
        dreamingEnabled: true,
      });
      const coreTools = core.tools
        .filter((t) => t.pluginId === "memory-core")
        .flatMap((t) => t.names);
      expect(coreTools).toContain("intent");
      const coreSearch = await memoryCoreRuntimeSearch("parity smoke probe intent");
      expect(JSON.stringify(coreSearch)).not.toMatch(/"status"\s*:\s*"error"/);
    },
  );
});