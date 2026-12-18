/**
 * Shared PostgreSQL pool loader for the nova-mind-memory plugin.
 *
 * Follows the turn-context src/shared/pg-pool.ts pattern established by
 * nova-mind#408 / SE Run #375: credentials are loaded from
 * ~/.openclaw/postgres.json (with read-only process.env fallback, exactly like
 * the shared memory/lib/pg-env.ts resolution order: ENV → config file →
 * defaults) and passed as an EXPLICIT config object straight into the
 * pg.Pool constructor.
 *
 * Invariants (TC-430-113/114/118):
 *   * This module NEVER writes to process.env — no PG* key is added or
 *     modified, so child processes and subagents never inherit a leaked
 *     secret (nova-mind#408's original defect).
 *   * The pool is constructed from the explicit config object, not from
 *     ambient process.env defaults.
 *   * The loaded config (which may carry the password) is never logged.
 *     Error handlers log err.code and redacted messages only.
 *
 * The pool here is the C2 skeleton default pool (single database resolved the
 * same way memory-extract resolves it).  C3 replaces the singleton with
 * per-agent pools keyed by the resolved <agent>_memory database; the loader
 * and invariants carry over unchanged.
 */

import type pg from "pg";
import { join } from "path";
import { homedir, userInfo } from "os";
import { existsSync, readFileSync } from "fs";

/** Connection facts handed verbatim to the pg.Pool constructor. */
export interface PgConnectionConfig {
  host?: string;
  port?: number;
  database?: string;
  user?: string;
  password?: string;
}

/**
 * Read PostgreSQL connection config from ~/.openclaw/postgres.json.
 *
 * Resolution order per field: process.env (read-only; empty treated as
 * unset) → config file → house defaults (host localhost, port 5432, user =
 * OS user, database = <normalized_os_user>_memory per nova-mind #775/#778).
 * Never mutates process.env.
 */
export function loadPgConfig(): PgConnectionConfig {
  const osUser = userInfo().username;
  const result: PgConnectionConfig = {
    host: process.env.PGHOST || "localhost",
    port: parseInt(process.env.PGPORT || "5432"),
    database: process.env.PGDATABASE || `${osUser.replace(/-/g, "_")}_memory`,
    user: process.env.PGUSER || osUser,
    password: process.env.PGPASSWORD,
  };

  try {
    const pgConfigPath = join(homedir(), ".openclaw", "postgres.json");
    if (existsSync(pgConfigPath)) {
      const config = JSON.parse(readFileSync(pgConfigPath, "utf8"));
      // Config-file values fill only what ENV left unset (empty = unset),
      // mirroring memory/lib/pg-env.sh and turn-context's loader exactly.
      if (!process.env.PGHOST && config.host) result.host = config.host;
      if (!process.env.PGPORT && config.port) result.port = Number(config.port);
      if (!process.env.PGDATABASE && config.database) {
        result.database = config.database;
      }
      if (!process.env.PGUSER && config.user) result.user = config.user;
      if (!process.env.PGPASSWORD && config.password) {
        result.password = config.password;
      }
    }
  } catch (err) {
    // Malformed/missing config falls through to defaults; never log the
    // parsed content (it may contain credentials).
    console.warn(
      "[nova-mind-memory] postgres.json config load failed:",
      (err as Error).message
    );
  }

  return result;
}

let pool: pg.Pool | null = null;

/**
 * Return the default singleton pg.Pool, creating it on first call.
 *
 * WHY dynamic import: keeps 'pg' out of the module-evaluation path so unit
 * tests can mock it per-test, and so merely importing this module has no
 * connection side effects (TC-430-113's before/after env snapshot holds).
 */
export async function getPool(): Promise<pg.Pool> {
  if (!pool) {
    const created = await createPool();
    pool = created;
  }
  return pool;
}

/**
 * Create a new pg.Pool from the shared credential loader plus explicit
 * overrides.  C3 uses this factory for per-agent pools; C2 uses it for the
 * singleton default.
 *
 * Timeouts mirror turn-context's proven values: client-side query_timeout
 * and server-side statement_timeout well above shutdown deadlines, so a
 * dead socket can never hang plugin close.
 */
export async function createPool(
  overrides: Partial<PgConnectionConfig> = {}
): Promise<pg.Pool> {
  // Dynamic import so per-test module mocks for 'pg' are picked up.
  const { Pool } = await import("pg");
  const pgConfig = loadPgConfig();
  // WHY the filter: a spread of {host: undefined, ...} would OVERWRITE the
  // loader-resolved value with undefined (object spread copies explicit
  // undefined too), silently dropping a postgres.json host/user/port the
  // moment a caller passes an optional key it did not set.  Callers (the
  // C3 registry) routinely build override objects with optional keys left
  // undefined, so only keys the caller actually SET may win.
  const explicitOverrides = Object.fromEntries(
    Object.entries(overrides).filter(([, value]) => value !== undefined)
  );
  const created = new Pool({
    ...pgConfig,
    ...explicitOverrides,
    // C14 (TC-430-119 fix): ivfflat KNN recall.  pgvector's default
    // ivfflat_probes=1 visits ONE list per query — measured recall@10 =
    // 0.1 on a 2,121-row corpus (vs exact top-10), which would quietly
    // gut the KNN-split's semantic quality at production scale.
    // probes=10 raises measured recall to the >= 0.8 gate
    // (nova-mind-memory-c14-knn TC-C14-2) at ~10x the per-probe index
    // cost — still far inside the 750ms budget (13ms single-probe KNN on
    // 119,845 rows; ~10 probes stays O(tens of ms)).  GUC name is the
    // dotted form on pgvector >= 0.5 (verified on 0.6.0: the underscore
    // form is rejected at connection time).
    options: "-c ivfflat.probes=10",
    max: 5,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000,
    query_timeout: 8000,
    statement_timeout: 10000,
  });

  created.on("error", (err) => {
    // Log only the code and message; node-pg redacts credentials in error
    // messages, and we never print the config object itself.
    console.error(
      "[nova-mind-memory] pg.Pool error:",
      (err as { code?: string }).code ?? "",
      (err as Error).message
    );
  });

  return created;
}

/**
 * Close the default singleton pool.  Safe to call repeatedly; re-creates
 * lazily on the next getPool() (used by tests and by C12's lifecycle suite).
 */
export async function closePool(): Promise<void> {
  if (!pool) return;
  const toClose = pool;
  pool = null;
  await toClose.end();
}
