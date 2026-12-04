/**
 * C12a-BETA-2 harness (nova-mind#430, SE #1509): the four heavy legs that
 * OOM-deferred from beta — each under the MANDATORY memory cap (the
 * runner script wraps vitest in systemd-run --user --scope
 * -p MemoryMax=2G -p MemorySwapMax=0; see harness/run-host-harness.sh)
 * and each with a LIGHT import strategy (targeted host modules — never
 * the whole auto-reply graph):
 *
 * - TC-430-019 (doctor): src/commands/doctor-memory-search.ts
 *   collectMemorySearchHealthFindings under our deployed config — no
 *   "does not allow memory_search" misdiagnosis (:130-215 hardcoded
 *   string checks ~:140/:209).
 * - CARRIED (C10, flush-plan): src/auto-reply/reply/memory-flush-plan.ts
 *   resolveMemoryFlushPlanForRun picks OUR tools plan end to end, with
 *   the active registry carrying our real registration + slot selection.
 * - TC-430-007/008 (active-memory): the REAL extension entry
 *   (extensions/active-memory/index.ts) registers its
 *   before_prompt_build handler against a capturing api; the handler is
 *   DRIVEN with a minimal authority ctx; assert reason=no-recall-tools
 *   NEVER logs (index.ts:495-497 — it only fires when the selected
 *   provider declares NO recall tools) and our capability carries
 *   deterministicRecallToolName + supportsPrivateTranscriptRecall=true
 *   (the TC-008 field, read at index.ts:521).
 * - TC-430-021 (memory-wiki bridge): the bridge's own module
 *   (extensions/memory-wiki/src/query-memory-provider.ts) —
 *   usesNativeMemoryProvider routes through isActiveMemoryProviderNative
 *   (src/plugins/memory-runtime.ts:300-304) which is true iff the
 *   selected provider exposes providerRuntime — OURS.
 *
 * Safety unchanged: mkdtemp state dirs under se-runs, zero channels,
 * zero credentials, no port, no Postgres.
 */

import { describe, it, expect, beforeAll, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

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

let stateDir: string;
beforeAll(() => {
  fs.mkdirSync(HARNESS_ROOT, { recursive: true });
  stateDir = fs.mkdtempSync(path.join(HARNESS_ROOT, `c12ab2-${process.pid}-`));
  process.env.OPENCLAW_STATE_DIR = stateDir;
  process.env.OPENCLAW_DISABLE_BUNDLED_PLUGINS = "1";
  delete process.env.OPENCLAW_BUNDLED_PLUGINS_DIR;
}, 180_000);

const hostImport = (rel: string) => import(path.join(HOST_SRC, rel));

/** The deployed plugins config (minimal for these legs). */
const deployedPlugins = () => ({
  allow: [PLUGIN_ID],
  load: { paths: [PLUGIN_DIR] },
  slots: { memory: PLUGIN_ID },
  entries: {
    [PLUGIN_ID]: {
      enabled: true,
      config: {
        agentDatabases: { nova: { database: "nova_memory" } },
        dreaming: { enabled: false },
      },
    },
  },
});

describe("C12a-beta-2 (under MemoryMax=2G): doctor TC-430-019", () => {
  it(
    "collectMemorySearchHealthFindings emits no memory_search misdiagnosis under our deployed config",
    { timeout: 120_000 },
    async () => {
      const { collectMemorySearchHealthFindings } = await hostImport(
        "src/commands/doctor-memory-search.ts"
      );
      const findings = (await collectMemorySearchHealthFindings({
        cfg: { channels: {}, plugins: deployedPlugins() } as never,
        env: process.env,
        allowExecSecretRefs: false,
      })) as Array<{ text?: string }>;
      const flat = JSON.stringify(findings);
      // The misdiagnosis (doctor-memory-search.ts:130-215): must not appear
      // with memory_search registered by the slot owner.
      expect(flat).not.toMatch(/does not allow memory_search/i);
      expect(flat).not.toMatch(/Active Memory does not allow memory_search/i);
    },
  );
});

describe("C12a-beta-2 (under MemoryMax=2G): flush plan end to end (carried from C10)", () => {
  it(
    "resolveMemoryFlushPlanForRun resolves OUR tools plan (persistence memory_flush_save)",
    { timeout: 120_000 },
    async () => {
      // Active-registry scaffolding: the empty registry + our real
      // registration, exactly as the loader would record it.
      const registryEmpty = await hostImport("src/plugins/registry-empty.ts");
      const memoryState = await hostImport("src/plugins/memory-state.ts");
      // setActivePluginRegistry is exported from src/plugins/runtime.ts:306.
      const runtimeMod = await hostImport("src/plugins/runtime.ts");
      const registry = registryEmpty.createEmptyPluginRegistry();
      const { default: register } = await import(path.join(PLUGIN_DIR, "src", "index.ts"));
      const api = {
        logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
        pluginConfig: {},
        registerMemoryCapability: (capability: unknown) =>
          registry.memoryCapabilities.push({
            pluginId: PLUGIN_ID,
            capability,
            // Mirror the real registrar's record field
            // (loader-runtime-candidate.ts:317) so capability resolution
            // sees the slot selection on the registration itself.
            memorySlotSelected: true,
          }),
        registerTool: () => {},
        registerService: () => {},
        registerCommand: () => {},
        registerCli: () => {},
        on: () => {},
      } as never;
      register(api);
      registry.memorySlotSelected = true;
      const setActive = (runtimeMod as { setActivePluginRegistry: (r: unknown) => void })
        .setActivePluginRegistry;
      expect(typeof setActive).toBe("function");
      setActive(registry);
      try {
        const { resolveMemoryFlushPlanForRun } = await hostImport(
          "src/auto-reply/reply/memory-flush-plan.ts"
        );
        const resolution = resolveMemoryFlushPlanForRun({
          cfg: { channels: {}, plugins: deployedPlugins() } as never,
        }) as {
          pluginId: string;
          plan: { persistenceToolNames?: readonly string[] };
        } | null;
        expect(resolution).not.toBeNull();
        expect(resolution!.pluginId).toBe(PLUGIN_ID);
        expect(resolution!.plan.persistenceToolNames).toEqual(["memory_flush_save"]);
      } finally {
        setActive(registryEmpty.createEmptyPluginRegistry());
      }
    },
  );
});

describe("C12a-beta-2 (under MemoryMax=2G): active-memory TC-430-007/008", () => {
  it(
    "the real extension registers; its before_prompt_build handler NEVER logs reason=no-recall-tools with our capability",
    { timeout: 120_000 },
    async () => {
      // Active registry carrying OUR registration (as above).
      const registryEmpty = await hostImport("src/plugins/registry-empty.ts");
      const memoryState = await hostImport("src/plugins/memory-state.ts");
      // setActivePluginRegistry is exported from src/plugins/runtime.ts:306.
      const runtimeMod = await hostImport("src/plugins/runtime.ts");
      const registry = registryEmpty.createEmptyPluginRegistry();
      const { default: register } = await import(path.join(PLUGIN_DIR, "src", "index.ts"));
      const info: string[] = [];
      const api = {
        logger: {
          debug: () => {},
          info: (m: string) => info.push(String(m)),
          warn: () => {},
          error: () => {},
        },
        pluginConfig: {},
        registerMemoryCapability: (capability: unknown) =>
          registry.memoryCapabilities.push({
            pluginId: PLUGIN_ID,
            capability,
            // Mirror the real registrar's record field
            // (loader-runtime-candidate.ts:317) so capability resolution
            // sees the slot selection on the registration itself.
            memorySlotSelected: true,
          }),
        registerTool: () => {},
        registerService: () => {},
        registerCommand: () => {},
        registerCli: () => {},
        on: () => {},
      } as never;
      register(api);
      registry.memorySlotSelected = true;
      const setActive = (runtimeMod as { setActivePluginRegistry: (r: unknown) => void })
        .setActivePluginRegistry;
      expect(typeof setActive).toBe("function");
      setActive(registry);

      // Register the REAL active-memory extension against a capturing api.
      // readActiveMemoryConfig (config.ts:251-258) reads api.runtime.config.current()
      // and falls back to api.config — the fake provides `config`.
      const hooks: Record<string, Array<(...args: unknown[]) => Promise<unknown>>> = {};
      const extApi = {
        logger: {
          debug: () => {},
          info: (m: string) => info.push(String(m)),
          warn: () => {},
          error: () => {},
        },
        pluginConfig: {},
        config: { channels: {}, plugins: deployedPlugins() },
        registerMemoryCapability: () => {},
        registerTool: () => {},
        registerService: () => {},
        registerCommand: () => {},
        registerCli: () => {},
        on: (hook: string, handler: (...args: unknown[]) => Promise<unknown>) => {
          (hooks[hook] ??= []).push(handler);
        },
      } as never;
      const ext = (await hostImport("extensions/active-memory/index.ts"))
        .default as unknown as { register?: (api: unknown) => void };
      expect(typeof ext?.register).toBe("function");
      ext.register!(extApi);
      expect(Object.keys(hooks)).toContain("before_prompt_build");

      // DRIVE the captured handler with a minimal authority ctx.  Any
      // skip it logs must NOT be no-recall-tools (index.ts:495-497 fires
      // that ONLY when the selected provider declares no recall tools).
      const handler = hooks["before_prompt_build"][0];
      try {
        await handler(
          { prompt: "probe turn", cleanedBody: "remember the telescope decision" },
          {
            toolAuthority: { assertActive: () => {} },
            sessionKey: "agent:nova:discord:channel:C12AB2",
            agentId: "nova",
            channelId: "channel:C12AB2",
            channel: "discord",
          }
        );
      } catch (error) {
        // A refusal (e.g. config-default off) is a CLEAN skip — but the
        // no-recall-tools misdiagnosis would already be in `info`.
        void error;
      }
      const noRecall = info.filter((l) => l.includes("no-recall-tools"));
      expect(noRecall).toEqual([]);

      // TC-430-008: the private-transcript-recall capability the lane
      // reads (index.ts:521) is OURS and true.
      const registration = (memoryState as never as {
        getMemoryCapabilityRegistration?: () => {
          pluginId?: string;
          capability?: Record<string, unknown>;
        };
      })?.getMemoryCapabilityRegistration?.();
      // The registration wraps the capability (memory-state.ts:166-170).
      expect(registration?.pluginId).toBe(PLUGIN_ID);
      const capability = registration?.capability;
      expect(capability?.supportsPrivateTranscriptRecall).toBe(true);
      expect(capability?.deterministicRecallToolName).toBe("memory_search");
      expect(capability?.recallToolNames).toEqual(["memory_search", "memory_get"]);
    },
  );
});

describe("C12a-beta-2 (under MemoryMax=2G): memory-wiki bridge TC-430-021 (provider half)", () => {
  it(
    "usesNativeMemoryProvider resolves OUR providerRuntime as native",
    { timeout: 120_000 },
    async () => {
      const registryEmpty = await hostImport("src/plugins/registry-empty.ts");
      const runtimeMod = await hostImport("src/plugins/runtime.ts");
      const registry = registryEmpty.createEmptyPluginRegistry();
      const { default: register } = await import(path.join(PLUGIN_DIR, "src", "index.ts"));
      const api = {
        logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
        pluginConfig: {},
        registerMemoryCapability: (capability: unknown) =>
          registry.memoryCapabilities.push({
            pluginId: PLUGIN_ID,
            capability,
            // Mirror the real registrar's record field
            // (loader-runtime-candidate.ts:317) so capability resolution
            // sees the slot selection on the registration itself.
            memorySlotSelected: true,
          }),
        registerTool: () => {},
        registerService: () => {},
        registerCommand: () => {},
        registerCli: () => {},
        on: () => {},
      } as never;
      register(api);
      registry.memorySlotSelected = true;
      (runtimeMod as { setActivePluginRegistry: (r: unknown) => void }).setActivePluginRegistry(
        registry
      );
      try {
        // The BRIDGE module (extensions/memory-wiki/src/query-memory-provider.ts)
        // re-exports through plugin-sdk; its usesNativeMemoryProvider routes
        // to isActiveMemoryProviderNative (memory-runtime.ts:300-304), true
        // iff the selected provider exposes providerRuntime — OURS.
        const wiki = await hostImport(
          "extensions/memory-wiki/src/query-memory-provider.ts"
        );
        const native = await (
          wiki as never as {
            usesNativeMemoryProvider: (p: {
              appConfig: unknown;
              agentId: string;
            }) => Promise<boolean>;
          }
        ).usesNativeMemoryProvider({
          appConfig: { channels: {}, plugins: deployedPlugins() },
          agentId: "nova",
        });
        expect(native).toBe(true);
      } finally {
        (runtimeMod as { setActivePluginRegistry: (r: unknown) => void }).setActivePluginRegistry(
          registryEmpty.createEmptyPluginRegistry()
        );
      }
    },
  );
});