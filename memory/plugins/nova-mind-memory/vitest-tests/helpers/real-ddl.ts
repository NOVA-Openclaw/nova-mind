/**
 * Real-DDL helper (issue #430, SE #1509 C9b conversion).
 *
 * WHY: every live fixture used to build its Postgres schema from
 * hand-written DDL or "slice + hand-added types" copies of
 * database/schema.sql.  The C8 fix loop proved that hand-written DDL
 * drifts from the real constraint set (the sweep's 'sweep-enqueued'
 * reason violated extraction_failures_failure_reason_check and only a
 * real-DDD run caught it — the dc8d81d lesson, third time).  This
 * helper makes fixtures consume the REAL database/schema.sql statements,
 * extracted programmatically and never retyped, and apply them through
 * psql exactly like the installer does.
 *
 * schema.sql cannot be applied whole: the statement at line ~7143 (a
 * view) references shared_bootstrap_context, a table the dump does not
 * carry.  So the helper splits the file into exact statements (a
 * dollar-quote-aware scanner) and selects the statements for the named
 * objects plus, automatically:
 *   - every CREATE [UNIQUE] INDEX whose ON-table is in the set,
 *   - every ALTER TABLE ... ADD FOREIGN KEY whose table AND referenced
 *     table are both in the set.
 * Order is schema.sql's own (dependency-ordered by construction).
 *
 * SCOPE: Postgres DDL only.  The SQLite gateway-store emulators
 * (c7b standing_intents; c8c transcript_events/session_nodes) are the
 * OpenClaw store format, not nova-mind DDL — they have no counterpart in
 * database/schema.sql and stay hand-shaped (disclosed in the C9b
 * report).
 */

import { readFileSync, mkdtempSync, writeFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { execFile } from "child_process";
import { promisify } from "util";

export const execFileAsync = promisify(execFile);

/** Path to the REAL product schema (helpers -> vitest-tests -> plugin -> plugins -> memory -> repo root). */
export const SCHEMA_SQL_PATH = join(
  import.meta.dirname,
  "..",
  "..",
  "..",
  "..",
  "..",
  "database",
  "schema.sql"
);

/** Repo root (helpers -> vitest-tests -> plugin -> plugins -> memory -> root). */
export const REPO_ROOT = join(import.meta.dirname, "..", "..", "..", "..", "..");

/** The plugin's own migrations dir (agent-install.sh applies these via psql). */
export const MIGRATIONS_DIR = join(import.meta.dirname, "..", "..", "database", "migrations");

/**
 * Resolve a migration file: a bare filename lives in the plugin's
 * database/migrations (the installer's 090-094 convention); a relative
 * path (e.g. "memory/migrations/072_merge_facts_function.sql") resolves
 * against the repo root — the gateway memory migrations the plugin
 * builds on (072 merge_facts) but must never duplicate.
 */
export function resolveMigrationFile(migration: string): string {
  if (migration.includes("/")) return join(REPO_ROOT, migration);
  return join(MIGRATIONS_DIR, migration);
}

/**
 * Split a pg_dump-style SQL file into exact statements.  The scanner
 * tracks dollar-quoted bodies ($func$ ... $func$), '...' strings with
 * '' escapes, "..." identifiers, -- line comments and slash-star block
 * comments; a statement ends at a ";" outside all of those.  WHY: a
 * naive split on ";\n" would shred CREATE FUNCTION bodies.
 */
export function splitStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = "";
  let i = 0;
  let dollarTag: string | null = null;
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let inBlockComment = false;
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1] ?? "";
    if (inLineComment) {
      if (ch === "\n") inLineComment = false;
      current += ch;
      i++;
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        current += "*/";
        i += 2;
        continue;
      }
      current += ch;
      i++;
      continue;
    }
    if (dollarTag) {
      if (sql.startsWith(dollarTag, i)) {
        current += dollarTag;
        i += dollarTag.length;
        dollarTag = null;
        continue;
      }
      current += ch;
      i++;
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        if (next === "'") {
          current += "''";
          i += 2;
          continue;
        }
        inSingle = false;
      }
      current += ch;
      i++;
      continue;
    }
    if (inDouble) {
      if (ch === '"') inDouble = false;
      current += ch;
      i++;
      continue;
    }
    if (ch === "-" && next === "-") {
      inLineComment = true;
      current += "--";
      i += 2;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      current += "/*";
      i += 2;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      current += ch;
      i++;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      current += ch;
      i++;
      continue;
    }
    const dollar = /^\$([A-Za-z_]*)\$/.exec(sql.slice(i));
    if (dollar) {
      dollarTag = dollar[0];
      current += dollarTag;
      i += dollarTag.length;
      continue;
    }
    if (ch === ";") {
      const trimmed = current.trim();
      if (trimmed.length > 0) statements.push(trimmed + ";");
      current = "";
      i++;
      continue;
    }
    current += ch;
    i++;
  }
  const tail = current.trim();
  if (tail.length > 0) statements.push(tail + ";");
  return statements;
}

interface StatementRef {
  kind: "type" | "table" | "index" | "alter-fk" | "trigger" | "function" | "view" | "other";
  name?: string;
  table?: string;
  references?: string;
}

/** Classify one statement so the extractor can select by object name. */
function classify(rawStmt: string): StatementRef {
  // pg_dump-style files interleave comment banners ("-- Name: ...") with
  // the statements; the splitter keeps them attached, so strip leading
  // comment lines before matching.
  const stmt = rawStmt.replace(/^(?:--[^\n]*\n\s*)+/, "").trim();
  let m = /^CREATE TABLE (?:IF NOT EXISTS )?"?([A-Za-z0-9_]+)"?/i.exec(stmt);
  if (m) return { kind: "table", name: m[1] };
  m = /^CREATE TYPE "?([A-Za-z0-9_]+)"?/i.exec(stmt);
  if (m) return { kind: "type", name: m[1] };
  m =
    /^CREATE (?:UNIQUE )?INDEX (?:IF NOT EXISTS )?"?([A-Za-z0-9_]+)"? ON "?([A-Za-z0-9_]+)"?/i.exec(
      stmt
    );
  if (m) return { kind: "index", name: m[1], table: m[2] };
  m =
    /^ALTER TABLE "?([A-Za-z0-9_]+)"? ADD FOREIGN KEY .*? REFERENCES "?([A-Za-z0-9_]+)"?/i.exec(
      stmt
    );
  if (m) return { kind: "alter-fk", name: undefined, table: m[1], references: m[2] };
  m = /^CREATE TRIGGER "?([A-Za-z0-9_]+)"?/i.exec(stmt);
  if (m) return { kind: "trigger", name: m[1] };
  m = /^CREATE (?:OR REPLACE )?FUNCTION (?:[A-Za-z0-9_]+\.)?"?([A-Za-z0-9_]+)"?\(/i.exec(stmt);
  if (m) return { kind: "function", name: m[1] };
  m = /^CREATE (?:OR REPLACE )?VIEW "?([A-Za-z0-9_]+)"?/i.exec(stmt);
  if (m) return { kind: "view", name: m[1] };
  return { kind: "other" };
}

/**
 * Extract the exact schema.sql statements for `objects` (types, tables,
 * functions, views) — plus indexes ON those tables and FK ALTERs fully
 * inside the set — preserving schema.sql order.  Throws loudly if any
 * requested object is missing: a silently-shrunk fixture is the exact
 * failure mode this helper exists to prevent.
 */
export function extractSchemaDdl(objects: string[]): string {
  const sql = readFileSync(SCHEMA_SQL_PATH, "utf8");
  const wanted = new Set(objects);
  const found = new Set<string>();
  const picked: string[] = [];
  for (const stmt of splitStatements(sql)) {
    const ref = classify(stmt);
    if (ref.kind === "index" && ref.table) {
      if (wanted.has(ref.table)) {
        picked.push(stmt);
        if (ref.name) found.add(ref.name);
      }
      continue;
    }
    if (ref.kind === "alter-fk" && ref.table && ref.references) {
      if (wanted.has(ref.table) && wanted.has(ref.references)) picked.push(stmt);
      continue;
    }
    if (ref.name && wanted.has(ref.name)) {
      picked.push(stmt);
      found.add(ref.name);
      if (ref.kind === "table") found.add(ref.name);
    }
  }
  const missing = objects.filter((o) => !found.has(o));
  if (missing.length > 0) {
    throw new Error(
      `real-ddl: schema.sql has no statement for: ${missing.join(", ")} ` +
        `(checked ${objects.length} requested objects)`
    );
  }
  return picked.join("\n\n") + "\n";
}

/**
 * Apply the extracted REAL schema.sql DDL and then the plugin's real
 * migration files, all through psql with ON_ERROR_STOP — the installer
 * path (agent-install.sh), not a hand-rolled client.
 */
export async function applyRealDdl(params: {
  database: string;
  host?: string;
  objects: string[];
  migrations?: string[];
}): Promise<void> {
  const host = params.host ?? "/var/run/postgresql";
  const ddl = extractSchemaDdl(params.objects);
  const dir = mkdtempSync(join(tmpdir(), "nmm-real-ddl-"));
  try {
    const file = join(dir, "schema-objects.sql");
    writeFileSync(file, ddl);
    await execFileAsync("psql", [
      `host=${host} dbname=${params.database}`,
      "-v",
      "ON_ERROR_STOP=1",
      "-f",
      file,
    ]);
    for (const migration of params.migrations ?? []) {
      await execFileAsync("psql", [
        `host=${host} dbname=${params.database}`,
        "-v",
        "ON_ERROR_STOP=1",
        "-f",
        resolveMigrationFile(migration),
      ]);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}