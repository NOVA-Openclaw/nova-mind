#!/usr/bin/env python3
"""Detect relations on a target database that shadow objects declared by schema.sql.

Federation peers expose some canonical schema.sql objects as foreign tables or
views (e.g. ``agent_bootstrap_context`` as a VIEW, ``ai_models`` as a FOREIGN
TABLE).  schema.sql always declares these as local objects.  If pgschema is
asked to plan against the peer, it will try to replace/recreate them and fail
with SQLSTATE 42809.

This helper reads the local ``schema.sql``, extracts every table name it
declares (``CREATE TABLE [IF NOT EXISTS] [public.]<name>``) AND every view
name (``CREATE [OR REPLACE] VIEW [public.]<name>``), then queries the target
database for public relations shadowing them (#838 Defect 3):

* a ``schema.sql`` TABLE is shadowed by a target relation of ``relkind IN
  ('f', 'v')`` — foreign table or view (legacy #1231 behavior);
* a ``schema.sql`` VIEW is shadowed ONLY by a target ``FOREIGN TABLE``
  (``relkind = 'f'``).  A normal target view (``relkind = 'v'``) is the
  view itself being managed by pgschema and MUST NOT be flagged
  (TC-838-042 critical regression guard).

Extraction ignores SQL comments (``--`` and ``/* ... */``), single-quoted
string literals, and indented function-body SQL inside dollar-quoted
bodies, so a commented-out ``CREATE VIEW`` or a ``CREATE TABLE``-looking
line inside a ``$$ ... $$`` function body is never extracted (TC-838-040).
Masking reuses ``_mask_sql_literals`` from plan_check_superuser.py (same
directory) so there is exactly one literal-masking implementation.

Output (stdout):
    One JSON object per line, each with keys:
    * ``name``    - relation name
    * ``relkind`` - ``'f'`` or ``'v'``
    * ``kind``    - ``'foreign table'`` or ``'view'``
    * ``declared``- ``'TABLE'`` or ``'VIEW'`` (what schema.sql declares)
    * ``reason``  - human-readable explanation

Logging (stderr):
    Lists the detected shadowed objects and notes when none are found.

Exit codes:
    0 - success (empty result is still success)
    2 - bad arguments, missing schema file, no extractable objects,
        unreachable database, or malformed query result
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
from pathlib import Path
from typing import Any

# Masking helper shared with the plan gate (single implementation — see
# module docstring).  Both scripts live in database/ and are always shipped
# together by the installer.
from plan_check_superuser import _mask_sql_literals

SCHEMA_TABLE_RE = re.compile(
    r"^[ \t]*CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:public\s*\.\s*)?"
    r"([A-Za-z_][A-Za-z0-9_]*)\s*\(",
    re.IGNORECASE | re.MULTILINE,
)

SCHEMA_VIEW_RE = re.compile(
    r"^[ \t]*CREATE\s+(?:OR\s+REPLACE\s+)?VIEW\s+(?:public\s*\.\s*)?"
    r"([A-Za-z_][A-Za-z0-9_]*)\b",
    re.IGNORECASE | re.MULTILINE,
)


def _extract_schema_tables(schema_sql: str) -> list[str]:
    """Return sorted unique TABLE names declared by schema.sql.

    Runs on literal-masked SQL so a 'CREATE TABLE'-looking line inside a
    function body or string literal is never extracted (TC-838-040).
    """
    masked = _mask_sql_literals(schema_sql)
    names = SCHEMA_TABLE_RE.findall(masked)
    return sorted({n.lower() for n in names})


def _extract_schema_views(schema_sql: str) -> list[str]:
    """Return sorted unique VIEW names declared by schema.sql (#838 Defect 3).

    Same masking rationale as _extract_schema_tables; additionally tolerates
    block comments between CREATE and OR REPLACE VIEW (TC-838-064c).
    """
    masked = _mask_sql_literals(schema_sql)
    names = SCHEMA_VIEW_RE.findall(masked)
    return sorted({n.lower() for n in names})


def _query_shadowed_relations(
    schema_tables: list[str],
    schema_views: list[str],
    dsn: str,
) -> list[dict[str, Any]]:
    """Query target DB for public relations shadowing schema.sql objects.

    Decision table implemented by the WHERE clause:
      * schema.sql TABLE  x target relkind IN ('f','v')  -> shadowed
      * schema.sql VIEW   x target relkind = 'f'         -> shadowed
      * schema.sql VIEW   x target relkind = 'v'         -> NOT shadowed
        (normal views stay managed by pgschema, TC-838-042)
    """
    import psycopg2

    query = """
        SELECT c.relname AS name,
               c.relkind AS relkind,
               CASE c.relkind
                   WHEN 'f' THEN 'foreign table'
                   WHEN 'v' THEN 'view'
                   ELSE c.relkind::text
               END AS kind
          FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public'
           AND c.relkind IN ('f', 'v')
           AND (
                (c.relname = ANY(%s))
             OR (c.relkind = 'f' AND c.relname = ANY(%s))
           )
         ORDER BY c.relname;
    """
    with psycopg2.connect(dsn) as conn:
        with conn.cursor() as cur:
            cur.execute(query, (schema_tables, schema_views))
            rows = cur.fetchall()

    table_set = set(schema_tables)
    results: list[dict[str, Any]] = []
    for name, relkind, kind in rows:
        # A name cannot legitimately be both in schema.sql; if it ever were,
        # the TABLE declaration wins (broader relkind match).
        declared = "TABLE" if name in table_set else "VIEW"
        results.append(
            {
                "name": name,
                "relkind": relkind,
                "kind": kind,
                "declared": declared,
                "reason": (
                    f"{name} is a {kind} on the target DB but schema.sql "
                    f"declares it as a {declared}; excluding from plan"
                ),
            }
        )
    return results


def _dsn(dbname: str) -> str:
    """Build a libpq DSN from PG* env vars (#743).

    Uses the agent's own DB role (PGUSER/PGPASSWORD/PGHOST/PGPORT) rather
    than the superuser credentials.  Falls back to local peer auth defaults
    only when the env vars are absent.
    """
    host = os.environ.get("PGHOST", "/var/run/postgresql")
    port = os.environ.get("PGPORT", "5432")
    user = os.environ.get("PGUSER", "")
    password = os.environ.get("PGPASSWORD", "")
    parts = [f"host={host}", f"port={port}", f"dbname={dbname}"]
    if user:
        parts.append(f"user={user}")
    if password:
        parts.append(f"password={password}")
    return " ".join(parts)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--schema-file",
        required=True,
        help="Path to the schema.sql file whose CREATE TABLE/VIEW names to match",
    )
    parser.add_argument(
        "--dsn",
        default=None,
        help="libpq connection string for the target database (optional; default: PG* env)",
    )
    parser.add_argument(
        "--dbname",
        default=os.environ.get("PGDATABASE", ""),
        help="Target database name (default: $PGDATABASE)",
    )
    args = parser.parse_args(argv)

    schema_path = Path(args.schema_file)
    if not schema_path.is_file():
        print(f"ERROR: schema file not found: {args.schema_file}", file=sys.stderr)
        return 2

    schema_sql = schema_path.read_text(encoding="utf-8")
    schema_tables = _extract_schema_tables(schema_sql)
    schema_views = _extract_schema_views(schema_sql)

    if not schema_tables and not schema_views:
        # Fail closed: an unparseable schema file must not silently produce
        # "no shadowed relations" (TC-838-065).
        print(
            "ERROR: no CREATE TABLE or CREATE VIEW statements found in schema.sql",
            file=sys.stderr,
        )
        return 2

    dsn = args.dsn if args.dsn else _dsn(args.dbname)
    if not args.dbname and not args.dsn:
        print("ERROR: --dbname or --dsn is required", file=sys.stderr)
        return 2

    try:
        shadowed = _query_shadowed_relations(schema_tables, schema_views, dsn)
    except Exception as exc:  # noqa: BLE001
        print(f"ERROR: failed to query target database: {exc}", file=sys.stderr)
        return 2

    if shadowed:
        print(
            f"Detected {len(shadowed)} peer-shadowed relation(s): "
            + ", ".join(f"{r['name']} ({r['kind']}, schema.sql {r['declared']})" for r in shadowed),
            file=sys.stderr,
        )
    else:
        print(
            "No peer-shadowed relations detected (all schema.sql tables and "
            "views are local relations of the expected kind on the target DB).",
            file=sys.stderr,
        )

    for row in shadowed:
        print(json.dumps(row))

    return 0


if __name__ == "__main__":
    sys.exit(main())
