/**
 * C12a harness vitest config (nova-mind#430, SE #1509 C12a-alpha).
 *
 * Runs the SE #1509 harness tests against the REAL host source tree:
 * `OPENCLAW_HOST_SRC_OVERRIDE` selects the checkout (default: the pinned
 * 11.10 production tree; CI's dual leg points it at the reapply/v2026.12.2
 * mirror) — the TC-430-012 pattern.  Host modules are imported BY PATH
 * (vite transforms the checkout's TS); the host's `@openclaw/*` and
 * `openclaw/*` workspace specifiers are EXTERNALIZED so native node
 * resolution loads them from the HOST's own node_modules exactly as the
 * host runtime does.
 *
 * The harness include lives OUTSIDE the plugin's normal `vitest-tests/**`
 * glob so the ordinary suite never loads host code.
 */
import { defineConfig } from "vitest/config";
import path from "node:path";
import fs from "node:fs";
import { createRequire } from "node:module";

const HOST_SRC =
  process.env.OPENCLAW_HOST_SRC_OVERRIDE || "/home/nova/nova-openclaw-production";

/**
 * Aliases generated from the HOST's own tsconfig paths — the source-only
 * workspace subpaths the host's own test env resolves that way (e.g.
 * @openclaw/normalization-core/record-coerce).  Specifiers WITHOUT a
 * tsconfig path (e.g. @openclaw/fs-safe/path) stay native via deps.external.
 */
function hostTsconfigPathAliases(): Array<{ find: RegExp; replacement: string }> {
  const tsconfig = JSON.parse(
    fs.readFileSync(path.join(HOST_SRC, "tsconfig.json"), "utf8")
  ) as { compilerOptions?: { paths?: Record<string, string[]> } };
  const paths = tsconfig.compilerOptions?.paths ?? {};
  const aliases: Array<{ find: RegExp; replacement: string }> = [];
  for (const [pattern, targets] of Object.entries(paths)) {
    const target = targets[0];
    if (!target) continue;
    const replacement = path.join(HOST_SRC, target);
    const escaped = (v: string) => v.replace(/[.*+?^${}()|[\]]/g, "\\$&");
    if (pattern.endsWith("/*")) {
      const prefix = pattern.slice(0, -2); // drop "/*"
      const base = replacement.slice(0, -2); // drop the mirrored "/*"
      aliases.push({
        find: new RegExp("^" + escaped(prefix) + "/(.*)$"),
        replacement: path.join(base, "$1"),
      });
    } else {
      aliases.push({
        find: new RegExp("^" + escaped(pattern) + "$"),
        replacement,
      });
    }
  }
  return aliases;
}

const hostRequire = createRequire(path.join(HOST_SRC, "package.json"));

/**
 * Resolver for the host's workspace specifiers WITHOUT tsconfig aliases
 * (e.g. @openclaw/fs-safe/path): native node resolution from the HOST
 * tree — the exact packages the host runtime links against.  tsconfig
 * aliases (source-only subpaths) win first via resolve.alias.
 */
const hostWorkspaceResolver = {
  name: "c12a-host-workspace-resolver",
  enforce: "pre",
  resolveId(source: string) {
    if (/^(@openclaw|openclaw)\//.test(source)) {
      try {
        return hostRequire.resolve(source);
      } catch {
        return null;
      }
    }
    return null;
  },
};

export default defineConfig({
  plugins: [hostWorkspaceResolver],
  resolve: {
    alias: hostTsconfigPathAliases(),
  },
  test: {
    include: ["vitest-tests-c12a/**/*.vitest.test.ts"],
    pool: "forks",
    isolate: true,
    fileParallelism: false,
    maxWorkers: 1,
    minWorkers: 1,
    testTimeout: 120_000,
    deps: {
      // vitest's module-runner resolver hook (test.deps.resolver): native
      // node resolution for the host's workspace specifiers, from the HOST
      // tree — the same packages the host runtime links against.
      resolver: (id: string) => {
        if (!/^(@openclaw|openclaw)\//.test(id)) return undefined;
        try {
          return hostRequire.resolve(id);
        } catch {
          return undefined;
        }
      },
    },
  },
});