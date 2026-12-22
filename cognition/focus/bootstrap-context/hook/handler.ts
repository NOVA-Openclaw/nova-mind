/**
 * Database Bootstrap Context Hook
 *
 * Intercepts agent:bootstrap event to load context from database
 * instead of (or in addition to) filesystem files.
 *
 * Falls back to static files if database unavailable.
 *
 * Focus subagent bootstraps (nova-mind#850): a focus is a SAME-AGENT
 * subagent spawn whose domain assignment rides the spawn label
 * ('Focus[<domain>, ...]', comma-separated for several domains). Any
 * subagent session (session key agent:<id>:subagent:<uuid>) is served by
 * get_agent_focus_bootstrap(): the agent's own AGENT rows minus HEARTBEAT
 * (no path ever gives a subagent HEARTBEAT — the parent already
 * heartbeats), the labeled domains' DOMAIN/WORKFLOW rows (or the agent's
 * own domain selection when no Focus label is present — this covers named
 * cross-agent subagents too), plus the FOCUS_SCOPE clause in focus mode.
 * A label is resolved from event.context.sessionLabel (nova-openclaw#268)
 * with a try/catch-guarded read of the child session entry's own stored
 * label as the fallback; sessionLabel wins on disagreement.
 *
 * For ANY subagent session the hook names every returned file 'AGENTS.md'
 * (distinct db: path per file) because OpenClaw's post-hook filter keeps
 * only AGENTS.md-named files for subagent sessions — nameless db: files
 * are silently dropped there (nova-mind#852).
 *
 * Channel-bound focus agents (nova-mind#718): a DEDICATED focus agent
 * (agentId 'focus-<slug>', session key agent:focus-<slug>:discord:
 * channel:<id> — an OpenClaw RouteBindingSchema route, NOT a subagent
 * spawn) is served by the same focus composition with the HOST PEER's
 * AGENT rows (a focus agent owns none of its own), domains resolved
 * Focus[...] label > agent_domains assignment > canonicalized slug
 * (never NULL — null would leak the host peer's orchestrator domains),
 * fail-closed unknown-domain NOTICE on unmatched slugs, and native db:
 * filenames (the AGENTS.md rename stays keyed on the subagent session
 * shape alone). No path ever gives a focus agent HEARTBEAT.
 *
 * Tier order and budget (nova-mind#767/#795/#854, final v3 design) apply
 * to ALL sessions: rows are ordered AGENT, UNIVERSAL, GLOBAL, generated
 * domain list, DOMAIN, WORKFLOW, SCOPE; when over budget, WHOLE records
 * drop from the tail of that order, one log line per drop — never a
 * mid-record cut. The budget is min(OpenClaw per-file cap, OpenClaw
 * total cap, 20% of the run's primary context_window in chars), so
 * OpenClaw's own (mid-text) truncation never actually triggers. The
 * context window is read ONLY from this agent's own DB's ai_models
 * view/table; a missing view, missing row, or NULL window degrades to the
 * caps-only budget with a warning. Fallback model rungs are not
 * separately budgeted (FALLBACK_CHAIN_POLICY rule 6 keeps chains
 * window-compatible).
 *
 * Discovery (nova-mind#850 v3): an editable GLOBAL record FOCUS_SPAWNING
 * (seed: sql/seed-focus-spawning.sql, for NOVA's review) and a generated
 * LIVE domain list (db:GENERATED/DOMAIN_INDEX.md) are delivered to
 * main/peer sessions AND labeled focus threads; unlabeled subagents get
 * neither.
 *
 * Non-subagent sessions keep the unchanged get_agent_bootstrap selection
 * (same row SET; the tier order reorders the array by design).
 */

import { readFile } from 'fs/promises';
import pg from 'pg';
import { join } from 'path';
import { homedir, userInfo } from 'os';
import {
  detectBootstrapOverride,
  pgEnvUnavailableWarning,
  bootstrapForeignDbWarning,
} from './bootstrap-pg-config.ts';

// Load PG config from postgres.json without polluting process.env.
// The optional `bootstrap` section is DEPRECATED (#775): each agent must load
// bootstrap context from its own `<user>_memory` database. A bootstrap override
// that targets any other database is logged as a loud warning.
// See: https://github.com/NOVA-Openclaw/nova-mind/issues/330
// See: https://github.com/NOVA-Openclaw/nova-mind/issues/488
// See: https://github.com/NOVA-Openclaw/nova-mind/issues/775
const pgEnvPath = join(homedir(), '.openclaw', 'lib', 'pg-env.ts');
const osUser = userInfo().username;
const ownDb = `${osUser.replace(/-/g, "_")}_memory`;
let pgConfig: { host?: string; port?: number; database?: string; user?: string; password?: string } = {
  host: 'localhost',
  port: 5432,
  database: ownDb,
  user: osUser,
};

const bootstrapOverride = detectBootstrapOverride(homedir());

try {
  const { loadPgEnv, resolveAgentDatabase } = await import(pgEnvPath);
  pgConfig = loadPgEnv(undefined, 'bootstrap');
  const foreignWarning = bootstrapForeignDbWarning(bootstrapOverride.database, ownDb);
  if (foreignWarning) {
    console.warn(foreignWarning);
  }
  for (const key of bootstrapOverride.unknownKeys) {
    console.warn(`[bootstrap-context] Unknown key "${key}" in postgres.json bootstrap section — ignoring`);
  }
  pgConfig.database = resolveAgentDatabase(pgConfig.database, osUser);
} catch (e) {
  console.warn(pgEnvUnavailableWarning(bootstrapOverride.configured, e as Error));
}

const { Pool } = pg;

// Singleton connection pool (reused across invocations). Created lazily so
// a bad override config that makes the constructor throw is caught as a
// graceful fallback instead of an uncaught module-load exception.
let pool: pg.Pool | null = null;

let PoolConstructor: new (...args: any[]) => pg.Pool = Pool;

function getPool(): pg.Pool {
  if (!pool) {
    pool = new PoolConstructor({
      ...pgConfig,
      max: 5,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 5000,
    });
    // Idle-client errors (e.g. a postgres restart terminating a pooled,
    // currently-unused connection) surface as an 'error' event on the pool
    // itself, not as a rejection on any in-flight query. Node's default
    // behavior for an unhandled 'error' event is to throw, which would
    // crash the whole gateway process over a transient DB bounce. Attach a
    // listener so these are logged and swallowed instead — pg.Pool already
    // discards the broken client and opens a new one on demand.
    pool.on('error', (err: Error) => {
      console.warn(`[bootstrap-context] pg pool error (non-fatal): ${err.message}`);
    });
  }
  return pool;
}

interface BootstrapFile {
  path: string;
  content: string;
  /**
   * Optional-file display name. Only set for subagent sessions (see
   * buildSubagentBootstrapFiles): OpenClaw's post-hook session filter keeps
   * only files named 'AGENTS.md' for subagent sessions, so every file
   * delivered to a subagent is renamed while its distinct db: path carries
   * the real origin.
   */
  name?: string;
  /**
   * Load/drop rank (ascending); NULL/undefined = not yet ranked: loads AFTER
   * all ranked rows, ordered by row id, and the handler warns. Drops come
   * from the END (highest rank) when over budget — whole records only.
   */
  priorityRank?: number | null;
  /** Backing row id, for NULL-rank load ordering. */
  rowId?: number;
  /**
   * Backing branch ('shared' | 'local'), from the agent_bootstrap_context
   * view's side column. Ties order shared-before-local (deterministically);
   * generated records (workflows/scope) follow their shared anchors, so a
   * missing side sorts as shared-first.
   */
  side?: string;
}

const FALLBACK_DIR = join(homedir(), '.openclaw', 'bootstrap-fallback');

/**
 * Result from a database bootstrap attempt.
 * - ok=true:  query succeeded (files may be empty if something is wrong)
 * - ok=false: query failed (connection error, missing function, etc.)
 */
interface DbResult {
  ok: boolean;
  files: BootstrapFile[];
}

// ---------------------------------------------------------------------------
// Budget constants (nova-mind#767/#795/#854, final v3 design)
// ---------------------------------------------------------------------------

/** Chars per token when converting a model's context_window to chars.
 * Single constant, configurable via the BOOTSTRAP_CHARS_PER_TOKEN env var,
 * and logged with every budget computation. */
export const CHARS_PER_TOKEN = Number.parseInt(process.env.BOOTSTRAP_CHARS_PER_TOKEN ?? '4', 10) || 4;

/** Share of the primary model's context window dedicated to bootstrap content. */
export const CONTEXT_WINDOW_SHARE = 0.2;

/** OpenClaw's built-in defaults (embedded-agent-helpers/bootstrap.ts). */
const OPENCLAW_DEFAULT_BOOTSTRAP_MAX_CHARS = 20_000;
const OPENCLAW_DEFAULT_BOOTSTRAP_TOTAL_MAX_CHARS = 60_000;

function resolveCapFromCfg(cfg: unknown, agentId: string | undefined, key: string, fallback: number): number {
  const agents = (cfg as Record<string, any> | undefined)?.agents;
  const entry = agentId ? agents?.entries?.[agentId] : undefined;
  const raw = entry?.[key] ?? agents?.defaults?.[key];
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return Math.floor(raw);
  }
  return fallback;
}

/** Resolves the effective OpenClaw caps for this agent, mirroring
 * resolveBootstrapMaxChars/resolveBootstrapTotalMaxChars
 * (agents.entries[agentId] override, then agents.defaults, then OpenClaw's
 * built-in defaults). The hook must stay under whatever OpenClaw enforces. */
export function resolveOpenClawCaps(cfg: unknown, agentId?: string): { perFile: number; total: number } {
  return {
    perFile: resolveCapFromCfg(cfg, agentId, 'bootstrapMaxChars', OPENCLAW_DEFAULT_BOOTSTRAP_MAX_CHARS),
    total: resolveCapFromCfg(cfg, agentId, 'bootstrapTotalMaxChars', OPENCLAW_DEFAULT_BOOTSTRAP_TOTAL_MAX_CHARS),
  };
}

/** Query database for agent bootstrap context.
 *
 * Defaults to get_agent_bootstrap(<agent>) — the unchanged primary path.
 * Subagent sessions call get_agent_focus_bootstrap(<agent>, <domains|NULL>).
 * Returns { ok, files } so the caller can distinguish "DB call succeeded
 * but returned zero rows" from "DB call failed".  The fallback decision
 * is per-call (did the query succeed?), never per-file.
 */
async function loadFromDatabase(
  agentName: string,
  queryName: string = 'get_agent_bootstrap',
  params: unknown[] = [agentName],
  /** Server NOTICE messages (e.g. the focus unknown-domain warning) land here. */
  notices: string[] = [],
): Promise<DbResult> {
  let poolInstance: pg.Pool;
  try {
    poolInstance = getPool();
  } catch (error) {
    console.error('[bootstrap-context] Failed to create PostgreSQL pool:', (error as Error).message);
    return { ok: false, files: [] };
  }

  let client;
  try {
    client = await poolInstance.connect();
    // Focus unknown-domain diagnostics ride a server NOTICE (never an error).
    // Fake clients in tests may not be EventEmitters; degrade silently then.
    (client as any)?.on?.('notice', (notice: { message?: string }) => {
      if (typeof notice?.message === 'string' && notice.message) {
        notices.push(notice.message);
      }
    });
    const result = await client.query(
      `SELECT * FROM ${queryName}(${params.map((_, i) => `$${i + 1}`).join(', ')})`,
      params,
    );

    const files = result.rows.map((row: any) => ({
      path: `db:${row.source}/${row.filename}`,
      content: row.content,
      priorityRank: row.priority_rank == null ? null : Number(row.priority_rank),
      rowId: row.id == null ? undefined : Number(row.id),
      side: row.side == null ? undefined : String(row.side),
    }));
    return { ok: true, files };
  } catch (error) {
    // Gracefully handle database unavailability
    if ((error as any).code === 'ECONNREFUSED') {
      console.warn('[bootstrap-context] Database connection refused - falling back to static files');
    } else if ((error as any).code === '42883') {
      console.warn(`[bootstrap-context] Function ${queryName} not found - database schema may need updating`);
    } else if ((error as any).code === '42501') {
      console.error(`[bootstrap-context] Permission denied for agent_bootstrap_context in database '${pgConfig.database}' - check grants. Falling back to static files.`);
    } else {
      console.error('[bootstrap-context] Database query failed:', error);
    }
    return { ok: false, files: [] };
  } finally {
    if (client) {
      client.release();
    }
  }
}

/** Best-effort auxiliary query against the agent's own bootstrap DB.
 * Never throws: any failure (missing view, permission, connection) returns
 * { ok: false, rows: [] } so callers degrade gracefully. */
async function queryOwnDb(sql: string, params: unknown[] = []): Promise<{ ok: boolean; rows: Record<string, unknown>[] }> {
  let poolInstance: pg.Pool;
  try {
    poolInstance = getPool();
  } catch {
    return { ok: false, rows: [] };
  }
  let client;
  try {
    client = await poolInstance.connect();
    const result = await client.query(sql, params);
    return { ok: true, rows: result.rows as Record<string, unknown>[] };
  } catch (error) {
    console.warn(`[bootstrap-context] Auxiliary query failed (non-fatal): ${(error as Error).message}`);
    return { ok: false, rows: [] };
  } finally {
    if (client) {
      client.release();
    }
  }
}

/**
 * True when a bootstrap file IS a HEARTBEAT record, keyed on the file's
 * basename/identity rather than any source prefix — 'db:AGENT/HEARTBEAT.md',
 * 'fallback:HEARTBEAT.md', and a workspace-rooted HEARTBEAT.md all match, so
 * the v3 rule (no path ever gives a subagent HEARTBEAT) holds wherever the
 * exclusion applies.
 */
function isHeartbeatBootstrapFile(file: Pick<BootstrapFile, 'path'>): boolean {
  const base = file.path.slice(file.path.lastIndexOf('/') + 1) || file.path;
  return base === 'HEARTBEAT.md';
}

/**
 * Load fallback files from ~/.openclaw/bootstrap-fallback/
 *
 * Subagent sessions (focus or named) never receive HEARTBEAT on this path
 * either — the parent already heartbeats; main sessions keep it.
 */
async function loadFallbackFiles(
  agentName: string,
  excludeHeartbeat: boolean,
): Promise<BootstrapFile[]> {
  const fallbackFiles = [
    'UNIVERSAL_SEED.md',
    'AGENTS.md',
    'SOUL.md',
    'TOOLS.md',
    'IDENTITY.md',
    'USER.md',
    'HEARTBEAT.md'
  ];

  const files: BootstrapFile[] = [];

  for (const filename of fallbackFiles) {
    if (excludeHeartbeat && filename === 'HEARTBEAT.md') {
      // v3 rule: no path ever gives a subagent HEARTBEAT — fallback mode
      // included. One loud line, then skip.
      console.warn(`[bootstrap-context] Dropping fallback HEARTBEAT for subagent session (${agentName}) — subagents never heartbeat`);
      continue;
    }
    try {
      const content = await readFile(join(FALLBACK_DIR, filename), 'utf-8');
      files.push({
        path: `fallback:${filename}`,
        content
      });
    } catch (error) {
      // File doesn't exist or can't be read, skip it
      console.warn(`[bootstrap-context] Fallback file not found: ${filename}`);
    }
  }

  return files;
}

/**
 * Emergency minimal context if everything fails
 */
function getEmergencyContext(): BootstrapFile[] {
  return [{
    path: 'emergency:RECOVERY.md',
    content: `# EMERGENCY BOOTSTRAP CONTEXT

⚠️ **System Status: Degraded**

Your bootstrap context system is not functioning properly.

## What Happened

- Database bootstrap query failed
- Fallback files not available
- Loading minimal emergency context

## Recovery Steps

1. Check database connection
2. Verify agent_bootstrap_context table exists:
   \`\`\`sql
   SELECT * FROM get_agent_bootstrap('your_agent_name');
   \`\`\`
3. Check fallback directory: ~/.openclaw/bootstrap-fallback/
4. Contact Newhart (NHR Agent) for assistance

## Temporary Context

You are an AI agent in the NOVA system. Your full context could not be loaded.
Operate in safe mode until context is restored.

**Database:** ${ownDb}
**Table:** agent_bootstrap_context
**Hook:** ~/.openclaw/hooks/db-bootstrap-context/
`
  }];
}

// ---------------------------------------------------------------------------
// Focus subagent support (nova-mind#850)
// ---------------------------------------------------------------------------

/**
 * True when the session key belongs to a native subagent spawn, mirroring
 * OpenClaw's isSubagentSessionKey: 'subagent:' as the key prefix, or as the
 * rest after the agent scope (agent:<id>:subagent:...).
 */
export function isSubagentSessionKey(sessionKey: unknown): boolean {
  if (typeof sessionKey !== 'string') {
    return false;
  }
  const key = sessionKey.trim();
  return /^subagent:/i.test(key) || /^agent:[^:\s]+:subagent:/i.test(key);
}

/**
 * Match a dedicated focus-agent id: 'focus-<slug>' (nova-mind#718).
 *
 * These are CHANNEL-BOUND route agents (OpenClaw RouteBindingSchema:
 * agentId "focus-library", match { channel: "discord", peer: { kind:
 * "channel", id } }) whose session keys are NOT subagent-shaped — a
 * focus WITHOUT a spawn. Case-insensitive prefix; 'focus' alone (no
 * hyphen, TC-718-011b) and non-prefixed ids ('my-focus-library',
 * TC-718-011c) do NOT match. The slug capture drives domain inference
 * when neither a Focus[...] label nor an agent_domains row supplies
 * domains; an empty/whitespace slug ('focus-', 'focus-   ') is NOT a
 * focus agent — it keeps the primary path (TC-ADV-001's fail-safe: no
 * empty domains ever reach the focus query).
 *
 * @returns the slug after 'focus-' when the id is a focus agent, else undefined
 */
export function matchFocusAgentId(agentId: unknown): string | undefined {
  if (typeof agentId !== 'string') {
    return undefined;
  }
  const match = /^focus-(.+)$/i.exec(agentId.trim());
  return match?.[1];
}

/**
 * Host-peer identity seam (nova-mind#718): the peer whose AGENT rows back
 * every dedicated focus-* agent. A focus agent owns no bootstrap rows of
 * its own — it runs the HOST PEER's SOUL/IDENTITY paired with the shared
 * DOMAIN records — so get_agent_focus_bootstrap must receive the host
 * peer, never the focus agent's own id (whose agents row, if any, has no
 * AGENT bootstrap records). Default: the OS process user (the deployment
 * convention — the gateway runs as the peer). Tests override via
 * setHostPeerOverride (the multi-peer portability seam, TC-718-010) so a
 * graybeard/newhart gateway is provable without becoming that user.
 */
let hostPeerOverride: string | undefined;

/** Override the host-peer identity (test seam; pass undefined to reset). */
export function setHostPeerOverride(id?: string): void {
  hostPeerOverride = typeof id === 'string' && id.trim() ? id.trim() : undefined;
}

/** Resolve the host peer for focus-agent AGENT-row composition. */
function resolveHostPeer(): string {
  return hostPeerOverride ?? osUser;
}

/**
 * Parse a spawn label for its Focus domain list (nova-mind#850 v3 rules):
 * case-insensitive 'Focus[...]', FIRST occurrence only — everything else
 * in the label (including further 'Focus[...]' substrings) is free text.
 * Whitespace around commas and brackets is tolerated; 'Focus[]' and
 * whitespace-only brackets are treated as no label at all.
 */
export function parseFocusLabel(label: unknown): string[] | undefined {
  if (typeof label !== 'string') {
    return undefined;
  }
  const match = /focus\[([^\]]*)\]/i.exec(label.trim());
  if (!match) {
    return undefined;
  }
  const domains = match[1]!.split(',').map((d) => d.trim()).filter(Boolean);
  return domains.length > 0 ? domains : undefined;
}

/** Case- and separator-insensitive domain key ('Project Management' and
 * 'project-management' share the key 'projectmanagement'). */
export function normalizeDomainKey(domain: string): string {
  return domain.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * Map labeled domains onto the canonical spellings that actually have
 * DOMAIN rows (case-insensitive, hyphen/space/underscore-insensitive).
 * Unmatched domains pass through unchanged — the SQL selection finds no
 * rows for them and the unknown-domain warning fires.
 */
export function canonicalizeFocusDomains(domains: string[], knownDomains: string[]): string[] {
  const byKey = new Map<string, string>();
  for (const known of knownDomains) {
    const key = normalizeDomainKey(known);
    if (key && !byKey.has(key)) {
      byKey.set(key, known);
    }
  }
  const exact = new Set(knownDomains);
  return domains.map((domain) => {
    if (exact.has(domain)) {
      return domain;
    }
    return byKey.get(normalizeDomainKey(domain)) ?? domain;
  });
}

export type ChildSessionEntryFacts = {
  label?: string;
};

/**
 * Fallback label lookup through OpenClaw internals (try/catch-guarded;
 * returns undefined on any failure). Reads the child session's own entry from
 * its per-agent session store — the entry is committed before bootstrap runs,
 * so there is no race. Used when event.context.sessionLabel is absent (older
 * gateway builds predating nova-openclaw#268).
 *
 * Path/layout are internal, unversioned facts of this gateway's OpenClaw
 * install; every failure degrades to 'no label'.
 */
export async function readChildSessionEntry(
  agentId: string,
  sessionKey: string,
): Promise<ChildSessionEntryFacts | undefined> {
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const store = join(homedir(), '.openclaw', 'agents', agentId, 'agent', 'openclaw-agent.sqlite');
    const db = new DatabaseSync(store, { readOnly: true });
    try {
      const row = db
        .prepare('SELECT entry_json FROM session_nodes WHERE session_key = ?')
        .get(sessionKey) as { entry_json?: string } | undefined;
      if (!row?.entry_json) {
        return undefined;
      }
      const entry = JSON.parse(row.entry_json) as Record<string, unknown>;
      if (typeof entry.label === 'string' && entry.label) {
        return { label: entry.label };
      }
      return undefined;
    } finally {
      db.close();
    }
  } catch {
    return undefined;
  }
}

/**
 * Resolve the focus decision for one bootstrap event (v3 rules + #718):
 * - isSubagent: session-key shape only (same-agent detection is dropped —
 *   a labeled subagent session is a focus OF THE AGENT IT RUNS AS).
 * - isFocusAgent/focusSlug (nova-mind#718): a dedicated focus-* route
 *   agent (channel-bound OR spawned) is a focus WITHOUT a spawn label;
 *   its AGENT rows come from the host peer and its domains resolve
 *   label > agent_domains > canonicalized slug (never NULL — null would
 *   leak the host peer's orchestrator domains, TC-718-006b).
 * - label: event.context.sessionLabel wins; child session entry fallback
 *   (subagent sessions only — a channel-bound route session has no
 *   child entry to read).
 * - focusDomains: parsed from a 'Focus[...]' label, else undefined. An
 *   unlabeled NON-focus subagent (or a failed label read) gets the
 *   agent's own selection minus HEARTBEAT, with no scope clause.
 */
export async function resolveFocusContext(event: Record<string, any>): Promise<{
  isSubagent: boolean;
  isFocusAgent: boolean;
  focusSlug: string | undefined;
  label: string | undefined;
  focusDomains: string[] | undefined;
}> {
  const context = event?.context ?? {};
  const agentId = typeof context.agentId === 'string' ? context.agentId : undefined;
  const sessionKey = typeof context.sessionKey === 'string' ? context.sessionKey : undefined;
  const isSubagent = sessionKey !== undefined && agentId !== undefined && isSubagentSessionKey(sessionKey);

  // nova-mind#718: focus-agent detection keys on the agent id (never the
  // session-key shape — channel-bound keys are NOT subagent-shaped).
  const focusSlug = agentId !== undefined ? matchFocusAgentId(agentId) : undefined;
  const isFocusAgent = focusSlug !== undefined;

  if (!isSubagent) {
    // Channel-bound focus agents carry no spawn label; their domains
    // resolve later (label-absent) via agent_domains/slug in the handler.
    return {
      isSubagent: false,
      isFocusAgent,
      focusSlug,
      label: undefined,
      focusDomains: undefined,
    };
  }

  let label = typeof context.sessionLabel === 'string' && context.sessionLabel.trim()
    ? context.sessionLabel.trim()
    : undefined;
  if (label === undefined && sessionKey && agentId) {
    const entry = await readChildSessionEntry(agentId, sessionKey);
    if (entry?.label) {
      label = entry.label.trim();
    }
  }
  return {
    isSubagent,
    isFocusAgent,
    focusSlug,
    label,
    focusDomains: parseFocusLabel(label),
  };
}

/**
 * Look up a dedicated focus agent's domain assignment (nova-mind#718,
 * TC-718-003): agent_domains rows joined to the agents table by name.
 *
 * Precedence sits BETWEEN the Focus[...] label and the slug: a configured
 * multi-domain assignment (focus-law -> Delaware Law, Law, Texas Law)
 * beats slug inference. Runs through queryOwnDb, so ANY failure (missing
 * view, connection reset — TC-ADV-004) degrades non-fatally to an empty
 * list and the slug takes over.
 *
 * @param focusAgentName the focus-* agent id as spelled in the event
 * @returns the configured domain list (may be empty; never throws)
 */
async function fetchFocusAgentDomains(focusAgentName: string): Promise<string[]> {
  const result = await queryOwnDb(
    'SELECT ad.domain_topic AS domain_topic ' +
      'FROM agent_domains ad JOIN agents a ON a.id = ad.agent_id ' +
      'WHERE lower(a.name) = lower($1) ' +
      'ORDER BY ad.domain_topic',
    [focusAgentName],
  );
  const domains: string[] = [];
  for (const row of result.rows) {
    const value = row.domain_topic;
    if (typeof value === 'string' && value.trim()) {
      domains.push(value.trim());
    }
  }
  return domains;
}

/** OpenClaw keeps only AGENTS.md-named files for subagent sessions after the hook
 * runs (src/agents/workspace.ts SUBAGENT_BOOTSTRAP_ALLOWLIST, nova-mind#852);
 * renaming every file for a subagent session to AGENTS.md — while its distinct
 * db: path preserves the real origin and keeps the path-keyed dedupe from
 * collapsing files — is the delivery fix for the silent drop. */
function buildSubagentBootstrapFiles(files: BootstrapFile[]): BootstrapFile[] {
  return files.map((file) => ({ ...file, name: 'AGENTS.md' }));
}

// ---------------------------------------------------------------------------
// Priority rank ordering and model-aware budget (nova-mind#850 drop-order
// rework + #767/#795/#854, v3)
// ---------------------------------------------------------------------------

const FOCUS_SPAWNING_PATH = 'db:GLOBAL/FOCUS_SPAWNING.md';
const DOMAIN_INDEX_PATH = 'db:GENERATED/DOMAIN_INDEX.md';

/** Builds the generated, LIVE domain list record (discovery, v3): every
 * domain that currently has at least one DOMAIN row, plus a pointer to the
 * per-domain model recommendations. Computed fresh on every bootstrap. */
export function buildDomainIndexContent(domains: string[]): string {
  const lines = domains.length > 0
    ? domains.map((d) => `- ${d}`).join('\n')
    : '- (no DOMAIN records exist yet)';
  return `# Live focus domain list

Domains that currently have DOMAIN records (computed fresh for every
bootstrap — spawn a focus with the label Focus[<domain>], one or more
domains comma-separated):

${lines}

Per-domain model and thinking recommendations:
SELECT model_id, thinking, fallback_models FROM recommended_model_for_domain('<domain>');
`;
}

/** Placeholder rank anchors for the hook-generated records (migration 068):
 * every delivered record holds a rank like any other bootstrap record; the
 * generated items' contents are produced by the hook/SQL at load time. */
export const GENERATED_PLACEHOLDER_KEYS = [
  'GENERATED_DOMAIN_LIST',
  'GENERATED_WORKFLOWS',
  'GENERATED_SCOPE',
] as const;

export type GeneratedPlaceholderRanks = Partial<Record<(typeof GENERATED_PLACEHOLDER_KEYS)[number], number>>;

/** Reads the placeholder rank anchors from this agent's own DB (migration
 * 068 inserts the rows; the seed ranks them). Missing placeholders or NULL
 * ranks are simply absent — the handler warns and degrades. */
export async function fetchGeneratedPlaceholderRanks(): Promise<GeneratedPlaceholderRanks> {
  const result = await queryOwnDb(
    'SELECT file_key, priority_rank FROM agent_bootstrap_context ' +
      `WHERE file_key = ANY($1) AND priority_rank IS NOT NULL`,
    [[...GENERATED_PLACEHOLDER_KEYS]],
  );
  const ranks: GeneratedPlaceholderRanks = {};
  for (const row of result.rows) {
    const key = String(row.file_key) as (typeof GENERATED_PLACEHOLDER_KEYS)[number];
    const rank = Number(row.priority_rank);
    if (GENERATED_PLACEHOLDER_KEYS.includes(key) && Number.isFinite(rank)) {
      ranks[key] = rank;
    }
  }
  return ranks;
}

export type SizedBootstrap = {
  files: BootstrapFile[];
  budgetTotal: number;
  perFileCap: number;
  dropped: Array<{ path: string; rank: number | null; chars: number }>;
  windowChars: number | undefined;
  /** Count of NULL-rank records delivered (they load last, by id). */
  nullRanked: number;
  /**
   * Rank ties in the assembled set (RANK-06): local and federated rows can
   * share a rank across the federation boundary — the per-table unique
   * indexes cannot see it. Delivery stays deterministic (ties break by
   * path), but every tie is surfaced here so the handler warns loudly
   * instead of ordering silently nondeterministically.
   */
  rankTies: Array<{ rank: number; paths: string[] }>;
};

/** Sort key: rank ascending; NULL (unranked) rows load AFTER all ranked rows,
 * ordered by row id (then path). Ties (same rank across the federation
 * boundary — the per-table unique indexes cannot prevent them) break
 * deterministically: shared-before-local, then row id, then path. Generated
 * records follow their shared anchors, so a missing side sorts shared-first. */
function rankSortKey(file: BootstrapFile): [number, number, number, number, string] {
  const sideOrder = file.side === 'local' ? 1 : 0;
  if (file.priorityRank == null) {
    return [1, 0, sideOrder, file.rowId ?? Number.MAX_SAFE_INTEGER, file.path];
  }
  return [0, file.priorityRank, sideOrder, 0, file.path];
}

/**
 * Orders records by priority_rank (NULLs last by id) and applies the
 * model-aware budget: whole records only, drops from the END of the rank
 * order (highest rank first) when over budget, one caller-loggable entry
 * per drop. A record larger than the per-file cap can never be delivered
 * whole and is dropped individually (the walk continues). Once the total
 * budget is exhausted, every remaining record drops, each logged.
 */
export function assembleRankedBootstrap(params: {
  files: BootstrapFile[];
  perFileCap: number;
  budgetTotal: number;
  windowChars?: number;
}): SizedBootstrap {
  const ordered = [...params.files].sort((a, b) => {
    const [aNull, aRank, aSide, aRow, aPath] = rankSortKey(a);
    const [bNull, bRank, bSide, bRow, bPath] = rankSortKey(b);
    return (
      aNull - bNull ||
      aRank - bRank ||
      aSide - bSide ||
      aRow - bRow ||
      aPath.localeCompare(bPath)
    );
  });
  const rankTies: SizedBootstrap['rankTies'] = [];
  {
    const byRank = new Map<number, string[]>();
    for (const file of ordered) {
      if (file.priorityRank == null) {
        continue;
      }
      const paths = byRank.get(file.priorityRank);
      if (paths) {
        paths.push(file.path);
      } else {
        byRank.set(file.priorityRank, [file.path]);
      }
    }
    for (const [rank, paths] of byRank) {
      if (paths.length > 1) {
        rankTies.push({ rank, paths: [...paths].sort() });
      }
    }
  }
  let used = 0;
  let overBudget = false;
  const files: BootstrapFile[] = [];
  const dropped: SizedBootstrap['dropped'] = [];
  let nullRanked = 0;
  for (const file of ordered) {
    if (file.priorityRank == null) {
      nullRanked += 1;
    }
    const chars = (file.content ?? '').length;
    if (chars > params.perFileCap) {
      dropped.push({ path: file.path, rank: file.priorityRank ?? null, chars });
      continue;
    }
    if (overBudget || used + chars > params.budgetTotal) {
      overBudget = true;
      dropped.push({ path: file.path, rank: file.priorityRank ?? null, chars });
      continue;
    }
    used += chars;
    files.push(file);
  }
  return {
    files,
    budgetTotal: params.budgetTotal,
    perFileCap: params.perFileCap,
    dropped,
    windowChars: params.windowChars,
    nullRanked,
    rankTies,
  };
}

/**
 * Reads the primary model's context window from this agent's own DB's
 * ai_models table/view ONLY (nova-mind#854 ruling: never shared_memory
 * directly, never the registry file). Returns undefined when the view is
 * missing, the model is absent, or the window is NULL/invalid — the caller
 * degrades to the caps-only budget with a warning.
 */
export async function resolveModelContextWindow(
  model: string | undefined,
  modelProvider: string | undefined,
): Promise<number | undefined> {
  if (!model) {
    return undefined;
  }
  const exact = `${modelProvider ?? ''}/${model}`;
  const result = await queryOwnDb(
    'SELECT context_window FROM ai_models WHERE model_id = $1 AND context_window IS NOT NULL LIMIT 1',
    [exact],
  );
  if (result.ok && typeof result.rows[0]?.context_window === 'number' && result.rows[0].context_window > 0) {
    return Math.trunc(result.rows[0].context_window as number);
  }
  // Alias tolerance: match on the model id suffix when the exact
  // provider-qualified id is not present.
  const suffix = await queryOwnDb(
    "SELECT context_window FROM ai_models WHERE model_id LIKE '%/' || $1 AND context_window IS NOT NULL ORDER BY model_id LIMIT 1",
    [model],
  );
  const window = suffix.rows[0]?.context_window;
  return typeof window === 'number' && window > 0 ? Math.trunc(window) : undefined;
}

/** Live list of every domain that currently has at least one DOMAIN row. */
async function fetchLiveDomainList(): Promise<string[]> {
  const result = await queryOwnDb(
    'SELECT DISTINCT d FROM agent_bootstrap_context abc, unnest(abc.domain_names) AS d ' +
      "WHERE abc.context_type = 'DOMAIN' ORDER BY d",
  );
  if (!result.ok) {
    return [];
  }
  const domains: string[] = [];
  for (const row of result.rows) {
    const value = row.d ?? row.domain ?? row.domain_topic;
    if (typeof value === 'string' && value.trim()) {
      domains.push(value.trim());
    }
  }
  return domains;
}

/**
 * Test-only hooks. Exposed so the synchronous getPool() throw path and the
 * hardcoded pg-env fallback can be exercised without restructuring the hook.
 * nova-mind#718 adds the host-peer seam (setHostPeerOverride/resolveHostPeer)
 * so multi-peer portability (graybeard/newhart gateways, TC-718-010) is
 * provable without becoming that user.
 */
export const __testing = {
  getPool,
  loadFromDatabase,
  getPgConfig: () => pgConfig,
  resetPool: () => { pool = null; },
  setPoolConstructor: (ctor: new (...args: any[]) => pg.Pool) => { PoolConstructor = ctor; },
  setHostPeerOverride,
  resolveHostPeer,
};

/**
 * Main hook handler
 *
 * Receives an InternalHookEvent from OpenClaw with shape:
 *   { type, action, sessionKey, context: { agentId, bootstrapFiles, ... } }
 */
export default async function handler(event: Record<string, any>) {
  const agentName = (event as any).context?.agentId;
  if (!agentName) {
    console.error('[bootstrap-context] No agentId in event.context — cannot look up bootstrap context');
    return;
  }
  const context = event.context ?? {};

  const focus = await resolveFocusContext(event);

  console.log(
    `[bootstrap-context] Loading context for agent: ${agentName}` +
      (focus.isSubagent
        ? ` (subagent${focus.focusDomains ? `, focus: ${focus.focusDomains.join(', ')}` : ''})`
        : focus.isFocusAgent
          ? ` (focus agent${focus.focusDomains ? `, focus: ${focus.focusDomains.join(', ')}` : ''})`
          : ''),
  );

  // Discovery (v3): the live domain list is generated fresh (needed for
  // both canonicalization and the DOMAIN_INDEX record). A failed fetch
  // degrades to an empty list — canonicalization then changes nothing and
  // the fallback path below still applies.
  const liveDomains = await fetchLiveDomainList();

  // Subagent sessions always use the focus composition (own AGENT rows minus
  // HEARTBEAT; labeled domains only in focus mode); everything else keeps
  // the unchanged primary query. No path ever gives a subagent HEARTBEAT.
  // Labeled domains are canonicalized against the live list so casing and
  // separator variants match the stored domain spelling.
  //
  // nova-mind#718: a DEDICATED focus-* agent (channel-bound route session
  // or a spawn of the focus agent itself) also uses the focus composition,
  // with TWO differences from a plain subagent:
  //   - the AGENT rows come from the HOST PEER (a focus agent owns no
  //     AGENT bootstrap records — it runs the host peer's SOUL/IDENTITY
  //     paired with the shared DOMAIN records), and
  //   - the domains are NEVER NULL: precedence is Focus[...] label >
  //     agent_domains assignment > canonicalized slug (TC-718-003/006b).
  //     NULL would make the SQL fall back to the agent's OWN agent_domains
  //     selection — and for a focus agent with no row that leaks the host
  //     peer's orchestrator domains (or worse, none). An unknown slug
  //     passes through UNMATCHED: the SQL finds no DOMAIN/WORKFLOW rows,
  //     emits its unknown-domain NOTICE, and the composition stays
  //     fail-closed (TC-718-004).
  // The dedupe (TC-ADV-006): agent_domains and canonicalization can
  // produce case/separator duplicates of one domain ("Law" + "law" both
  // canonicalize to "Law"); the domain array is deduplicated in place,
  // preserving order, so no duplicate DOMAIN/WORKFLOW/SCOPE selection can
  // arise.
  let queryName = 'get_agent_bootstrap';
  let params: unknown[] = [agentName];
  // AGENT-rows owner for the focus composition: the session agent for
  // plain subagents (SNAP-02: coder keeps its own rows), the host peer
  // for dedicated focus-* agents (TC-718-001).
  let agentRowsOwner = agentName;
  const isFocusTurn = focus.isSubagent || focus.isFocusAgent;
  let canonicalizedFocusDomains: string[] | undefined;
  if (isFocusTurn) {
    queryName = 'get_agent_focus_bootstrap';
    if (focus.isFocusAgent) {
      agentRowsOwner = resolveHostPeer();
    }
    let domains: string[] | undefined = focus.focusDomains;
    if (domains === undefined && focus.isFocusAgent) {
      // Label absent: agent_domains assignment first (TC-718-003), then
      // the slug (TC-718-001). Both degrade non-fatally on failure.
      const assigned = await fetchFocusAgentDomains(String(agentName));
      if (assigned.length > 0) {
        domains = canonicalizeFocusDomains(assigned, liveDomains);
        console.log(`[bootstrap-context] Focus agent ${agentName}: agent_domains assignment -> ${domains.join(', ')}`);
      } else if (focus.focusSlug !== undefined) {
        domains = [focus.focusSlug];
      }
    }
    if (domains !== undefined) {
      const canonical = canonicalizeFocusDomains(domains, liveDomains);
      // Dedupe preserving order (TC-ADV-006): canonicalization folds
      // case/separator variants onto one spelling, so a mixed-case
      // agent_domains list ("Law", "law") must not select twice.
      const deduped = [...new Set(canonical)];
      if (deduped.join('\u0000') !== domains.join('\u0000')) {
        console.log(`[bootstrap-context] Canonicalized focus domains: ${deduped.join(', ')}`);
      }
      canonicalizedFocusDomains = deduped;
      params = [agentRowsOwner, deduped];
    } else {
      // Only reachable for a NON-focus subagent with no label (the
      // TC-850-DOMAIN-04 rule): the agent's own domain selection.
      params = [agentRowsOwner, null];
    }
  }

  // Fallback decision is per-call, not per-file: if the DB query succeeds
  // we use exactly what it returns.  Zero rows from a successful call is
  // also treated as failure — every agent should get UNIVERSAL + GLOBAL.
  // A sparse focus (unknown domain, few rows) still returns UNIVERSAL +
  // GLOBAL + AGENT rows and is NOT mistaken for a failed query.
  const notices: string[] = [];
  const dbResult = await loadFromDatabase(agentName, queryName, params, notices);
  let files: BootstrapFile[];

  if (dbResult.ok && dbResult.files.length > 0) {
    files = dbResult.files;
    for (const notice of notices) {
      console.warn(`[bootstrap-context] ${notice}`);
    }
  } else {
    if (dbResult.ok) {
      console.error(`[bootstrap-context] DB query succeeded but returned 0 rows for '${agentName}' — expected at least UNIVERSAL/GLOBAL records. Falling back.`);
    } else {
      console.warn(`[bootstrap-context] DB query failed for '${agentName}', trying fallback files...`);
    }
    // nova-mind#718: a dedicated focus-* agent NEVER heartbeats either
    // (the host peer already heartbeats) — the fallback exclusion covers
    // both focus session shapes (TC-718-007).
    files = await loadFallbackFiles(agentName, isFocusTurn);

    if (files.length === 0) {
      console.error('[bootstrap-context] No fallback files, using emergency context');
      files = getEmergencyContext();
    }
    event.context.bootstrapFiles = focus.isSubagent
      ? buildSubagentBootstrapFiles(files)
      : files;
    const source = 'fallback';
    console.log(`[bootstrap-context] Loaded ${event.context.bootstrapFiles.length} context files for ${agentName} (source: ${source})`);
    return;
  }

  // Defense in depth for the v3 absolute rule — no path ever gives a
  // subagent HEARTBEAT (the parent already heartbeats). The focus SQL
  // already excludes it; the hook drops any survivor loudly so SQL drift
  // can never reintroduce it. nova-mind#718 extends the same rule to
  // channel-bound focus agents (TC-718-008).
  if (isFocusTurn) {
    const heartbeat = files.filter(isHeartbeatBootstrapFile);
    if (heartbeat.length > 0) {
      console.warn(`[bootstrap-context] Dropping ${heartbeat.length} HEARTBEAT row(s) — subagents never heartbeat`);
      files = files.filter((file) => !isHeartbeatBootstrapFile(file));
    }
  }

  // Discovery delivery rule (v3): main/peer sessions and labeled focus
  // threads receive the FOCUS_SPAWNING GLOBAL record (when it exists) and
  // the generated DOMAIN_INDEX record; unlabeled subagents receive neither.
  // nova-mind#718: a channel-bound focus agent is NOT a subagent session
  // (main-session delivery applies); a focus-agent subagent with resolved
  // domains (label, agent_domains or slug) is a focus thread and receives
  // discovery like any labeled focus. Only a domain-less subagent (the
  // TC-850-DISCOVER-05 shape) gets neither.
  // Placeholder rank anchors (migration 068) give the generated records a
  // load/drop rank like any other record; missing anchors warn and degrade
  // to NULL (loads last).
  const placeholderRanks = await fetchGeneratedPlaceholderRanks();
  const includeDiscovery = !isFocusTurn || canonicalizedFocusDomains !== undefined;
  if (!includeDiscovery) {
    files = files.filter((file) => file.path !== FOCUS_SPAWNING_PATH);
  } else if (!files.some((file) => file.path === FOCUS_SPAWNING_PATH)) {
    console.log('[bootstrap-context] FOCUS_SPAWNING record not present yet (seed pending review) — domain list only');
  }
  if (includeDiscovery) {
    if (placeholderRanks.GENERATED_DOMAIN_LIST === undefined) {
      console.warn('[bootstrap-context] No GENERATED_DOMAIN_LIST rank anchor — domain list loads last (rank it with bootstrap_set_rank)');
    }
    files.push({
      path: DOMAIN_INDEX_PATH,
      content: buildDomainIndexContent(liveDomains),
      priorityRank: placeholderRanks.GENERATED_DOMAIN_LIST ?? null,
    });
  }

  // Generated WORKFLOW summaries (N per call) are anchored at the
  // GENERATED_WORKFLOWS placeholder rank: each gets anchor + index in a
  // stable order, so every delivered record still holds a unique rank and
  // no ties exist. A missing anchor warns and leaves them NULL-ranked.
  const workflowFiles = files.filter((file) => file.path.startsWith('db:WORKFLOW:'));
  if (workflowFiles.length > 0) {
    const workflowsAnchor = placeholderRanks.GENERATED_WORKFLOWS;
    if (workflowsAnchor === undefined) {
      console.warn('[bootstrap-context] No GENERATED_WORKFLOWS rank anchor — workflow summaries load last (rank it with bootstrap_set_rank)');
    } else {
      workflowFiles
        .sort((a, b) => a.path.localeCompare(b.path))
        .forEach((file, index) => {
          file.priorityRank = workflowsAnchor + index;
          // Generated records follow their shared anchor for tie ordering.
          file.side = 'shared';
        });
    }
  }

  // Model-aware budget (v3): min(OpenClaw caps, 20% of the primary
  // context_window in chars). Window read only from this agent's own DB.
  const caps = resolveOpenClawCaps(context.cfg, agentName);
  const windowTokens = await resolveModelContextWindow(
    typeof context.model === 'string' ? context.model : undefined,
    typeof context.modelProvider === 'string' ? context.modelProvider : undefined,
  );
  let windowChars: number | undefined;
  if (windowTokens !== undefined) {
    windowChars = Math.floor(windowTokens * CHARS_PER_TOKEN * CONTEXT_WINDOW_SHARE);
  } else if (context.model) {
    console.warn(
      `[bootstrap-context] No ai_models context_window for '${context.modelProvider ?? ''}/${context.model ?? ''}' — using caps-only budget`,
    );
  } else {
    // Model-less runs are LOUD, never silently caps-only (SE #1572 staging
    // symptom): with no resolved model on the bootstrap context there is
    // nothing to look up in ai_models, so the budget degrades to the caps
    // — say so, with the session key so the path is diagnosable.
    console.warn(
      `[bootstrap-context] caps-only budget: no resolved model on bootstrap context (sessionKey=${context.sessionKey ?? 'unknown'}) — model-aware sizing is inactive; resolve a primary model (session entry override, agent default, or spawn --model) or expect cap-limited bootstrap`,
    );
  }
  const budgetTotal = windowChars !== undefined ? Math.min(caps.total, windowChars) : caps.total;

  const sized = assembleRankedBootstrap({
    files,
    perFileCap: caps.perFile,
    budgetTotal,
    windowChars,
  });
  if (sized.nullRanked > 0) {
    console.warn(
      `[bootstrap-context] ${sized.nullRanked} unranked record(s) load last (rank NULL, ordered by id) — rank them with bootstrap_set_rank`,
    );
  }
  for (const tie of sized.rankTies) {
    console.warn(
      `[bootstrap-context] rank tie at ${tie.rank} (${tie.paths.join(' vs ')}) — ordering deterministically (shared before local, then id); renumber local rows with bootstrap_set_rank and run bootstrap_assert_no_rank_conflicts()`,
    );
  }
  for (const drop of sized.dropped) {
    console.warn(
      `[bootstrap-context] budget drop (rank ${drop.rank ?? 'NULL'}): ${drop.path} — ${drop.chars} chars, budget ${budgetTotal}`,
    );
  }
  console.log(
    `[bootstrap-context] Sized ${sized.files.length} records for ${agentName}: ` +
      `budget total=${budgetTotal} per-file=${caps.perFile}` +
      (windowTokens !== undefined
        ? ` (window ${windowTokens} tok × ${CHARS_PER_TOKEN} chars/tok × ${CONTEXT_WINDOW_SHARE} = ${windowChars})`
        : ' (caps-only)') +
      (sized.dropped.length > 0 ? `, dropped ${sized.dropped.length}` : ''),
  );

  let finalFiles = sized.files;
  if (focus.isSubagent) {
    finalFiles = buildSubagentBootstrapFiles(finalFiles);
  }

  event.context.bootstrapFiles = finalFiles;
  console.log(`[bootstrap-context] Loaded ${finalFiles.length} context files for ${agentName} (source: database)`);
}
