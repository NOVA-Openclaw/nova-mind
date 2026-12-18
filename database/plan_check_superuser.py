#!/usr/bin/env python3
"""Inspect a pgschema plan and report steps that require a PostgreSQL superuser.

Reads a pgschema plan JSON and checks every step for SQL patterns that can
only run as a PostgreSQL superuser (CREATE EXTENSION, FDW server/user mapping,
CREATE EVENT TRIGGER, ``RETURNS event_trigger`` functions, untrusted-language
functions, etc.).  All pattern scans run against a copy of the step SQL with
string literals, dollar-quoted bodies, and comments masked out, so a
``LANGUAGE c`` or ``SECURITY DEFINER`` token *after* the ``AS $$ ... $$``
body is still inspected (#838 TC-838-012) while the same tokens inside body
literals or comments never false-positive (#838 TC-838-011).

When database connection details are supplied, it also resolves each step that
targets an existing object in the catalog (as DB_USER) and flags any object
not owned by DB_USER.  Unparseable or unresolvable references are treated as
superuser-required.

``SECURITY DEFINER`` (#838 Defect 1) is NOT an unconditional pattern: a
non-superuser may create or replace a SECURITY DEFINER function it owns.
The check fails closed (flags) when no catalog resolver is available, when
DB_USER is unknown, or when the catalog lookup fails; it allows when every
existing overload of the function is owned by DB_USER (or when the function
does not exist yet and the step is a CREATE).

``CREATE OR REPLACE`` on missing objects (#838 Defect 2): a ``CREATE OR
REPLACE FUNCTION / PROCEDURE / VIEW`` whose target does not exist is a plain
``CREATE`` that DB_USER can run, so it is allowed.  ``CREATE [OR REPLACE]
TRIGGER`` never bypasses the ownership gate via the create-only shortcut: a
missing trigger is resolved through its *parent relation* owner across
``relkind IN ('r','p','v','m','f')`` (or, when the parent does not exist
either, allowed only if the parent is created earlier in the same plan).

Exit code:
  0 with no output if the plan contains no superuser-only steps.
  1 and one stderr line per flagged step otherwise.
  2 for unreadable or structurally malformed plan input.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
from typing import Any

import psycopg2

# Unconditional superuser-only DDL patterns.  SECURITY DEFINER is deliberately
# absent: it is ownership-gated in _check_step (see module docstring, #838).
# These are matched against literal-masked SQL (see _mask_sql_literals).
SUPERUSER_PATTERNS: list[tuple[re.Pattern[str], str]] = [
    (re.compile(r"\bCREATE\s+EXTENSION\b", re.IGNORECASE), "CREATE EXTENSION"),
    (re.compile(r"\bCREATE\s+SERVER\b", re.IGNORECASE), "CREATE SERVER (FDW)"),
    (re.compile(r"\bCREATE\s+USER\s+MAPPING\b", re.IGNORECASE), "CREATE USER MAPPING (FDW)"),
    (re.compile(r"\bCREATE\s+EVENT\s+TRIGGER\b", re.IGNORECASE), "CREATE EVENT TRIGGER"),
]

# A function declared RETURNS event_trigger can only be created by a
# superuser regardless of ownership (PostgreSQL: event triggers require
# superuser to create).  Accepts optional pg_catalog. qualification and
# double-quoted identifier spelling (TC-838-009).
_RETURNS_EVENT_TRIGGER_RE = re.compile(
    r"\bRETURNS\s+(?:SETOF\s+)?(?:pg_catalog\s*\.\s*)?\"?event_trigger\"?\b",
    re.IGNORECASE,
)

# C and internal language functions can only be created by a superuser
# (untrusted/inline languages).  Matched against the language-preserving
# masked variant so LANGUAGE 'c' (single-quoted spelling) is still caught
# (TC-838-010).  Case-insensitive to catch LANGUAGE C / 'INTERNAL'.
_UNTRUSTED_LANGUAGE_RE = re.compile(r"\bLANGUAGE\s+[\"']?(c|internal)[\"']?\b", re.IGNORECASE)

# SECURITY DEFINER marker, matched on fully masked SQL (so the token inside a
# function body string literal does not trigger it).
_SECURITY_DEFINER_RE = re.compile(r"\bSECURITY\s+DEFINER\b", re.IGNORECASE)

# LANGUAGE clause extraction, matched on fully masked SQL (double-quoted
# identifiers are not masked; single-quoted names are handled by the
# language-preserving variant when relevant).
_LANGUAGE_CLAUSE_RE = re.compile(r"\bLANGUAGE\s+\"?([A-Za-z_][A-Za-z0-9_]*)\"?", re.IGNORECASE)

# Languages in which a SECURITY DEFINER function is safe for a non-superuser
# owner to create (#838 Steps 1-2 agreed design).
_TRUSTED_LANGUAGES = {"sql", "plpgsql"}

# CREATE OR REPLACE on a missing FUNCTION / PROCEDURE / VIEW is a plain
# CREATE that DB_USER can run (#838 Defect 2).
_REPLACEABLE_CREATE_RE = re.compile(
    r"\bCREATE\s+OR\s+REPLACE\s+(?:FUNCTION|PROCEDURE|VIEW)\b",
    re.IGNORECASE,
)

# CREATE [OR REPLACE] TRIGGER marker (trigger steps are never "create-only
# bypassed"; a missing trigger is judged by its parent relation, TC-838-022).
_CREATE_TRIGGER_RE = re.compile(
    r"\bCREATE\s+(?:OR\s+REPLACE\s+)?TRIGGER\b",
    re.IGNORECASE,
)

# A plan step creates a (schema, relation) pair that a later same-plan
# trigger step may reference (TC-838-024).  Views are included because
# INSTEAD OF triggers legitimately target them.
_STEP_CREATES_RELATION_RE = re.compile(
    r"\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:TABLE|MATERIALIZED\s+VIEW|VIEW)\b",
    re.IGNORECASE,
)

# Dollar-quote opening delimiter: $$ or $tag$ (tag = identifier chars).
_DOLLAR_OPEN_RE = re.compile(r"\$([A-Za-z_][A-Za-z0-9_]*)?\$")


def _mask_sql_literals(sql: str, unquote_language_strings: bool = False) -> str:
    """Mask SQL literals/comments so superuser-pattern scans see real clauses.

    Returns ``sql`` with the contents of dollar-quoted bodies (``$$ ... $$``
    or ``$tag$ ... $tag$``), single-quoted string literals, ``--`` line
    comments, and ``/* ... */`` block comments replaced by a single space.
    Tokens before AND after a function body (e.g. ``AS $$ ... $$ LANGUAGE c``)
    remain visible (#838 TC-838-012) while the same tokens inside body
    literals or comments are invisible (#838 TC-838-011).

    Purpose/inputs/outputs:
      * Purpose: produce a scan-safe view of a SQL statement for regex-based
        superuser-pattern checks without false positives from string data.
      * Inputs: ``sql`` (raw step SQL text), ``unquote_language_strings``
        (see below).
      * Returns: masked SQL text of roughly the same length class (masked
        spans collapse to one space, so line/column anchors are NOT
        preserved; callers re-scan with whitespace-tolerant regexes).
      * Side effects: none.

    ``unquote_language_strings``: when True, a single-quoted string that
    immediately follows the LANGUAGE keyword keeps its bare content instead
    of being masked, so the valid PostgreSQL spelling ``LANGUAGE 'c'`` is
    still recognized by _UNTRUSTED_LANGUAGE_RE.  Every other string literal
    (including ones that merely *contain* the text "LANGUAGE c") is still
    masked, preventing false positives (TC-838-011).

    Scanning is a single left-to-right pass so a ``'...'`` literal containing
    ``$$`` and a ``$$ ... $$`` body containing ``'`` each terminate correctly.
    Known limitation: ``E'...'`` backslash-escaped strings are treated as
    plain single-quoted strings (an escaped ``\'`` would end the literal
    early); pgschema plans do not emit escape-string syntax.
    """
    out: list[str] = []
    i = 0
    n = len(sql)
    while i < n:
        ch = sql[i]
        if ch == "'":
            # Scan the single-quoted literal, honoring '' escapes.
            j = i + 1
            while j < n:
                if sql[j] == "'":
                    if j + 1 < n and sql[j + 1] == "'":
                        j += 2  # '' escape: keep scanning inside the literal
                        continue
                    break
                j += 1
            if unquote_language_strings:
                tail = "".join(out)
                if re.search(r"\bLANGUAGE\s*$", tail, re.IGNORECASE):
                    # Keep the bare language name so LANGUAGE 'c' is scannable.
                    out.append(sql[i + 1 : j].replace("''", "'"))
                else:
                    out.append(" ")
            else:
                out.append(" ")
            i = j + 1  # step past the closing quote (or end of input)
        elif ch == "-" and sql.startswith("--", i):
            # Line comment: mask up to (not including) the newline.
            j = sql.find("\n", i)
            end = n if j == -1 else j
            out.append(" ")
            i = end
        elif ch == "/" and sql.startswith("/*", i):
            # Block comment: mask through the closing */ (single level;
            # pgschema plans do not emit nested comments).
            j = sql.find("*/", i + 2)
            end = n if j == -1 else j + 2
            out.append(" ")
            i = end
        else:
            m = _DOLLAR_OPEN_RE.match(sql, i)
            if m:
                tag = m.group(1)
                close = f"${tag}$" if tag else "$$"
                j = sql.find(close, m.end())
                if j == -1:
                    # Unterminated dollar quote: mask the remainder.
                    out.append(" ")
                    i = n
                else:
                    out.append(" ")
                    i = j + len(close)
            else:
                out.append(ch)
                i += 1
    return "".join(out)


# Map a step type to the catalog category used to resolve ownership.
_TYPE_CATEGORY: dict[str, tuple[str, tuple[str, ...]]] = {
    "table": ("relation", ("r", "p")),
    "table.comment": ("relation", ("r", "p")),
    "table.column": ("relation", ("r", "p")),
    "table.column.comment": ("relation", ("r", "p")),
    "table.index": ("relation", ("i",)),
    "table.constraint": ("relation", ("r", "p")),
    "table.trigger": ("trigger", ()),
    "view": ("relation", ("v", "m")),
    # #838 Defect 2: pgschema may type procedures as "procedure" or (for
    # CREATE OR REPLACE shapes) reuse "function"; both must resolve owners.
    "procedure": ("function", ()),
    # #838 TC-838-028: COMMENT ON VIEW / COMMENT ON FUNCTION steps were
    # previously unparseable and failed closed as "unresolvable"; resolve
    # them so ownership-gating applies instead.
    "view.comment": ("relation", ("v", "m")),
    "function.comment": ("function", ()),
    "function": ("function", ()),
    "type": ("type", ()),
    "trigger": ("trigger", ()),
    "event_trigger": ("event_trigger", ()),
    "server": ("server", ()),
    "user_mapping": ("user_mapping", ()),
    "extension": ("extension", ()),
    "namespace": ("namespace", ()),
}

# Parent-relation relkinds a trigger may attach to (#838 Defect 2):
# plain/partitioned tables, views (INSTEAD OF), materialized views are not
# triggerable in PG but kept for symmetry, and foreign tables.
_TRIGGER_PARENT_RELKINDS = ("r", "p", "v", "m", "f")


class _CatalogResolver:
    """Resolve catalog owners via psycopg2.

    ``owners(schema, name, category, relkinds, table=None)``: returns the list
    of owner role names for the object, raising psycopg2.Error on connection
    failure.  ``table`` scopes a trigger lookup to ``(schema, table, name)``
    because PostgreSQL trigger names are table-scoped — the same trigger name
    can exist on many tables, and an unscoped lookup inherits ownership from
    the wrong table (#838 TC-838-026).  ``table=None`` keeps the historical
    unscoped behavior for older callers.
    """

    def __init__(self, host: str, port: str, dbname: str, user: str) -> None:
        self.host = host
        self.port = port
        self.dbname = dbname
        self.user = user

    def _connect(self) -> Any:
        dsn = f"host={self.host} port={self.port} dbname={self.dbname} user={self.user}"
        password = os.environ.get("PGPASSWORD", "")
        if password:
            dsn += f" password={password}"
        return psycopg2.connect(dsn)

    def owners(
        self,
        schema: str | None,
        name: str,
        category: str,
        relkinds: tuple[str, ...],
        table: str | None = None,
    ) -> list[str]:
        query: str
        params: list[Any]
        if category == "relation":
            query = (
                "SELECT pg_get_userbyid(c.relowner) AS owner "
                "FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace "
                "WHERE n.nspname = %s AND c.relname = %s AND c.relkind = ANY(%s)"
            )
            params = [schema, name, list(relkinds)]
        elif category == "function":
            query = (
                "SELECT pg_get_userbyid(p.proowner) AS owner "
                "FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace "
                "WHERE n.nspname = %s AND p.proname = %s"
            )
            params = [schema, name]
        elif category == "type":
            query = (
                "SELECT pg_get_userbyid(t.typowner) AS owner "
                "FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace "
                "WHERE n.nspname = %s AND t.typname = %s"
            )
            params = [schema, name]
        elif category == "trigger":
            # Table-scoped trigger lookup (#838 TC-838-026): trigger names
            # are per-table, so c.relname must match when a table is given.
            query = (
                "SELECT pg_get_userbyid(c.relowner) AS owner "
                "FROM pg_trigger tg JOIN pg_class c ON c.oid = tg.tgrelid "
                "JOIN pg_namespace n ON n.oid = c.relnamespace "
                "WHERE n.nspname = %s AND tg.tgname = %s"
            )
            params = [schema, name]
            if table is not None:
                query += " AND c.relname = %s"
                params.append(table)
        elif category == "event_trigger":
            query = "SELECT pg_get_userbyid(evtowner) AS owner FROM pg_event_trigger WHERE evtname = %s"
            params = [name]
        elif category == "server":
            query = "SELECT pg_get_userbyid(srvowner) AS owner FROM pg_foreign_server WHERE srvname = %s"
            params = [name]
        elif category == "user_mapping":
            # User mappings are tied to the server owner; superuser required.
            query = "SELECT pg_get_userbyid(s.srvowner) AS owner FROM pg_user_mapping um JOIN pg_foreign_server s ON s.oid = um.umserver WHERE s.srvname = %s"
            params = [name]
        elif category == "extension":
            query = "SELECT pg_get_userbyid(extowner) AS owner FROM pg_extension WHERE extname = %s"
            params = [name]
        elif category == "namespace":
            query = "SELECT pg_get_userbyid(nspowner) AS owner FROM pg_namespace WHERE nspname = %s"
            params = [name]
        else:
            return []
        with self._connect() as conn:
            with conn.cursor() as cur:
                cur.execute(query, params)
                return [row[0] for row in cur.fetchall()]


class _StubResolver:
    """In-memory catalog stub for tests.

    Items are dicts with keys ``schema``, ``name``, ``kind``, ``owner`` and
    (for triggers) an optional ``table``.  Trigger items without a ``table``
    key match any table lookup (backward-compatible with pre-#838 stubs).
    """

    def __init__(self, items: list[dict[str, Any]]) -> None:
        self.items = items

    def owners(
        self,
        schema: str | None,
        name: str,
        category: str,
        relkinds: tuple[str, ...],
        table: str | None = None,
    ) -> list[str]:
        result: list[str] = []
        for item in self.items:
            if item.get("name") != name:
                continue
            if schema is not None and item.get("schema") != schema:
                continue
            item_kind = item.get("kind", "")
            # Table-scoped trigger match (#838 TC-838-026): when a table is
            # requested, a stub trigger carrying a different table must not
            # bleed ownership across tables.  Items without a "table" key
            # keep the historical any-table behavior.
            if (
                category == "trigger"
                and table is not None
                and item.get("table") not in (None, table)
            ):
                continue
            if category == "relation":
                kind_map = {
                    "table": "r",
                    "partitioned_table": "p",
                    "view": "v",
                    "materialized_view": "m",
                    "index": "i",
                    "sequence": "S",
                    "foreign_table": "f",
                }
                if kind_map.get(item_kind) not in relkinds:
                    continue
            elif category == "function":
                # pgschema may type CREATE OR REPLACE PROCEDURE steps as
                # "function"; a procedure catalog entry is the same object.
                if item_kind not in ("function", "procedure"):
                    continue
            elif item_kind != category:
                continue
            result.append(item["owner"])
        return result


def _step_requires_superuser(step: dict[str, Any]) -> str | None:
    """Return a human-readable reason if the step requires superuser, else None.

    Runs unconditional pattern checks against literal-masked SQL: the four
    non-function DDL patterns, RETURNS event_trigger, untrusted LANGUAGE
    c/internal (including quoted spellings), and SECURITY DEFINER combined
    with a LANGUAGE clause outside {sql, plpgsql}.  A single-argument
    signature is load-bearing: tests/test_se1231_issue_743.bats
    TC-743-051-mut rewrites _check_step to call this helper with only
    (step).
    """
    sql = step.get("sql", "")
    if not isinstance(sql, str):
        sql = ""
    if step.get("type") == "extension":
        return "CREATE EXTENSION"
    masked = _mask_sql_literals(sql)
    for pattern, reason in SUPERUSER_PATTERNS:
        if pattern.search(masked):
            return reason
    if _RETURNS_EVENT_TRIGGER_RE.search(masked):
        return "RETURNS event_trigger (superuser-only)"
    # LANGUAGE 'c' / 'internal': scan the variant where a string directly
    # after LANGUAGE keeps its bare content (see _mask_sql_literals).
    lang_masked = _mask_sql_literals(sql, unquote_language_strings=True)
    m = _UNTRUSTED_LANGUAGE_RE.search(lang_masked)
    if m:
        return f"untrusted LANGUAGE {m.group(1).lower()}"
    if _SECURITY_DEFINER_RE.search(masked):
        m = _LANGUAGE_CLAUSE_RE.search(masked)
        if m and m.group(1).lower() not in _TRUSTED_LANGUAGES:
            return f"SECURITY DEFINER with LANGUAGE {m.group(1).lower()} (superuser-only)"
    return None


def _is_create_only(step: dict[str, Any]) -> bool:
    """True if the step creates a new object and cannot replace an existing one."""
    sql = step.get("sql", "")
    if re.search(r"\bCREATE\s+OR\s+REPLACE\b", sql, re.IGNORECASE):
        return False
    if step.get("operation") == "create":
        return True
    return re.search(r"\bCREATE\b", sql, re.IGNORECASE) is not None and \
        re.search(r"\bALTER\b|\bDROP\b|\bCOMMENT\b|\bGRANT\b|\bREVOKE\b", sql, re.IGNORECASE) is None


def _is_security_definer_function_step(stype: str, masked_sql: str) -> bool:
    """True for function/procedure steps whose (masked) SQL says SECURITY DEFINER.

    Gate on the step type so a comment/privilege step that merely mentions
    the phrase is not misrouted into the ownership-gated path.
    """
    return stype in ("function", "procedure") and bool(_SECURITY_DEFINER_RE.search(masked_sql))


def _is_replaceable_create(masked_sql: str) -> bool:
    """True for CREATE OR REPLACE FUNCTION/PROCEDURE/VIEW clause text.

    Matched on masked SQL so weird whitespace/comments between keywords are
    tolerated (TC-838-064).  A missing target under these verbs is a plain
    CREATE owned by the executor (#838 Defect 2).
    """
    return _REPLACEABLE_CREATE_RE.search(masked_sql) is not None


def _resolve_owners(step: dict[str, Any], resolver: Any) -> list[str] | None:
    """Return owners for the object targeted by the step, or None if unresolvable."""
    path = step.get("path", "")
    stype = step.get("type", "")

    category, relkinds = _TYPE_CATEGORY.get(stype, (None, ()))
    if category is None:
        return None

    parts = path.split(".")
    table: str | None = None
    if category == "relation" and stype == "table.index" and len(parts) == 3:
        schema, _table, name = parts
    elif category == "relation" and len(parts) >= 3 and stype.startswith("table."):
        schema, name = parts[0], parts[1]
    elif category == "trigger":
        # Trigger steps require an exact 3-part schema.table.trigger path
        # (TC-838-062): a 2-part trigger path must NOT fall into the 2-part
        # relation/function branch, where it would silently resolve a
        # same-named relation/function instead of failing closed.
        if len(parts) != 3:
            return None
        schema, table, name = parts
    elif len(parts) == 2:
        schema, name = parts
    elif category in ("event_trigger", "server", "user_mapping", "extension") and len(parts) >= 1:
        schema, name = None, parts[-1]
    else:
        return None

    # Some plan paths include a schema prefix for non-schema-qualified objects;
    # event triggers and servers have no schema, so drop it.
    if category in ("event_trigger", "server", "user_mapping", "extension"):
        schema = None
        name = parts[-1]

    try:
        return resolver.owners(schema, name, category, relkinds, table=table)
    except psycopg2.Error:
        return None


def _check_trigger_step(
    step: dict[str, Any],
    masked_sql: str,
    db_user: str,
    resolver: Any,
    created_before: frozenset[tuple[str, str]],
) -> tuple[str, str | None] | None:
    """Ownership-gate a trigger step; never bypassed by create-only logic.

    WHY this exists (#838 TC-838-022): the old _is_create_only() shortcut let
    a plain CREATE TRIGGER on a postgres-owned table pass without any
    ownership resolution, and CREATE OR REPLACE TRIGGER on a missing trigger
    failed with "does not exist" even when the parent table was DB_USER's.

    Decision table implemented here:
      * path not exactly schema.table.trigger -> unresolvable (fail closed)
      * trigger exists        -> flag iff any owner != db_user
      * trigger missing, not a CREATE [OR REPLACE] TRIGGER (DROP/ALTER/
        COMMENT) -> "target object does not exist" (fail closed)
      * trigger missing, CREATE, parent exists -> flag iff parent owner
        != db_user (live catalog ownership wins over CREATE TABLE IF NOT
        EXISTS in the plan, TC-838-024b)
      * trigger missing, CREATE, parent missing -> allow ONLY if the parent
        is created earlier in the same plan (TC-838-024a), else fail closed
    """
    path = step.get("path", "")
    parts = path.split(".")
    if len(parts) != 3:
        return "unparseable or unresolvable object reference", None
    schema, table, name = parts

    if resolver is None or not db_user:
        # Without a catalog we can only run the static regex checks (the
        # installer always supplies a resolver; CLI-only callers keep the
        # historical allow-on-no-resolver behavior for non-SECDEF steps).
        return None

    owners = _resolve_owners(step, resolver)
    if owners is None:
        return "unparseable or unresolvable object reference", None
    if owners:
        bad_owners = [o for o in owners if o != db_user]
        if bad_owners:
            return f"owned by {bad_owners[0]}", bad_owners[0]
        return None

    if not _CREATE_TRIGGER_RE.search(masked_sql):
        # DROP/ALTER/COMMENT on a trigger that does not exist: fail closed.
        return "target object does not exist", None

    # Trigger missing: judge by the parent relation's owner.
    try:
        parent_owners = resolver.owners(schema, table, "relation", _TRIGGER_PARENT_RELKINDS)
    except psycopg2.Error:
        return "unparseable or unresolvable object reference", None
    if parent_owners:
        bad_parents = [o for o in parent_owners if o != db_user]
        if bad_parents:
            return f"owned by {bad_parents[0]}", bad_parents[0]
        return None

    # Parent relation missing too: allow only a same-plan creation
    # (fresh-install shape: CREATE TABLE foo; CREATE TRIGGER ... ON foo).
    if (schema, table) in created_before:
        return None
    return "target object does not exist", None


def _check_step(
    step: dict[str, Any],
    db_user: str,
    resolver: Any,
    created_before: frozenset[tuple[str, str]] = frozenset(),
) -> tuple[str, str | None] | None:
    """Return (reason, owner) if the step should halt, else None.

    ``created_before`` carries the (schema, relation) pairs created by
    earlier steps of the same plan, for the missing-parent trigger rule.
    """
    stype = step.get("type", "")
    path = step.get("path", "")
    sql = step.get("sql", "")
    if not isinstance(stype, str) or not isinstance(path, str) or not isinstance(sql, str):
        # Malformed step seam (TC-838-061): never crash, never pass.
        return "malformed step (non-string sql/path/type)", None
    if stype == "privilege" or path.startswith("privileges."):
        return None

    masked_sql = _mask_sql_literals(sql)

    regex_reason = _step_requires_superuser(step)
    if regex_reason:
        return regex_reason, None

    if stype in ("trigger", "table.trigger"):
        return _check_trigger_step(step, masked_sql, db_user, resolver, created_before)

    if _is_security_definer_function_step(stype, masked_sql):
        # #838 Defect 1: SECURITY DEFINER is allowed for functions owned by
        # DB_USER; fail closed whenever ownership cannot be determined.
        if resolver is None or not db_user:
            return "SECURITY DEFINER function", None
        owners = _resolve_owners(step, resolver)
        if owners is None:
            # Catalog lookup failed (e.g. DB connection error): fail closed,
            # which also keeps TC-743-041 green for unreachable databases.
            return "SECURITY DEFINER function", None
        if not owners:
            # Function does not exist yet: CREATE produces a function owned
            # by CURRENT_USER == db_user, so allow creates; ALTER/DROP/COMMENT
            # on a missing function falls through to the general missing-
            # object rule via the create-only check below.
            if not _is_create_only(step) and not _is_replaceable_create(masked_sql):
                return "target object does not exist", None
            return None
        bad_owners = [o for o in owners if o != db_user]
        if bad_owners:
            # Flag if ANY overload owner differs from db_user: CREATE OR
            # REPLACE would replace an overload the agent does not own.
            return f"owned by {bad_owners[0]}", bad_owners[0]
        return None

    # Without a resolver we can only perform the static regex checks.
    if resolver is None:
        return None

    if _is_create_only(step):
        return None

    owners = _resolve_owners(step, resolver)
    if owners is None:
        return "unparseable or unresolvable object reference", None
    if not owners:
        # Target object does not yet exist; a CREATE-only step would have
        # returned above, so ALTER/DROP/GRANT/COMMENT on a missing object is
        # unsafe — except CREATE OR REPLACE FUNCTION/PROCEDURE/VIEW, which
        # PostgreSQL executes as a plain CREATE owned by DB_USER (#838).
        if _is_replaceable_create(masked_sql):
            return None
        return "target object does not exist", None

    bad_owners = [o for o in owners if o != db_user]
    if bad_owners:
        return f"owned by {bad_owners[0]}", bad_owners[0]
    return None


def _relations_created_in_step(step: dict[str, Any]) -> set[tuple[str, str]]:
    """Return (schema, name) pairs this step creates, for same-plan triggers.

    Only 2-part relation paths with a CREATE TABLE / VIEW / MATERIALIZED VIEW
    clause count.  Runs on masked SQL so body literals like 'CREATE TABLE'
    inside a function definition do not register as plan-created relations.
    """
    sql = step.get("sql", "")
    path = step.get("path", "")
    stype = step.get("type", "")
    if not isinstance(sql, str) or not isinstance(path, str) or not isinstance(stype, str):
        return set()
    if not _STEP_CREATES_RELATION_RE.search(_mask_sql_literals(sql)):
        return set()
    parts = path.split(".")
    if len(parts) != 2:
        return set()
    return {(parts[0], parts[1])}


def _validate_plan_document(plan: Any) -> None:
    """Raise ValueError for structurally malformed plan JSON (exit-2 path).

    Covers non-object top level, non-array groups, non-object group entries,
    and non-array steps lists (TC-838-061).  Step-level faults (non-string
    sql/path/type) are flagged as failing steps (exit 1) in check_plan
    instead — both fail closed, never exit 0.
    """
    if not isinstance(plan, dict):
        raise ValueError("plan JSON must be an object")
    groups = plan.get("groups")
    if groups is None:
        return
    if not isinstance(groups, list):
        raise ValueError("malformed plan: 'groups' must be an array")
    for gidx, group in enumerate(groups):
        if not isinstance(group, dict):
            raise ValueError(f"malformed plan: groups[{gidx}] must be an object")
        steps = group.get("steps")
        if steps is not None and not isinstance(steps, list):
            raise ValueError(f"malformed plan: groups[{gidx}].steps must be an array")


def check_plan(plan_path: str, db_user: str | None, resolver: Any | None) -> list[tuple[str, str, str, str | None]]:
    """Return a list of (path, reason, sql_snippet, owner) for flagged steps."""
    with open(plan_path, "r", encoding="utf-8") as fh:
        plan = json.load(fh)

    _validate_plan_document(plan)

    found: list[tuple[str, str, str, str | None]] = []
    # (schema, relation) pairs created by earlier steps of this plan; used by
    # the missing-parent trigger rule (TC-838-024).  Updated after each step,
    # so a trigger step only sees strictly-earlier creations.
    created: set[tuple[str, str]] = set()
    for group in plan.get("groups") or []:
        for step in group.get("steps", []):
            if not isinstance(step, dict):
                found.append(("<malformed>", "malformed step (not an object)", "", None))
                continue
            result = _check_step(step, db_user or "", resolver, frozenset(created))
            if result:
                reason, owner = result
                path = step.get("path", "")
                sql = step.get("sql", "")
                path_display = path if isinstance(path, str) else "<malformed>"
                sql_snippet = sql[:120].replace("\n", " ") if isinstance(sql, str) else ""
                found.append((path_display, reason, sql_snippet, owner))
            created |= _relations_created_in_step(step)
    return found


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--plan", required=True, help="Input pgschema plan JSON")
    parser.add_argument("--host", default=os.environ.get("PGHOST", "/var/run/postgresql"), help="PostgreSQL host")
    parser.add_argument("--port", default=os.environ.get("PGPORT", "5432"), help="PostgreSQL port")
    parser.add_argument("--dbname", default=os.environ.get("PGDATABASE"), help="Database name")
    parser.add_argument("--db-user", default=os.environ.get("PGUSER"), help="Agent DB role")
    parser.add_argument("--catalog-stub", help="JSON catalog stub for testing (disables live DB)")
    args = parser.parse_args(argv)

    resolver: Any | None = None
    if args.catalog_stub:
        with open(args.catalog_stub, "r", encoding="utf-8") as fh:
            resolver = _StubResolver(json.load(fh))
    elif args.dbname and args.db_user:
        resolver = _CatalogResolver(args.host, args.port, args.dbname, args.db_user)

    try:
        found = check_plan(args.plan, args.db_user, resolver)
    except (json.JSONDecodeError, OSError, ValueError) as exc:
        print(f"Failed to read plan: {exc}", file=sys.stderr)
        return 2

    if not found:
        return 0

    print("The following schema steps require a PostgreSQL superuser or target objects not owned by DB_USER:", file=sys.stderr)
    for path, reason, sql, owner in found:
        suffix = f" (owner={owner})" if owner else ""
        print(f"  [{reason}]{suffix} {path}: {sql}", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
