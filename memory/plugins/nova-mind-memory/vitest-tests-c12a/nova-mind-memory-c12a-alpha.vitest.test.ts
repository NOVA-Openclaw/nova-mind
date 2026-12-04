/**
 * C12a-ALPHA harness (nova-mind#430, SE #1509): boot the REAL plugin
 * through the REAL host plugin loader in an ISOLATED harness state dir —
 * TCs 002/003 (exact tool names under the real registrar), 013 (startup
 * plan excludes memory-core under the deployed config), 015 (full
 * eight-key declaration in a sidecar-eligible env), 016 (negative fixture:
 * an omitted capability key falls through to memory-core's), 022/083/085
 * (slot "none" / unknown id / unset).
 *
 * SAFETY (mandatory rules):
 * - The production gateway is NEVER touched: no restart/signal/RPC/port,
 *   no openclaw CLI against it.  The host tree is used READ-ONLY as a
 *   source of code (loader + plan resolver + merge function).
 * - Isolation: every run gets its own state dir under
 *   ~/.openclaw/workspace/se-runs/1509/harness/c12a-<pid>-<ts>/ with a
 *   written config file (file-based config), OPENCLAW_STATE_DIR pointed
 *   there, and bundled plugins disabled — nothing reads ~/.openclaw/agents.
 * - ZERO channels, ZERO credentials: the harness config carries no
 *   channel entries and no model provider keys; the boot asserts no
 *   channel plugin loaded.
 * - No network is bound (activate: false — no gateway server starts).
 *
 * CI dual legs: OPENCLAW_HOST_SRC_OVERRIDE selects 11.10 (pinned) or the
 * reapply/v2026.12.2 mirror; this file runs unchanged under both.
 *
 * C12a-beta (announced): active-memory lane, doctor, tool-surface fallback
 * catalog, status reactions, memory-wiki bridge (TC-007..011, 019, 021)
 * and the carried resolveStateDir/flush-plan items.
 */

import { describe, it, expect, beforeAll } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const HOST_SRC =
  process.env.OPENCLAW_HOST_SRC_OVERRIDE || "/home/nova/nova-openclaw-production";
/** This plugin's own directory (the compiled artifact under test). */
const PLUGIN_DIR = path.resolve(import.meta.dirname, "..");
const PLUGIN_ID = "nova-mind-memory";
/** The REAL memory-core extension in the READ-ONLY host checkout. */
const MEMORY_CORE_DIR = path.join(HOST_SRC, "extensions", "memory-core");
const HARNESS_ROOT = path.join(
  os.homedir(),
  ".openclaw",
  "workspace",
  "se-runs",
  "1509",
  "harness"
);

/** The deployed config (config.example.json's plugins subtree), file-based. */
function deployedPluginsConfig(params: {
  dreamingEnabled?: boolean;
  memorySlot?: string | null;
}) {
  const slot = "memorySlot" in params ? (params.memorySlot as string | null) : PLUGIN_ID;
  return {
    allow: [PLUGIN_ID],
    load: { paths: [PLUGIN_DIR] },
    ...(slot === null ? {} : { slots: { memory: slot } }),
    entries: {
      [PLUGIN_ID]: {
        enabled: true,
        config: {
          agentDatabases: { nova: { database: "nova_memory" }, newhart: { database: "newhart_memory" } },
          memory_type_priorities: { lesson: 3.0, entity_fact: 1.0, episodic: 0.5 },
          embedding: { model: "snowflake-arctic-embed2" },
          ...(params.dreamingEnabled === false || params.dreamingEnabled === undefined
            ? { dreaming: { enabled: false } }
            : {}),
        },
      },
    },
  };
}

interface Harness {
  stateDir: string;
  workspaceDir: string;
  configFile: string;
  /** The REAL host loader, imported from the selected checkout. */
  loadOpenClawPlugins: (options: Record<string, unknown>) => any;
  /** The REAL startup-plan resolver. */
  resolveStartupPlan: (params: Record<string, unknown>) => { pluginIds: string[] };
  /** The REAL capability-merge resolver (memory-state.ts). */
  resolveMemoryCapabilityRegistration: (
    registrations: unknown[]
  ) => { pluginId?: string; capability?: Record<string, unknown>; memorySlotSelected?: boolean } | undefined;
}

let harness: Harness;

beforeAll(async () => {
  // Isolated harness state dir (never ~/.openclaw/agents, never the
  // production gateway's state).
  fs.mkdirSync(HARNESS_ROOT, { recursive: true });
  const stateDir = fs.mkdtempSync(path.join(HARNESS_ROOT, `c12a-${process.pid}-`));
  const workspaceDir = fs.mkdtempSync(path.join(HARNESS_ROOT, `c12a-ws-`));
  // File-based config: the deployed plugins subtree written to disk and
  // read back — the boot consumes exactly what the file carries.
  const config = {
    channels: {},
    plugins: deployedPluginsConfig({ dreamingEnabled: false, memorySlot: PLUGIN_ID }),
  };
  const configFile = path.join(stateDir, "openclaw.json");
  fs.writeFileSync(configFile, JSON.stringify(config, null, 2));
  const readBack = JSON.parse(fs.readFileSync(configFile, "utf8")) as {
    plugins: Record<string, unknown>;
  };
  expect(readBack.plugins).toEqual(config.plugins);

  // Isolation env: harness state dir + bundled plugins OFF (nothing from
  // the checkout's own extensions auto-loads), before any host import.
  process.env.OPENCLAW_STATE_DIR = stateDir;
  process.env.OPENCLAW_DISABLE_BUNDLED_PLUGINS = "1";
  delete process.env.OPENCLAW_BUNDLED_PLUGINS_DIR;

  const loader = await import(path.join(HOST_SRC, "src", "plugins", "loader.js"));
  const plan = await import(
    path.join(HOST_SRC, "src", "plugins", "gateway-startup-plugin-plan.js")
  );
  const memoryState = await import(path.join(HOST_SRC, "src", "plugins", "memory-state.js"));
  harness = {
    stateDir,
    workspaceDir,
    configFile,
    loadOpenClawPlugins: loader.loadOpenClawPlugins,
    resolveStartupPlan: plan.resolveGatewayStartupPluginPlanFromRegistry,
    resolveMemoryCapabilityRegistration:
      memoryState.resolveMemoryCapabilityRegistration,
  };
}, 180_000);

/** Boot the plugin through the REAL loader with a given plugins config. */
async function bootPlugins(plugins: Record<string, unknown>) {
  const registry = harness.loadOpenClawPlugins({
    config: { channels: {}, plugins },
    workspaceDir: harness.workspaceDir,
    activate: false,
    cache: false,
  });
  return registry;
}

describe("C12a-alpha: REAL host loader harness (isolated)", () => {
  it("TC-430-002/003: the real loader boots the plugin; memory_search + memory_get are registered under exact names; no channel plugins load", async () => {
    const registry = await bootPlugins(
      JSON.parse(fs.readFileSync(harness.configFile, "utf8")).plugins
    );
    const records = registry.plugins as Array<Record<string, any>>;
    const own = records.find((r) => r.id === PLUGIN_ID);
    expect(own).toBeDefined();
    expect(String(own!.status)).toBe("loaded");

    // Zero channel plugins (the harness config carries none — and none
    // may load): the isolation rule, asserted.
    expect(String(registry.channels?.length ?? 0)).toBe("0");

    // Tool names under the REAL registrar: the record's tool surface.
    // (contracts.tools in the manifest gates registration — registry-
    // registrars.ts:441 — so reaching here at all proves the declaration.)
    const toolsOf = (record: Record<string, any>): string[] => {
      const candidates = [
        record.tools,
        record.toolRegistrations,
        record.contributions?.tools,
      ].filter(Array.isArray) as unknown[][];
      const names = new Set<string>();
      for (const list of candidates) {
        for (const t of list as Array<Record<string, any>>) {
          if (t?.name) names.add(String(t.name));
          if (t?.meta?.names) for (const n of t.meta.names) names.add(String(n));
        }
      }
      return [...names];
    };
    const names = toolsOf(own!);
    expect(names).toContain("memory_search");
    expect(names).toContain("memory_get");
    // Exact names — never a synonym (the memory-lancedb precedent).
    expect(names).not.toContain("memory_recall");
    expect(names).not.toContain("memory_store");
    expect(names).not.toContain("memory_forget");
  }, 180_000);

  it("TC-430-013: the startup plan EXCLUDES memory-core under the deployed config (dreaming off), even present on disk", async () => {
    // Boot with memory-core's REAL checkout dir on the load path — the
    // sidecar-eligible env — but dreaming.enabled=false per deployment.
    const plugins = deployedPluginsConfig({ dreamingEnabled: false });
    plugins.allow = [PLUGIN_ID, "memory-core"];
    plugins.load.paths = [PLUGIN_DIR, MEMORY_CORE_DIR];
    const registry = await bootPlugins(plugins);
    const manifestRegistry = registry.manifestRegistry ?? {
      plugins: (registry.plugins as Array<Record<string, any>>).map((r) => ({
        id: r.id,
        kind: r.kind ?? ["memory"],
        channels: [],
      })),
    };
    const plan = harness.resolveStartupPlan({
      config: { channels: {}, plugins },
      env: process.env,
      index: registry.installedIndex ?? registry,
      manifestRegistry,
    });
    expect(plan.pluginIds).not.toContain("memory-core");
    expect(plan.pluginIds).toContain(PLUGIN_ID);
  }, 180_000);

  it("TC-430-016 (a): sidecar-authorized (dreaming left enabled) — memory-core IS in the startup plan", async () => {
    // The ruling-A inverse: same env, dreaming.enabled absent (default).
    const plugins = deployedPluginsConfig({ dreamingEnabled: true });
    delete (plugins.entries[PLUGIN_ID].config as Record<string, unknown>).dreaming;
    plugins.allow = [PLUGIN_ID, "memory-core"];
    plugins.load.paths = [PLUGIN_DIR, MEMORY_CORE_DIR];
    const registry = await bootPlugins(plugins);
    const manifestRegistry = registry.manifestRegistry ?? {
      plugins: (registry.plugins as Array<Record<string, any>>).map((r) => ({
        id: r.id,
        kind: r.kind ?? ["memory"],
        channels: [],
      })),
    };
    const plan = harness.resolveStartupPlan({
      config: { channels: {}, plugins },
      env: process.env,
      index: registry.installedIndex ?? registry,
      manifestRegistry,
    });
    expect(plan.pluginIds).toContain("memory-core");
    expect(plan.pluginIds).toContain(PLUGIN_ID);
  }, 180_000);

  it("TC-430-015: the REAL capability merge — our full eight-key declaration shadows memory-core's contributor values", async () => {
    // Owner: our registration carrying ALL EIGHT keys (the real payload
    // shape from capability.ts). Contributor: memory-core-shaped values
    // with an identifying marker promptBuilder.
    const memoryCoreMarker = `memory-core-prompt-builder-marker-${Date.now()}`;
    const ownerCapability: Record<string, unknown> = {
      providerRuntime: { open: () => undefined },
      runtime: undefined,
      promptBuilder: () => ["owner"],
      recallToolNames: ["memory_search", "memory_get"],
      deterministicRecallToolName: "memory_search",
      supportsPrivateTranscriptRecall: true,
      publicArtifacts: { listArtifacts: async () => [] },
      providerFlushPlanResolver: async () => null,
    };
    const contributorCapability: Record<string, unknown> = {
      ...ownerCapability,
      promptBuilder: () => [memoryCoreMarker],
      recallToolNames: ["core_search", "core_get"],
    };
    const merged = harness.resolveMemoryCapabilityRegistration([
      { pluginId: "memory-core", capability: contributorCapability, memorySlotSelected: false },
      { pluginId: PLUGIN_ID, capability: ownerCapability, memorySlotSelected: true },
    ]);
    expect(merged?.pluginId).toBe(PLUGIN_ID);
    expect(merged?.memorySlotSelected).toBe(true);
    // Owner shadows on EVERY key it declares (ruling C: ...owner last).
    expect(merged?.capability?.promptBuilder).toBe(ownerCapability.promptBuilder);
    expect(merged?.capability?.recallToolNames).toEqual(["memory_search", "memory_get"]);
    // All eight keys own-present on the merged capability.
    for (const key of Object.keys(ownerCapability)) {
      expect(Object.prototype.hasOwnProperty.call(merged!.capability, key)).toBe(true);
    }
  });

  it("TC-430-016 (b): an OMITTED key falls through to memory-core's value — the negative control", async () => {
    // A deliberately incomplete fixture OWNER (not the shipped plugin):
    // promptBuilder absent from the object literal entirely.
    const memoryCoreMarker = `memory-core-prompt-builder-marker-${Date.now()}`;
    const fixtureOwnerCapability: Record<string, unknown> = {
      providerRuntime: { open: () => undefined },
      recallToolNames: ["fixture_search"],
    };
    const contributorCapability: Record<string, unknown> = {
      providerRuntime: { open: () => undefined },
      promptBuilder: () => [memoryCoreMarker],
    };
    const merged = harness.resolveMemoryCapabilityRegistration([
      { pluginId: "memory-core", capability: contributorCapability, memorySlotSelected: false },
      {
        pluginId: "fixture-owner",
        capability: fixtureOwnerCapability,
        memorySlotSelected: true,
      },
    ]);
    // The guard's proof of meaningfulness: the omitted promptBuilder IS
    // memory-core's (identity-checked by marker), not undefined.
    const promptBuilder = merged?.capability?.promptBuilder as
      | (() => string[])
      | undefined;
    expect(promptBuilder).toBeDefined();
    expect(promptBuilder!()).toEqual([memoryCoreMarker]);
    expect(merged?.capability?.recallToolNames).toEqual(["fixture_search"]);
  });

  it("TC-430-022/083: slot \"none\" or an unknown id — the plugin is not slot-selected; no crash, clean absence", async () => {
    for (const slot of ["none", "no-such-plugin-id"]) {
      const plugins = deployedPluginsConfig({ dreamingEnabled: false, memorySlot: slot });
      const registry = await bootPlugins(plugins);
      const own = (registry.plugins as Array<Record<string, any>>).find(
        (r) => r.id === PLUGIN_ID
      );
      // Loaded (enabled entry) but NOT the memory slot selection.
      expect(String(own?.status)).toBe("loaded");
      expect(own?.memorySlotSelected).not.toBe(true);
      const manifestRegistry = registry.manifestRegistry ?? {
        plugins: (registry.plugins as Array<Record<string, any>>).map((r) => ({
          id: r.id,
          kind: r.kind ?? ["memory"],
          channels: [],
        })),
      };
      const plan = harness.resolveStartupPlan({
        config: { channels: {}, plugins },
        env: process.env,
        index: registry.installedIndex ?? registry,
        manifestRegistry,
      });
      expect(plan.pluginIds).not.toContain("memory-core");
    }
  }, 180_000);

  it("TC-430-085: slots.memory entirely ABSENT — same clean absence as \"none\"", async () => {
    const plugins = deployedPluginsConfig({ dreamingEnabled: false, memorySlot: null });
    const registry = await bootPlugins(plugins);
    const own = (registry.plugins as Array<Record<string, any>>).find(
      (r) => r.id === PLUGIN_ID
    );
    expect(own?.memorySlotSelected).not.toBe(true);
    expect(String(own?.status)).toBe("loaded");
  });

  it("harness isolation: state dir is under se-runs/1509/harness, never ~/.openclaw/agents or the production gateway", () => {
    expect(harness.stateDir.startsWith(HARNESS_ROOT)).toBe(true);
    expect(harness.stateDir).not.toContain(path.join(".openclaw", "agents"));
    // The production gateway's config is never read by this harness.
    expect(harness.configFile.startsWith(harness.stateDir)).toBe(true);
  });
});