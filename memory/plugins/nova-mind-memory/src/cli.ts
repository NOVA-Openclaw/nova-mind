/**
 * CLI for nova-mind-memory (C11a, nova-mind#430): `openclaw memory
 * status|search|index` through api.registerCli.
 *
 * HOST ROUTING (cited): src/cli/command-catalog.ts:661-679 — the
 * `["memory"]` command path carries
 * `policy: { configGuard: "validate", loadPlugins: "always",
 * pluginRegistry: { scope: "memory" } }`, so the MEMORY SLOT OWNER serves
 * the command; with the deployed config (slots.memory =
 * "nova-mind-memory", memory-core unloaded) that is THIS plugin.
 * `["memory","search"]` (:666-669) skips the config guard;
 * `["memory","status"]` (:671-676) validates only with --index/--fix.
 *
 * The registrar context (src/plugins/plugin-registration.types.ts:142-155
 * OpenClawPluginCliContext) hands us `program` (the Commander program),
 * config, workspaceDir and logger; the registrar type is
 * plugin-registration.types.ts:156.
 *
 * OUTPUT PARITY with memory-core's CLI
 * (extensions/memory-core/src/cli.ts):
 * - status (:156-163) — per-agent provider/backend health, "Provider …
 *   (selected memory slot)" labelling (cli-status.runtime.ts:182-191);
 *   ours reports the plugin identity + per-agent DB health.
 * - search (:178-197) — positional query or --query, --agent,
 *   --max-results, --json; missing query throws the same-shaped message
 *   (:197).  Hit lines mirror cli-search-output.ts:46-47
 *   (`score path:startLine-endLine` + muted snippet).
 * - index (:164-167) — for a DB-backed plugin this means: re-embed
 *   PENDING rows (nova_flush_notes persisted with a NULL embedding
 *   during an embedding outage — the only derivable, therefore stale,
 *   artifact; tsvector + ivfflat are live Postgres indices).  A bounded
 *   batch per run; a clean report when nothing is pending.
 *
 * NO SECRETS: never a DSN, host, or password in ANY output — including
 * error paths (the registry's status machine is already
 * operational-fields-only, agent-db.ts:118).  Per the C3 logging
 * convention database NAMES are excluded too: agents are printed by id,
 * counts by number.
 *
 * BOUNDED OUTPUT: status caps listed agents (CLI_AGENT_CAP); search caps
 * results (MAX_RESULTS_CAP); index caps the re-embed batch
 * (CLI_INDEX_BATCH).
 */

import type { AgentDbRegistry, AgentPoolLike } from "./agent-db.js";
import type { NormalizedPluginConfig } from "./config.js";
import { searchMemory } from "./search.js";
import { embedQuery } from "./embedding.js";
import { SUPPORTED_EMBEDDING_MODEL } from "./config.js";

/** Minimal structural Commander node the plugin codes against (the host
 * hands the real program; tests hand a capturing fake). */
export interface CliCommandNode {
  command(name: string): CliCommandNode;
  description(text: string): CliCommandNode;
  option(flags: string, description?: string): CliCommandNode;
  argument(name: string, description?: string): CliCommandNode;
  action(fn: (...args: unknown[]) => unknown): CliCommandNode;
}

/** Status lists at most this many agents (bounded output). */
export const CLI_AGENT_CAP = 20;
/** The index re-embed batch bound. */
export const CLI_INDEX_BATCH = 100;
/** Snippet length cap in search output. */
export const CLI_SNIPPET_CHARS = 160;

interface StatusLine {
  agentId: string;
  status: string;
  reason?: string;
  facts: number;
  lessons: number;
  embeddings: number;
  flushNotes: number;
  pendingEmbed: number;
}

/**
 * Classify an operational failure into a STABLE reason code (C12b-2 item 2):
 * CLI error paths emit these codes, NEVER raw driver err.message — a pg
 * driver message can carry topology ("connect ECONNREFUSED 127.0.0.1:5432")
 * or the USERNAME ("password authentication failed for user \"nova\""), so
 * even a sliced message is a leak.  Codes are matched on err.code /
 * err.name / message patterns; the message itself is never echoed.
 */
export function classifyCliError(err: unknown): string {
  const name = String((err as Error)?.name ?? "");
  if (name === "EmbeddingUnavailableError") return "embedding_unavailable";
  if (name === "EmbeddingModelMismatchError") return "embedding_model_mismatch";
  // #869 (TC-869-008): a REAL AgentDbRegistry converts driver failures into
  // its own typed errors — openForAgent's probe classifies ECONNREFUSED/
  // ETIMEDOUT into `unavailable: unreachable` and withAgent rethrows
  // AgentDatabaseUnavailableError, whose message carries only the stable
  // reason code (never the driver's topology).  Without these branches the
  // index/status actions classified the typed errors as internal_error —
  // the driver code was consumed by the probe.  Map by NAME (stable, ours)
  // and echo no detail: the reasons are codes, not driver messages.
  if (name === "AgentDatabaseUnavailableError") return "db_unreachable";
  if (name === "AgentDatabaseFailedClosedError") return "db_failed_closed";
  const code = String((err as { code?: unknown })?.code ?? "");
  const message = String((err as Error)?.message ?? "");
  if (code === "ECONNREFUSED" || message.includes("ECONNREFUSED")) {
    return "db_unreachable";
  }
  if (code === "EHOSTUNREACH" || code === "ENETUNREACH") return "db_unreachable";
  if (
    code === "ENOTFOUND" ||
    code === "EAI_AGAIN" ||
    message.includes("ENOTFOUND") ||
    message.includes("EAI_AGAIN")
  ) {
    return "db_host_unresolved";
  }
  if (code === "ETIMEDOUT") return "db_timeout";
  if (code === "ECONNRESET") return "db_connection_reset";
  if (code === "28P01" || /password authentication failed/i.test(message)) {
    return "db_auth_failed";
  }
  if (code === "3D000" || /database .* does not exist/i.test(message)) {
    return "db_missing";
  }
  return "internal_error";
}

/** Render one status line (no secrets: agent id + counts + status only). */
export function renderStatusLine(line: StatusLine): string {
  const base =
    `agent=${line.agentId} status=${line.status} ` +
    `facts=${line.facts} lessons=${line.lessons} ` +
    `embeddings=${line.embeddings} flush_notes=${line.flushNotes} ` +
    `pending_embed=${line.pendingEmbed}`;
  return line.reason ? `${base} reason=${line.reason}` : base;
}

/** One agent's status row (bounded counts; failures degrade, never throw). */
async function collectStatusLine(
  registry: AgentDbRegistry,
  agentId: string
): Promise<StatusLine> {
  const line: StatusLine = {
    agentId,
    status: "unavailable",
    facts: 0,
    lessons: 0,
    embeddings: 0,
    flushNotes: 0,
    pendingEmbed: 0,
  };
  try {
    const entry = await registry.openForAgent(agentId);
    line.status = entry.status === "ready" ? "ready" : String(entry.status);
    if (entry.status !== "ready") return line;
    await registry.withAgent(agentId, async (pool: AgentPoolLike) => {
      const scalar = async (sql: string): Promise<number> =>
        Number((await pool.query(sql)).rows?.[0]?.n ?? 0);
      line.facts = await scalar(`SELECT count(*)::int AS n FROM entity_facts`);
      line.lessons = await scalar(`SELECT count(*)::int AS n FROM lessons`);
      line.embeddings = await scalar(`SELECT count(*)::int AS n FROM memory_embeddings`);
      line.flushNotes = await scalar(`SELECT count(*)::int AS n FROM nova_flush_notes`);
      line.pendingEmbed = await scalar(
        `SELECT count(*)::int AS n FROM nova_flush_notes WHERE embedding IS NULL`
      );
    });
  } catch (err) {
    // Stable reason code only (classifyCliError): a raw driver message can
    // carry topology or the username — never echoed, even sliced.
    line.reason = classifyCliError(err);
  }
  return line;
}

/**
 * Re-embed pending flush notes (the index action's body): bounded batch,
 * one pass.  Returns the re-embedded count.  Throws only the embedding
 * client's own unavailability (the action reports it cleanly).
 */
export async function reembedPendingFlushNotes(params: {
  registry: AgentDbRegistry;
  agentId: string;
  batchLimit?: number;
  /** Injectable embedder (unit tests fake it; production is embedQuery). */
  deps?: { embedFn?: (text: string) => Promise<number[]> };
}): Promise<number> {
  const embedFn = params.deps?.embedFn ?? embedQuery;
  const limit = params.batchLimit ?? CLI_INDEX_BATCH;
  // CONCURRENCY (C12b-2 item 3, "advisory lock or comment why harmless"):
  // harmless WITHOUT a lock, by construction —
  // 1. The claim UPDATE below guards on `AND embedding IS NULL`, so two
  //    concurrent `openclaw memory index` runs can only ever RACE on
  //    compute, never on writes: the loser's UPDATE matches 0 rows and
  //    its work is discarded.  No double-write, no corruption, identical
  //    final state.
  // 2. Wasted compute is bounded by CLI_INDEX_BATCH (100) per run, and
  //    this is an operator-invoked CLI command, not a scheduler.
  // 3. A session-scoped advisory lock would be UNSOUND here, not merely
  //    unnecessary: withAgent hands the pg POOL, and each pool.query
  //    checks out its own connection — a lock acquired on one session
  //    would not serialize the batch's queries (which may run on other
  //    sessions), giving false mutual exclusion while the pool rotates
  //    connections.  The sweep's single-flight lock (sweep.ts) is
  //    correct because the sweep holds one transaction; this path does
  //    not, so the guarded UPDATE is the structural guard.
  const rows = await params.registry.withAgent(params.agentId, async (pool: AgentPoolLike) => {
    const result = await pool.query(
      `SELECT id, content FROM nova_flush_notes
       WHERE embedding IS NULL
       ORDER BY created_at ASC, id ASC LIMIT $1`,
      [limit]
    );
    return (result.rows ?? []) as Array<{ id: unknown; content: unknown }>;
  });
  let reembedded = 0;
  for (const row of rows) {
    const embedding = await embedFn(String(row.content ?? ""));
    await params.registry.withAgent(params.agentId, async (pool: AgentPoolLike) => {
      await pool.query(
        `UPDATE nova_flush_notes
         SET embedding = $2::vector, embedding_model = $3
         WHERE id = $1 AND embedding IS NULL`,
        [Number(row.id), JSON.stringify(embedding), SUPPORTED_EMBEDDING_MODEL]
      );
    });
    reembedded++;
  }
  return reembedded;
}

/** Register the `openclaw memory` command group on the host program.
 *
 * D13a (nova-mind#860, TC-430-017/018): user/JSON output goes to a real
 * STDOUT writer (default `process.stdout.write(line + "\n")`) — the
 * previous `api.logger.info` wiring wrote to STDERR under a "[plugins]"
 * prefix, leaving 0 bytes on stdout and breaking `| jq`.  `log` stays as
 * a legacy capture override (existing tests use it); production passes
 * neither and gets stdout.  Every action releases the registry's pooled
 * connections in a `finally` — the previous omission hung CLI exit for
 * OpenClaw's full 10s reaper window.
 */
export function registerMemoryCli(params: {
  program: CliCommandNode;
  config: NormalizedPluginConfig;
  registry: AgentDbRegistry;
  /** Legacy capture hook (tests); production output goes to stdout. */
  log?: (line: string) => void;
  /** D13a: injectable stdout writer; defaults to process.stdout. */
  stdout?: (line: string) => void;
}): void {
  const out =
    params.stdout ??
    params.log ??
    ((line: string) => process.stdout.write(line + "\n"));
  const registry = params.registry;
  const configured = Object.keys(params.config.agentDatabases);

  const memory = params.program.command("memory");
  memory.description("Inspect and search the nova-mind memory database");

  const status = memory.command("status");
  status.description("Show per-agent nova-mind database status");
  status.option("--agent <id>", "Limit to one agent id");
  status.option("--json", "Print machine-readable JSON");
  status.action(async (opts: { agent?: string; json?: boolean } = {}) => {
    try {
      const agents = (opts.agent ? [opts.agent] : configured).slice(0, CLI_AGENT_CAP);
      const lines: StatusLine[] = [];
      for (const agentId of agents) {
        lines.push(await collectStatusLine(registry, agentId));
      }
      if (opts.json) {
        out(JSON.stringify({ plugin: "nova-mind-memory", agents: lines }));
        return;
      }
      // Parity with cli-status.runtime.ts:182-191's provider labelling.
      out(`Provider nova-mind-memory (memory slot owner, pgvector)`);
      for (const line of lines) out(renderStatusLine(line));
      if (agents.length === 0) {
        out("no agents configured — set plugins.entries.nova-mind-memory.config.agentDatabases");
      }
    } finally {
      // D13a: never leave pooled connections for the CLI reaper to kill.
      await registry.closeAll();
    }
  });

  const search = memory.command("search");
  search.description("Search the nova-mind memory database (pgvector hybrid)");
  search.argument("[query]", "Search query");
  search.option("--query <text>", "Search query (alternative to positional argument)");
  search.option("--agent <id>", "Agent id (default: first configured agent)");
  search.option("--max-results <n>", "Max results (capped)");
  search.option("--json", "Print JSON");
  search.action(
    async (
      queryArg: string | undefined,
      opts: {
        query?: string;
        agent?: string;
        maxResults?: string;
        json?: boolean;
      } = {}
    ) => {
      // D13a: the whole action body — guards included — runs under the
      // finally, so even the missing-query rejection releases the
      // registry's pools.
      try {
      const query = opts.query ?? queryArg;
      if (!query) {
        // Parity with memory-core cli.ts:197's missing-query message shape.
        throw new Error(
          "Missing search query. Provide a positional query or use --query <text>."
        );
      }
      const agentId = opts.agent ?? configured[0];
      if (!agentId) {
        throw new Error("No agent configured — pass --agent <id>.");
      }
      const maxResults = Math.min(
        Math.max(1, Number(opts.maxResults ?? 10) || 10),
        50
      );
      const result = await searchMemory({
        registry,
        agentId,
        query,
        corpus: "memory",
        maxResults,
        config: params.config,
      });
      if (opts.json) {
        out(JSON.stringify({ plugin: "nova-mind-memory", results: result.results }));
        return;
      }
      for (const hit of result.results) {
        // Parity with cli-search-output.ts:46-47: score + path:lines + snippet.
        const snippet = String(hit.snippet ?? "").slice(0, CLI_SNIPPET_CHARS);
        out(
          `${hit.score.toFixed(3)} ${hit.path}:${hit.startLine}-${hit.endLine}` +
            (snippet ? ` — ${snippet}` : "")
        );
      }
      if (result.warning) out(`warning: ${result.warning}`);
    } finally {
      // D13a: never leave pooled connections for the CLI reaper to kill.
      await registry.closeAll();
    }
  }
);

  const index = memory.command("index");
  index.description("Re-embed pending flush notes (bounded batch)");
  index.option("--agent <id>", "Agent id (default: all configured agents)");
  index.option("--limit <n>", "Max rows per agent (capped)");
  index.action(
    async (
      opts: { agent?: string; limit?: string } = {}
    ) => {
      try {
        const agents = (opts.agent ? [opts.agent] : configured).slice(0, CLI_AGENT_CAP);
        const limit = Math.min(Math.max(1, Number(opts.limit ?? CLI_INDEX_BATCH) || CLI_INDEX_BATCH), CLI_INDEX_BATCH);
        for (const agentId of agents) {
          try {
            const n = await reembedPendingFlushNotes({
              registry,
              agentId,
              batchLimit: limit,
            });
            out(`agent=${agentId} reembedded=${n} (batch<=${limit})`);
          } catch (err) {
            // Clean failure: the pending rows simply stay pending; the output
            // carries the stable reason code only — never a DSN, a stack, or
            // a raw driver message (classifyCliError).
            out(`agent=${agentId} index skipped reason=${classifyCliError(err)}`);
          }
        }
        if (agents.length === 0) {
          out("no agents configured — nothing to index");
        }
      } finally {
        // D13a: never leave pooled connections for the CLI reaper to kill.
        await registry.closeAll();
      }
    }
  );
}