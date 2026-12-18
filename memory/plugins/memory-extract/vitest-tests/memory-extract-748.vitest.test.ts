import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, readFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

/**
 * Outbound-capture tests for nova-mind#748 (SE #1509 C1).
 *
 * Covers TC-430-065..072 from tests/TEST-CASES-ISSUE-430.md (Area 9) at the
 * handler level: the full gateway-boot integration variants of these tests
 * land with the C12/C13 dual-run harness.  Also asserts #748 item 3:
 * outbound rows are never fed to the extractor.
 *
 * Fixture-value derivations (all literals explained):
 * - "nova_memory" — canonical NOVA memory DB name pattern (house convention,
 *   also used by the #716 suite); paired with session keys under
 *   agent:nova:* so the cross-peer guard passes without a pg_database probe.
 * - provider "discord" / chat "1505455671452369066" — the real #system-design
 *   Discord channel from the #748 defect report, used so the fixture matches
 *   production identity shapes exactly.
 * - messageId "discord-msg-748-a"/"-b" — synthetic platform ids standing in
 *   for the external_message_id the host reports after delivery.
 * - N=3 inbound / M=2 outbound in the message_count test — TC-430-071
 *   specifies "N inbound and M outbound" with N+M asserted; 3 and 2 are the
 *   smallest values that prove both paths contribute (>1 each) without
 *   doubling runtime.
 * - 65535 — TEXT-column safe cap reused from the inbound path (matches the
 *   existing contentSnippet cap in extraction.ts).
 * - "msg-tool-748" — synthetic id for the message-tool send variant
 *   (TC-430-066 reproduces the #game-design 09:38Z false-resume scenario,
 *   where a reply sent via the message tool produced no assistant row).
 * - "' OR '1'='1" — a quote-payload proving SQL escaping of content; if the
 *   escaping regressed, the emitted SQL would break the fake parser (and a
 *   real DB would see injection), so the test fails loudly either way.
 */

vi.mock("child_process", () => ({
  spawn: vi.fn(),
  execFile: vi.fn(),
}));

import { spawn, execFile } from "child_process";
import register, {
  buildOutboundEvent,
  resetForTests,
  getOutboundCounters,
  getSessionCounters,
  type PluginLogger,
} from "../src/index.ts";

interface FakeApi {
  logger: PluginLogger;
  pluginConfig: Record<string, unknown>;
  handlers: Record<string, any>;
  on: (hook: string, handler: any) => void;
}

function makeHomeDir(): string {
  return mkdtempSync(join(tmpdir(), "memory-extract-748-"));
}

function makePostgresConfig(homeDir: string, database: string): void {
  const dir = join(homeDir, ".openclaw");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "postgres.json"), JSON.stringify({ database }));
}

function cleanupHomeDir(homeDir: string): void {
  try {
    rmSync(homeDir, { recursive: true, force: true });
  } catch {}
}

function makeMockLogger(): PluginLogger {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
}

function makeSuccessfulChild(): any {
  return {
    stdin: { write: vi.fn(), end: vi.fn() },
    stdout: { on: vi.fn() },
    stderr: { on: vi.fn() },
    kill: vi.fn(),
    killed: false,
    on: vi.fn((event: string, handler: any) => {
      if (event === "close") handler(0, null);
    }),
  };
}

/**
 * Plain psql mock (same shape as the #726 suite): session upserts return
 * id 42, transcript inserts return id 99, everything else returns empty.
 */
function mockPsql(): void {
  vi.mocked(execFile).mockImplementation((_cmd: any, args: any, cb: any) => {
    if (!Array.isArray(args)) {
      cb(null, "", "");
      return {} as any;
    }
    const sqlArg = args.find((a: any) => typeof a === "string" && a.includes("INSERT INTO"));
    if (sqlArg && sqlArg.includes("INSERT INTO channel_sessions")) {
      cb(null, "42\n", "");
    } else if (sqlArg && sqlArg.includes("INSERT INTO channel_transcripts")) {
      cb(null, "99\n", "");
    } else {
      cb(null, "", "");
    }
    return {} as any;
  });
}

function capturedPsqlSql(): string[] {
  return vi.mocked(execFile).mock.calls
    .filter((c) => c[0] === "psql")
    .map((c) => {
      const args = c[1] as string[];
      const sql = args.find((a) => typeof a === "string" && (a.includes("INSERT INTO") || a.includes("SELECT id FROM")));
      return sql || "";
    })
    .filter(Boolean);
}

/**
 * Stateful fake store: emulates the channel_sessions/channel_transcripts
 * tables including the unique indexes from migration 067, so message_count
 * arithmetic and dedupe are exercised behaviorally rather than by string
 * matching alone.
 *
 * Index semantics implemented:
 * - channel_sessions UNIQUE (provider, external_chat_id,
 *   COALESCE(external_thread_id, ''))  — the fake keys on provider|chat.
 * - channel_transcripts UNIQUE (session_id, external_message_id) — the fake
 *   rejects (returns no RETURNING row) duplicates, matching
 *   ON CONFLICT ... DO NOTHING.
 */
interface FakeStore {
  sessions: Map<string, { id: number; messageCount: number; chatType: string }>;
  transcripts: Array<{
    id: number;
    sessionId: number;
    externalMessageId: string;
    role: string;
    content: string;
  }>;
  failures: Array<{ reason: string; content: string }>;
  nextId: number;
}

function makeStatefulPsql(store: FakeStore): void {
  vi.mocked(execFile).mockImplementation((_cmd: any, args: any, cb: any) => {
    if (!Array.isArray(args)) {
      cb(null, "", "");
      return {} as any;
    }
    const sql: string = args.find((a: any) => typeof a === "string" && a.includes(" ")) ?? "";

    if (sql.includes("SELECT 1 FROM pg_database")) {
      // No peer databases exist in the fake: cross-peer guard passes.
      cb(null, "", "");
      return {} as any;
    }

    if (sql.includes("INSERT INTO channel_sessions")) {
      // Values tuple: (session_key, 'main', provider, chat, chatType, ...)
      const m = sql.match(/VALUES \('([^']*)', 'main', '([^']*)', '([^']*)', '([^']*)'/);
      if (!m) {
        cb(null, "", "");
        return {} as any;
      }
      const [, , provider, chat, chatType] = m;
      const key = `${provider}|${chat}`;
      const existing = store.sessions.get(key);
      if (existing) {
        // D10 (nova-mind#860, disclosed): the session upsert NO LONGER
        // increments message_count (retries inflated it) — conflict just
        // re-asserts chat_type (self-heal for outbound-first rows); the
        // gated `UPDATE channel_sessions SET message_count ... + 1`
        // statement below carries the count.
        if (sql.includes(`chat_type = '${chatType}'`)) {
          existing.chatType = chatType;
        }
        cb(null, `${existing.id}\n`, "");
      } else {
        const id = store.nextId++;
        // D10: fresh sessions start at 0; the gated +1 lands when the
        // transcript INSERT returns a new row.
        store.sessions.set(key, { id, messageCount: 0, chatType });
        cb(null, `${id}\n`, "");
      }
      return {} as any;
    }

    if (sql.includes("UPDATE channel_sessions SET message_count = message_count + 1")) {
      // D10: the gated per-new-transcript increment.
      const m = sql.match(/WHERE id = (\d+)/);
      if (m) {
        const sess = [...store.sessions.values()].find((x) => x.id === Number(m[1]));
        if (sess) sess.messageCount += 1;
      }
      cb(null, "", "");
      return {} as any;
    }

    if (sql.includes("INSERT INTO channel_transcripts")) {
      // Values tuple: (session_id, external_message_id, ts, role, content, ...)
      const m = sql.match(/VALUES \((\d+), '((?:[^']|'')*)', '[^']*', '(user|assistant)', '((?:[^']|'')*)'/);
      if (!m) {
        cb(null, "", "");
        return {} as any;
      }
      const [, sessionIdRaw, externalMessageId, role, content] = m;
      const sessionId = Number(sessionIdRaw);
      // UNIQUE (session_id, external_message_id): DO NOTHING on conflict.
      const dup = store.transcripts.some(
        (t) => t.sessionId === sessionId && t.externalMessageId === externalMessageId
      );
      if (dup) {
        cb(null, "", "");
      } else {
        const id = store.nextId++;
        store.transcripts.push({ id, sessionId, externalMessageId, role, content });
        cb(null, `${id}\n`, "");
      }
      return {} as any;
    }

    if (sql.includes("SELECT id FROM channel_transcripts")) {
      const m = sql.match(/session_id = (\d+) AND external_message_id = '((?:[^']|'')*)'/);
      const found = m
        ? store.transcripts.find(
            (t) => t.sessionId === Number(m[1]) && t.externalMessageId === m[2]
          )
        : undefined;
      cb(null, found ? `${found.id}\n` : "", "");
      return {} as any;
    }

    if (sql.includes("INSERT INTO extraction_failures")) {
      const reason = sql.match(/'outbound_send_failed'/) ? "outbound_send_failed" : "other";
      const content = sql.match(/VALUES \(\s*(?:NULL|\d+),[^,]*,[^,]*,[^,]*,\s*'((?:[^']|'')*)'/);
      store.failures.push({ reason, content: content ? content[1] : "" });
      cb(null, "", "");
      return {} as any;
    }

    cb(null, "", "");
    return {} as any;
  });
}

function makeFakeApi(pluginConfig: Record<string, unknown> = {}): FakeApi {
  const logger = makeMockLogger();
  const handlers: Record<string, any> = {};
  return {
    logger,
    pluginConfig,
    handlers,
    on(hook: string, handler: any) {
      handlers[hook] = handler;
    },
  };
}

// Shared fixture identity: the #748 defect's own channel.  CHAT_ID keeps
// the `channel:` prefix because live production channel_sessions rows for
// Discord carry exactly that shape (verified read-only, 2026-12-04:
// external_chat_id = 'channel:<snowflake>'), and the outbound hook's `to`
// mirrors the same conversationId the inbound path keys on
// (src/hooks/message-hook-mappers.ts:266,287) — so both sides resolve to
// the same session row.
const SESSION_KEY = "agent:nova:discord:channel:1505455671452369066";
const PROVIDER = "discord";
const CHAT_ID = "channel:1505455671452369066";

function sentEventFixture(overrides: Record<string, unknown> = {}): Record<string, any> {
  return {
    to: CHAT_ID,
    content: "Here is the assistant reply for the 748 capture test.",
    success: true,
    messageId: "discord-msg-748-a",
    sessionKey: SESSION_KEY,
    ...overrides,
  };
}

function sentCtxFixture(overrides: Record<string, unknown> = {}): Record<string, any> {
  return {
    channelId: PROVIDER,
    accountId: "default",
    conversationId: CHAT_ID,
    sessionKey: SESSION_KEY,
    ...overrides,
  };
}

describe("memory-extract outbound capture (#748, TC-430-065..072)", () => {
  let originalHome: string | undefined;
  let homeDir: string;

  beforeEach(() => {
    originalHome = process.env.HOME;
    homeDir = makeHomeDir();
    process.env.HOME = homeDir;
    delete process.env.PGDATABASE;
    vi.mocked(spawn).mockReset();
    vi.mocked(execFile).mockReset();
    resetForTests();
  });

  afterEach(() => {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    cleanupHomeDir(homeDir);
  });

  it("manifest declares the message_sent hook and registers a handler", () => {
    const manifest = JSON.parse(
      readFileSync(join(import.meta.dirname, "..", "openclaw.plugin.json"), "utf8")
    );
    expect(manifest.hooks).toContain("message_sent");

    makePostgresConfig(homeDir, "nova_memory");
    const api = makeFakeApi({ extraction: { apiKey: "sk-test" } });
    register(api);
    expect(api.handlers.message_sent).toBeDefined();
  });

  it("TC-430-065: successful Discord send stores a role='assistant' row on the same session row", async () => {
    makePostgresConfig(homeDir, "nova_memory");
    const api = makeFakeApi({ extraction: { apiKey: "sk-test" } });
    register(api);
    mockPsql();

    await api.handlers.message_sent(sentEventFixture(), sentCtxFixture());

    const sqls = capturedPsqlSql();
    const sessionSql = sqls.find((s) => s.includes("INSERT INTO channel_sessions"));
    const txSql = sqls.find((s) => s.includes("INSERT INTO channel_transcripts"));

    // Session upsert keyed identically to the inbound path, so the assistant
    // row lands on the SAME channel_sessions row (the core #748 fix).
    expect(sessionSql).toBeDefined();
    expect(sessionSql).toContain(`'${PROVIDER}'`);
    expect(sessionSql).toContain(`'${CHAT_ID}'`);
    expect(sessionSql).toContain(
      "ON CONFLICT (provider, external_chat_id, COALESCE(external_thread_id, ''))"
    );

    // Transcript row: exact external_message_id from the hook, assistant role.
    expect(txSql).toBeDefined();
    expect(txSql).toContain("'assistant'");
    expect(txSql).toContain("discord-msg-748-a");
    expect(txSql).toContain(
      "ON CONFLICT (session_id, external_message_id) DO NOTHING"
    );

    expect(getOutboundCounters().stored).toBe(1);
  });

  it("TC-430-066: sends made through the message tool are captured identically", async () => {
    makePostgresConfig(homeDir, "nova_memory");
    const api = makeFakeApi({ extraction: { apiKey: "sk-test" } });
    register(api);
    mockPsql();

    // The #game-design 09:38Z false-resume scenario: a reply sent with the
    // message tool, not the adapter's own reply path.  The message tool
    // routes through the same outbound delivery core, so the hook event is
    // the same shape — only the ids differ.
    await api.handlers.message_sent(
      sentEventFixture({ messageId: "msg-tool-748" }),
      sentCtxFixture()
    );

    const txSql = capturedPsqlSql().find((s) =>
      s.includes("INSERT INTO channel_transcripts")
    );
    expect(txSql).toBeDefined();
    expect(txSql).toContain("'assistant'");
    expect(txSql).toContain("msg-tool-748");
    expect(getOutboundCounters().stored).toBe(1);
  });

  it("TC-430-068: a failed send is captured as a failure trace, never as an assistant row", async () => {
    makePostgresConfig(homeDir, "nova_memory");
    const api = makeFakeApi({ extraction: { apiKey: "sk-test" } });
    register(api);
    mockPsql();

    await api.handlers.message_sent(
      sentEventFixture({ success: false, error: "403 Forbidden" }),
      sentCtxFixture()
    );

    const sqls = capturedPsqlSql();
    // No assistant row: a failed delivery must not satisfy the gate-check.
    expect(sqls.some((s) => s.includes("INSERT INTO channel_transcripts"))).toBe(false);
    // But the event is captured, distinguishable, and carries the content.
    const failSql = sqls.find((s) => s.includes("INSERT INTO extraction_failures"));
    expect(failSql).toBeDefined();
    expect(failSql).toContain("outbound_send_failed");
    expect(failSql).toContain("403 Forbidden");

    const c = getOutboundCounters();
    expect(c.sendFailed).toBe(1);
    expect(c.stored).toBe(0);
  });

  it("TC-430-069/070: a retried delivery of the same messageId dedupes via the unique index", async () => {
    makePostgresConfig(homeDir, "nova_memory");
    const api = makeFakeApi({ extraction: { apiKey: "sk-test" } });
    register(api);

    const store: FakeStore = {
      sessions: new Map(),
      transcripts: [],
      failures: [],
      nextId: 1,
    };
    makeStatefulPsql(store);

    const event = sentEventFixture();
    await api.handlers.message_sent(event, sentCtxFixture());
    // Second delivery of the same logical message (transient retry): the
    // unique index makes the insert a no-op and the fallback lookup resolves
    // the existing row instead of erroring or duplicating.
    await api.handlers.message_sent(event, sentCtxFixture());

    const assistantRows = store.transcripts.filter((t) => t.role === "assistant");
    expect(assistantRows.length).toBe(1);

    const c = getOutboundCounters();
    expect(c.stored).toBe(1);
    expect(c.deduped).toBe(1);
  });

  it("TC-430-071: message_count equals N inbound + M outbound (3 + 2 = 5)", async () => {
    makePostgresConfig(homeDir, "nova_memory");
    const api = makeFakeApi({ extraction: { apiKey: "sk-test" } });
    register(api);
    vi.mocked(spawn).mockImplementation(() => makeSuccessfulChild() as any);

    const store: FakeStore = {
      sessions: new Map(),
      transcripts: [],
      failures: [],
      nextId: 1,
    };
    makeStatefulPsql(store);

    // N = 3 inbound messages.
    for (let i = 0; i < 3; i++) {
      await api.handlers.message_received(
        {
          from: "Druidian",
          content: `Inbound fixture message number ${i} for the 748 count test.`,
          messageId: `inbound-748-${i}`,
          senderId: "330189773371080716",
          metadata: { provider: "discord", isGroup: true },
        },
        {
          channelId: "discord",
          conversationId: CHAT_ID,
          sessionKey: SESSION_KEY,
          senderId: "330189773371080716",
        }
      );
    }

    // M = 2 outbound replies.
    for (let i = 0; i < 2; i++) {
      await api.handlers.message_sent(
        sentEventFixture({ messageId: `outbound-748-${i}` }),
        sentCtxFixture()
      );
    }

    // Inbound ctx.conversationId and outbound event.to must carry the same
    // chat identity for N+M to land on one row — the same-keying requirement
    // from TC-430-065, asserted here through the fake store's conflict index.
    const session = store.sessions.get(`${PROVIDER}|${CHAT_ID}`);
    expect(session).toBeDefined();
    expect(session!.messageCount).toBe(5);
  });

  it("D10 (nova-mind#860): 2 unique outbound + 1 duplicate retry => 2 transcript rows AND message_count == 2 (retries never inflate)", async () => {
    makePostgresConfig(homeDir, "nova_memory");
    const api = makeFakeApi({ extraction: { apiKey: "sk-test" } });
    register(api);
    vi.mocked(spawn).mockImplementation(() => makeSuccessfulChild() as any);

    const store: FakeStore = {
      sessions: new Map(),
      transcripts: [],
      failures: [],
      nextId: 1,
    };
    makeStatefulPsql(store);

    for (let i = 0; i < 2; i++) {
      await api.handlers.message_sent(
        sentEventFixture({ messageId: `outbound-d10-${i}` }),
        sentCtxFixture()
      );
    }
    // Retry of message 0 (same messageId): dedupes, MUST NOT increment.
    await api.handlers.message_sent(
      sentEventFixture({ messageId: "outbound-d10-0" }),
      sentCtxFixture()
    );

    const assistantRows = store.transcripts.filter((t) => t.role === "assistant");
    expect(assistantRows.length).toBe(2);
    const session = store.sessions.get(`${PROVIDER}|${CHAT_ID}`);
    expect(session).toBeDefined();
    expect(session!.messageCount).toBe(2);
    const c = getOutboundCounters();
    expect(c.stored).toBe(2);
    expect(c.deduped).toBe(1);
  });

  it("D10 (inbound): 2 unique inbound + 1 duplicate retry => message_count == 2", async () => {
    makePostgresConfig(homeDir, "nova_memory");
    const api = makeFakeApi({ extraction: { apiKey: "sk-test" } });
    register(api);
    vi.mocked(spawn).mockImplementation(() => makeSuccessfulChild() as any);

    const store: FakeStore = {
      sessions: new Map(),
      transcripts: [],
      failures: [],
      nextId: 1,
    };
    makeStatefulPsql(store);

    const received = async (id: string) => {
      await api.handlers.message_received(
        {
          from: "Druidian",
          content: `Inbound D10 fixture ${id}.`,
          messageId: id,
          senderId: "330189773371080716",
          metadata: { provider: "discord", isGroup: true },
        },
        {
          channelId: "discord",
          conversationId: CHAT_ID,
          sessionKey: SESSION_KEY,
          senderId: "330189773371080716",
        }
      );
    };
    await received("inbound-d10-0");
    await received("inbound-d10-1");
    await received("inbound-d10-0"); // duplicate retry — no increment

    const userRows = store.transcripts.filter((t) => t.role === "user");
    expect(userRows.length).toBe(2);
    const session = store.sessions.get(`${PROVIDER}|${CHAT_ID}`);
    expect(session).toBeDefined();
    expect(session!.messageCount).toBe(2);
  });

  it("TC-430-072: after a reply, the session tail ends on role='assistant'", async () => {
    makePostgresConfig(homeDir, "nova_memory");
    const api = makeFakeApi({ extraction: { apiKey: "sk-test" } });
    register(api);
    vi.mocked(spawn).mockImplementation(() => makeSuccessfulChild() as any);

    const store: FakeStore = {
      sessions: new Map(),
      transcripts: [],
      failures: [],
      nextId: 1,
    };
    makeStatefulPsql(store);

    await api.handlers.message_received(
      {
        from: "Druidian",
        content: "Question that previously looked unanswered forever.",
        messageId: "tail-in-748",
        metadata: { provider: "discord", isGroup: true },
      },
      {
        channelId: "discord",
        conversationId: CHAT_ID,
        sessionKey: SESSION_KEY,
      }
    );
    await api.handlers.message_sent(
      sentEventFixture({ messageId: "tail-out-748" }),
      sentCtxFixture()
    );

    // The exact precondition proactive-gate-check's _session_tail_flags
    // reads: the last row for the session is assistant, so the thread is no
    // longer flagged unanswered_user.  (The consumer script itself lives in
    // nova-workspace and gets the parallel update noted in the C1 report.)
    const sorted = [...store.transcripts].sort((a, b) => a.id - b.id);
    expect(sorted.length).toBe(2);
    expect(sorted[0].role).toBe("user");
    expect(sorted[sorted.length - 1].role).toBe("assistant");
  });

  it("#748 item 3: outbound content is never fed to the extractor", async () => {
    makePostgresConfig(homeDir, "nova_memory");
    const api = makeFakeApi({ extraction: { apiKey: "sk-test" } });
    register(api);
    mockPsql();

    await api.handlers.message_sent(sentEventFixture(), sentCtxFixture());

    // The storage handler must not spawn the Python extractor for the
    // agent's own statements, and must not touch the inbound counters.
    expect(vi.mocked(spawn)).not.toHaveBeenCalled();
    const session = getSessionCounters();
    expect(session.extracted).toBe(0);
    expect(session.stored).toBe(0);
    expect(getOutboundCounters().stored).toBe(1);
  });

  it("escapes quotes in outbound content and ids", async () => {
    makePostgresConfig(homeDir, "nova_memory");
    const api = makeFakeApi({ extraction: { apiKey: "sk-test" } });
    register(api);
    mockPsql();

    await api.handlers.message_sent(
      sentEventFixture({
        content: "It's a quote ' OR '1'='1 in the reply",
        messageId: "msg'quote-748",
      }),
      sentCtxFixture()
    );

    const txSql = capturedPsqlSql().find((s) =>
      s.includes("INSERT INTO channel_transcripts")
    );
    expect(txSql).toBeDefined();
    // Single quotes doubled exactly once per source quote; the raw
    // unescaped sequence must not appear in the SQL.
    expect(txSql).toContain("It''s a quote '' OR ''1''=''1 in the reply");
    expect(txSql).toContain("msg''quote-748");
  });

  it("skips empty outbound payloads without storing", async () => {
    makePostgresConfig(homeDir, "nova_memory");
    const api = makeFakeApi({ extraction: { apiKey: "sk-test" } });
    register(api);
    mockPsql();

    await api.handlers.message_sent(
      sentEventFixture({ content: "" }),
      sentCtxFixture()
    );

    expect(
      capturedPsqlSql().some((s) => s.includes("INSERT INTO channel_transcripts"))
    ).toBe(false);
    const c = getOutboundCounters();
    expect(c.skipped).toBe(1);
    expect(c.stored).toBe(0);
  });

  it("derives a stable fallback external_message_id when the hook carries none", async () => {
    makePostgresConfig(homeDir, "nova_memory");
    const api = makeFakeApi({ extraction: { apiKey: "sk-test" } });
    register(api);
    mockPsql();

    await api.handlers.message_sent(
      sentEventFixture({ messageId: undefined }),
      sentCtxFixture()
    );

    const txSql = capturedPsqlSql().find((s) =>
      s.includes("INSERT INTO channel_transcripts")
    );
    // Fallback is `<ISO-timestamp>_out`: no messageId on the hook, so the
    // unique index still has a deterministic key for dedupe.
    expect(txSql).toMatch(/'20\d\d-\d\d-\d\dT[\d:.]+Z_out'/);
  });
});

describe("buildOutboundEvent mapping (#748)", () => {
  it("maps every sent-event/context field into the outbound event shape", () => {
    const outbound = buildOutboundEvent(
      {
        to: CHAT_ID,
        content: "mapped reply",
        success: true,
        messageId: "map-748",
        sessionKey: SESSION_KEY,
        error: undefined,
      },
      {
        channelId: "discord",
        conversationId: CHAT_ID,
        sessionKey: SESSION_KEY,
        messageId: "ctx-748",
      }
    );

    expect(outbound.type).toBe("message");
    expect(outbound.action).toBe("sent");
    expect(outbound.sessionKey).toBe(SESSION_KEY);
    expect(outbound.context.to).toBe(CHAT_ID);
    expect(outbound.context.channelId).toBe("discord");
    expect(outbound.context.success).toBe(true);
    // Event messageId wins over the context copy.
    expect(outbound.context.messageId).toBe("map-748");
  });

  it("falls back to the context messageId and tolerates absent session context", () => {
    const outbound = buildOutboundEvent(
      {
        to: CHAT_ID,
        content: "fallback reply",
        success: false,
        error: "boom",
      },
      { channelId: "signal", messageId: "ctx-only-748" }
    );

    expect(outbound.sessionKey).toBe("");
    expect(outbound.context.messageId).toBe("ctx-only-748");
    expect(outbound.context.success).toBe(false);
    expect(outbound.context.error).toBe("boom");
    expect(outbound.context.content).toBe("fallback reply");
  });
});
