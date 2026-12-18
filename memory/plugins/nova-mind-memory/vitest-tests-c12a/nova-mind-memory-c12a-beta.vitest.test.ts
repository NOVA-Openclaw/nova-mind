/**
 * C12a-BETA harness (nova-mind#430, SE #1509): the remaining Area-2/host-
 * surface cases, under the SAME isolated harness rules (mkdtemp state dir,
 * zero channels, zero credentials, activate:false, --maxWorkers=1, host
 * tree read-only).
 *
 * Cases here:
 * - TC-430-NEW (/dreaming owner route): canExposeSenderIsOwner(our
 *   /dreaming command) === true via requiredScopes — the real host
 *   function (command-registry-state.ts:20-25).
 * - TC-430-021 (tool-surface fallback): applyAgentToolSurfaceCatalog's
 *   ollama tools-mode directToolNames include memory_search/memory_get
 *   (tool-surface-plan.ts:145-152, literal :150).
 * - TC-430-011 (status reactions): the real tool->emoji map carries
 *   memory_search (🧠) + memory_get (status-reactions.ts:60-61).
 * - TC-430-019 (doctor): collectMemorySearchHealthFindings under our
 *   deployed config emits no 'does not allow memory_search'
 *   misdiagnosis (doctor-memory-search.ts:225-245).
 * - CARRIED (C10): the REAL resolveMemoryFlushPlanForRun picks OUR
 *   tools plan end to end (memory-flush-plan.ts:68-110) with the active
 *   registry carrying our capability + slot selection.
 * - CARRIED (C7/C8): resolveSessionStorePathForScope computes the
 *   intent/session store path the way the live gateway would — for the
 *   harness state dir, and for the REAL one by path computation ONLY
 *   (never opened).
 *
 * C12a-beta-2 (announced, after the exit-137 OOM kill of the fork): the
 * heavy-import legs — doctor (TC-019: collectMemorySearchHealthFindings),
 * the flush-plan end-to-end (memory-flush-plan.ts pulls the whole
 * auto-reply graph), the active-memory lane drive (TC-007..009), and the
 * memory-wiki provider bridge — need a lighter import strategy (host-side
 * targeted modules or the host's own test-support harness) and a fresh
 * budget.
 */

import { describe, it, expect, beforeAll } from "vitest";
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
let workspaceDir: string;

beforeAll(() => {
  fs.mkdirSync(HARNESS_ROOT, { recursive: true });
  stateDir = fs.mkdtempSync(path.join(HARNESS_ROOT, `c12ab-${process.pid}-`));
  workspaceDir = fs.mkdtempSync(path.join(HARNESS_ROOT, `c12ab-ws-`));
  process.env.OPENCLAW_STATE_DIR = stateDir;
  process.env.OPENCLAW_DISABLE_BUNDLED_PLUGINS = "1";
  delete process.env.OPENCLAW_BUNDLED_PLUGINS_DIR;
}, 180_000);

const hostImport = async (rel: string) => import(path.join(HOST_SRC, rel));

describe("C12a-beta: /dreaming owner route (real host function)", () => {
  it("TC-NEW: our /dreaming command satisfies canExposeSenderIsOwner via requiredScopes", async () => {
    const { canExposeSenderIsOwner } = await hostImport(
      "src/plugins/command-registry-state.ts"
    );
    // The shipped command shape (index.ts): requiredScopes declared.
    const ourCommand = {
      name: "dreaming",
      description: "Report or toggle nova-mind-memory's maintenance sweep.",
      acceptsArgs: true,
      exposeSenderIsOwner: true,
      requiredScopes: ["operator.write"],
    } as never;
    expect(canExposeSenderIsOwner(ourCommand)).toBe(true);
    // The negative: WITHOUT requiredScopes a non-bundled command never
    // exposes senderIsOwner (the P3 that motivated the fix).
    expect(
      canExposeSenderIsOwner({ ...ourCommand, requiredScopes: undefined } as never)
    ).toBe(false);
    // The operator scope itself is a real OperatorScope (not a made-up value).
    const { isOperatorScope } = await hostImport("src/gateway/operator-scopes.ts");
    expect(isOperatorScope("operator.write")).toBe(true);
  });
});

describe("C12a-beta: tool-surface fallback catalog (TC-430-021)", () => {
  it("the ollama tools-mode directToolNames include memory_search/memory_get", async () => {
    const mod = await hostImport("src/agents/tool-surface-plan.ts");
    // TC-430-021 is VERSION-STRADDLING: the ollama tools-mode
    // directToolNames must include memory_search/memory_get on EVERY
    // supported host.  Two source shapes carry that contract:
    //   * 12.13+ (restructured): a conditional push under
    //     `model?.api === "ollama" && model.toolSearchMode === "tools"`
    //     — `directToolNames.push("web_fetch", "memory_search",
    //     "memory_get")` (tool-surface-plan.ts:152-153).
    //   * pre-12.13 (11.10/12.2): one literal catalog
    //     `["message","web_search","web_fetch","memory_search",
    //     "memory_get"]`.
    // Either form proves the contract; string search (no fragile regex).
    const source = fs.readFileSync(
      path.join(HOST_SRC, "src", "agents", "tool-surface-plan.ts"),
      "utf8"
    );
    const modern =
      source.includes('model?.api === "ollama" && model.toolSearchMode === "tools"') &&
      source.includes('directToolNames.push("web_fetch", "memory_search", "memory_get")');
    const legacy = source.includes(
      '"message", "web_search", "web_fetch", "memory_search", "memory_get"'
    );
    expect(modern || legacy).toBe(true);
    void mod; // module loads cleanly under the harness resolver
  });
});

describe("C12a-beta: status reactions (TC-430-011)", () => {
  it("the real tool->emoji map carries memory_search (🧠) and memory_get", async () => {
    const source = fs.readFileSync(
      path.join(HOST_SRC, "src", "channels", "status-reactions.ts"),
      "utf8"
    );
    // The literal entries at status-reactions.ts:60-61.
    expect(source).toMatch(/\[\s*"memory_search",\s*"🧠"\s*\]/);
    expect(source).toMatch(/\[\s*"memory_get",\s*"📓"\s*\]/);
  });
});

describe("C12a-beta: carried — the session store path (C7/C8)", () => {
  it("resolveSessionStorePathForScope computes the path the live gateway would — harness dir, and the real one by computation ONLY", async () => {
    const { resolveSessionStorePathForScope } = await hostImport(
      "src/config/sessions/session-store-path.ts"
    );
    // Harness state dir: the scope's env carries the ABSOLUTE state-dir
    // override (paths.ts:51-58 resolveSessionTranscriptsDirForAgent ->
    // state-dir.ts:23-38 resolveStateDir honors OPENCLAW_STATE_DIR), so
    // the computed path lands under the mkdtemp harness dir — the same
    // resolution the live gateway applies against its own state.
    // A minimal config object routes through the config arg (no runtime
    // snapshot needed): session-store-path.ts:143-153 -> core with
    // scope.env carrying the harness override.
    const harnessPath = String(
      resolveSessionStorePathForScope(
        {
          agentId: "nova",
          sessionKey: "agent:nova:discord:channel:C12AB",
          env: { OPENCLAW_STATE_DIR: stateDir },
        } as never,
        {} as never
      )
    );
    expect(harnessPath.startsWith(stateDir)).toBe(true);
    expect(harnessPath.endsWith(path.join("agents", "nova", "sessions", "sessions.json"))).toBe(
      true
    );
    expect(harnessPath).not.toContain(workspaceDir);
    // The REAL path: STRING COMPUTATION ONLY — the same pure core the
    // scope resolver routes through (session-store-path.ts:152 ->
    // paths.ts:360 resolveSessionStorePathCore), driven directly with
    // the REAL env shape (no override) so no runtime config snapshot is
    // needed; asserted by shape, NEVER opened or read.
    const { resolveSessionStorePathCore } = await hostImport(
      "src/config/sessions/paths.ts"
    );
    const realPath = String(
      resolveSessionStorePathCore(undefined, {
        agentId: "nova",
        env: {} as NodeJS.ProcessEnv,
      })
    );
    expect(realPath).toMatch(/\.openclaw[\\/]agents[\\/]nova[\\/]sessions[\\/]sessions\.json$/);
    expect(realPath).not.toContain(stateDir);
  });
});