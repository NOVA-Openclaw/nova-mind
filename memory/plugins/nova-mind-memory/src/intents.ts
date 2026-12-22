/**
 * Standing-intent engine for nova-mind-memory (C7).
 *
 * The `intent` tool is re-provided with memory-core's EXACT schema and
 * firing semantics (Judge ruling D + approved Q3 — without the
 * before_prompt_build firing, the tool would be inert on cutover):
 *   * Tool schema: extensions/memory-core/index.ts:86-109
 *     (StandingIntentSchema: action create|list|cancel, id, description,
 *     triggerKeywords, scope conversation|channel|anywhere default
 *     channel, senderScope sender|anyone default sender, expiresAt,
 *     maxFires, cooldownSeconds, status).
 *   * Defaults: standing-intents-model.ts:1-5 (cooldown 24h, maxFires 3,
 *     expiry 90 days, injection caps 3 intents / 1200 chars).
 *   * Eligibility: standing-intents-model.ts:303-315
 *     (isEligibleStandingIntentTurn — trigger user, a session, and a
 *     channel identity).
 *   * Injection format: standing-intents-model.ts:284-286
 *     (<standing_intents> blocks, "Standing intent (created YYYY-MM-DD):"),
 *     capped by 292-300 (buildStandingIntentContext).
 *   * Scope encodings: standing-intents-model.ts:74-105 (["v1", ...]
 *     arrays for channel and sender scopes).
 *
 * Persistence: the per-agent <agent>_memory database, nova_intents
 * (migration 091, schema-mirroring memory-core's standing_intents row —
 * src/state/openclaw-agent-schema.sql:768-785, read-only reference), so
 * per-agent isolation comes from the per-agent DBs by construction.
 *
 * Import (TC-430-046): every boot, idempotent by memory-core's source
 * intent id, from memory-core's per-agent SQLite store
 * (<stateDir>/agents/<agentId>/agent/openclaw-agent.sqlite —
 * src/state/openclaw-agent-db.paths.ts:22-36), read ONLY, and provably
 * harmless to the LIVE gateway store (C7b ruling):
 *   * Opened with node:sqlite {readOnly: true, timeout: 250} — the read-
 *     only open MODE cannot create a missing file (verified: the open
 *     itself throws), cannot write (verified: "attempt to write a
 *     readonly database"), and the 250ms busy timeout is short enough
 *     that a locked store (live gateway in a write transaction) warns
 *     and skips until the next boot rather than blocking startup.  No
 *     retry loops anywhere; the every-boot schedule IS the retry.
 *   * Exactly one SELECT runs on the handle, no explicit transaction, and
 *     the handle closes in a finally block immediately after the read.
 *   * existsSync() stays as a cheap pre-check (defense in depth: even
 *     without it, the readOnly open cannot create the file).
 */

import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "path";
import { homedir } from "os";
import type { AgentDbRegistry, AgentPoolLike } from "./agent-db.js";
import { resolveAgentIdFromSessionKey } from "./agent-db.js";

// ── memory-core's constants (standing-intents-model.ts:1-5) ──
const DEFAULT_COOLDOWN_SECONDS = 24 * 60 * 60;
const DEFAULT_MAX_FIRES = 3;
const DEFAULT_EXPIRY_MS = 90 * 24 * 60 * 60_000;
const INTENT_INJECTION_MAX_COUNT = 3;
const INTENT_INJECTION_MAX_CHARS = 1_200;

// ── String bounds (C5-verify LOW finding applies to C7 strings too) ──
const DESCRIPTION_MAX_CHARS = 2000; // beyond any sane reminder, under document scale
const ID_MAX_CHARS = 200; // nmm-uuid + memory-core ids are far shorter
const KEYWORD_MAX_CHARS = 200;
const MAX_KEYWORDS = 20; // matching cost scales with keywords, not intent count

/** The tool parameter schema — memory-core's StandingIntentSchema verbatim
 * (index.ts:86-109) plus maxLength bounds with derivation comments above. */
export const INTENT_PARAMETERS = {
  type: "object",
  properties: {
    action: { type: "string", enum: ["create", "list", "cancel"] },
    id: { type: "string", maxLength: ID_MAX_CHARS },
    description: { type: "string", maxLength: DESCRIPTION_MAX_CHARS },
    triggerKeywords: { type: "array", items: { type: "string", maxLength: KEYWORD_MAX_CHARS } },
    scope: { type: "string", enum: ["conversation", "channel", "anywhere"], default: "channel" },
    senderScope: { type: "string", enum: ["sender", "anyone"], default: "sender" },
    expiresAt: { type: "string", maxLength: 100 },
    maxFires: { type: "integer", minimum: 1 },
    cooldownSeconds: { type: "integer", minimum: 0 },
    status: {
      type: "string",
      enum: ["pending", "armed", "fired", "done", "cancelled", "expired"],
    },
  },
  required: ["action"],
  additionalProperties: false,
} as const;

/** A listable/firable intent (memory-core's StandingIntent shape). */
/** The list-output shape, aligned with memory-core's StandingIntent
 * (extensions/memory-core/src/standing-intents-model.ts:11-27): the
 * scope-identity fields (triggerEmbedding/channelScope/senderScope/
 * creatorSender/sourceSessionId) are present so a consumer written
 * against memory-core's list reads ours unchanged.  `origin` stays our
 * extension (native vs imported); `triggerEmbedding` is always null —
 * migration 091 carries no trigger-embedding column (memory-core's
 * standing_intents does, model.ts:16). */
export interface NovaIntent {
  id: string;
  origin: "native" | "memory-core";
  description: string;
  triggerKeywords: string[];
  /** Always null in v1 (no embedding column in 091) — aligned field. */
  triggerEmbedding: string | null;
  scope: "conversation" | "channel" | "anywhere";
  channelScope: string | null;
  senderScope: string | null;
  creatorSender: string | null;
  status: "pending" | "armed" | "fired" | "done" | "cancelled" | "expired";
  expiresAt: number;
  maxFires: number;
  fireCount: number;
  cooldownSeconds: number;
  lastFiredAt: number | null;
  createdAt: number;
  sourceSessionId: string | null;
}

/** Channel identity facts from the host ctx (tool or hook). */
export interface IntentTurnContext {
  agentId?: string;
  sessionKey?: string;
  sessionId?: string;
  trigger?: string;
  messageProvider?: string;
  channelId?: string;
  chatId?: string;
  conversationId?: string;
  accountId?: string;
  senderId?: string;
  senderName?: string;
}

/**
 * memory-core's eligibility gate, verbatim semantics
 * (standing-intents-model.ts:303-315): user turns only, a session must
 * exist, and a channel identity must be present (webchat counts).
 */
export function isEligibleIntentTurn(ctx: IntentTurnContext): boolean {
  if (ctx.trigger !== "user" || (!ctx.sessionKey && !ctx.sessionId)) {
    return false;
  }
  const provider = ctx.messageProvider?.trim().toLowerCase();
  return provider === "webchat" || Boolean(ctx.channelId?.trim() || ctx.chatId?.trim());
}

/** Encode a channel scope the way memory-core stores it
 * (standing-intents-model.ts:82-92): ["v1", scope, account, provider, id]. */
export function encodeChannelScope(params: {
  scope: "conversation" | "channel";
  provider: string;
  accountId: string;
  identity: string;
}): string {
  return JSON.stringify([
    "v1",
    params.scope,
    params.accountId,
    params.provider.toLowerCase(),
    params.identity,
  ]);
}

/** Encode a sender scope (standing-intents-model.ts:97-106). */
export function encodeSenderScope(params: {
  provider: string;
  accountId: string;
  senderId: string;
}): string {
  return JSON.stringify([
    "v1",
    params.senderId.toLowerCase(),
    params.accountId,
    params.provider.toLowerCase(),
  ]);
}

/** Row mapper: DB row -> NovaIntent (trigger_keywords JSON -> array). */
function rowToIntent(row: Record<string, unknown>): NovaIntent {
  let keywords: string[] = [];
  try {
    const parsed = JSON.parse(String(row.trigger_keywords ?? "[]"));
    if (Array.isArray(parsed)) keywords = parsed.map(String);
  } catch {
    /* a malformed keywords payload degrades to no keywords */
  }
  return {
    id: String(row.id),
    origin: row.origin === "memory-core" ? "memory-core" : "native",
    description: String(row.description ?? ""),
    triggerKeywords: keywords,
    triggerEmbedding: null, // 091 has no trigger-embedding column (model.ts:16)
    scope: (["conversation", "channel", "anywhere"].includes(String(row.scope))
      ? row.scope
      : "channel") as NovaIntent["scope"],
    channelScope: row.channel_scope === null || row.channel_scope === undefined
      ? null
      : String(row.channel_scope),
    senderScope: row.sender_scope === null || row.sender_scope === undefined
      ? null
      : String(row.sender_scope),
    creatorSender: row.creator_sender === null || row.creator_sender === undefined
      ? null
      : String(row.creator_sender),
    status: String(row.status) as NovaIntent["status"],
    expiresAt: Number(row.expires_at),
    maxFires: Number(row.max_fires),
    fireCount: Number(row.fire_count),
    cooldownSeconds: Number(row.cooldown_seconds),
    lastFiredAt: row.last_fired_at === null ? null : Number(row.last_fired_at),
    createdAt: Number(row.created_at),
    sourceSessionId: row.source_session_id === null || row.source_session_id === undefined
      ? null
      : String(row.source_session_id),
  };
}

/** Parse a stored scope array; null when absent/malformed. */
function parseScopeArray(value: unknown): string[] | null {
  try {
    const parsed = JSON.parse(String(value ?? "null"));
    return Array.isArray(parsed) ? parsed.map(String) : null;
  } catch {
    return null;
  }
}

/**
 * Create one intent (memory-core's create path: status armed immediately —
 * the tool description's "A created intent is armed").  Native ids carry
 * the nmm- prefix so they can never collide with imported ids.
 */
export async function createIntent(params: {
  registry: AgentDbRegistry;
  agentId: string;
  input: Record<string, unknown>;
  ctx: IntentTurnContext;
}): Promise<NovaIntent | { error: string }> {
  const description = String(params.input.description ?? "").trim();
  if (!description) return { error: "intent create requires a description" };
  if (description.length > DESCRIPTION_MAX_CHARS) {
    return { error: `description exceeds ${DESCRIPTION_MAX_CHARS} characters` };
  }
  const rawKeywords = params.input.triggerKeywords;
  if (!Array.isArray(rawKeywords) || rawKeywords.length === 0) {
    return { error: "intent create requires at least one triggerKeyword" };
  }
  if (rawKeywords.length > MAX_KEYWORDS) {
    return { error: `at most ${MAX_KEYWORDS} triggerKeywords are supported` };
  }
  const keywords = rawKeywords.map(String).map((k) => k.trim()).filter(Boolean);
  if (keywords.some((k) => k.length > KEYWORD_MAX_CHARS)) {
    return { error: `a triggerKeyword exceeds ${KEYWORD_MAX_CHARS} characters` };
  }

  const scope = (["conversation", "channel", "anywhere"].includes(String(params.input.scope))
    ? params.input.scope
    : "channel") as NovaIntent["scope"];
  const now = Date.now();
  // expiresAt: memory-core accepts a timestamp string; default 90 days
  // (model.ts:3).
  const expiresAt = params.input.expiresAt
    ? Math.floor(new Date(String(params.input.expiresAt)).getTime())
    : now + DEFAULT_EXPIRY_MS;
  const maxFires =
    typeof params.input.maxFires === "number" && params.input.maxFires >= 1
      ? Math.floor(params.input.maxFires)
      : DEFAULT_MAX_FIRES;
  const cooldownSeconds =
    typeof params.input.cooldownSeconds === "number" && params.input.cooldownSeconds >= 0
      ? Math.floor(params.input.cooldownSeconds)
      : DEFAULT_COOLDOWN_SECONDS;

  const provider = String(params.ctx.channelId ?? params.ctx.messageProvider ?? "").trim();
  const accountId = String(params.ctx.accountId ?? "default").trim() || "default";
  const conversationId = String(params.ctx.conversationId ?? params.ctx.chatId ?? "").trim();
  const senderId = String(params.ctx.senderId ?? "").trim();

  const channelScope =
    scope === "anywhere" || !provider || !conversationId
      ? null
      : encodeChannelScope({
          scope: scope === "conversation" ? "conversation" : "channel",
          provider,
          accountId,
          identity: conversationId,
        });
  const senderScope =
    params.input.senderScope === "anyone" || !provider || !senderId
      ? null
      : encodeSenderScope({ provider, accountId, senderId });

  const id = `nmm-${randomUUID()}`;
  await params.registry.withAgent(params.agentId, async (pool: AgentPoolLike) => {
    await pool.query(
      `INSERT INTO nova_intents (id, origin, description, trigger_keywords, scope, ` +
        `channel_scope, sender_scope, creator_sender, status, expires_at, max_fires, ` +
        `fire_count, cooldown_seconds, created_at, source_session_id, imported_at) ` +
        `VALUES ($1, 'native', $2, $3, $4, $5, $6, $7, 'armed', $8, $9, 0, $10, $11, $12, NULL)`,
      [
        id,
        description,
        JSON.stringify(keywords),
        scope,
        channelScope,
        senderScope,
        senderId || null,
        expiresAt,
        maxFires,
        cooldownSeconds,
        now,
        params.ctx.sessionKey ?? null,
      ]
    );
  });
  const rows = await listIntents({ registry: params.registry, agentId: params.agentId });
  const created = rows.find((intent) => intent.id === id);
  return created ?? { error: "intent created but could not be read back" };
}

/** List intents (optionally filtered by status), newest first. */
export async function listIntents(params: {
  registry: AgentDbRegistry;
  agentId: string;
  status?: string;
}): Promise<NovaIntent[]> {
  const rows = await params.registry.withAgent(params.agentId, async (pool: AgentPoolLike) => {
    const result = await pool.query(
      params.status
        ? `SELECT * FROM nova_intents WHERE status = $1 ORDER BY created_at DESC`
        : `SELECT * FROM nova_intents ORDER BY created_at DESC`,
      params.status ? [params.status] : []
    );
    return result.rows ?? [];
  });
  return rows.map((row) => rowToIntent(row as Record<string, unknown>));
}

/** Cancel one intent by id (no-op on unknown or terminal intents). */
export async function cancelIntent(params: {
  registry: AgentDbRegistry;
  agentId: string;
  id: string;
}): Promise<NovaIntent | null> {
  await params.registry.withAgent(params.agentId, async (pool: AgentPoolLike) => {
    await pool.query(
      `UPDATE nova_intents SET status = 'cancelled' ` +
        `WHERE id = $1 AND status IN ('pending', 'armed', 'fired')`,
      [params.id]
    );
  });
  const all = await listIntents({ registry: params.registry, agentId: params.agentId });
  return all.find((intent) => intent.id === params.id && intent.status === "cancelled") ?? null;
}

/** Does this intent's channel/sender scope admit the given turn? */
function scopeAdmits(intent: Record<string, unknown>, ctx: IntentTurnContext): boolean {
  const channelScope = parseScopeArray(intent.channel_scope);
  if (channelScope !== null) {
    // ["v1", "channel"|"conversation", account, provider, identity]
    const [, , account, provider, identity] = channelScope;
    const currentIdentity = String(ctx.conversationId ?? ctx.chatId ?? "");
    const currentProvider = String(ctx.channelId ?? ctx.messageProvider ?? "").toLowerCase();
    if (account !== (ctx.accountId ?? "default")) return false;
    if (provider !== currentProvider) return false;
    if (identity !== currentIdentity) return false;
  }
  const senderScope = parseScopeArray(intent.sender_scope);
  if (senderScope !== null) {
    const [, senderId, , provider] = senderScope;
    if (senderId !== String(ctx.senderId ?? "").toLowerCase()) return false;
    if (provider !== String(ctx.channelId ?? ctx.messageProvider ?? "").toLowerCase()) {
      return false;
    }
  }
  return true;
}

/** Word-boundary keyword match against the prompt text (memory-core's
 * FTS matches tokenized phrases; a whole-token containment is the honest
 * equivalent for our keyword array). */
function keywordMatches(promptText: string, keywords: string[]): boolean {
  const haystack = promptText.toLowerCase();
  return keywords.some((keyword) => {
    const needle = keyword.toLowerCase();
    const at = haystack.indexOf(needle);
    while (at !== -1) {
      const before = at === 0 || /\W/.test(haystack[at - 1]);
      const after = at + needle.length >= haystack.length || /\W/.test(haystack[at + needle.length]);
      if (before && after) return true;
      return haystack.indexOf(needle, at + 1) !== -1 && false;
    }
    return false;
  });
}

/**
 * The before_prompt_build firing path (approved Q3): eligibility gate,
 * scope + keyword matching, cooldown/maxFires/expiry gating, exact
 * memory-core injection format with the 3/1200 caps.  Returns the
 * prependContext string or undefined.
 */
export async function fireIntents(params: {
  registry: AgentDbRegistry;
  ctx: IntentTurnContext;
  promptText: string;
  nowMs?: number;
}): Promise<string | undefined> {
  if (!isEligibleIntentTurn(params.ctx)) return undefined;
  // #876: pool routing keys on the DB-OWNING agent (subagent/focus turns
  // share the host peer's database — resolveTurnDbAgentId); row scoping in
  // this store is channel/sender-based (channel_scope/sender_scope/source_
  // session_id), never agent-keyed, so ONLY withAgent's target changes and
  // intent visibility semantics stay exactly as before.
  const agentId = params.registry.resolveTurnDbAgentId({
    agentId: params.ctx.agentId,
    sessionKey: params.ctx.sessionKey,
  });
  const now = params.nowMs ?? Date.now();

  const rows = await params.registry.withAgent(agentId, async (pool: AgentPoolLike) => {
    const result = await pool.query(
      `SELECT * FROM nova_intents WHERE status IN ('armed', 'fired') AND expires_at > $1 ` +
        `AND (last_fired_at IS NULL OR last_fired_at + cooldown_seconds * 1000 <= $1) ` +
        `AND fire_count < max_fires`,
      [now]
    );
    return result.rows ?? [];
  });

  const matched: Array<{ row: Record<string, unknown>; intent: NovaIntent }> = [];
  for (const row of rows) {
    const intent = rowToIntent(row as Record<string, unknown>);
    if (!scopeAdmits(row as Record<string, unknown>, params.ctx)) continue;
    if (!keywordMatches(params.promptText, intent.triggerKeywords)) continue;
    matched.push({ row: row as Record<string, unknown>, intent });
  }

  // Injection caps: 3 intents, 1200 chars (model.ts:4-5, 292-300).
  const included = matched.slice(0, INTENT_INJECTION_MAX_COUNT);
  const lines: string[] = [];
  let total = 0;
  for (const { intent } of included) {
    const line = `Standing intent (created ${new Date(intent.createdAt).toISOString().slice(0, 10)}): ${intent.description}`;
    if (total + line.length > INTENT_INJECTION_MAX_CHARS) break;
    lines.push(line);
    total += line.length;
  }
  if (lines.length === 0) return undefined;

  // Record the fire for every injected intent (status flips to 'fired' at
  // maxFires exhaustion; memory-core's sweep owns done/expired later).
  for (const { row } of included) {
    await params.registry.withAgent(agentId, async (pool: AgentPoolLike) => {
      await pool.query(
        `UPDATE nova_intents SET fire_count = fire_count + 1, last_fired_at = $2, ` +
          `status = CASE WHEN fire_count + 1 >= max_fires THEN 'fired' ELSE status END ` +
          `WHERE id = $1`,
        [String(row.id), now]
      );
    });
  }
  return `<standing_intents>\n${lines.join("\n")}\n</standing_intents>`;
}

/**
 * Every-boot idempotent import from memory-core's intent store
 * (TC-430-046): keyed on memory-core's source intent id; rows already
 * imported are no-ops; a source intent created after the first import
 * lands on the next boot.  The store is opened READ-ONLY and never
 * mutated.  This is the clean precursor of C8's job-ownership mechanism:
 * an in-flight map dedupes concurrent import jobs per agent, exactly like
 * the registry's in-flight opens.
 */
const inflightImports = new Map<string, Promise<number>>();

/** Resolve memory-core's store path (openclaw-agent-db.paths.ts:35).
 * D6 fix loop (nova-mind#860, TC-430-046): the real host layout is
 * <state>/agents/<agentId>/agent/openclaw-agent.sqlite where <state> is
 * ~/.openclaw by default and OPENCLAW_STATE_DIR when the host pins a state
 * dir (resolveEffectiveAgentDir honors it) — e.g. nova-staging measured
 * ~/.openclaw/agents/nova-staging/agent/openclaw-agent.sqlite. The
 * pre-fix code inserted a bogus "state" segment
 * (~/.openclaw/state/agents/...) that never exists, silently returning 0
 * imported intents on every real boot. Exact parity with sweep.ts:73
 * (resolveSessionStorePath) when OPENCLAW_STATE_DIR is unset. */
export function resolveMemoryCoreStorePath(agentId: string): string {
  const override = process.env.NMM_INTENTS_STORE_PATH_OVERRIDE;
  if (override) return override;
  const stateDir = process.env.OPENCLAW_STATE_DIR || join(homedir(), ".openclaw");
  return join(stateDir, "agents", agentId, "agent", "openclaw-agent.sqlite");
}

/** Import once per boot per agent; returns the number of new rows. */
export async function importMemoryCoreIntents(params: {
  registry: AgentDbRegistry;
  agentId: string;
  storePath?: string;
  logger?: { warn?: (m: string) => void };
}): Promise<number> {
  const key = params.agentId;
  const inflight = inflightImports.get(key);
  if (inflight) return inflight;
  const job = (async () => {
    const storePath = params.storePath ?? resolveMemoryCoreStorePath(params.agentId);
    if (!existsSync(storePath)) return 0;
    let sourceRows: Array<Record<string, unknown>> = [];
    try {
      // node:sqlite is a built-in in Node 22.5+/24.  readOnly MODE (not a
      // convention): the open cannot create or write the file, and the
      // 250ms busy timeout makes a locked store a warn-and-skip, never a
      // startup block.  Both verified against Node 24's runtime in the
      // C7b harmlessness tests.
      const { DatabaseSync } = await import("node:sqlite");
      const db = new DatabaseSync(storePath, { readOnly: true, timeout: 250 });
      try {
        const statement = db.prepare(
          `SELECT id, description, trigger_keywords, channel_scope, sender_scope, ` +
            `creator_sender, status, expires_at, max_fires, fire_count, cooldown_seconds, ` +
            `last_fired_at, created_at, source_session_id ` +
            `FROM standing_intents WHERE status IN ('pending', 'armed', 'fired')`
        );
        sourceRows = statement.all() as Array<Record<string, unknown>>;
      } finally {
        db.close();
      }
    } catch (err) {
      params.logger?.warn?.(
        `[nova-mind-memory] intent import skipped agent=${params.agentId} reason=${String((err as Error).message).slice(0, 120)}`
      );
      return 0;
    }
    let imported = 0;
    for (const row of sourceRows) {
      try {
        // Idempotency: ON CONFLICT (id) DO NOTHING keyed on memory-core's
        // source id — re-runs are verified no-ops, staggered rows import.
        // Scope derivation in JS, not SQL CASE: the imported channel_scope
        // array's second element names the scope (standing-intents-model.ts
        // stored format) — bound as a plain parameter.
        const channelScopeJson =
          row.channel_scope === null ? null : String(row.channel_scope);
        let scopeValue: "conversation" | "channel" | "anywhere" = "anywhere";
        if (channelScopeJson !== null) {
          const parsed = parseScopeArray(channelScopeJson);
          scopeValue = parsed?.[1] === "conversation" ? "conversation" : "channel";
        }
        const inserted = await params.registry.withAgent(params.agentId, async (pool: AgentPoolLike) => {
          const result = await pool.query(
            `INSERT INTO nova_intents (id, origin, description, trigger_keywords, scope, ` +
              `channel_scope, sender_scope, creator_sender, status, expires_at, max_fires, ` +
              `fire_count, cooldown_seconds, last_fired_at, created_at, source_session_id, imported_at) ` +
              `VALUES ($1, 'memory-core', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16) ` +
              `ON CONFLICT (id) DO NOTHING RETURNING id`,
            [
              String(row.id),
              String(row.description ?? ""),
              JSON.stringify(parseStoredKeywords(String(row.trigger_keywords ?? ""))),
              scopeValue,
              channelScopeJson,
              row.sender_scope === null ? null : String(row.sender_scope),
              row.creator_sender === null ? null : String(row.creator_sender),
              String(row.status ?? "armed"),
              Number(row.expires_at ?? 0),
              Number(row.max_fires ?? DEFAULT_MAX_FIRES),
              Number(row.fire_count ?? 0),
              Number(row.cooldown_seconds ?? DEFAULT_COOLDOWN_SECONDS),
              row.last_fired_at === null ? null : Number(row.last_fired_at),
              Number(row.created_at ?? 0),
              row.source_session_id === null ? null : String(row.source_session_id),
              Date.now(),
            ]
          );
          // RETURNING id: a conflict (already imported) yields no row, so
          // the count reflects actual insertions, not attempts.
          return (result.rows ?? []).length;
        });
        imported += inserted;
      } catch {
        /* a single bad row never blocks the rest of the import */
      }
    }
    return imported;
  })();
  inflightImports.set(key, job);
  try {
    return await job;
  } finally {
    inflightImports.delete(key);
  }
}

/** Parse memory-core's delimited trigger_keywords into an array
 * (standing-intents-model.ts:162 — parseStoredTriggerKeywords). */
function parseStoredKeywords(value: string): string[] {
  return value
    .split(/[,\n]/)
    .map((k) => k.trim())
    .filter(Boolean);
}
