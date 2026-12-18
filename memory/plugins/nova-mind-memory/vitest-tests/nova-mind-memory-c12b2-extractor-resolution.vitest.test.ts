/**
 * nova-mind-memory C12b-2 item 6 unit tests: the extraction command
 * resolves EXACTLY the way the live memory-extract handler would — and the
 * resolver is NEVER EXECUTED here (no spawn, no python, no script run).
 *
 * Mirrored contract (memory/plugins/memory-extract/src/extraction.ts):
 * - script: EXTRACTION_SCRIPT_PATH_OVERRIDE || ~/.openclaw/scripts/
 *   extract_memories.py                        (:791-792)
 * - python:  EXTRACTION_PYTHON_CMD_OVERRIDE     (:337)
 *            -> memory-extraction-config.json "python_cmd"
 *               with EXTRACTION_CONFIG_PATH_OVERRIDE  (:313-315, :337-345)
 *            -> ~/.local/share/$USER/venv/bin/python3 if present (:347-355)
 *            -> "python3"                         (:357)
 *
 * All inputs are INJECTED (env/home/existsSync/readFileSync) — hermetic,
 * machine-state-independent, and nothing is ever spawned.
 */

import { describe, it, expect } from "vitest";
import { resolveExtractorCommand } from "../src/index.ts";
import { join } from "node:path";

const HOME = "/fake/home/nova-unit";

function io(overrides: {
  env?: Record<string, string | undefined>;
  config?: string | Record<string, unknown> | null;
  venvExists?: boolean;
} = {}) {
  const env: Record<string, string | undefined> = {
    USER: "nova-unit",
    ...(overrides.env ?? {}),
  };
  return {
    env,
    home: HOME,
    existsSync: (p: string) =>
      overrides.venvExists === true &&
      p === join(HOME, ".local", "share", "nova-unit", "venv", "bin", "python3"),
    readFileSync: (p: string) => {
      if (
        p === join(HOME, ".openclaw", "scripts", "memory-extraction-config.json") ||
        p === env.EXTRACTION_CONFIG_PATH_OVERRIDE
      ) {
        if (overrides.config === null) {
          const err = new Error("ENOENT") as NodeJS.ErrnoException;
          err.code = "ENOENT";
          throw err;
        }
        return typeof overrides.config === "string"
          ? overrides.config
          : JSON.stringify(overrides.config ?? {});
      }
      const err = new Error("ENOENT") as NodeJS.ErrnoException;
      err.code = "ENOENT";
      throw err;
    },
  };
}

describe("C12b-2 item 6: resolveExtractorCommand mirrors the live handler (never executed)", () => {
  it("script: override wins; default is the live handler's ~/.openclaw/scripts path", () => {
    expect(
      resolveExtractorCommand(io({ env: { EXTRACTION_SCRIPT_PATH_OVERRIDE: "/x/s.py" } })).script
    ).toBe("/x/s.py");
    expect(resolveExtractorCommand(io()).script).toBe(
      join(HOME, ".openclaw", "scripts", "extract_memories.py")
    );
  });

  it("python: EXTRACTION_PYTHON_CMD_OVERRIDE wins over config and venv (extraction.ts:337)", () => {
    expect(
      resolveExtractorCommand(
        io({
          env: { EXTRACTION_PYTHON_CMD_OVERRIDE: "/opt/custom/python" },
          config: { python_cmd: "/from/config" },
          venvExists: true,
        })
      ).python
    ).toBe("/opt/custom/python");
  });

  it("python: config python_cmd beats the venv (extraction.ts:337-345 order)", () => {
    expect(
      resolveExtractorCommand(io({ config: { python_cmd: "/from/config" }, venvExists: true }))
        .python
    ).toBe("/from/config");
  });

  it("python: venv beats the bare default when present (extraction.ts:347-355)", () => {
    expect(resolveExtractorCommand(io({ venvExists: true })).python).toBe(
      join(HOME, ".local", "share", "nova-unit", "venv", "bin", "python3")
    );
    expect(resolveExtractorCommand(io({ venvExists: false })).python).toBe("python3");
  });

  it("python: missing/invalid config values fall through like loadConfigValue (extraction.ts:317-331)", () => {
    // ENOENT -> silently fall through to venv/default.
    expect(resolveExtractorCommand(io({ config: null, venvExists: true })).python).toContain(
      "venv/bin/python3"
    );
    // Non-string / blank python_cmd is IGNORED (validate semantics).
    expect(
      resolveExtractorCommand(io({ config: { python_cmd: "   " }, venvExists: false })).python
    ).toBe("python3");
    expect(
      resolveExtractorCommand(io({ config: { python_cmd: 42 }, venvExists: false })).python
    ).toBe("python3");
  });

  it("config path honours EXTRACTION_CONFIG_PATH_OVERRIDE (extraction.ts:313-315)", () => {
    expect(
      resolveExtractorCommand(
        io({
          env: { EXTRACTION_CONFIG_PATH_OVERRIDE: "/custom/cfg.json" },
          config: { python_cmd: "/from/custom-cfg" },
        })
      ).python
    ).toBe("/from/custom-cfg");
  });

  it("the venv path shape matches the live handler exactly ($USER under home)", () => {
    // extraction.ts:347-355: join(homedir(),'.local','share',USER,'venv','bin','python3')
    const resolved = resolveExtractorCommand(io({ venvExists: true }));
    expect(resolved.python).toBe(
      join(HOME, ".local", "share", "nova-unit", "venv", "bin", "python3")
    );
  });

  it("resolution only — the resolver never spawns (no execution side effects)", () => {
    // The resolver is pure: with a non-existent home and no overrides it
    // still returns (falls through to "python3") instead of touching disk.
    const before = process.listeners("exit").length;
    const out = resolveExtractorCommand({
      env: {},
      home: "/definitely/not/here",
      existsSync: () => false,
      readFileSync: () => {
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      },
    });
    expect(out.python).toBe("python3");
    expect(process.listeners("exit").length).toBe(before);
  });
});
