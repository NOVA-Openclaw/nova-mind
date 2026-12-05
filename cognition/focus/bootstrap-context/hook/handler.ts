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
 * ('Focus[<domain>, ...]', comma-separated for several domains). For any
 * subagent session the hook:
 *   1. detects it from the session key shape (agent:<id>:subagent:...);
 *   2. resolves the label from event.context.sessionLabel (nova-openclaw#268
 *      fork patch) with a try/catch-guarded read of the child session
 *      entry's own stored label as the fallback (older gateways);
 *   3. queries get_agent_focus_bootstrap() — the agent's AGENT rows minus
 *      HEARTBEAT, the labeled domains' DOMAIN/WORKFLOW rows only (or the
 *      agent's own domains when no Focus label is present), plus the
 *      FOCUS_SCOPE clause in focus mode;
 *   4. names every returned file 'AGENTS.md' (with a distinct db: path per
 *      file) because OpenClaw's post-hook filter keeps only AGENTS.md-named
 *      files for subagent sessions — nameless db: files are silently dropped
 *      there (the pre-#850 delivery bug).
 *
 * Non-subagent sessions are byte-identical to the pre-#850 behavior.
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
   * only files named 'AGENTS.md' for subagent sessions, so every focus file
   * is renamed while its distinct db: path carries the real origin.
   */
  name?: string;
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

/** Query database for agent bootstrap context.
 *
 * Defaults to get_agent_bootstrap(<agent>) — the unchanged primary path.
 * Focus subagent sessions call get_agent_focus_bootstrap(<agent>, <domains>).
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
      content: row.content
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

/**
 * Load fallback files from ~/.openclaw/bootstrap-fallback/
 */
async function loadFallbackFiles(agentName: string): Promise<BootstrapFile[]> {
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

/** Extract the agent scope from an agent:<id>:... session key. */
function agentIdFromSessionKey(sessionKey: string): string | undefined {
  const match = /^agent:([^:\s]+):/.exec(sessionKey.trim());
  return match?.[1];
}

/**
 * Parse a 'Focus[<domain>, ...]' spawn label into its domain list.
 * Returns undefined for any other label (or no label at all).
 */
export function parseFocusLabel(label: unknown): string[] | undefined {
  if (typeof label !== 'string') {
    return undefined;
  }
  const match = /^Focus\[(.+)\]$/s.exec(label.trim());
  if (!match) {
    return undefined;
  }
  const domains = match[1]!.split(',').map((d) => d.trim()).filter(Boolean);
  return domains.length > 0 ? domains : undefined;
}

export type ChildSessionEntryFacts = {
  label?: string;
  spawnedBy?: string;
};

/**
 * Fallback label/lineage lookup through OpenClaw internals (try/catch-guarded;
 * returns undefined on any failure). Reads the child session's own entry from
 * its per-agent session store — the entry is committed before bootstrap runs,
 * so there is no race. Used when event.context.sessionLabel is absent (older
 * gateway builds predating nova-openclaw#268) and to learn the spawner for
 * same-agent detection (entry.spawnedBy).
 *
 * Path/layout are internal, unversioned facts of this gateway's OpenClaw
 * install; every failure degrades to 'no label / unknown spawner'.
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
      const facts: ChildSessionEntryFacts = {};
      if (typeof entry.label === 'string' && entry.label) {
        facts.label = entry.label;
      }
      if (typeof entry.spawnedBy === 'string' && entry.spawnedBy) {
        facts.spawnedBy = entry.spawnedBy;
      }
      return Object.keys(facts).length > 0 ? facts : undefined;
    } finally {
      db.close();
    }
  } catch {
    return undefined;
  }
}

/** OpenClaw keeps only AGENTS.md-named files for subagent sessions after the hook
 * runs (src/agents/workspace.ts SUBAGENT_BOOTSTRAP_ALLOWLIST); renaming every
 * focus file to AGENTS.md — while its distinct db: path preserves the real
 * origin and keeps the path-keyed dedupe from collapsing files — is the
 * delivery fix for the pre-#850 silent drop. */
function buildSubagentBootstrapFiles(files: BootstrapFile[]): BootstrapFile[] {
  return files.map((file) => ({ ...file, name: 'AGENTS.md' }));
}

/**
 * Resolve the focus decision for one bootstrap event.
 *
 * - isSubagent: session-key shape.
 * - label: event.context.sessionLabel wins (nova-openclaw#268); when absent,
 *   the child session entry's stored label is the fallback. The entry lookup
 *   also yields spawnedBy for same-agent detection.
 * - focusDomains: parsed from a 'Focus[...]' label, else undefined.
 */
export async function resolveFocusContext(event: Record<string, any>): Promise<{
  isSubagent: boolean;
  label: string | undefined;
  focusDomains: string[] | undefined;
  sameAgent: boolean;
}> {
  const context = event?.context ?? {};
  const agentId = typeof context.agentId === 'string' ? context.agentId : undefined;
  const sessionKey = typeof context.sessionKey === 'string' ? context.sessionKey : undefined;
  const isSubagent = sessionKey !== undefined && agentId !== undefined && isSubagentSessionKey(sessionKey);

  if (!isSubagent) {
    return { isSubagent: false, label: undefined, focusDomains: undefined, sameAgent: false };
  }

  let label = typeof context.sessionLabel === 'string' && context.sessionLabel.trim()
    ? context.sessionLabel.trim()
    : undefined;
  let sameAgent = false;
  if (sessionKey && agentId) {
    const entry = await readChildSessionEntry(agentId, sessionKey);
    if (entry) {
      if (label === undefined && entry.label) {
        label = entry.label.trim();
      }
      if (entry.spawnedBy) {
        sameAgent = agentIdFromSessionKey(entry.spawnedBy) === agentId;
      }
    }
  }
  return { isSubagent, label, focusDomains: parseFocusLabel(label), sameAgent };
}

/**
 * Test-only hooks. Exposed so the synchronous getPool() throw path and the
 * hardcoded pg-env fallback can be exercised without restructuring the hook.
 */
export const __testing = {
  getPool,
  loadFromDatabase,
  getPgConfig: () => pgConfig,
  resetPool: () => { pool = null; },
  setPoolConstructor: (ctor: new (...args: any[]) => pg.Pool) => { PoolConstructor = ctor; },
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

  const focus = await resolveFocusContext(event);

  console.log(
    `[bootstrap-context] Loading context for agent: ${agentName}` +
      (focus.isSubagent
        ? ` (subagent${focus.focusDomains ? `, focus: ${focus.focusDomains.join(', ')}` : focus.sameAgent ? ', same-agent' : ''})`
        : ''),
  );

  // Focus subagent sessions use the focus composition; everything else keeps
  // the unchanged primary query (byte-identical selection for main sessions
  // and cross-agent named subagents).
  let queryName = 'get_agent_bootstrap';
  let params: unknown[] = [agentName];
  if (focus.isSubagent && (focus.focusDomains || focus.sameAgent)) {
    queryName = 'get_agent_focus_bootstrap';
    params = [agentName, focus.focusDomains ?? null];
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
    // DB call succeeded and returned content — use as-is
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
    files = await loadFallbackFiles(agentName);

    if (files.length === 0) {
      console.error('[bootstrap-context] No fallback files, using emergency context');
      files = getEmergencyContext();
    }
  }

  // Subagent sessions: OpenClaw's post-hook filter keeps only AGENTS.md-named
  // files (see buildSubagentBootstrapFiles). Main sessions keep the exact
  // pre-#850 file shape.
  if (focus.isSubagent) {
    files = buildSubagentBootstrapFiles(files);
  }

  event.context.bootstrapFiles = files;

  const source = dbResult.ok && dbResult.files.length > 0 ? 'database' : 'fallback';
  console.log(`[bootstrap-context] Loaded ${files.length} context files for ${agentName} (source: ${source})`);
}
