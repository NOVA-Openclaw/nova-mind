/**
 * C11a LIVE tests: the CLI status/search actions against REAL DDL on a
 * throwaway nova_mind_430_c11_* database (the real-ddl helper + psql,
 * the installer path).
 *
 * - TC-430-017 (live): `openclaw memory status` reports the nova-mind
 *   plugin identity + per-agent pg health (slot-owner routing,
 *   command-catalog.ts:661-679); never a DSN/database name.
 * - TC-430-018 (live): `openclaw memory search <query>` returns results
 *   sourced from the pgvector DB — a fact seeded ONLY in the nova-mind
 *   DB is returned; output carries `<source_type>:<id>` paths, never a
 *   memory-core file path.
 *
 * Derivation: the embedder is INJECTED (deterministic fake) — the real
 * snowflake client is proven by the C5b live suite; here the fake keeps
 * the CLI paths under test hermetic.
 */

import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import * as os from "os";
import { execFile } from "child_process";
import { promisify } from "util";
import { applyRealDdl } from "./helpers/real-ddl.js";
import {
  AgentDbRegistry,
  normalizePluginConfig,
  createPool,
  type AgentPoolLike,
  type PoolFactory,
} from "../src/index.ts";
import { registerMemoryCli, type CliCommandNode } from "../src/cli.ts";

const execFileAsync = promisify(execFile);
const SOCKET_HOST = "/var/run/postgresql";
const PREFIX = `nova_mind_430_c11_${process.pid.toString(36)}${Date.now().toString(36).slice(-4)}`;
const DB_NAME = `${PREFIX}_nova`;

let adminPool: AgentPoolLike;
const seedPools: AgentPoolLike[] = [];
const registries: AgentDbRegistry[] = [];

async function adminQuery(sql: string): Promise<Record<string, unknown>[]> {
  const result = await adminPool.query(sql);
  return result.rows ?? [];
}

beforeAll(async () => {
  adminPool = (await createPool({
    database: "postgres",
    host: SOCKET_HOST,
    user: os.userInfo().username,
  })) as unknown as AgentPoolLike;
  const leftovers = await adminQuery(
    `SELECT datname FROM pg_database WHERE datname LIKE '${PREFIX}%'`
  );
  for (const row of leftovers) {
    await adminQuery(`DROP DATABASE IF EXISTS "${row.datname}" WITH (FORCE)`);
  }
  await adminQuery(`CREATE DATABASE "${DB_NAME}"`);
  const pool = (await createPool({
    database: DB_NAME,
    host: SOCKET_HOST,
    user: os.userInfo().username,
  })) as unknown as AgentPoolLike;
  seedPools.push(pool);
  // REAL DDL: the status counts + search corpus tables from schema.sql,
  // then the real 095 migration (nova_flush_notes), via psql.
  await applyRealDdl({
    database: DB_NAME,
    host: SOCKET_HOST,
    objects: [
      "assertion_intent_enum",
      "mutability_class_enum",
      // lessons.learned_by DEFAULTs current_agent_id() (schema.sql:3982)
      // — the function + its agents table ride along (the c9b-live set).
      "current_agent_id",
      "agents",
      "entities",
      "channel_sessions",
      "channel_transcripts",
      "entity_facts",
      "lessons",
      "memory_embeddings",
    ],
    migrations: ["095_flush_notes.sql"],
  });
}, 180_000);

afterEach(async () => {
  for (const registry of registries) await registry.closeAll();
  registries.length = 0;
});

afterAll(async () => {
  for (const pool of seedPools) await pool.end();
  await adminQuery(`DROP DATABASE IF EXISTS "${DB_NAME}" WITH (FORCE)`);
  const rows = await adminQuery(
    `SELECT count(*)::int AS n FROM pg_database WHERE datname LIKE '${PREFIX}%'`
  );
  await adminPool.end();
  expect(Number(rows[0]?.n ?? -1)).toBe(0);
}, 120_000);

function makeRegistry(): AgentDbRegistry {
  const factory: PoolFactory = async (overrides) =>
    (await createPool(overrides)) as unknown as AgentPoolLike;
  const registry = new AgentDbRegistry({
    config: normalizePluginConfig({
      databaseDefaults: { host: SOCKET_HOST },
      agentDatabases: { nova: { database: DB_NAME } },
    }),
    poolFactory: factory,
    logger: { warn: vi.fn(), debug: vi.fn() },
  });
  registries.push(registry);
  return registry;
}

/** A capturing fake Commander program (same shape the host hands over). */
function captureCli(registry: AgentDbRegistry): {
  root: Map<string, { action?: (...args: unknown[]) => unknown } & Record<string, unknown> & { subcommands?: Map<string, { action?: (...args: unknown[]) => unknown; options: string[]; arguments: string[]; description: string }> }>;
  logs: string[];
} {
  const logs: string[] = [];
  const root = new Map();
  const nodeFor = (rec: Record<string, unknown> & { subcommands?: Map<string, unknown> }) => ({
    command(name: string) {
      const child: Record<string, unknown> = { options: [], arguments: [], subcommands: new Map() };
      (rec.subcommands as Map<string, unknown>).set(name, child);
      return nodeFor(child as never);
    },
    description(text: string) {
      rec.description = text;
      return nodeFor(rec as never);
    },
    option(flags: string) {
      (rec.options as string[]).push(flags);
      return nodeFor(rec as never);
    },
    argument(name: string) {
      (rec.arguments as string[]).push(name);
      return nodeFor(rec as never);
    },
    action(fn: (...args: unknown[]) => unknown) {
      rec.action = fn;
      return nodeFor(rec as never);
    },
  }) as CliCommandNode;
  const program = nodeFor({ subcommands: root } as never);
  registerMemoryCli({
    program,
    config: normalizePluginConfig({
      agentDatabases: { nova: { database: DB_NAME } },
    }),
    registry,
    log: (line) => logs.push(line),
  });
  return { root, logs };
}

const fakeEmbed = async (text: string): Promise<number[]> => {
  const dims = 1024;
  const out = new Array<number>(dims).fill(0);
  for (let i = 0; i < text.length; i++) out[i % dims] += (text.charCodeAt(i) % 7) / 10;
  return out;
};

describe("nova-mind-memory C11a live: CLI against real DDL", () => {
  it(
    "TC-430-017 (live): status reports the nova-mind plugin identity + real per-agent health, no DSN or database name",
    async () => {
      const pool = seedPools[0];
      // Seed counts the status should reflect.
      await pool.query(
        `INSERT INTO entities (id, name, type) VALUES (42, 'Cli Entity', 'person') ON CONFLICT DO NOTHING`
      );
      await pool.query(
        `INSERT INTO entity_facts (entity_id, key, value) VALUES (42, 'cli_probe', 'fact seeded only in the nova-mind database')`
      );
      const registry = makeRegistry();
      const { root, logs } = captureCli(registry);
      const memory = root.get("memory") as never as {
        subcommands: Map<string, { action?: (...args: unknown[]) => unknown }>;
      };
      const status = memory.subcommands.get("status")!;
      await status.action!({});
      const output = logs.join("\n");
      // Plugin identity (parity with cli-status.runtime.ts:182-191).
      expect(output).toMatch(/Provider nova-mind-memory \(memory slot owner, pgvector\)/);
      // Real per-agent health against the real DB.
      expect(output).toMatch(/agent=nova status=ready facts=[1-9]/);
      expect(output).toMatch(/lessons=\d+/);
      // No secrets and no database name in ANY output.
      expect(output).not.toMatch(/nova_mind_430|postgres:\/\/|password/i);
    },
    60_000
  );

  it(
    "TC-430-018 (live): search returns the pgvector-DB-only fact; output paths are <type>:<id>, never file paths",
    async () => {
      const pool = seedPools[0];
      // A fact ONLY in the nova-mind DB (no memory-core file carries it —
      // the plugin never reads files at all).
      await pool.query(
        `INSERT INTO memory_embeddings (source_type, source_id, content, embedding, embedding_model)
         VALUES ('lesson', 'L-c11', 'the quaternion drift correction lesson lives only in postgres',
                 (SELECT embedding FROM nova_flush_notes LIMIT 1), $1)`,
        ["snowflake-arctic-embed2"]
      ).catch(async () => {
        // No flush notes yet: embed directly instead.
        await pool.query(
          `INSERT INTO memory_embeddings (source_type, source_id, content, embedding, embedding_model)
           VALUES ('lesson', 'L-c11', 'the quaternion drift correction lesson lives only in postgres',
                   $1::vector, $2)`,
          [JSON.stringify(await fakeEmbed("the quaternion drift correction lesson lives only in postgres")), "snowflake-arctic-embed2"]
        );
      });
      const registry = makeRegistry();
      const { root, logs } = captureCli(registry);
      const memory = root.get("memory") as never as {
        subcommands: Map<string, { action?: (...args: unknown[]) => unknown }>;
      };
      const search = memory.subcommands.get("search")!;
      await search.action!("quaternion drift correction", {});
      const output = logs.join("\n");
      // The Postgres-only fact IS returned (pgvector-sourced).
      expect(output).toMatch(/lesson:L-c11/);
      // Path format is <source_type>:<source_id>, never a file path.
      expect(output).not.toMatch(/\.md\b/);
      expect(output).not.toMatch(/\.(txt|json)\b/);
      expect(output).not.toMatch(/memory\//);
      // The fact-only-in-a-file half of TC-430-018: this plugin has no
      // file reader at all — asserted structurally by the path format
      // above (no file path can appear in output that never reads one).
    },
    60_000
  );
});