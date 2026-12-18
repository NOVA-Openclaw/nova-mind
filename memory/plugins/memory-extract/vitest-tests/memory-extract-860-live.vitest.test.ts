/**
 * nova-mind-memory #860 LIVE tests (SE #1509 fix loop, Batch S2):
 * D7 (TC-430-068) and D10 (TC-430-070/071) against REAL PostgreSQL on a
 * throwaway nova_mind_430_me860_* database with the REAL DDL
 * (memory/migrations/067 channel tables + 085/086 extraction_failures)
 * plus migration 098 (widened failure-reason CHECK).
 *
 * Mock discipline: ONLY the Python extractor's `spawn` is mocked —
 * `execFile("psql", ...)` stays REAL (partial child_process mock), so every
 * INSERT/ON CONFLICT/CHECK constraint in these tests runs against real
 * PostgreSQL, exactly the staging failure mode.
 *
 * Safety: throwaway nova_mind_430_* databases only; created per run,
 * dropped in afterAll; zero touches of nova_memory/peer DBs/agent_chat.
 */

import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { execFileSync } from "child_process";
import { readFileSync, writeFileSync, rmSync } from "fs";

// Partial mock: real execFile (psql), mocked spawn (the Python extractor).
vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("child_process")>();
  return {
    ...actual,
    spawn: vi.fn(),
  };
});

import { spawn } from "child_process";
import register, { setModuleLogger } from "../src/index.ts";

const SOCKET_HOST = "/var/run/postgresql";
const RAND = `${process.pid.toString(36)}${Date.now().toString(36).slice(-4)}`;
// Owner (name minus _memory) must equal the session-key agent for the
// cross-peer guard; suffix _memory is resolveMemoryDatabase's requirement.
const DB_NAME = `nova_mind_430_me860_${RAND}_memory`;
const SESSION_AGENT = `nova_mind_430_me860_${RAND}`;
const SESSION_KEY = `agent:${SESSION_AGENT}:discord:channel:1505455671452369066`;
const PROVIDER = "discord";
const CHAT_ID = "channel:1505454635231445112";

const REPO_ROOT = "../../..";

function psqlFile(db: string, file: string): void {
  execFileSync(
    "psql",
    ["-h", SOCKET_HOST, "-d", db, "-v", "ON_ERROR_STOP=1", "-f", file],
    { stdio: ["ignore", "pipe", "pipe"] }
  );
}

function psql(db: string, sql: string): string {
  return execFileSync("psql", ["-h", SOCKET_HOST, "-d", db, "-t", "-A", "-c", sql], {
    encoding: "utf8",
  });
}

function makeSuccessfulChild(): unknown {
  return {
    stdin: { write: vi.fn(), end: vi.fn() },
    stdout: { on: vi.fn() },
    stderr: { on: vi.fn() },
    kill: vi.fn(),
    killed: false,
    on: vi.fn((event: string, handler: (code: number, signal: unknown) => void) => {
      if (event === "close") handler(0, null);
    }),
  };
}

function makeApi(): {
  handlers: Record<string, (event: unknown, ctx: unknown) => Promise<unknown>>;
} {
  const handlers: Record<string, (event: unknown, ctx: unknown) => Promise<unknown>> = {};
  register({
    logger: { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined },
    pluginConfig: { extraction: { apiKey: "sk-test" } },
    on(hook: string, handler: (event: unknown, ctx: unknown) => Promise<unknown>) {
      handlers[hook] = handler;
    },
  } as never);
  return { handlers };
}

setModuleLogger({
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
});

beforeAll(() => {
  // Throwaway database only.
  execFileSync("psql", ["-h", SOCKET_HOST, "-d", "postgres", "-c", `CREATE DATABASE ${DB_NAME}`], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  // REAL DDL: the minimal REAL base slice 067 needs (entities, from
  // database/schema.sql), then channel tables (067) + extraction_failures
  // with the PRE-098 CHECK (085 + 086), then the 098 widening under test.
  const BASE_DDL = `/tmp/nmm860-base-${RAND}.sql`;
  const schema = readFileSync(`${REPO_ROOT}/database/schema.sql`, "utf8");
  // REAL schema.sql slices, in dependency order: enum types, entities,
  // channel tables, then entity_facts (its channel FK columns resolve only
  // after the channel tables exist).
  const sliceType = (name: string): string => {
    const start = schema.indexOf(`CREATE TYPE ${name} AS ENUM (`);
    const end = schema.indexOf(");", start);
    return schema.slice(start, end + 2) + ";";
  };
  const sliceTable = (name: string): string => {
    const start = schema.indexOf(`CREATE TABLE IF NOT EXISTS ${name} (`);
    const end = schema.indexOf(");", start);
    return schema.slice(start, end + 2) + ";";
  };
  const sliceStmt = (needle: string): string => {
    const start = schema.indexOf(needle);
    const end = schema.indexOf(";", start);
    return schema.slice(start, end + 1);
  };
  writeFileSync(
    BASE_DDL,
    [
      sliceType("assertion_intent_enum"),
      sliceType("mutability_class_enum"),
      sliceTable("entities"),
      sliceTable("channel_sessions"),
      sliceTable("channel_transcripts"),
      // The UNIQUE indexes the plugin's ON CONFLICT clauses target (the
      // dedupe semantics under test): provider/chat session identity and
      // (session_id, external_message_id) transcripts.
      sliceStmt("CREATE UNIQUE INDEX IF NOT EXISTS idx_channel_sessions_provider_chat"),
      sliceStmt("CREATE UNIQUE INDEX IF NOT EXISTS idx_channel_transcripts_provider_msg"),
      sliceTable("entity_facts"),
    ].join("\n\n") + "\n"
  );
  psqlFile(DB_NAME, BASE_DDL);
  rmSync(BASE_DDL);
  // Real migrations: 085/086 create extraction_failures with the PRE-098
  // CHECK (the staging failure mode), then 098 widens it — proving 098
  // upgrades an old-check database.
  psqlFile(DB_NAME, `${REPO_ROOT}/memory/migrations/085_extraction_failures.sql`);
  psqlFile(DB_NAME, `${REPO_ROOT}/memory/migrations/086_extraction_failures_json_parse_failure.sql`);
  psqlFile(
    DB_NAME,
    `${REPO_ROOT}/memory/plugins/nova-mind-memory/database/migrations/098_extraction_failures_outbound_send_failed.sql`
  );
  // Route the plugin's real psql calls at the throwaway DB.
  process.env.PGDATABASE = DB_NAME;
  process.env.PGHOST = SOCKET_HOST;
  process.env.PGUSER = "nova";
});

afterAll(() => {
  delete process.env.PGDATABASE;
  delete process.env.PGHOST;
  delete process.env.PGUSER;
  execFileSync("psql", ["-h", SOCKET_HOST, "-d", "postgres", "-c", `DROP DATABASE IF EXISTS ${DB_NAME}`], {
    stdio: ["ignore", "pipe", "pipe"],
  });
});

describe("nova-mind#860 live: D7 + D10 against real DDL on a throwaway DB", () => {
  it(
    "D7 (TC-430-068): a failed outbound send dead-letters with reason='outbound_send_failed' AND status='unreplayable'",
    async () => {
      const { handlers } = makeApi();
      vi.mocked(spawn).mockImplementation(() => makeSuccessfulChild() as never);

      await handlers.message_sent(
        {
          to: CHAT_ID,
          content: "This delivery failed and must never become an assistant row.",
          success: false,
          error: "gateway send error",
          messageId: "d7-live-failed-1",
          sessionKey: SESSION_KEY,
        },
        {
          channelId: PROVIDER,
          accountId: "default",
          conversationId: CHAT_ID,
          sessionKey: SESSION_KEY,
        }
      );

      // Exactly one dead-letter row, with the widened reason and the
      // unreplayable status (never fed to the inbound extractor).
      const failures = psql(
        DB_NAME,
        "SELECT failure_reason, status FROM extraction_failures WHERE failure_reason = 'outbound_send_failed'"
      ).trim();
      expect(failures).toBe("outbound_send_failed|unreplayable");

      // And zero assistant rows anywhere — a failed send is not a message.
      const assistants = psql(
        DB_NAME,
        "SELECT count(*)::int FROM channel_transcripts WHERE role = 'assistant'"
      ).trim();
      expect(assistants).toBe("0");
    },
    60_000
  );

  it(
    "D10 (TC-430-070/071, outbound): 2 unique + 1 duplicate retry => 2 transcript rows AND message_count == 2",
    async () => {
      const { handlers } = makeApi();
      vi.mocked(spawn).mockImplementation(() => makeSuccessfulChild() as never);

      for (let i = 0; i < 2; i++) {
        await handlers.message_sent(
          {
            to: CHAT_ID,
            content: `D10 live outbound message ${i}.`,
            success: true,
            messageId: `d10-out-${i}`,
            sessionKey: SESSION_KEY,
          },
          {
            channelId: PROVIDER,
            accountId: "default",
            conversationId: CHAT_ID,
            sessionKey: SESSION_KEY,
          }
        );
      }
      // Retried delivery of message 0 — MUST NOT increment message_count.
      await handlers.message_sent(
        {
          to: CHAT_ID,
          content: "D10 live outbound message 0. (retry payload)",
          success: true,
          messageId: "d10-out-0",
          sessionKey: SESSION_KEY,
        },
        {
          channelId: PROVIDER,
          accountId: "default",
          conversationId: CHAT_ID,
          sessionKey: SESSION_KEY,
        }
      );

      const rows = psql(DB_NAME, "SELECT count(*)::int FROM channel_transcripts WHERE role = 'assistant'").trim();
      expect(rows).toBe("2");
      const count = psql(
        DB_NAME,
        `SELECT message_count::int FROM channel_sessions WHERE session_key = '${SESSION_KEY}'`
      ).trim();
      expect(count).toBe("2");
    },
    60_000
  );

  it(
    "D10 (inbound): 2 unique + 1 duplicate retry => 2 transcript rows AND message_count == 2 (retry never inflates)",
    async () => {
      const { handlers } = makeApi();
      vi.mocked(spawn).mockImplementation(() => makeSuccessfulChild() as never);

      const received = async (id: string) => {
        await handlers.message_received(
          {
            from: "Druidian",
            content: `D10 live inbound message ${id}.`,
            messageId: id,
            senderId: "330189773371080716",
            metadata: { provider: PROVIDER, isGroup: true },
          },
          {
            channelId: PROVIDER,
            conversationId: CHAT_ID,
            sessionKey: SESSION_KEY,
            senderId: "330189773371080716",
          }
        );
      };
      await received("d10-in-0");
      await received("d10-in-1");
      await received("d10-in-0"); // duplicate retry

      const rows = psql(DB_NAME, "SELECT count(*)::int FROM channel_transcripts WHERE role = 'user'").trim();
      expect(rows).toBe("2");
      const count = psql(
        DB_NAME,
        `SELECT message_count::int FROM channel_sessions WHERE session_key = '${SESSION_KEY}'`
      ).trim();
      expect(count).toBe("4"); // 2 outbound (previous test) + 2 inbound
    },
    60_000
  );
});