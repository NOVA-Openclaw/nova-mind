/**
 * C12b-1 child boot runner (nova-mind#430, SE #1509).
 *
 * WHY A CHILD PROCESS: a full memory-core REGISTRATION leaves open handles
 * (its register() path), so booting it inside the vitest fork hangs worker
 * teardown; and vite-node's cold transform of memory-core's import graph
 * makes the in-worker boot impractically slow.  A child process isolates
 * both: the real loader boots (tsx, ~20s measured), the summary is printed
 * as one JSON line, and process.exit kills every lingering handle.
 *
 * argv[2] = JSON: {
 *   slot: "nova-mind-memory" | "memory-core",
 *   dreamingEnabled: boolean,           // our entry's dreaming flag
 *   db?: string,                        // the throwaway DB for our entry
 *   workspaceDir?: string,              // ctx workspaceDir for tool drives
 *   execute?: { pluginId, toolName, params, ctxAgentId, ctxSessionKey },
 * }
 *
 * Output: one JSON line on stdout: {
 *   plugins: [{id, status, memorySlotSelected, rootDir}],
 *   tools: [{pluginId, names}],
 *   capability: {pluginId?, memorySlotSelected?, hasPromptBuilder,
 *                deterministicRecallToolName?, recallToolNames?,
 *                supportsPrivateTranscriptRecall?},
 *   executeResult?,
 * }
 * NEVER prints config values or credentials — ids, statuses and names only.
 */
import path from "node:path";
import fs from "node:fs";
import os from "node:os";

const HOST_SRC =
  process.env.OPENCLAW_HOST_SRC_OVERRIDE || "/home/nova/nova-openclaw-production";
const PLUGIN_DIR = path.resolve(import.meta.dirname, "..", "..");
const PLUGIN_ID = "nova-mind-memory";

interface ChildRequest {
  slot: string;
  dreamingEnabled: boolean;
  db?: string;
  workspaceDir?: string;
  execute?: {
    pluginId: string;
    toolName: string;
    params: Record<string, unknown>;
    ctxAgentId?: string;
    ctxSessionKey?: string;
  };
  /** Ruling (b): search through the SLOT OWNER's own LEGACY RUNTIME
   * (capability.runtime.searchForCli) — a real capability surface, not
   * tool execution (admission is host-internal; the loader's inspected
   * factories return null outside an admitted run). */
  providerSearch?: { query: string; agentId?: string };
}

async function main(): Promise<void> {
  const request: ChildRequest = JSON.parse(process.argv[2] ?? "{}");
  // Isolated state dir under the se-runs harness root (never the live
  // state, never ~/.openclaw/agents).
  const harnessRoot = path.join(
    os.homedir(),
    ".openclaw",
    "workspace",
    "se-runs",
    "1509",
    "harness"
  );
  fs.mkdirSync(harnessRoot, { recursive: true });
  const stateDir = fs.mkdtempSync(path.join(harnessRoot, "c12b-mcboot-"));
  process.env.OPENCLAW_STATE_DIR = stateDir;
  // NOTE: deliberately NOT disabling bundled plugins here — with
  // OPENCLAW_DISABLE_BUNDLED_PLUGINS=1 the plugin-sdk entry shim exports a
  // metadata-only shape and memory-core's registration fails with
  // "plugin export missing register/activate" (verified empirically).
  // The fresh state dir keeps the loader away from the live state either
  // way; the child process is disposable (process.exit below).

  const loader = await import(path.join(HOST_SRC, "src", "plugins", "loader.ts"));
  const memoryState = await import(path.join(HOST_SRC, "src", "plugins", "memory-state.ts"));
  const plugins = {
    allow: [PLUGIN_ID, "memory-core"],
    load: {
      paths: [PLUGIN_DIR, path.join(HOST_SRC, "extensions", "memory-core")],
    },
    slots: { memory: request.slot },
    entries: {
      [PLUGIN_ID]: {
        enabled: true,
        config: {
          ...(request.db ? { agentDatabases: { nova: { database: request.db } } } : {}),
          ...(request.dreamingEnabled ? {} : { dreaming: { enabled: false } }),
        },
      },
    },
  };
  const registry = (
    loader as { loadOpenClawPlugins: (o: unknown) => any }
  ).loadOpenClawPlugins({
    config: { channels: {}, plugins },
    activate: false,
    cache: false,
  });

  const resolve = (
    memoryState as {
      resolveMemoryCapabilityRegistration: (
        r: readonly unknown[]
      ) => { pluginId?: string; memorySlotSelected?: boolean; capability?: Record<string, unknown> } | undefined;
    }
  ).resolveMemoryCapabilityRegistration;
  const merged = resolve(registry.memoryCapabilities);
  const capability = {
    pluginId: merged?.pluginId,
    memorySlotSelected: merged?.memorySlotSelected,
    hasPromptBuilder: typeof merged?.capability?.promptBuilder === "function",
    deterministicRecallToolName: merged?.capability?.deterministicRecallToolName,
    recallToolNames: merged?.capability?.recallToolNames,
    supportsPrivateTranscriptRecall: merged?.capability?.supportsPrivateTranscriptRecall,
  };

  let providerSearchResult: unknown;
  if (request.providerSearch) {
    const runtime = merged?.capability?.runtime as
      | {
          getMemorySearchManager: (p: unknown) => Promise<unknown>;
          searchForCli: (p: unknown) => Promise<unknown>;
        }
      | undefined;
    if (!runtime?.searchForCli) {
      providerSearchResult = {
        status: "error",
        error: "slot owner capability exposes no legacy search runtime",
      };
    } else {
      try {
        const bootCfg = { channels: {}, plugins };
        const agentId = request.providerSearch.agentId ?? "main";
        const manager = await runtime.getMemorySearchManager({
          cfg: bootCfg,
          agentId,
        });
        providerSearchResult = await runtime.searchForCli({
          manager,
          cfg: bootCfg,
          agentId,
          query: request.providerSearch.query,
          assertCurrent: () => {},
        });
      } catch (error) {
        providerSearchResult = {
          status: "error",
          error: String((error as Error)?.message ?? error).slice(0, 200),
        };
      }
    }
  }

  let executeResult: unknown;
  if (request.execute) {
    const entry = (
      registry.tools as Array<Record<string, any>>
    ).find(
      (t) =>
        t.pluginId === request.execute!.pluginId &&
        (t.names as string[])?.includes(request.execute!.toolName)
    );
    if (!entry) {
      executeResult = { status: "error", error: `tool not registered: ${request.execute.toolName}` };
    } else {
      const tool = (
        entry as { factory: (ctx: unknown) => { execute: (id: string, p: unknown) => Promise<unknown> } }
      ).factory;
      executeResult = await tool({
        agentId: request.execute.ctxAgentId ?? "main",
        sessionKey: request.execute.ctxSessionKey ?? "agent:main:discord:channel:C12B",
        workspaceDir: request.workspaceDir,
      }).execute("t-child", request.execute.params);
    }
  }

  const summary = {
    plugins: (registry.plugins as Array<Record<string, any>>).map((p) => ({
      id: String(p.id),
      status: String(p.status),
      memorySlotSelected: p.memorySlotSelected === true,
      rootDir: String(p.rootDir ?? ""),
    })),
    tools: (registry.tools as Array<Record<string, any>>).map((t) => ({
      pluginId: String(t.pluginId),
      names: [...((t.names as string[]) ?? [])],
    })),
    capability,
    ...(executeResult !== undefined ? { executeResult } : {}),
    ...(providerSearchResult !== undefined ? { providerSearchResult } : {}),
  };
  process.stdout.write("\n" + JSON.stringify(summary) + "\n");
  // Kill lingering handles from memory-core's registration path — the
  // child is disposable by design.
  process.exit(0);
}

main().catch((err) => {
  process.stderr.write(String(err?.stack ?? err));
  process.exit(1);
});
