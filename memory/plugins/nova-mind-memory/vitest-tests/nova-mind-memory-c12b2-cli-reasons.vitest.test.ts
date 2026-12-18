/**
 * nova-mind-memory C12b-2 item 2 unit tests: CLI error paths emit STABLE
 * REASON CODES, never raw driver err.message.
 *
 * Rationale (C12b-2 ruling): a pg driver message carries topology
 * ("connect ECONNREFUSED 127.0.0.1:5432") or the USERNAME ('password
 * authentication failed for user "nova"') — a sliced message is still a
 * leak.  These fixtures drive the REAL registerMemoryCli status + index
 * actions against a fake registry whose failures carry the verbatim
 * driver error shapes; the output must contain the code and must NOT
 * contain the raw message fragments.
 *
 * Driver error shapes cited from real captures:
 * - ECONNREFUSED: Error with .code "ECONNREFUSED", message
 *   "connect ECONNREFUSED 127.0.0.1:5432" (node net + pg).
 * - auth failure: pg wraps server error 28P01 as
 *   'password authentication failed for user "nova"' with .code "28P01".
 */

import { describe, it, expect, vi } from "vitest";
import { classifyCliError, registerMemoryCli } from "../src/cli.ts";
import type { CliCommandNode } from "../src/cli.ts";
import { normalizePluginConfig } from "../src/config.ts";

/** Verbatim-shaped ECONNREFUSED fixture (topology-bearing). */
function econnRefused(): Error & { code: string } {
  const err = new Error("connect ECONNREFUSED 127.0.0.1:5432") as Error & {
    code: string;
  };
  err.code = "ECONNREFUSED";
  return err;
}

/** Verbatim-shaped pg auth-failure fixture (username-bearing). */
function authFailure(): Error & { code: string } {
  const err = new Error(
    'password authentication failed for user "nova"'
  ) as Error & { code: string };
  err.code = "28P01";
  return err;
}

describe("C12b-2 item 2: classifyCliError — stable reason codes", () => {
  it("maps the verbatim ECONNREFUSED driver shape to db_unreachable", () => {
    expect(classifyCliError(econnRefused())).toBe("db_unreachable");
  });

  it("maps the verbatim 28P01 auth-failure shape to db_auth_failed", () => {
    expect(classifyCliError(authFailure())).toBe("db_auth_failed");
  });

  it("maps message-only variants (no .code) by pattern, not echo", () => {
    expect(
      classifyCliError(new Error("Error: connect ECONNREFUSED 127.0.0.1:5433"))
    ).toBe("db_unreachable");
    expect(
      classifyCliError(new Error('password authentication failed for user "someone"'))
    ).toBe("db_auth_failed");
  });

  it("maps other operational shapes without ever echoing content", () => {
    expect(classifyCliError(new Error("getaddrinfo ENOTFOUND db.internal"))).toBe(
      "db_host_unresolved"
    );
    expect(
      classifyCliError(new Error('database "nova_mind_430_x" does not exist'))
    ).toBe("db_missing");
    expect(classifyCliError(new Error("totally unknown shape"))).toBe(
      "internal_error"
    );
  });

  it("recognizes the embedding service's own unavailable error", () => {
    const err = new Error(
      "[nova-mind-memory] embedding service unavailable: fetch failed"
    ) as Error & { name?: string };
    err.name = "EmbeddingUnavailableError";
    expect(classifyCliError(err)).toBe("embedding_unavailable");
  });
});

/** Capturing fake Commander node: records actions, collects log lines. */
function makeFakeProgram(): {
  program: CliCommandNode;
  actions: Map<string, (...args: unknown[]) => unknown>;
  logs: string[];
} {
  const actions = new Map<string, (...args: unknown[]) => unknown>();
  const logs: string[] = [];
  const node = (): CliCommandNode => ({
    command() {
      return node();
    },
    description() {
      return node();
    },
    option() {
      return node();
    },
    argument() {
      return node();
    },
    action(fn) {
      // Keyed later by registration order; the suite calls each recorded
      // action explicitly through this map.
      actions.set(`a${actions.size}`, fn);
      return node();
    },
  });
  return { program: node(), actions, logs };
}

/** Registry fake whose every operation fails with the given driver error.
 * D13a (nova-mind#860, disclosed): closeAll added — the REAL registry has
 * had it since C3, and the CLI actions now release pools in a finally;
 * the stale fake (openForAgent/withAgent only) threw on closeAll. */
function failingRegistry(err: Error): unknown {
  return {
    openForAgent: vi.fn(async () => {
      throw err;
    }),
    withAgent: vi.fn(async () => {
      throw err;
    }),
    closeAll: vi.fn(async () => undefined),
  };
}

const CONFIG = normalizePluginConfig({
  agentDatabases: { "agent-x": { database: "nova_mind_430_fixture" } },
});

describe("C12b-2 item 2: real CLI actions emit codes, never raw messages", () => {
  it("status: ECONNREFUSED fixture → reason=db_unreachable, no topology echo", async () => {
    const { program, actions, logs } = makeFakeProgram();
    registerMemoryCli({
      program,
      config: CONFIG,
      registry: failingRegistry(econnRefused()) as never,
      log: (line: string) => logs.push(line),
    });
    // Registration order: [0]=status, [1]=search, [2]=index.
    const statusAction = actions.get("a0") as unknown as (opts?: unknown) => Promise<void>;
    await statusAction({ agent: "agent-x" });
    const rendered = logs.join("\n");
    expect(rendered).toContain("reason=db_unreachable");
    expect(rendered).not.toContain("127.0.0.1");
    expect(rendered).not.toContain("ECONNREFUSED");
    expect(rendered).not.toContain("5432");
  });

  it("status (json): auth-failure fixture → reason=db_auth_failed, no username echo", async () => {
    const { program, actions, logs } = makeFakeProgram();
    registerMemoryCli({
      program,
      config: CONFIG,
      registry: failingRegistry(authFailure()) as never,
      log: (line: string) => logs.push(line),
    });
    const statusAction = actions.get("a0") as unknown as (opts?: unknown) => Promise<void>;
    await statusAction({ agent: "agent-x", json: true });
    const rendered = logs.join("\n");
    expect(rendered).toContain('"reason":"db_auth_failed"');
    expect(rendered).not.toContain('"nova"');
    expect(rendered).not.toContain("password");
  });

  it("index: ECONNREFUSED fixture → skip line carries the code, not the message", async () => {
    const { program, actions, logs } = makeFakeProgram();
    registerMemoryCli({
      program,
      config: CONFIG,
      registry: failingRegistry(econnRefused()) as never,
      log: (line: string) => logs.push(line),
    });
    const indexAction = actions.get("a2") as unknown as (opts?: unknown) => Promise<void>;
    await indexAction({});
    const rendered = logs.join("\n");
    expect(rendered).toContain("index skipped reason=db_unreachable");
    expect(rendered).not.toContain("127.0.0.1");
    expect(rendered).not.toContain("ECONNREFUSED");
  });

  it("index: auth-failure fixture → reason=db_auth_failed, no username echo", async () => {
    const { program, actions, logs } = makeFakeProgram();
    registerMemoryCli({
      program,
      config: CONFIG,
      registry: failingRegistry(authFailure()) as never,
      log: (line: string) => logs.push(line),
    });
    const indexAction = actions.get("a2") as unknown as (opts?: unknown) => Promise<void>;
    await indexAction({});
    const rendered = logs.join("\n");
    expect(rendered).toContain("index skipped reason=db_auth_failed");
    expect(rendered).not.toContain('"nova"');
    expect(rendered).not.toContain("password");
  });
});
