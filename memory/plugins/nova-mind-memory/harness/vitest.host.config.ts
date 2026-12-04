/**
 * SE #1509 PORTABLE host harness config (nova-mind#430, C12a).
 *
 * Runs the nova-mind harness (`vitest-tests-c12a/**`) against a HOST
 * worktree's own source, from ANY clone of this branch.  Run it through
 * `harness/run-host-harness.sh <host-worktree>` (see README) — the script
 * sets `OPENCLAW_HOST_SRC_OVERRIDE`, cds into the host worktree (so bare
 * workspace specifiers resolve natively from ITS node_modules, exactly as
 * the host's own suite resolves them), and invokes this config.
 *
 * Env contract:
 * - `OPENCLAW_HOST_SRC_OVERRIDE` — the host worktree root (REQUIRED for
 *   test-file host imports; the script exports it; default falls back to
 *   the pinned production checkout for ad-hoc runs).
 * - `NMM_PLUGIN_ROOT` — this plugin's root (default: this file's parent
 *   directory — i.e. wherever the clone put it).
 *
 * Fail FAST on a wrong or missing path — never hang.  Both roots are
 * existence-checked before defineConfig, and every test/hook is bounded.
 *
 * Alias strategy (generic, no one-offs):
 * - the HOST tsconfig `paths` map (source-only workspace subpaths, e.g.
 *   `@openclaw/normalization-core/record-coerce`), generated from the
 *   host's own tsconfig;
 * - every workspace package under `<host>/packages/*` NOT already
 *   covered by tsconfig paths gets aliases generated GENERICALLY from its
 *   own `package.json` `exports` map (`.` and `./<sub>` → the dist file),
 *   so workspace SUBPATH exports resolve regardless of which packages the
 *   tsconfig lists — no per-package hardcoding;
 * - everything else (external deps like `@openclaw/fs-safe`, whose real
 *   package lives in the pnpm store) resolves NATIVELY from the host
 *   worktree's node_modules because the importing host files sit inside
 *   the host worktree (the script's `cd` guarantees that).
 *
 * Safety (unchanged from C12a): the harness boots no channels, carries no
 * credentials, binds no port (activate:false), and its state dirs are
 * mkdtemp'd under se-runs by the tests themselves.
 */
// NOTE: deliberately NO `vitest/config` import — this config must load from
// ANY clone, including one without node_modules installed (the runner
// script runs vitest from the HOST worktree, whose vite resolves this
// file; a vitest import here would resolve against the CLONE's empty
// node_modules and fail). A plain default object is fully valid.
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
const HARNESS_GLOB_DIR = path.join(PLUGIN_ROOT, "vitest-tests-c12a");
if (!fs.existsSync(HARNESS_GLOB_DIR)) {
  throw new Error(
    `[se1509-harness] plugin harness dir not found at ${HARNESS_GLOB_DIR} — ` +
      `set NMM_PLUGIN_ROOT to the nova-mind-memory plugin root`
  );
}

const escapeRe = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Aliases generated from the HOST's own tsconfig `paths` map. */
function hostTsconfigPathAliases(): {
  aliases: Array<{ find: RegExp; replacement: string }>;
  covered: Set<string>;
} {
  const tsconfig = JSON.parse(
    fs.readFileSync(path.join(HOST_SRC, "tsconfig.json"), "utf8")
  ) as { compilerOptions?: { paths?: Record<string, string[]> } };
  const paths = tsconfig.compilerOptions?.paths ?? {};
  const aliases: Array<{ find: RegExp; replacement: string }> = [];
  const covered = new Set<string>();
  for (const [pattern, targets] of Object.entries(paths)) {
    const target = targets[0];
    if (!target) continue;
    const replacement = path.join(HOST_SRC, target);
    if (pattern.endsWith("/*")) {
      const prefix = pattern.slice(0, -2);
      const base = replacement.slice(0, -2);
      covered.add(prefix);
      aliases.push({
        find: new RegExp("^" + escapeRe(prefix) + "/(.*)$"),
        replacement: path.join(base, "$1"),
      });
    } else {
      covered.add(pattern);
      aliases.push({
        find: new RegExp("^" + escapeRe(pattern) + "$"),
        replacement,
      });
    }
  }
  return { aliases, covered };
}

/**
 * GENERIC workspace `exports` aliases: every package under
 * `<host>/packages/*` that the tsconfig paths do NOT already cover gets
 * aliases built from its own package.json `exports` map — `.` and each
 * `./<subpath>` entry → the target file (the first string target in the
 * conditional map).  No package names are hardcoded; a new workspace
 * package resolves the day it is added.
 */
function workspaceExportsAliases(
  covered: Set<string>
): Array<{ find: RegExp; replacement: string }> {
  const aliases: Array<{ find: RegExp; replacement: string }> = [];
  const pkgsDir = path.join(HOST_SRC, "packages");
  if (!fs.existsSync(pkgsDir)) return aliases;
  for (const name of fs.readdirSync(pkgsDir)) {
    const pkgDir = path.join(pkgsDir, name);
    if (!fs.existsSync(path.join(pkgDir, "package.json"))) continue;
    const scoped = `@openclaw/${name}`;
    if (covered.has(scoped) || covered.has(`${scoped}/*`)) continue;
    const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8")) as {
      exports?: Record<string, unknown>;
    };
    const exports = pkg.exports;
    if (!exports || typeof exports !== "object") continue;
    for (const [key, conditions] of Object.entries(exports)) {
      const target =
        typeof conditions === "string"
          ? conditions
          : Object.values(conditions ?? {}).find((v) => typeof v === "string");
      if (typeof target !== "string") continue;
      const targetFile = path.resolve(pkgDir, target);
      if (!fs.existsSync(targetFile)) continue;
      if (key === ".") {
        aliases.push({
          find: new RegExp("^" + escapeRe(scoped) + "$"),
          replacement: targetFile,
        });
      } else if (key.startsWith("./")) {
        const sub = key.slice(2);
        aliases.push({
          find: new RegExp("^" + escapeRe(`${scoped}/${sub}`) + "$"),
          replacement: targetFile,
        });
      }
    }
  }
  return aliases;
}

const tsconfigAliases = hostTsconfigPathAliases();

export default {
  resolve: {
    alias: [...tsconfigAliases.aliases, ...workspaceExportsAliases(tsconfigAliases.covered)],
  },
  test: {
    include: [path.join(HARNESS_GLOB_DIR, "**", "*.vitest.test.ts")],
    setupFiles: [path.join(HOST_SRC, "test", "setup.ts")],
    pool: "forks",
    isolate: true,
    fileParallelism: false,
    maxWorkers: 1,
    minWorkers: 1,
    // Bounded: no test or hook may hang the runner.
    testTimeout: 120_000,
    hookTimeout: 120_000,
    teardownTimeout: 30_000,
    passWithNoTests: false,
  },
};