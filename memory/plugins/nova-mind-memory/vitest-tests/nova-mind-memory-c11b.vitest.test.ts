/**
 * nova-mind-memory C11b unit tests: promptBuilder fidelity
 * (TC-430-128/129/130) + the /learn generic-remedy regression
 * (TC-430-131).
 *
 * promptBuilder contract: the host consumer is
 * src/plugins/memory-state.ts:271-289 buildSynchronousMemoryPromptSection
 * (the SLOT OWNER's capability.promptBuilder(params) with
 * `availableTools: Set<string>`), compared against memory-core's
 * extensions/memory-core/src/memory-tool-contract.ts
 * buildMemoryPromptSection — including its
 * `if (!hasMemorySearch && !hasMemoryGet) return [];` early-exit.
 *
 * /learn: registry-contribution-types.ts:346 LearnMedium = "skills" |
 * "memory"; :369-412 LearnContribution.  TC-430-131 (Step-4 Round-1 Q8
 * ruling): v1 registers NO LearnContribution — the host's generic
 * remedy text serves `medium=memory`, never an error.
 */

import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";
import register from "../src/index.ts";
import { buildPromptSection } from "../src/capability.ts";
import type { PluginApi } from "../src/plugin-types.ts";
import type { MemoryPromptSectionParams } from "../src/plugin-types.ts";

function params(availableTools: string[]): MemoryPromptSectionParams {
  return {
    availableTools: new Set(availableTools),
    citationsMode: "inline",
    agentId: "nova",
    agentSessionKey: "agent:nova:main",
    sandboxed: false,
    projectKey: undefined,
  } as unknown as MemoryPromptSectionParams;
}

describe("nova-mind-memory C11b: promptBuilder fidelity (TC-430-128/129/130)", () => {
  it("TC-430-128: the ## Memory Recall section is present with the tools, absent without them", () => {
    const withTools = buildPromptSection(params(["memory_search", "memory_get"]));
    expect(withTools.length).toBeGreaterThan(0);
    expect(withTools[0]).toBe("## Memory Recall");

    // The early-exit parity with memory-core's buildMemoryPromptSection
    // (`if (!hasMemorySearch && !hasMemoryGet) return [];`).
    expect(buildPromptSection(params([]))).toEqual([]);
    expect(buildPromptSection(params(["read", "write"]))).toEqual([]);
  });

  it("TC-430-129: guidance names exactly memory_search/memory_get and is genuinely parameterized by availableTools", () => {
    const both = buildPromptSection(params(["memory_search", "memory_get"])).join("\n");
    expect(both).toContain("memory_search");
    expect(both).toContain("memory_get");
    // No alternate provider convention (memory-lancedb's names).
    expect(both).not.toMatch(/memory_recall|memory_store|memory_forget/);

    // Toggle one tool off -> the guidance text CHANGES (genuine
    // parameterization, not a static string).
    const searchOnly = buildPromptSection(params(["memory_search"])).join("\n");
    expect(searchOnly).toContain("memory_search");
    expect(searchOnly).not.toContain("Use memory_get");
    const getOnly = buildPromptSection(params(["memory_get"])).join("\n");
    expect(getOnly).toContain("memory_get");
    expect(getOnly).not.toContain("Use memory_search");
    expect(searchOnly).not.toBe(both);
    expect(getOnly).not.toBe(both);
  });

  it("TC-430-130: NO memory-core file/line-range phrasing; memory_get guidance describes THIS plugin's addressing", () => {
    const text = buildPromptSection(params(["memory_search", "memory_get"])).join("\n");
    // The banned memory-core-specific strings (TC-430-130's exact list).
    expect(text).not.toContain("MEMORY.md");
    expect(text).not.toContain("USER.md");
    expect(text).not.toContain("Markdown files");
    expect(text).not.toMatch(/under memory\//);
    // memory_get guidance reflects OUR addressing model — the path
    // memory_search returned (<source_type>:<id>, TC-430-095) — not a
    // markdown-file line-range excerpt.
    expect(text).toMatch(/memory_get[^.]*path memory_search returned/);
    expect(text).not.toMatch(/pull only the needed lines/i);
    expect(text).not.toMatch(/\d+-\d+ lines?/);
  });

  it("TC-430-015 (prompt builder key): register() wires buildPromptSection as the capability's promptBuilder", () => {
    const captured: { promptBuilder?: unknown } = {};
    const api = {
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      pluginConfig: {},
      registerMemoryCapability: (capability: { promptBuilder?: unknown }) => {
        captured.promptBuilder = capability.promptBuilder;
      },
      registerTool: vi.fn(),
      registerService: vi.fn(),
      registerCommand: vi.fn(),
      registerCli: vi.fn(),
      on: vi.fn(),
    } as unknown as PluginApi;
    register(api);
    expect(captured.promptBuilder).toBe(buildPromptSection);
  });
});

describe("nova-mind-memory C11b: /learn medium=memory (TC-430-131)", () => {
  it("register() registers NO LearnContribution — the host's generic remedy serves medium=memory", () => {
    // TC-430-131 (Step-4 Round-1 Q8 ruling): v1 does not register a
    // LearnContribution for the memory medium.  The host's /learn router
    // (registry-contribution-types.ts:369-412 LearnContribution; :346
    // LearnMedium = "skills" | "memory") shows its GENERIC fallback remedy
    // when no plugin claims a medium — with none registered, medium=memory
    // degrades to that text, never an error and never wording that implies
    // memory-core is active.
    const learnRegistrations: unknown[] = [];
    const api = {
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      pluginConfig: {},
      registerMemoryCapability: vi.fn(),
      registerTool: vi.fn(),
      registerService: vi.fn(),
      registerCommand: vi.fn(),
      registerCli: vi.fn(),
      on: vi.fn(),
      // If the host ever hands a learn-contribution surface, capture it —
      // the assertion is that it is NEVER called by this plugin.
      registerLearnContribution: (contribution: unknown) => {
        learnRegistrations.push(contribution);
      },
    } as unknown as PluginApi;
    expect(() => register(api)).not.toThrow();
    expect(learnRegistrations.length).toBe(0);
  });

  it("the manifest declares no learn surface — cliCommands only (consistency with TC-430-001)", () => {
    const manifest = JSON.parse(
      readFileSync(join(import.meta.dirname, "..", "openclaw.plugin.json"), "utf8")
    ) as Record<string, unknown>;
    expect(manifest.kind).toBe("memory");
    const keys = Object.keys(manifest);
    // No learn-contribution declaration surface exists in the manifest.
    expect(keys.some((k) => /learn/i.test(k))).toBe(false);
  });
});