/**
 * SE #1509 PORTABLE host harness config (nova-mind#430, C12a).
 *
 * Runs the nova-mind harness (`vitest-tests-c12a/**`) against a HOST
 * worktree's own source, from ANY clone of this branch.  Run it through
 * `harness/run-host-harness.sh <host-worktree>` (see README) — the script
 * copies this config into the host worktree root (the known-good
 * placement: vite resolves a config's transform context from the config
 * file's own directory), cds in, exports OPENCLAW_HOST_SRC_OVERRIDE and
 * NMM_PLUGIN_ROOT, and invokes vitest from there with --maxWorkers=1.
 *
 * Resolution strategy (generic — no one-off aliases):
 * - PRIMARY: the HOST's own `createVitestResolveConfig(<host root>)`
 *   (test/vitest/vitest.resolve.ts) — the exact resolver factory the
 *   host's own 900+-entry suite runs with: tsconfig paths, exports-map
 *   source aliases, shims, everything.  Imported dynamically from the
 *   host tree so nothing is retyped here.
 * - FALLBACK (only if that import fails): aliases generated from the
 *   host tsconfig paths plus a generic pass over every workspace
 *   package manifest's exports map for packages the tsconfig does not
 *   cover.  (Package globs are spelled out here because the sequence
 *   that ends a block comment may not appear inside one.)
 *
 * Env contract: OPENCLAW_HOST_SRC_OVERRIDE (set by the script), optional
 * NMM_PLUGIN_ROOT (default: this file's parent directory).
 *
 * Fail FAST on a wrong or missing path — never hang: both roots are
 * existence-checked before anything else, and every test/hook/teardown
 * is timeout-bounded.
 *
 * NOTE: deliberately NO `vitest/config` import — this config must load
 * from a clone with empty node_modules (the runner executes vitest from
 * the HOST worktree).  A plain default object is fully valid.
 *
 * Safety (unchanged from C12a): no channels, no credentials, activate:
 * false (no port), mkdtemp state under se-runs.
 */
import path from "node:path";
import fs from "node:fs";

const PLUGIN_ROOT = process.env.NMM_PLUGIN_ROOT
  ? path.resolve(process.env.NMM_PLUGIN_ROOT)
  : path.resolve(import.meta.dirname, "..");
const HOST_SRC = path.resolve(
  process.env.OPENCLAW_HOST_SRC_OVERRIDE || "/home/nova/nova-openclaw-production"
);

// ── Fail fast: a wrong root must error immediately, never hang. ──
if (!fs.existsSync(path.join(HOST_SRC, "package.json"))) {
  throw new Error(
    `[se1509-harness] host worktree not found at ${HOST_SRC} — ` +
      `pass an installed host worktree to harness/run-host-harness.sh ` +
      `(or set OPENCLAW_HOST_SRC_OVERRIDE)`
  );
}
if (!fs.existsSync(path.join(HOST_SRC, "src", "plugins", "loader.ts"))) {
  throw new Error(
    `[se1509-harness] ${HOST_SRC} does not look like an OpenClaw checkout ` +
      `(src/plugins/loader.ts missing)`
  );
}
if (!fs.existsSync(path.join(PLUGIN_ROOT, "vitest-tests-c12a"))) {
  throw new Error(
    `[se1509-harness] plugin harness dir not found at ${PLUGIN_ROOT}/vitest-tests-c12a — ` +
      `set NMM_PLUGIN_ROOT to the nova-mind-memory plugin root`
  );
}

const escapeRe = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** FALLBACK resolver: tsconfig paths + generic workspace exports maps. */
function generatedAliases(): Array<{ find: RegExp | string; replacement: string }> {
  const aliases: Array<{ find: RegExp | string; replacement: string }> = [];
  const tsconfig = JSON.parse(
    fs.readFileSync(path.join(HOST_SRC, "tsconfig.json"), "utf8")
  ) as { compilerOptions?: { paths?: Record<string, string[]> } };
  const covered = new Set<string>();
  for (const [pattern, targets] of Object.entries(
    tsconfig.compilerOptions?.paths ?? {}
  )) {
    const target = targets[0];
    if (!target) continue;
    const replacement = path.join(HOST_SRC, target);
    covered.add(pattern);
    if (pattern.endsWith("/*")) {
      aliases.push({
        find: new RegExp(
          "^" + escapeRe(pattern.slice(0, -2)) + "/(.*)$"
        ),
        replacement: path.join(replacement.slice(0, -2), "$1"),
      });
    } else {
      aliases.push({ find: pattern, replacement });
    }
  }
  const pkgsDir = path.join(HOST_SRC, "packages");
  if (fs.existsSync(pkgsDir)) {
    for (const name of fs.readdirSync(pkgsDir)) {
      const scoped = `@openclaw/${name}`;
      if (covered.has(scoped) || covered.has(`${scoped}/*`)) continue;
      const pkgDir = path.join(pkgsDir, name);
      if (!fs.existsSync(path.join(pkgDir, "package.json"))) continue;
      const pkg = JSON.parse(
        fs.readFileSync(path.join(pkgDir, "package.json"), "utf8")
      ) as { exports?: Record<string, unknown> };
      for (const [key, conditions] of Object.entries(pkg.exports ?? {})) {
        const target =
          typeof conditions === "string"
            ? conditions
            : Object.values(conditions ?? {}).find((v) => typeof v === "string");
        if (typeof target !== "string") continue;
        const targetFile = path.resolve(pkgDir, target);
        if (!fs.existsSync(targetFile)) continue;
        if (key === ".") aliases.push({ find: scoped, replacement: targetFile });
        else if (key.startsWith("./"))
          aliases.push({ find: `${scoped}${key}`, replacement: targetFile });
      }
    }
  }
  return aliases;
}

async function resolveConfig(): Promise<{
  resolve?: unknown;
  warning?: string;
}> {
  // PRIMARY: the host's own resolver factory — the same one its suite
  // runs with (tsconfig paths, exports-map source aliases, shims, ~910
  // entries).  Imported dynamically so this file stays clone-portable.
  try {
    const hostResolver = await import(
      path.join(HOST_SRC, "test", "vitest", "vitest.resolve.ts")
    );
    return {
      resolve: hostResolver.createVitestResolveConfig(HOST_SRC),
    };
  } catch (error) {
    return {
      resolve: { alias: generatedAliases() },
      warning: `host resolver import failed (${String((error as Error)?.message ?? error).slice(0, 120)}) — generated fallback aliases in use`,
    };
  }
}

const hostResolve = await resolveConfig();
if (hostResolve.warning) {
  console.warn(`[se1509-harness] ${hostResolve.warning}`);
}

export default {
  resolve: hostResolve.resolve,
  test: {
    include: [path.join(PLUGIN_ROOT, "vitest-tests-c12a", "**", "*.vitest.test.ts")],
    setupFiles: [path.join(HOST_SRC, "test", "setup.ts")],
    pool: "forks",
    isolate: true,
    fileParallelism: false,
    maxWorkers: 1,
    minWorkers: 1,
    // Bounded: no test, hook, or teardown may hang the runner.
    testTimeout: 120_000,
    hookTimeout: 120_000,
    teardownTimeout: 30_000,
    passWithNoTests: false,
  },
};