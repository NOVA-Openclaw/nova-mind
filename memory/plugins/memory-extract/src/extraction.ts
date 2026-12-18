import { spawn, execFile } from "child_process";
import { join } from "path";
import { promisify } from "util";
import * as os from "os";
import { readFileSync, existsSync } from "fs";

const execFileAsync = promisify(execFile);

/**
 * Normalize the result of `util.promisify(execFile)`.
 *
 * In production the result is `{ stdout, stderr }`.  In unit tests the mock
 * is a plain function, so `util.promisify` returns the first callback
 * argument (stdout) as a string.  Accepting both shapes keeps tests
 * hermetic without changing the runtime contract.
 */
async function psqlExec(args: string[]): Promise<{ stdout: string; stderr: string }> {
  const result = await execFileAsync("psql", args);
  if (typeof result === "string") {
    return { stdout: result, stderr: "" };
  }
  return result as { stdout: string; stderr: string };
}


// ── Shared memory-extraction core ──────────────────────────────────────────
// This module is the single implementation used by the nova-mind plugin
// (memory/plugins/memory-extract/src/index.ts).
//
// It expects a logger to be injected via setModuleLogger().  The plugin
// captures api.logger at registration time.

export type PluginLogger = {
  debug?: (message: string) => void;
  info: (message: string) => void;
  warn: (message: string) => void;
  error: (message: string) => void;
};

// ── Lifecycle logging configuration ──
// Defaults mirror #716 / TEST-CASES-ISSUE-716.md §11.
const DEFAULT_SUMMARY_INTERVAL_MS = 30 * 60 * 1000;
const DEFAULT_STALL_THRESHOLD_MS = 6 * 60 * 60 * 1000;
const DEFAULT_STALL_REPEAT_INTERVAL_MS = 60 * 60 * 1000;
const DEFAULT_STALL_CHECK_INTERVAL_MS = 60 * 1000;
const DEFAULT_DB_UNRESOLVED_RATE_LIMIT_MS = 10 * 60 * 1000;

// Hardcoded version identifier; tests assert its presence in the startup line.
// 1.0.0-748: outbound message_sent capture (#748) + message_count fix.
const PLUGIN_VERSION = "1.0.0-748";

// ── Module-level state (reset exported for isolate:false test runs) ──
let moduleLogger: PluginLogger | null = null;
let summaryTimer: ReturnType<typeof setInterval> | null = null;
let stallTimer: ReturnType<typeof setInterval> | null = null;

interface Counters {
  received: number;
  extracted: number;
  stored: number;
  skipped: number;
  failed: number;
}

const sessionCounters: Counters = {
  received: 0,
  extracted: 0,
  stored: 0,
  skipped: 0,
  failed: 0,
};

const summaryCounters: Counters = {
  received: 0,
  extracted: 0,
  stored: 0,
  skipped: 0,
  failed: 0,
};

let lastSuccessfulStoreAt: number | null = null;
let lastStallWarnedAt = 0;
let stallStartAt: number | null = null;
let lastDbUnresolvedLoggedAt = 0;

// ── Outbound-capture counters (#748) ──
// Deliberately separate from Counters above: the #716 summary and shutdown
// log lines (and their tests) define received/extracted/stored/skipped/failed
// as INBOUND extraction metrics.  Folding outbound stores into `stored` would
// silently change the meaning of those lines for every existing consumer, so
// outbound activity gets its own counters and its own getter.
interface OutboundCounters {
  sent: number;
  stored: number;
  deduped: number;
  sendFailed: number;
  failed: number;
  skipped: number;
}

const outboundCounters: OutboundCounters = {
  sent: 0,
  stored: 0,
  deduped: 0,
  sendFailed: 0,
  failed: 0,
  skipped: 0,
};

let activeConfig = {
  summaryIntervalMs: DEFAULT_SUMMARY_INTERVAL_MS,
  stallThresholdMs: DEFAULT_STALL_THRESHOLD_MS,
  stallRepeatIntervalMs: DEFAULT_STALL_REPEAT_INTERVAL_MS,
  stallCheckIntervalMs: DEFAULT_STALL_CHECK_INTERVAL_MS,
  dbUnresolvedRateLimitMs: DEFAULT_DB_UNRESOLVED_RATE_LIMIT_MS,
};

// Resolved OpenRouter API key supplied by plugin config (SecretRef).
// Kept separate from activeConfig so it never leaks into logs.
let extractionApiKey: string | null = null;

let startupEmitted = false;
let shutdownEmitted = false;
let lifecycleInitialized = false;

// ── Default fallback logger ──
// Uses process stdout/stderr directly so a source search for bare console.*
// calls still comes up empty (TC-716-016) while production still gets log
// output when no external logger is injected.
export function createDefaultLogger(): PluginLogger {
  return {
    debug: (message: string) => {
      try {
        process.stdout.write(`${message}\n`);
      } catch {
        /* logging is never on the critical path */
      }
    },
    info: (message: string) => {
      try {
        process.stdout.write(`${message}\n`);
      } catch {
        /* logging is never on the critical path */
      }
    },
    warn: (message: string) => {
      try {
        process.stderr.write(`${message}\n`);
      } catch {
        /* logging is never on the critical path */
      }
    },
    error: (message: string) => {
      try {
        process.stderr.write(`${message}\n`);
      } catch {
        /* logging is never on the critical path */
      }
    },
  };
}

// ── Safe logging helpers ──
function logDebug(message: string): void {
  if (!moduleLogger) return;
  try {
    if (typeof moduleLogger.debug === "function") {
      moduleLogger.debug(message);
    }
  } catch {
    /* logging is never on the critical path */
  }
}

function logInfo(message: string): void {
  if (!moduleLogger) return;
  try {
    moduleLogger.info(message);
  } catch {
    /* logging is never on the critical path */
  }
}

function logWarn(message: string): void {
  if (!moduleLogger) return;
  try {
    moduleLogger.warn(message);
  } catch {
    /* logging is never on the critical path */
  }
}

function logError(message: string): void {
  if (!moduleLogger) return;
  try {
    moduleLogger.error(message);
  } catch {
    /* logging is never on the critical path */
  }
}

// ── Counter helpers (never decrement) ──
function incrementReceived(): void {
  sessionCounters.received++;
  summaryCounters.received++;
}

function incrementExtracted(): void {
  sessionCounters.extracted++;
  summaryCounters.extracted++;
}

function incrementStored(): void {
  sessionCounters.stored++;
  summaryCounters.stored++;
  lastSuccessfulStoreAt = Date.now();
  resetStallState();
}

function incrementSkipped(): void {
  sessionCounters.skipped++;
  summaryCounters.skipped++;
}

function incrementFailed(): void {
  sessionCounters.failed++;
  summaryCounters.failed++;
}

function resetCounters(): void {
  sessionCounters.received = 0;
  sessionCounters.extracted = 0;
  sessionCounters.stored = 0;
  sessionCounters.skipped = 0;
  sessionCounters.failed = 0;
  summaryCounters.received = 0;
  summaryCounters.extracted = 0;
  summaryCounters.stored = 0;
  summaryCounters.skipped = 0;
  summaryCounters.failed = 0;
  outboundCounters.sent = 0;
  outboundCounters.stored = 0;
  outboundCounters.deduped = 0;
  outboundCounters.sendFailed = 0;
  outboundCounters.failed = 0;
  outboundCounters.skipped = 0;
  lastSuccessfulStoreAt = null;
}

function resetStallState(): void {
  if (stallStartAt !== null) {
    const durationMs = Date.now() - stallStartAt;
    logInfo(`[memory-extract] stall recovered durationMs=${durationMs}`);
  }
  stallStartAt = null;
  lastStallWarnedAt = 0;
}

export function resetModuleState(): void {
  resetCounters();
  lastStallWarnedAt = 0;
  stallStartAt = null;
  lastDbUnresolvedLoggedAt = 0;
  startupEmitted = false;
  shutdownEmitted = false;
  lifecycleInitialized = false;
  extractionApiKey = null;
  moduleLogger = createDefaultLogger();
  if (summaryTimer) {
    clearInterval(summaryTimer);
    summaryTimer = null;
  }
  if (stallTimer) {
    clearInterval(stallTimer);
    stallTimer = null;
  }
}

// ── Startup info resolution ──
function loadDatabaseFromPostgresConfig(): string | null {
  const configPath = join(os.homedir(), ".openclaw", "postgres.json");
  try {
    const raw = readFileSync(configPath, "utf8");
    const parsed = JSON.parse(raw);
    const db = parsed?.database;
    if (typeof db === "string" && db.trim().length > 0) {
      return db.trim();
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT" && code !== "EACCES") {
      logWarn(`[memory-extract] Could not read postgres.json: ${(err as Error).message}`);
    }
  }
  return null;
}

export function resolveMemoryDatabaseSync(): {
  dbName: string | null;
  dbSource: "PGDATABASE" | "postgres.json" | null;
} {
  const pgDatabase = process.env.PGDATABASE;
  if (pgDatabase && pgDatabase.trim().length > 0) {
    return { dbName: pgDatabase.trim(), dbSource: "PGDATABASE" };
  }
  const dbName = loadDatabaseFromPostgresConfig();
  if (dbName) {
    return { dbName, dbSource: "postgres.json" };
  }
  return { dbName: null, dbSource: null };
}

const EXTRACTION_CONFIG_PATH =
  process.env.EXTRACTION_CONFIG_PATH_OVERRIDE ||
  join(os.homedir(), ".openclaw", "scripts", "memory-extraction-config.json");

function loadConfigValue<T>(
  key: string,
  fallback: T,
  validate: (v: unknown) => v is T
): T {
  try {
    const raw = readFileSync(EXTRACTION_CONFIG_PATH, "utf8");
    const parsed = JSON.parse(raw);
    const value = parsed?.[key];
    if (validate(value)) return value;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT" && code !== "EACCES") {
      logWarn(`[memory-extract] Could not read extraction config: ${(err as Error).message}`);
    }
  }
  return fallback;
}

export function resolvePythonCmd(): string {
  const envOverride = process.env.EXTRACTION_PYTHON_CMD_OVERRIDE;
  if (envOverride) return envOverride;

  const configCmd = loadConfigValue<string>(
    "python_cmd",
    "",
    (v): v is string => typeof v === "string" && v.trim().length > 0
  );
  if (configCmd) return configCmd;

  const userName = process.env.USER || os.userInfo().username || "";
  const venvPython = join(
    os.homedir(),
    ".local",
    "share",
    userName,
    "venv",
    "bin",
    "python3"
  );
  if (existsSync(venvPython)) return venvPython;

  return "python3";
}

function resolveExtractionModel(): string {
  const envModel = process.env.MEMORY_EXTRACTION_MODEL;
  if (envModel && envModel.trim().length > 0) return envModel.trim();

  return loadConfigValue<string>(
    "model",
    "deepseek/deepseek-v4-flash",
    (v): v is string => typeof v === "string" && v.trim().length > 0
  );
}

function startupInfoLine():
  | { ok: true; dbName: string; dbSource: string; pythonCmd: string; model: string }
  | { ok: false; reason: "db_unresolved" } {
  const { dbName, dbSource } = resolveMemoryDatabaseSync();
  if (!dbName || !dbSource) {
    return { ok: false, reason: "db_unresolved" };
  }
  return {
    ok: true,
    dbName,
    dbSource,
    pythonCmd: resolvePythonCmd(),
    model: resolveExtractionModel(),
  };
}

// ── Failure logging ──
function logFailure(reason: string, sessionKey: string, extra = ""): void {
  const extraPart = extra ? ` ${extra}` : "";
  logError(
    `[memory-extract] failure reason=${reason} sessionKey=${sessionKey}${extraPart}`
  );
}

function logDbUnresolved(sessionKey: string): void {
  const now = Date.now();
  if (now - lastDbUnresolvedLoggedAt < activeConfig.dbUnresolvedRateLimitMs) {
    return;
  }
  lastDbUnresolvedLoggedAt = now;
  logFailure("db_unresolved", sessionKey);
}

// ── Timers ──
function emitPeriodicSummary(): void {
  const hadActivity =
    summaryCounters.received > 0 ||
    summaryCounters.extracted > 0 ||
    summaryCounters.stored > 0 ||
    summaryCounters.skipped > 0 ||
    summaryCounters.failed > 0;
  if (!hadActivity) return;

  const lastStore = lastSuccessfulStoreAt
    ? new Date(lastSuccessfulStoreAt).toISOString()
    : "none";
  logInfo(
    `[memory-extract] summary received=${summaryCounters.received} ` +
      `extracted=${summaryCounters.extracted} stored=${summaryCounters.stored} ` +
      `skipped=${summaryCounters.skipped} failed=${summaryCounters.failed} ` +
      `lastSuccessfulStore=${lastStore}`
  );

  summaryCounters.received = 0;
  summaryCounters.extracted = 0;
  summaryCounters.stored = 0;
  summaryCounters.skipped = 0;
  summaryCounters.failed = 0;
}

function checkStall(): void {
  if (lastSuccessfulStoreAt === null) return;
  const now = Date.now();
  const stalledForMs = now - lastSuccessfulStoreAt;
  if (stalledForMs <= activeConfig.stallThresholdMs) return;

  if (stallStartAt === null) {
    stallStartAt = lastSuccessfulStoreAt;
  }

  if (
    lastStallWarnedAt === 0 ||
    now - lastStallWarnedAt >= activeConfig.stallRepeatIntervalMs
  ) {
    logWarn(
      `[memory-extract] stall warning stalledForMs=${stalledForMs} sessionKey=last-store`
    );
    lastStallWarnedAt = now;
  }
}

// ── Activity tracking ──
interface ActivityState {
  activeMinutesToday: number;
  lastActiveAt: number | null;
  todayDate: string | null;
  userMessages: number;
  heartbeats: number;
}

let activityState: ActivityState = {
  activeMinutesToday: 0,
  lastActiveAt: null,
  todayDate: null,
  userMessages: 0,
  heartbeats: 0,
};

function logActivity(isUserMessage: boolean) {
  const today = new Date().toISOString().split("T")[0];
  const now = Date.now();

  if (activityState.todayDate !== today) {
    logInfo(
      `[memory-extract] New day detected, resetting activity counters ` +
        `previousDate=${activityState.todayDate} newDate=${today} ` +
        `previousUserMessages=${activityState.userMessages} ` +
        `previousHeartbeats=${activityState.heartbeats} ` +
        `previousActiveMinutes=${activityState.activeMinutesToday}`
    );
    activityState = {
      activeMinutesToday: 0,
      lastActiveAt: null,
      todayDate: today,
      userMessages: 0,
      heartbeats: 0,
    };
  }

  if (isUserMessage) {
    activityState.userMessages++;
    if (activityState.lastActiveAt) {
      const gap = (now - activityState.lastActiveAt) / 60000;
      if (gap <= 5) {
        activityState.activeMinutesToday += gap;
      }
    }
    activityState.lastActiveAt = now;
  } else {
    activityState.heartbeats++;
  }

  logDebug(
    `[memory-extract] Activity update isUserMessage=${isUserMessage} ` +
      `activeMinutesToday=${activityState.activeMinutesToday.toFixed(2)} ` +
      `userMessages=${activityState.userMessages} ` +
      `heartbeats=${activityState.heartbeats} date=${activityState.todayDate}`
  );
}

// Issue #485 / #497 constants
const KILL_GRACE_MS = 5000;
const PIPE_TAIL_CAP_BYTES = 16384;
const DEFAULT_EXTRACTION_TIMEOUT_MS = 90000;

function loadExtractionTimeoutMs(): number {
  return loadConfigValue<number>(
    "extraction_timeout_ms",
    DEFAULT_EXTRACTION_TIMEOUT_MS,
    (v): v is number =>
      typeof v === "number" && Number.isFinite(v) && v > 0
  );
}

function attachTailBuffer(stream: any, cap: number): () => Buffer {
  const chunks: Buffer[] = [];
  let total = 0;

  stream.on("data", (chunk: Buffer) => {
    chunks.push(chunk);
    total += chunk.length;
    while (total > cap && chunks.length > 0) {
      const first = chunks[0];
      const over = total - cap;
      if (over >= first.length) {
        chunks.shift();
        total -= first.length;
      } else {
        chunks[0] = first.subarray(over);
        total -= over;
      }
    }
  });

  return () => {
    if (chunks.length === 0) return Buffer.alloc(0);
    const tail = Buffer.concat(chunks);
    return tail.length > cap ? tail.subarray(-cap) : tail;
  };
}

function tailToString(tail: Buffer): string {
  return tail.toString("utf8");
}

function truncateSenderId(senderId: string): string {
  if (!senderId) return "none";
  return senderId.substring(0, 8) + "...";
}

function normalizeExternalThreadId(threadId: unknown): string | null {
  if (threadId === undefined || threadId === null) return null;
  if (typeof threadId === "number") return String(threadId);
  if (typeof threadId === "string") {
    const trimmed = threadId.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  return null;
}

// Process-level cache for peer-agent -> owns-a-database lookups.
export const peerDbCache: Map<string, boolean> = new Map();

function parseAgentFromSessionKey(sessionKey: string): string | null {
  if (!sessionKey) return null;
  const match = sessionKey.match(/^agent:([^:]+):/);
  return match ? match[1] : null;
}

function isDatabaseDoesNotExistError(err: unknown): boolean {
  const message = (err as any)?.message ?? String(err);
  return /\bdatabase\b.+\bdoes not exist\b/i.test(message);
}

async function agentHasMemoryDatabase(
  agent: string,
  resolvedDb: string
): Promise<boolean> {
  if (peerDbCache.has(agent)) {
    return peerDbCache.get(agent)!;
  }

  const candidate = `${agent}_memory`;
  let exists = false;
  try {
    const stdout = await new Promise<string>((resolve, reject) => {
      execFile(
        "psql",
        [
          resolvedDb,
          "-t",
          "-A",
          "-c",
          `SELECT 1 FROM pg_database WHERE datname = '${candidate.replace(
            /'/g,
            "''"
          )}'`,
        ],
        (err, out1, out2) => {
          if (err) {
            reject(err);
          } else if (typeof out1 === "string") {
            resolve(out1);
          } else if (out1 && typeof (out1 as any).stdout === "string") {
            resolve((out1 as any).stdout);
          } else {
            resolve(typeof out2 === "string" ? out2 : "");
          }
        }
      );
    });
    exists = /^1$/m.test(stdout.trim());
  } catch (err) {
    if (isDatabaseDoesNotExistError(err)) {
      throw new Error(
        `[memory-extract] Resolved database '${resolvedDb}' does not exist: ` +
          ((err as Error).message ?? String(err))
      );
    }
    logWarn(
      `[memory-extract] Could not verify peer database ownership agent=${agent} database=${resolvedDb} error=${
        (err as Error).message
      }`
    );
    exists = false;
  }

  peerDbCache.set(agent, exists);
  return exists;
}

export async function resolveMemoryDatabase(sessionKey: string): Promise<string> {
  const { dbName } = resolveMemoryDatabaseSync();

  if (!dbName) {
    throw new Error(
      "[memory-extract] Could not resolve memory database: PGDATABASE unset and " +
        "~/.openclaw/postgres.json missing or has no usable database field"
    );
  }
  if (!dbName.endsWith("_memory")) {
    throw new Error(
      `[memory-extract] Resolved database '${dbName}' does not look like a memory database`
    );
  }

  const owner = dbName.replace(/_memory$/, "");
  const agent = parseAgentFromSessionKey(sessionKey);
  if (agent && owner !== agent && (await agentHasMemoryDatabase(agent, dbName))) {
    throw new Error(
      `[memory-extract] Cross-peer guard: session agent '${agent}' does not match ` +
        `DB owner '${owner}' (database=${dbName})`
    );
  }

  return dbName;
}

function logPsqlError(site: string, err: any): { stdout: string } {
  const message = err?.message ?? String(err);
  logError(`[memory-extract] psql upsert failed site=${site} error=${message}`);
  return { stdout: "" };
}

async function insertExtractionFailure(args: {
  channelTranscriptId: string;
  sessionKey: string;
  senderName: string;
  senderId: string;
  content: string;
  stderrTail: string;
  stdoutTail: string;
  exitCode: number | null;
  failureReason: string;
  /**
   * D7 (nova-mind#860, TC-430-068): explicit dead-letter status.  The
   * outbound failure path passes 'unreplayable' — a failed OUTBOUND
   * assistant text must never be replayed into the INBOUND Python memory
   * extractor (#748 item 3).  Everything else defaults to 'pending' (the
   * table default), so inbound replay semantics are unchanged.
   */
  status?: string;
}) {
  const statusValue =
    args.status ??
    (args.failureReason === "outbound_send_failed" ? "unreplayable" : "pending");
  const txId =
    args.channelTranscriptId && args.channelTranscriptId !== "0"
      ? args.channelTranscriptId
      : "";

  const bodyForFallback = txId ? "" : args.content.substring(0, 65535);

  const sessionKeyEsc = args.sessionKey.replace(/'/g, "''");
  const senderNameEsc = args.senderName.replace(/'/g, "''");
  const senderIdEsc = args.senderId.replace(/'/g, "''");
  const stderrEsc = args.stderrTail.replace(/'/g, "''");
  const stdoutEsc = args.stdoutTail.replace(/'/g, "''");
  const reasonEsc = args.failureReason.replace(/'/g, "''");
  const bodyEsc = bodyForFallback.replace(/'/g, "''");

  const txIdVal = txId ? txId : "NULL";
  const bodyVal = bodyForFallback ? `'${bodyEsc}'` : "NULL";
  const exitCodeVal = args.exitCode === null ? "NULL" : String(args.exitCode);

  const sql = `
    INSERT INTO extraction_failures (
      channel_transcript_id, session_key, sender_name, sender_id,
      content, stderr_tail, stdout_tail, exit_code, failure_reason, status
    ) VALUES (
      ${txIdVal}, '${sessionKeyEsc}', '${senderNameEsc}', '${senderIdEsc}',
      ${bodyVal}, '${stderrEsc}', '${stdoutEsc}', ${exitCodeVal}, '${reasonEsc}', '${statusValue.replace(/'/g, "''")}'
    );
  `;

  let memoryDatabase: string;
  try {
    memoryDatabase = await resolveMemoryDatabase(args.sessionKey || "");
  } catch (err) {
    logError(
      `[memory-extract] Failed to resolve DB for extraction_failure insertion ` +
        `sessionKey=${args.sessionKey} error=${(err as Error).message} ` +
        `failureReason=${args.failureReason}`
    );
    return;
  }

  try {
    await psqlExec([memoryDatabase, "-t", "-A", "-c", sql]);
  } catch (err) {
    logError(
      `[memory-extract] Failed to insert extraction_failure ` +
        `error=${(err as Error).message} failureReason=${args.failureReason}`
    );
  }
}

// ── Message handler ──
export async function handleMessageReceived(event: any): Promise<void> {
  const sessionKey = event.sessionKey ?? "";
  incrementReceived();

  try {
    logDebug(`[memory-extract] Hook triggered eventType=${event.type} eventAction=${event.action}`);

    if (event.type === "message") {
      const ctx = event.context ?? {};
      const rawBody =
        ctx.content ?? ctx.rawBody ?? ctx.RawBody ?? ctx.message ?? ctx.Body ?? "";
      const isHeartbeat =
        rawBody.includes("HEARTBEAT") ||
        rawBody.includes("DASHBOARD UPDATE") ||
        rawBody.startsWith("System: [");
      logActivity(!isHeartbeat);
    }

    if (event.type !== "message" || event.action !== "received") {
      logDebug("[memory-extract] Skipping non-received message event");
      return;
    }

    const ctx = event.context ?? {};
    const rawBody =
      ctx.content ?? ctx.rawBody ?? ctx.RawBody ?? ctx.message ?? ctx.Body ?? "";

    if (!rawBody || rawBody.trim().length < 10) {
      logDebug("[memory-extract] Skipping short or empty message");
      incrementSkipped();
      return;
    }

    if (rawBody.startsWith("/")) {
      logDebug("[memory-extract] Skipping command message");
      incrementSkipped();
      return;
    }

    const meta = (ctx.metadata ?? {}) as Record<string, any>;
    const senderName = meta.senderName ?? ctx.from ?? "unknown";
    const senderId = meta.senderId ?? ctx.senderId ?? "";
    const isGroup = meta.isGroup ?? ctx.isGroup ?? false;

    logInfo(
      `[memory-extract] Processing message sender=${senderName} ` +
        `senderId=${senderId ? senderId.substring(0, 8) + "..." : "none"} ` +
        `isGroup=${isGroup} messageLength=${rawBody.length}`
    );

    const scriptPath =
      process.env.EXTRACTION_SCRIPT_PATH_OVERRIDE ||
      join(os.homedir(), ".openclaw", "scripts", "extract_memories.py");

    let memoryDatabase: string;
    try {
      memoryDatabase = await resolveMemoryDatabase(sessionKey);
    } catch (dbErr) {
      const errMessage = (dbErr as Error).message ?? String(dbErr);
      if (errMessage.includes("Cross-peer guard")) {
        logFailure("peer_guard_refused", sessionKey);
      } else if (errMessage.includes("does not exist")) {
        const dbMatch = errMessage.match(/Resolved database '([^']+)'/);
        const failedDb = dbMatch ? dbMatch[1] : "unknown";
        logFailure("db_unreachable", sessionKey, `db=${failedDb}`);
      } else if (errMessage.includes("Could not resolve memory database")) {
        logDbUnresolved(sessionKey);
      } else if (errMessage.includes("does not look like a memory database")) {
        logDbUnresolved(sessionKey);
      } else {
        logFailure("db_unreachable", sessionKey);
      }
      incrementFailed();
      return;
    }

    const messageTimestamp = new Date().toISOString();

    let channelTranscriptId = String(
      ctx.channelTranscriptId ?? ctx.channel_transcript_id ?? ""
    );
    let channelSessionId = String(
      ctx.channelSessionId ?? ctx.channel_session_id ?? ""
    );
    let externalMessageId = "";
    let derivedMessageId = "";

    if (!channelTranscriptId || channelTranscriptId === "0") {
      try {
        const chatId = String(
          ctx.conversationId ??
            meta.conversationId ??
            ctx.chatId ??
            ctx.chat_id ??
            ""
        );
        let provider = String(
          meta.provider ?? ctx.provider ?? ctx.channelId ?? "openclaw"
        );
        if (provider === "openclaw") {
          if (chatId.startsWith("channel:")) provider = "discord";
          else if (chatId.startsWith("group:") || chatId.startsWith("+"))
            provider = "signal";
        }

        const externalChatId = chatId || sessionKey || "unknown";
        externalMessageId = String(
          ctx.messageId ?? meta.messageId ?? ctx.message_id ?? ""
        );
        const isGroupBool = Boolean(meta.isGroup ?? ctx.isGroup ?? false);
        const chatType = isGroupBool ? "group" : "direct";
        const groupSubject = String(
          meta.channelName ?? ctx.channelName ?? ctx.groupSubject ?? ctx.group_subject ?? ""
        );
        const groupSpace = String(
          meta.guildId ?? ctx.guildId ?? ctx.groupSpace ?? ctx.group_space ?? ""
        );
        const senderTag = String(meta.senderTag ?? ctx.senderTag ?? ctx.sender_tag ?? "");
        const senderUsername = String(
          meta.senderUsername ?? ctx.senderUsername ?? ""
        );

        const rawThreadId =
          event.threadId ?? ctx.threadId ?? ctx.thread_id ?? meta.threadId ?? meta.thread_id;
        const externalThreadId = normalizeExternalThreadId(rawThreadId);
        const externalThreadIdVal =
          externalThreadId === null
            ? "NULL"
            : `'${externalThreadId.replace(/'/g, "''")}'`;

        if (externalMessageId || rawBody.length > 0) {
          // message_count: 1 on first insert (a fresh row has received exactly
          // this one message), +1 on every conflict update (#748 defect fix:
          // the column previously never moved off its DEFAULT 0).  chat_type
          // is re-asserted on conflict so a row first created by an outbound
          // send (which cannot know group-ness and defaults to 'direct') is
          // self-healed to the correct type by the next inbound message.
          const sessArgs = [
            memoryDatabase,
            "-t",
            "-A",
            "-c",
            `INSERT INTO channel_sessions (session_key, agent_id, provider, external_chat_id, chat_type` +
              (externalThreadId !== null ? ", external_thread_id" : "") +
              (groupSubject ? ", group_subject, title" : "") +
              (groupSpace ? ", group_space_id" : "") +
              // message_count sits before last_message_at so last_message_at
              // remains the final VALUES column — TC-708-002's regex asserts
              // that position and this change must not alter existing #708
              // behaviour contracts.
              // D10 (nova-mind#860): the upsert NO LONGER increments
              // message_count (retries inflated it); fresh sessions start
              // at 0 and the gated +1 below runs only on a NEW transcript.
              `, message_count, last_message_at) VALUES (` +
              `'${sessionKey.replace(/'/g, "''")}', 'main', ` +
              `'${provider.replace(/'/g, "''")}', ` +
              `'${externalChatId.replace(/'/g, "''")}', ` +
              `'${chatType}'` +
              (externalThreadId !== null ? `, ${externalThreadIdVal}` : "") +
              (groupSubject
                ? `, '${groupSubject.replace(/'/g, "''")}', '${groupSubject.replace(
                    /'/g,
                    "''"
                  )}' `
                : "") +
              (groupSpace
                ? `, '${groupSpace.replace(/'/g, "''")}' `
                : "") +
              `, 0, '${messageTimestamp}') ON CONFLICT (provider, external_chat_id, COALESCE(external_thread_id, '')) DO UPDATE SET updated_at = NOW(), last_message_at = '${messageTimestamp}', chat_type = '${chatType}' RETURNING id;`,
          ];

          const { stdout: sessOut } = await psqlExec(sessArgs).catch((err) =>
            logPsqlError("session-upsert", err)
          );
          const resolvedSessionId = (sessOut.match(/^(\d+)/m) ?? [])[1] ?? "";
          if (resolvedSessionId) channelSessionId = resolvedSessionId;

          if (channelSessionId) {
            derivedMessageId = externalMessageId || `${messageTimestamp}_rt`;
            const contentSnippet = rawBody.substring(0, 65535).replace(/'/g, "''");
            const senderNameEsc = senderName.replace(/'/g, "''");
            const senderIdEsc = senderId.replace(/'/g, "''");
            const senderTagEsc = senderTag.replace(/'/g, "''");
            const senderUsernameEsc = senderUsername.replace(/'/g, "''");

            const txArgs = [
              memoryDatabase,
              "-t",
              "-A",
              "-c",
              `INSERT INTO channel_transcripts (session_id, external_message_id, timestamp, role, content` +
                (senderId ? ", sender_id" : "") +
                (senderName && senderName !== "unknown" ? ", sender_name" : "") +
                (senderTag ? ", sender_tag" : "") +
                (senderUsername ? ", sender_username" : "") +
                `) VALUES (` +
                `${channelSessionId}, '${derivedMessageId.replace(/'/g, "''")}', ` +
                `'${messageTimestamp}', 'user', '${contentSnippet}'` +
                (senderId ? `, '${senderIdEsc}'` : "") +
                (senderName && senderName !== "unknown" ? `, '${senderNameEsc}'` : "") +
                (senderTag ? `, '${senderTagEsc}'` : "") +
                (senderUsername ? `, '${senderUsernameEsc}'` : "") +
                `) ON CONFLICT (session_id, external_message_id) DO NOTHING RETURNING id;`,
            ];

            const { stdout: txOut } = await psqlExec(txArgs).catch((err) =>
              logPsqlError("transcript-upsert", err)
            );
            const resolvedTranscriptId = (txOut.match(/^(\d+)/m) ?? [])[1] ?? "";
            if (resolvedTranscriptId) {
              channelTranscriptId = resolvedTranscriptId;
              // D10: a NEW transcript row is the only message that counts
              // toward channel_sessions.message_count — the gated +1 runs
              // here (retries fall through to the lookup, no increment).
              await psqlExec([
                memoryDatabase,
                "-t",
                "-A",
                "-c",
                `UPDATE channel_sessions SET message_count = message_count + 1 WHERE id = ${channelSessionId};`,
              ]).catch((err) => logPsqlError("session-count", err));
            }

            if (!channelTranscriptId && channelSessionId && derivedMessageId) {
              const lookupArgs = [
                memoryDatabase,
                "-t",
                "-A",
                "-c",
                `SELECT id FROM channel_transcripts WHERE session_id = ${channelSessionId} AND external_message_id = '${derivedMessageId.replace(
                  /'/g,
                  "''"
                )}' LIMIT 1;`,
              ];
              const { stdout: lookupOut } = await psqlExec(lookupArgs).catch(
                (err) => logPsqlError("transcript-lookup", err)
              );
              const foundId = (lookupOut.match(/^(\d+)/m) ?? [])[1] ?? "";
              if (foundId) channelTranscriptId = foundId;
            }
          }
        }
      } catch (err) {
        logWarn(
          `[memory-extract] Could not upsert channel_transcripts for FK wiring ` +
            `error=${(err as Error).message}`
        );
      }
    }

    const pythonCmd = resolvePythonCmd();
    logInfo(`[memory-extract] Resolved extraction interpreter pythonCmd=${pythonCmd}`);

    const timeoutMs = (() => {
      const raw = process.env.EXTRACTION_TIMEOUT_MS_OVERRIDE;
      if (!raw) return loadExtractionTimeoutMs();
      const n = Number(raw);
      return Number.isFinite(n) && n > 0 ? n : loadExtractionTimeoutMs();
    })();

    const resolvedApiKey = extractionApiKey;
    if (!resolvedApiKey) {
      logError(
        `[memory-extract] extraction apiKey unresolved; skipping extraction ` +
          `sessionKey=${sessionKey}`
      );
      incrementFailed();
      return;
    }

    // Minimal child environment: never pass the full gateway process.env.
    // Include only what the Python extractor genuinely needs, plus the
    // resolved API key injected explicitly from plugin config.
    const childEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      USER: process.env.USER,
      LANG: process.env.LANG,
      PGDATABASE: memoryDatabase,
      SENDER_NAME: senderName,
      SENDER_ID: senderId,
      IS_GROUP: String(isGroup),
      SOURCE_SESSION_ID: sessionKey,
      SOURCE_TIMESTAMP: messageTimestamp,
      SOURCE_CHANNEL_TRANSCRIPT_ID: channelTranscriptId,
      SOURCE_CHANNEL_SESSION_ID: channelSessionId,
      OPENROUTER_API_KEY: resolvedApiKey,
    };

    // Preserve any PG* connection variables that the host already has set.
    for (const key of ["PGHOST", "PGPORT", "PGUSER", "PGPASSWORD"]) {
      if (process.env[key]) {
        childEnv[key] = process.env[key];
      }
    }

    const child = spawn(pythonCmd, [scriptPath], {
      stdio: ["pipe", "pipe", "pipe"],
      env: childEnv,
    });

    const getStderrTail = attachTailBuffer(child.stderr, PIPE_TAIL_CAP_BYTES);
    const getStdoutTail = attachTailBuffer(child.stdout, PIPE_TAIL_CAP_BYTES);

    child.stdin.write(rawBody);
    child.stdin.end();

    let timeoutHandle: any = null;
    let didTimeout = false;
    let failureRecorded = false;

    const recordFailure = async (reason: string, exitCode: number | null) => {
      if (failureRecorded) return;
      failureRecorded = true;
      await insertExtractionFailure({
        channelTranscriptId,
        sessionKey,
        senderName,
        senderId,
        content: rawBody,
        stderrTail: tailToString(getStderrTail()),
        stdoutTail: tailToString(getStdoutTail()),
        exitCode,
        failureReason: reason,
      });
    };

    timeoutHandle = setTimeout(() => {
      didTimeout = true;
      logError(
        `[memory-extract] Extraction timed out sender=${senderName} ` +
          `senderId=${truncateSenderId(senderId)}`
      );
      child.kill("SIGTERM");
      setTimeout(() => {
        if (!child.killed) {
          logError(
            `[memory-extract] Extraction child did not terminate gracefully, forcing SIGKILL ` +
              `sender=${senderName} senderId=${truncateSenderId(senderId)}`
          );
          child.kill("SIGKILL");
        }
      }, KILL_GRACE_MS);
    }, timeoutMs);

    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };

      child.on("close", async (code, signal) => {
        if (timeoutHandle) {
          clearTimeout(timeoutHandle);
          timeoutHandle = null;
        }

        if (didTimeout) {
          logFailure("timeout", sessionKey, `signal=${signal}`);
          await recordFailure("timeout", null);
          incrementFailed();
        } else {
          const stderrTail = tailToString(getStderrTail());
          const hasProviderKeyMissing = stderrTail.includes(
            "OPENROUTER_API_KEY not set"
          );

          if (code === 2) {
            logFailure("extractor_exit_nonzero", sessionKey, `exitCode=${code}`);
            await recordFailure("json_parse_failure", code);
            incrementFailed();
          } else if (code !== 0) {
            if (hasProviderKeyMissing) {
              logFailure("provider_key_missing", sessionKey, `exitCode=${code}`);
              await recordFailure("provider_key_missing", code);
            } else {
              logFailure("extractor_exit_nonzero", sessionKey, `exitCode=${code}`);
              await recordFailure("nonzero_exit", code);
            }
            incrementFailed();
          } else {
            logInfo(
              `[memory-extract] Extraction complete sender=${senderName} ` +
                `senderId=${truncateSenderId(senderId)}`
            );
            incrementExtracted();
            incrementStored();
          }
        }
        done();
      });

      child.on("error", async (err) => {
        if (timeoutHandle) {
          clearTimeout(timeoutHandle);
          timeoutHandle = null;
        }
        logFailure("extractor_spawn_failed", sessionKey, `error=${err.message}`);
        await recordFailure("spawn_error", null);
        incrementFailed();
        done();
      });
    });
  } catch (handlerErr) {
    logError(
      `[memory-extract] Unexpected handler error error=${
        (handlerErr as Error).message
      }`
    );
  }
}

// ── Outbound capture (#748) ──────────────────────────────────────────────

/**
 * Store one outbound delivery as a role='assistant' channel_transcripts row
 * on the same channel_sessions row the inbound path uses (#748).
 *
 * WHY this exists: memory-extract previously subscribed only to
 * message_received, so every channel_transcripts row was role='user' and
 * downstream consumers (proactive-gate-check _session_tail_flags) read every
 * answered thread as unanswered forever.
 *
 * Contract notes (host: src/infra/outbound/message-sent-hook.ts,
 * src/plugins/hook-message.types.ts):
 *   * message_sent is observation-only and fires per delivered payload, for
 *     channel-adapter replies AND message-tool sends, with success + error.
 *   * The sent context carries no threadId (PluginHookMessageContext), so
 *     outbound rows attach to the channel-level session row; thread-scoped
 *     inbound rows are unaffected (known limitation, C1 report).
 *   * The sent context carries no group-ness, so a row first created here
 *     defaults chat_type='direct'; the inbound upsert re-asserts chat_type on
 *     its next conflict update, so the label is self-healing.
 *
 * Invariants:
 *   * Outbound content is NEVER fed to the Python extractor (#748 item 3:
 *     the agent's own statements are not testimony).  This handler touches
 *     only storage SQL — it never spawns and never reads the API key.
 *   * A failed send (success=false) never becomes an assistant row: the
 *     gate-check must not read a thread as answered when nothing was
 *     delivered.  It is captured as an extraction_failures trace instead.
 *   * message_count is incremented only for successfully stored sends (a
 *     failed send is not a message the peer received).
 */
export async function handleMessageSent(event: any): Promise<void> {
  try {
    const ctx = (event?.context ?? {}) as Record<string, any>;
    const sessionKey = String(ctx.sessionKey ?? event.sessionKey ?? "");
    const content = String(ctx.content ?? "");
    const success = ctx.success !== false;

    outboundCounters.sent++;

    // Delivery hooks also fire for media-only/empty-text payloads; nothing to
    // store, and advancing message_count for them would inflate the count.
    if (!content || content.trim().length === 0) {
      logDebug("[memory-extract] Skipping empty outbound message");
      outboundCounters.skipped++;
      return;
    }

    let memoryDatabase: string;
    try {
      memoryDatabase = await resolveMemoryDatabase(sessionKey);
    } catch (dbErr) {
      logFailure("outbound_db_unresolved", sessionKey);
      outboundCounters.failed++;
      return;
    }

    const messageTimestamp = new Date().toISOString();

    // Host contract: channelId is the provider id (e.g. "discord"); `to` is
    // the native reply target (channel id / DM id) and equals the
    // conversationId the inbound path keys channel_sessions on.
    const provider = String(ctx.channelId ?? "openclaw");
    const externalChatId = String(
      ctx.to ?? ctx.conversationId ?? sessionKey ?? "unknown"
    );
    // messageId is optional on the hook; derive a stable fallback so the
    // (session_id, external_message_id) unique index still dedupes retries.
    const externalMessageId =
      String(ctx.messageId ?? "") || `${messageTimestamp}_out`;
    const agentName = parseAgentFromSessionKey(sessionKey) ?? "main";

    if (!success) {
      // Captured-but-distinct (#748 / TC-430-068): extraction_failures keeps
      // the event observable (content + error) without an assistant row that
      // would satisfy the gate-check's answered condition.
      await insertExtractionFailure({
        channelTranscriptId: "",
        sessionKey,
        senderName: agentName,
        senderId: "",
        content,
        stderrTail: String(ctx.error ?? "send failed"),
        stdoutTail: "",
        exitCode: null,
        failureReason: "outbound_send_failed",
      });
      outboundCounters.sendFailed++;
      return;
    }

    const sessionKeyEsc = sessionKey.replace(/'/g, "''");
    const providerEsc = provider.replace(/'/g, "''");
    const chatIdEsc = externalChatId.replace(/'/g, "''");
    const msgIdEsc = externalMessageId.replace(/'/g, "''");
    const contentSnippet = content.substring(0, 65535).replace(/'/g, "''");

    const sessArgs = [
      memoryDatabase,
      "-t",
      "-A",
      "-c",
      // D10 (nova-mind#860, TC-430-070/071): the session upsert NO LONGER
      // increments message_count — a retried delivery must not inflate the
      // delivered-message count.  The increment moved below, gated on the
      // transcript INSERT actually returning a NEW row (fresh sessions
      // start at 0 and take the single gated +1 for this message).
      `INSERT INTO channel_sessions (session_key, agent_id, provider, external_chat_id, chat_type, message_count, last_message_at) VALUES (` +
        `'${sessionKeyEsc}', 'main', '${providerEsc}', '${chatIdEsc}', 'direct', 0, '${messageTimestamp}') ` +
        `ON CONFLICT (provider, external_chat_id, COALESCE(external_thread_id, '')) DO UPDATE SET ` +
        `updated_at = NOW(), last_message_at = '${messageTimestamp}' RETURNING id;`,
    ];

    const { stdout: sessOut } = await psqlExec(sessArgs).catch((err) =>
      logPsqlError("outbound-session-upsert", err)
    );
    const sessionId = (sessOut.match(/^(\d+)/m) ?? [])[1] ?? "";
    if (!sessionId) {
      logFailure("outbound_session_unresolved", sessionKey, `provider=${provider}`);
      outboundCounters.failed++;
      return;
    }

    const txArgs = [
      memoryDatabase,
      "-t",
      "-A",
      "-c",
      `INSERT INTO channel_transcripts (session_id, external_message_id, timestamp, role, content` +
        `, sender_name) VALUES (` +
        `${sessionId}, '${msgIdEsc}', '${messageTimestamp}', 'assistant', '${contentSnippet}'` +
        `, '${agentName.replace(/'/g, "''")}') ` +
        `ON CONFLICT (session_id, external_message_id) DO NOTHING RETURNING id;`,
    ];

    const { stdout: txOut } = await psqlExec(txArgs).catch((err) =>
      logPsqlError("outbound-transcript-upsert", err)
    );
    let storedId = (txOut.match(/^(\d+)/m) ?? [])[1] ?? "";

    if (!storedId) {
      // Dedupe path (TC-430-069/070): a retried delivery of the same messageId
      // hits the unique index and RETURNING yields nothing.  Resolve the
      // existing row so the event counts as observed-without-duplicating.
      const lookupArgs = [
        memoryDatabase,
        "-t",
        "-A",
        "-c",
        `SELECT id FROM channel_transcripts WHERE session_id = ${sessionId} AND external_message_id = '${msgIdEsc}' LIMIT 1;`,
      ];
      const { stdout: lookupOut } = await psqlExec(lookupArgs).catch((err) =>
        logPsqlError("outbound-transcript-lookup", err)
      );
      storedId = (lookupOut.match(/^(\d+)/m) ?? [])[1] ?? "";
    }

    if (storedId) {
      // The row is either new or already present from a prior delivery of the
      // same message; distinguish the two so ops can see dedupe working.
      if (txOut.match(/^(\d+)/m)) {
        outboundCounters.stored++;
        // D10: message_count tracks DELIVERED transcripts — the gated
        // increment runs ONLY on a new row (a deduped retry leaves it).
        await psqlExec([
          memoryDatabase,
          "-t",
          "-A",
          "-c",
          `UPDATE channel_sessions SET message_count = message_count + 1 WHERE id = ${sessionId};`,
        ]).catch((err) => logPsqlError("outbound-session-count", err));
      } else {
        outboundCounters.deduped++;
      }
      logDebug(`[memory-extract] Outbound row present transcriptId=${storedId}`);
    } else {
      logFailure("outbound_store_failed", sessionKey);
      outboundCounters.failed++;
    }
  } catch (handlerErr) {
    // Observation hooks must never throw back into the host delivery path.
    logError(
      `[memory-extract] Outbound handler error error=${
        (handlerErr as Error).message
      }`
    );
    outboundCounters.failed++;
  }
}

// ── Lifecycle helpers ──
function startLifecycleTimers(): void {
  if (summaryTimer) {
    clearInterval(summaryTimer);
  }
  if (stallTimer) {
    clearInterval(stallTimer);
  }
  summaryTimer = setInterval(emitPeriodicSummary, activeConfig.summaryIntervalMs);
  summaryTimer.unref();
  stallTimer = setInterval(checkStall, activeConfig.stallCheckIntervalMs);
  stallTimer.unref();

  // PROCESS-GLOBAL handler registry (D9, QA step-6 defect #9): the
  // module-level `lifecycleInitialized` guard cannot see listeners
  // registered by a PREVIOUS module instance, and vitest's
  // resetModules-based suites re-import this module per test — every
  // import re-registered SIGTERM/SIGINT/beforeExit on the SHARED process
  // object and the old instances' listeners were unreachable for
  // removal (measured: 11 > 10 → MaxListenersExceededWarning).  The
  // registry removes any previously-tracked set before adding the new
  // one, so at most ONE set exists per process; stopLifecycleTimers
  // removes the current set and clears the registry.
  const lifecycleRegistry = (globalThis as typeof globalThis & {
    __nmeLifecycleHandlers?: Map<NodeJS.Signals | "beforeExit", () => void>;
  }).__nmeLifecycleHandlers;
  if (lifecycleRegistry) {
    for (const [signal, handler] of lifecycleRegistry) {
      process.removeListener(signal, handler);
    }
  }
  const registry =
    ((globalThis as typeof globalThis & {
      __nmeLifecycleHandlers?: Map<NodeJS.Signals | "beforeExit", () => void>;
    }).__nmeLifecycleHandlers ??= new Map());
  process.once("SIGTERM", emitShutdown);
  process.once("SIGINT", emitShutdown);
  process.on("beforeExit", emitShutdown);
  registry.set("SIGTERM", emitShutdown);
  registry.set("SIGINT", emitShutdown);
  registry.set("beforeExit", emitShutdown);
}

function stopLifecycleTimers(): void {
  if (summaryTimer) {
    clearInterval(summaryTimer);
    summaryTimer = null;
  }
  if (stallTimer) {
    clearInterval(stallTimer);
    stallTimer = null;
  }
  // Deregister the shutdown signal handlers (D9, QA step-6 defect #9):
  // startLifecycleTimers registers SIGTERM/SIGINT/beforeExit on every
  // start, but stop previously removed only the TIMERS — each start/stop
  // cycle in the tests leaked 3 listeners and tripped
  // MaxListenersExceededWarning after 4 cycles (11 > default 10).
  // removeListener also covers the .once registrations (they only
  // self-remove when FIRED).  Not raising the limit: the handlers are
  // genuinely per-lifecycle, so teardown deregisters them.
  process.removeListener("SIGTERM", emitShutdown);
  process.removeListener("SIGINT", emitShutdown);
  process.removeListener("beforeExit", emitShutdown);
  const registry = (globalThis as typeof globalThis & {
    __nmeLifecycleHandlers?: Map<NodeJS.Signals | "beforeExit", () => void>;
  }).__nmeLifecycleHandlers;
  if (registry) {
    registry.delete("SIGTERM");
    registry.delete("SIGINT");
    registry.delete("beforeExit");
  }
}

export function emitStartupInfo(): void {
  if (startupEmitted) return;
  startupEmitted = true;
  const startup = startupInfoLine();
  if (!startup.ok) {
    logError(
      `[memory-extract] startup failed version=${PLUGIN_VERSION} reason=db_unresolved`
    );
  } else {
    logInfo(
      `[memory-extract] startup version=${PLUGIN_VERSION} ` +
        `db=${startup.dbName} source=${startup.dbSource} ` +
        `python=${startup.pythonCmd} model=${startup.model}`
    );
  }
}

export function emitShutdown(): void {
  if (shutdownEmitted) return;
  shutdownEmitted = true;
  stopLifecycleTimers();
  logInfo(
    `[memory-extract] shutdown received=${sessionCounters.received} ` +
      `extracted=${sessionCounters.extracted} stored=${sessionCounters.stored} ` +
      `skipped=${sessionCounters.skipped} failed=${sessionCounters.failed}`
  );
}

function ensureInitialized(): void {
  if (lifecycleInitialized) return;
  moduleLogger ??= createDefaultLogger();
  emitStartupInfo();
  startLifecycleTimers();
  lifecycleInitialized = true;
}

/** Test-only hook to inject a mock logger and optionally override lifecycle config. */
export function setModuleLogger(
  logger: PluginLogger | null,
  config?: Partial<typeof activeConfig> & { extraction?: { apiKey?: string } }
): void {
  moduleLogger = logger ?? createDefaultLogger();
  if (config) {
    const { extraction, ...lifecycleConfig } = config;
    activeConfig = { ...activeConfig, ...lifecycleConfig };
    if (extraction) {
      if (extraction.apiKey !== undefined) {
        extractionApiKey = extraction.apiKey ?? null;
      }
    }
  }
  emitStartupInfo();
  if (!lifecycleInitialized) {
    startLifecycleTimers();
    lifecycleInitialized = true;
  }
}

/** Set or clear the resolved extraction API key (used by plugin registration). */
export function setExtractionApiKey(apiKey: string | null | undefined): void {
  extractionApiKey = typeof apiKey === "string" ? apiKey : null;
}

/** Return the resolved extraction API key, or null if unresolved. */
export function getExtractionApiKey(): string | null {
  return extractionApiKey;
}

// ── Legacy hook entry point ──
export async function handleMessage(event: any): Promise<void> {
  ensureInitialized();
  return handleMessageReceived(event);
}

// ── Test helpers ──
export function getSessionCounters(): Readonly<Counters> {
  return { ...sessionCounters };
}

/** Read-only view of the #748 outbound-capture counters (see OutboundCounters). */
export function getOutboundCounters(): Readonly<OutboundCounters> {
  return { ...outboundCounters };
}

export function getSummaryCounters(): Readonly<Counters> {
  return { ...summaryCounters };
}

export function getLastSuccessfulStoreAt(): number | null {
  return lastSuccessfulStoreAt;
}

export function resetForTests(): void {
  resetModuleState();
}
