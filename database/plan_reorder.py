#!/usr/bin/env python3
"""Dependency-aware reorderer for pgschema plan JSON.

Reads a pgschema plan (``pgschema plan --output-json``), parses each step's SQL
with pglast, builds an object-level dependency graph, and emits a topologically
sorted plan that is safe to apply on a fresh database.

Design constraints (nova-mind#597 batch):

* Only ``groups[]`` may change.  ``version``, ``pgschema_version``,
  ``source_fingerprint`` and ``created_at`` are preserved byte-for-byte.
* Directive-bearing and non-transactional steps remain isolated in their own
  groups; their relative order is preserved unless a dependency forces a move.
* Directive-free transactional groups may be merged into a single atomic group
  when a valid total order exists.
* DROP-type operations use reverse dependency direction: dependents must be
  dropped before the objects they depend on.
  ``parse_plpgsql`` body → ``parse_sql`` on each ``PLpgSQL_stmt_return`` or
  ``PLpgSQL_stmt_execsql`` ``.query`` string.  ``PLpgSQL_stmt_dynexecute``
  holds a function-call expression, not SQL, and is intentionally skipped.
* CREATE FUNCTION bodies are inspected recursively: ``parse_sql`` outer →
  ``parse_plpgsql`` body → ``parse_sql`` on every embedded ``PLpgSQL_expr``
  (execsql, PERFORM, RETURN QUERY, FOR-in, IF/EXIT conditions, assignment
  RHS), honoring each fragment's ``parseMode``.  ``PLpgSQL_stmt_dynexecute``
  holds a function-call expression, not SQL, and is intentionally skipped.
* Function identity follows PostgreSQL input-argument semantics: ``OUT``
  parameters and ``RETURNS TABLE`` columns are excluded from the signature
  (nova-mind#864), so ``RETURNS TABLE(...)`` functions match the
  ``ObjectWithArgs`` identity used by COMMENT/GRANT/ALTER OWNER/DROP.
* Bare ``function:<name>`` call sites fan out to every overload defined in
  the plan; a plan-wide single-signature assumption is never made.
* Edges backed solely by a ``LANGUAGE plpgsql`` body calling
  ``function:<name>`` are *soft* (plpgsql bodies are late-bound): a cycle
  made only of such edges is broken deterministically inside its strongly
  connected component, while ``LANGUAGE sql`` / view / FK / type cycles
  remain hard failures.
* Schema-qualified references to ``pg_catalog`` / ``information_schema`` and
  references to objects not mentioned anywhere in the plan are treated as
  externally satisfied; they do not generate dependency edges.
* Statements that reference objects which are missing from both the plan and
  the live database pass through unchanged (known limitation: the failure
  surfaces as the native Postgres error at apply time).

Hard failures (nonzero exit, statement-level report):

* Dependency cycles.
* Top-level statement parse failure.
* Unknown plan-format version.
* Structurally malformed plan JSON.

The four failure classes above are reported distinctly.
"""

from __future__ import annotations

import argparse
import json
import sys
from collections import defaultdict, deque
from pathlib import Path
from typing import Any, Iterable

import pglast
from pglast.ast import Node as _PGNode
from pglast.enums import FunctionParameterMode, ObjectType

SUPPORTED_PLAN_VERSIONS = {"1.0.0"}

EXTERNAL_SCHEMAS = {"pg_catalog", "information_schema"}

# Object-type to dependency-kind mapping for COMMENT/GRANT statements.
# Where PostgreSQL namespaces overlap (e.g. tables/views/sequences) we use the
# same kind that the corresponding CREATE statement emits.
OBJECT_KIND_MAP: dict[int, str] = {
    ObjectType.OBJECT_TABLE: "table",
    ObjectType.OBJECT_VIEW: "table",
    ObjectType.OBJECT_SEQUENCE: "table",
    ObjectType.OBJECT_FUNCTION: "function",
    ObjectType.OBJECT_PROCEDURE: "function",
    ObjectType.OBJECT_ROUTINE: "function",
    ObjectType.OBJECT_INDEX: "index",
    ObjectType.OBJECT_TYPE: "type",
    ObjectType.OBJECT_TRIGGER: "trigger",
    ObjectType.OBJECT_COLUMN: "column",
}

# Built-in and common-extension column type names that must NOT become
# ``type:`` refs when they appear in a ``ColumnDef`` (nova-mind#864).
#
# WHY a list at all: in the raw parse tree most built-ins are *unqualified*
# (``text``, ``serial``, ``vector``) and only some are catalog-qualified
# (``pg_catalog.int4``), so ``_type_name`` cannot filter them by itself.  A
# generic AST traversal reaches ``ColumnDef.typeName``, and without this
# filter every plain column would pollute refs (breaking TC-04/TC-59).
# Custom enum/domain column types still emit ``type:<name>`` so their
# ``CREATE TYPE`` orders ahead of the table.  An unknown name is a
# false-but-harmless ref: it only creates an edge if the plan itself defines
# an object with that name, which no plan does for built-ins.
_BUILTIN_COLUMN_TYPE_NAMES: frozenset[str] = frozenset({
    # integers / floats / numeric
    "int", "int2", "int4", "int8", "integer", "smallint", "bigint",
    "real", "float4", "float8", "double precision", "numeric", "decimal",
    "money",
    # booleans / characters / text
    "bool", "boolean", "char", "character", "varchar", "text", "name",
    "bytea", "bit", "varbit",
    # date/time
    "date", "time", "timetz", "timestamp", "timestamptz", "interval",
    # pseudo / polymorphic
    "void", "record", "anyarray", "anyelement", "anyenum", "anynonarray",
    "anyrange", "anymultirange", "trigger", "internal", "language_handler",
    "fdw_handler", "table_am_handler", "index_am_handler", "tsm_handler",
    "event_trigger", "pg_lsn", "pg_snapshot",
    # OIDs / registry / system
    "oid", "xid", "xid8", "cid", "tid", "int2vector", "oidvector",
    "aclitem", "regclass", "regtype", "regproc", "regprocedure", "regoper",
    "regoperator", "regnamespace", "regconfig", "regdictionary", "regrole",
    # full-text / xml / json
    "tsvector", "tsquery", "xml", "json", "jsonb", "jsonpath",
    # network / geometric / uuid
    "inet", "cidr", "macaddr", "macaddr8", "point", "line", "lseg", "box",
    "path", "polygon", "circle", "uuid",
    # serial pseudotypes (raw parse keeps these unqualified, unlike int4)
    "serial", "serial2", "serial4", "serial8", "smallserial", "bigserial",
    # common extension types (pgvector, PostGIS)
    "vector", "halfvec", "sparsevec", "geometry", "geography",
    "refcursor",
})


# ---------------------------------------------------------------------------
# Error classes
# ---------------------------------------------------------------------------


class PlanReorderError(Exception):
    """Base class for reorderer errors."""

    def __init__(self, message: str, *, statements: list[dict[str, Any]] | None = None):
        super().__init__(message)
        self.message = message
        self.statements = statements or []


class PlanFormatError(PlanReorderError):
    """Plan JSON is structurally malformed or uses an unsupported version."""


class ParseError(PlanReorderError):
    """A top-level SQL statement could not be parsed."""


class CycleError(PlanReorderError):
    """The dependency graph contains a cycle."""


# ---------------------------------------------------------------------------
# Object naming helpers
# ---------------------------------------------------------------------------


def _obj(kind: str, name: str) -> str:
    return f"{kind}:{name}"


def _is_external_ref(schema: str | None, name: str) -> bool:
    """Return True if a schema-qualified reference is externally satisfied."""
    if schema in EXTERNAL_SCHEMAS:
        return True
    return False


def _type_name(names: Iterable[Any]) -> str | None:
    """Extract a normalized type name from a TypeName names tuple.

    Returns None for built-in catalog types (e.g. ``pg_catalog.int4``).
    """
    parts = []
    for item in names:
        sval = getattr(item, "sval", None)
        if sval is None:
            continue
        parts.append(sval)
    if not parts:
        return None
    if len(parts) == 2 and parts[0] in EXTERNAL_SCHEMAS:
        return None
    return parts[-1]


def _type_name_for_signature(type_name_node: Any) -> str | None:
    """Return a canonical type name suitable for a function signature identity.

    Unlike `_type_name`, catalog types are kept (with the ``pg_catalog.``
    prefix stripped) so that ``integer``, ``int``, and ``int4`` all collapse to
    the same identity.  Array bounds are appended as ``[]`` markers.
    """
    names = [getattr(n, "sval", None) for n in getattr(type_name_node, "names", [])]
    names = [n for n in names if n]
    if not names:
        return None
    if len(names) >= 2 and names[0] in EXTERNAL_SCHEMAS:
        names = names[1:]
    base = ".".join(names)
    array_bounds = getattr(type_name_node, "arrayBounds", None) or []
    if array_bounds:
        base += "[]" * len(array_bounds)
    return base


def _function_name(funcname: Iterable[Any]) -> str | None:
    parts = [getattr(p, "sval", None) for p in funcname]
    parts = [p for p in parts if p]
    if not parts:
        return None
    return parts[-1]


def _function_identity(name: str, arg_types: list[str]) -> str:
    """Build a dependency-graph identity for a function, including its signature."""
    if arg_types:
        return _obj("function", f"{name}({','.join(arg_types)})")
    return _obj("function", f"{name}()")


def _function_identity_from_create(stmt: Any) -> str | None:
    """Build a function identity from a CreateFunctionStmt.

    Only *input* arguments participate in a PostgreSQL function identity.
    ``OUT`` parameters and ``RETURNS TABLE`` columns — both carried as
    ``FunctionParameter`` rows with FUNC_PARAM_OUT ('o') / FUNC_PARAM_TABLE
    ('t') modes — do not distinguish overloads, so including them produced
    15-arg identities that never matched the 1-arg ``ObjectWithArgs``
    identity in COMMENT ON FUNCTION / GRANT / ALTER OWNER / DROP
    (nova-mind#864).  Plain ('d' DEFAULT), IN ('i'), INOUT ('b') and
    VARIADIC ('v') parameters are the callable signature and are kept.

    Returns ``function:<name>(<sig>)`` / ``function:<name>()``, or None when
    no function name can be extracted.  Side effects: none.
    """
    name = _function_name(getattr(stmt, "funcname", []))
    if not name:
        return None
    arg_types: list[str] = []
    for param in getattr(stmt, "parameters", []) or []:
        mode = getattr(param, "mode", None)
        # WHY: 'o' (OUT) and 't' (RETURNS TABLE column) parameters are not
        # part of the input-argument identity PostgreSQL uses to resolve
        # COMMENT/GRANT/DROP ObjectWithArgs references.
        if mode in (FunctionParameterMode.FUNC_PARAM_OUT,
                    FunctionParameterMode.FUNC_PARAM_TABLE):
            continue
        arg_type = getattr(param, "argType", None)
        if arg_type is None:
            continue
        tname = _type_name_for_signature(arg_type)
        if tname:
            arg_types.append(tname)
    return _function_identity(name, arg_types)


def _function_identity_from_object_with_args(obj: Any) -> str | None:
    """Build a function identity from an ObjectWithArgs node (DROP/COMMENT/GRANT)."""
    name = _function_name(getattr(obj, "objname", []))
    if not name:
        return None
    arg_types: list[str] = []
    for arg in getattr(obj, "objargs", []) or []:
        tname = _type_name_for_signature(arg)
        if tname:
            arg_types.append(tname)
    return _function_identity(name, arg_types)


def _object_name_from_strings(parts: Iterable[Any], kind: str | None = None) -> str | None:
    """Join a tuple/list of String nodes into a dotted object name.

    Strips a leading schema qualifier so that schema-qualified references match
    the unqualified identities emitted by CREATE handlers (e.g. ``public.foo``
    becomes ``foo``).  References into external/system schemas are ignored.

    ``kind`` disambiguates multi-part unqualified names: column and trigger
    identities are ``table.name`` (two parts), so a schema is only stripped when
    there are three or more parts.
    """
    names = [getattr(p, "sval", None) for p in parts]
    names = [n for n in names if n]
    if not names:
        return None
    if names[0] in EXTERNAL_SCHEMAS:
        return None
    # Column and trigger identities are two-part (table.name) in unqualified
    # form; strip a leading schema only when there are 3+ parts.
    if kind in {"column", "trigger"}:
        if len(names) >= 3:
            names = names[1:]
        return ".".join(names)
    # Single-part objects (table, view, index, sequence, type): strip schema.
    if len(names) >= 2:
        names = names[1:]
    return ".".join(names)


# nova-mind#866 Gap B: the SERIAL type spellings that make PostgreSQL create
# an owned sequence for the column (raw-parse type names, case-insensitive).
_AUTO_SEQUENCE_TYPE_NAMES: frozenset[str] = frozenset({
    "serial", "smallserial", "bigserial", "serial2", "serial4", "serial8",
})


def _pg_make_object_name(name1: str, name2: str, label: str = "seq") -> str:
    """Reimplement PostgreSQL 16 ``makeObjectName`` byte-exactly.

    Purpose (nova-mind#866 Gap B): implicit sequence names must match the
    live PostgreSQL 16 catalog (verified by TC-866-014's
    ``pg_get_serial_sequence`` oracle), which requires reproducing
    ``src/backend/commands/indexcmds.c`` ``makeObjectName`` semantics
    exactly, working in UTF-8 BYTES:

    * ``avail = 63 - (len(label bytes) + 2)`` — NAMEDATALEN (64) minus one
      and the two underscore separators;
    * a byte-decrement loop ``while n1 + n2 > avail`` trimming from the
      currently-longer name (ties trim name2), which may land
      mid-multibyte-character;
    * a *post-loop* whole-character clip (PG ``pg_mbcliplen``) equivalent:
      ``b1[:n1].decode("utf-8", errors="ignore")``.

    WHY byte-loop-then-clip (not character trimming): with
    ``table = 'a'*28 + '€'`` (31 bytes) and ``col = 'b'*30``, PostgreSQL
    decrements (31,30) -> (30,30) -> (30,29) -> (29,29) and then clips
    ``b1[:29]`` — which cuts '€' mid-character — down to 28 bytes,
    yielding ``'a'*28 + '_' + 'b'*29 + '_seq'`` (62 bytes).  A
    character-trimming loop would drop the whole '€' (3 bytes in one
    step) and leave the column part untrimmed, mismatching PostgreSQL 16
    for every multi-byte identifier at the boundary.

    Inputs:
      - name1 (str): first name part (the table name for sequences).
      - name2 (str): second name part (the column name for sequences).
      - label (str): suffix label; 'seq' for implicit sequences.

    Returns:
      The ``<name1>_<name2>_<label>`` identifier, at most 63 UTF-8 bytes
      and always valid UTF-8.

    Side effects: none.
    """
    b1 = name1.encode("utf-8")
    b2 = name2.encode("utf-8")
    n1 = len(b1)
    n2 = len(b2)
    avail = 63 - (len(label.encode("utf-8")) + 2)
    while n1 + n2 > avail:
        if n1 > n2:
            n1 -= 1
        else:
            n2 -= 1
    # Post-loop whole-character boundary clip (PG pg_mbcliplen): a byte
    # count that landed inside a multi-byte character drops the partial
    # character rather than emitting invalid UTF-8.
    part1 = b1[:n1].decode("utf-8", errors="ignore")
    part2 = b2[:n2].decode("utf-8", errors="ignore")
    return f"{part1}_{part2}_{label}"


def _column_auto_sequence_name(table: str | None, coldef: Any) -> str | None:
    """Return the implicit sequence name a SERIAL/IDENTITY column creates.

    Purpose (nova-mind#866 Gap B): ``CREATE TABLE t (id SERIAL)`` and
    ``ALTER TABLE t ADD COLUMN id SERIAL`` (likewise ``GENERATED ... AS
    IDENTITY``) make PostgreSQL create an owned sequence named
    ``makeObjectName(table, column, 'seq')``.  The reorderer must emit a
    ``table:<seq>`` define for those statements so GRANT / REVOKE /
    COMMENT / ALTER OWNER statements targeting the sequence order after
    the statement that creates it.

    Inputs:
      - table: the (unqualified) table relation name (str | None).
      - coldef: a raw-parsed ``ColumnDef`` AST node (or None / any
        malformed/synthetic object; every attribute access is guarded).

    Returns:
      The implicit sequence name (str), or None when the column is not
      SERIAL/IDENTITY or the table/column name is missing.

    Side effects: none.

    Detection rules:
      (i)  ``typeName`` names spell a serial pseudotype — unqualified
           (``len == 1``) or ``pg_catalog``-qualified (``len == 2``),
           case-insensitive;
      (ii) the column carries a ``CONSTR_IDENTITY`` constraint
           (``GENERATED {ALWAYS | BY DEFAULT} AS IDENTITY``).

    WHY never ``bool(coldef.identity)``: in pglast v6.16
    ``ColumnDef.identity`` is the raw C char ``'\x00'`` on EVERY
    ordinary non-identity column (``id int``, ``bar text`` — and
    ``bool('\x00')`` is True!), so the attribute is unusable for
    detection.  Identity columns are instead carried as a ``Constraint``
    row with ``contype == CONSTR_IDENTITY`` inside ``coldef.constraints``
    (verified against pglast v6.16; see TC-866-010 / TC-866-044).
    """
    if not table or coldef is None:
        return None
    colname = getattr(coldef, "colname", None)
    if not colname:
        return None

    is_auto = False

    # (i) Serial type spellings (unqualified or pg_catalog-qualified).
    type_node = getattr(coldef, "typeName", None)
    names = [getattr(n, "sval", None) for n in getattr(type_node, "names", []) or []]
    names = [n for n in names if n]
    if len(names) == 1 and names[0].lower() in _AUTO_SEQUENCE_TYPE_NAMES:
        is_auto = True
    elif (
        len(names) == 2
        and names[0].lower() == "pg_catalog"
        and names[1].lower() in _AUTO_SEQUENCE_TYPE_NAMES
    ):
        is_auto = True

    # (ii) GENERATED ... AS IDENTITY — detected ONLY via the constraint
    # list (the .identity attribute is '\x00' on every column in
    # pglast v6.16; see docstring).
    if not is_auto:
        for con in getattr(coldef, "constraints", None) or []:
            if getattr(getattr(con, "contype", None), "name", "") == "CONSTR_IDENTITY":
                is_auto = True
                break

    if not is_auto:
        return None
    return _pg_make_object_name(table, colname, "seq")


# ---------------------------------------------------------------------------
# AST reference extraction
# ---------------------------------------------------------------------------


class _ReferenceExtractor:
    """Walk pglast AST nodes and collect referenced objects.

    Maintains query-scope context so unqualified columns resolve to
    ``table.column`` only when exactly one real table is in scope.  Scope
    rules (nova-mind#864):

    * Every non-set-operation ``SelectStmt`` starts with an empty
      ``table_stack`` (outer scope restored on exit), so nested/correlated
      ``SubLink`` subqueries resolve unqualified columns against their own
      FROM clause rather than outer tables; outer aliases stay visible for
      qualified correlated references.
    * Non-table range sources — CTE ``RangeVar``s, ``RangeFunction``
      (lateral/table functions) and ``RangeSubselect`` — push a ``None``
      sentinel onto ``table_stack`` and register their aliases as non-table
      aliases, so ``<alias>.col`` never fabricates ``table:<alias>`` or
      ``column:<alias>.*`` refs.
    * ``WITH``/``WITH RECURSIVE`` CTE names are registered *before* any CTE
      body or main query is visited (on SelectStmt and on DML statements),
      so recursive self-references and multi-CTE chains never emit fake
      ``table:<cte>`` refs.
    """

    def __init__(self) -> None:
        self.refs: set[str] = set()
        self.table_aliases: dict[str, str] = {}
        self.table_stack: list[str | None] = []
        # Qualifiers that never resolve to plan objects: aliases of CTEs,
        # lateral function results, subselects, and PL/pgSQL datums.
        self.non_table_aliases: set[str] = set()
        # CTE names currently in scope (WITH / WITH RECURSIVE).
        self.cte_names: set[str] = set()

    def _alias_name_of(self, node) -> str | None:
        """Return the aliasname of an Alias-bearing node, or None.

        Handles both plain-str aliasname (current pglast) and String-node
        wrapping (older versions).  Side effects: none.
        """
        alias = getattr(node, "alias", None)
        if alias is None:
            return None
        alias_name = getattr(alias, "aliasname", None)
        if alias_name is not None and hasattr(alias_name, "sval"):
            alias_name = alias_name.sval
        return alias_name or None

    def _resolve_column(self, column: str, *, explicit_table: str | None = None) -> None:
        # Wildcards do not name a specific column; rely on table-level deps.
        if column == "*":
            if explicit_table is not None:
                self._add_table_ref(explicit_table)
            return
        if explicit_table is not None:
            if explicit_table in self.non_table_aliases or explicit_table in self.cte_names:
                # Qualifier names a CTE or non-table source: suppressed.
                return
            table = self.table_aliases.get(explicit_table, explicit_table)
            self.refs.add(_obj("table", table))
            self.refs.add(_obj("column", f"{table}.{column}"))
            return
        # WHY the None check: a non-table range source (CTE, lateral
        # function, subselect) pushes None; a lone None must not resolve
        # unqualified columns to a fabricated table.
        if len(self.table_stack) == 1 and self.table_stack[0] is not None:
            table = self.table_stack[0]
            self.refs.add(_obj("table", table))
            self.refs.add(_obj("column", f"{table}.{column}"))
            return
        # Ambiguous unqualified column reference (0 or >1 range sources).
        # Do NOT emit speculative column: edges: a missing edge is preferable
        # to a wrong edge.  Table-level dependencies are already recorded by
        # the range vars in the FROM clause.

    def _add_table_ref(self, qualifier: str) -> None:
        """Record a table-level ref for a (possibly aliased) qualifier.

        Suppresses CTE names and non-table aliases so ``<cte>.*`` /
        ``<alias>.*`` never fabricate refs.  Side effects: mutates refs.
        """
        if qualifier in self.non_table_aliases or qualifier in self.cte_names:
            return
        table = self.table_aliases.get(qualifier, qualifier)
        self.refs.add(_obj("table", table))

    def _range_var_name(self, node) -> str | None:
        """Return the normalized table/view name, or None for catalog refs."""
        schema = getattr(node, "schemaname", None)
        relname = getattr(node, "relname", None)
        if relname is None:
            return None
        if _is_external_ref(schema, relname):
            return None
        return relname

    def _visit_range_var(self, node) -> None:
        name = self._range_var_name(node)
        if name is not None and name in self.cte_names:
            # CTE reference: defined inline by the same statement, so it is
            # not a plan object.  Its alias is a non-table alias.
            alias_name = self._alias_name_of(node)
            if alias_name:
                self.non_table_aliases.add(alias_name)
                # A non-table binding cleanly shadows any outer real-table
                # alias of the same name (nova-mind#864 QA Defect 2).
                self.table_aliases.pop(alias_name, None)
            self.table_stack.append(None)
            return
        if name:
            self.refs.add(_obj("table", name))
            alias_name = self._alias_name_of(node)
            if alias_name:
                # Resolve aliases to the underlying table so that ``ef.col``
                # where ``ef`` aliases ``entity_facts`` records
                # ``column:entity_facts.col``.
                self.table_aliases[alias_name] = name
                # A real table rebinds the alias: it must stop being a
                # non-table qualifier in this scope, or a PL/pgSQL datum /
                # outer lateral alias of the same name would shadow the
                # table and silently drop its column refs
                # (nova-mind#864 QA Step 6, Defect 2).
                self.non_table_aliases.discard(alias_name)
            else:
                # Unaliased real table: an identically named outer non-table
                # alias no longer applies, and a stale same-name table
                # alias (e.g. FROM other_tbl skills) must not misresolve
                # the bare qualifier to the wrong table.
                self.non_table_aliases.discard(name)
                self.table_aliases.pop(name, None)
            self.table_stack.append(name)
            return
        # External/catalog reference (pg_catalog.*, information_schema.*):
        # emit nothing, but push the None sentinel so unqualified columns in
        # this scope cannot resolve to a nonexistent single real table.
        self.table_stack.append(None)

    def _visit_column_ref(self, node) -> None:
        fields = list(getattr(node, "fields", []))
        names = [getattr(f, "sval", None) for f in fields]
        names = [n for n in names if n is not None]
        if len(names) >= 2:
            table_or_alias = names[-2]
            column = names[-1]
            if table_or_alias in self.non_table_aliases or table_or_alias in self.cte_names:
                # Qualifier names a CTE or non-table source: suppressed.
                return
            table = self.table_aliases.get(table_or_alias, table_or_alias)
            self._resolve_column(column, explicit_table=table)
        elif len(names) == 1:
            self._resolve_column(names[0])

    def _visit_func_call(self, node) -> None:
        funcname = getattr(node, "funcname", [])
        parts = [getattr(p, "sval", None) for p in funcname]
        parts = [p for p in parts if p]
        if parts and parts[0] not in EXTERNAL_SCHEMAS:
            # Ignore common function-call expressions that are not user functions.
            if parts[-1] not in {
                "format", "coalesce", "nullif", "greatest", "least",
                "now", "current_timestamp", "clock_timestamp",
            }:
                self.refs.add(_obj("function", parts[-1]))

    def _visit_type_name(self, node) -> None:
        tname = _type_name(getattr(node, "names", []))
        if tname:
            self.refs.add(_obj("type", tname))

    def _visit_type_cast(self, node) -> None:
        tname = _type_name(getattr(getattr(node, "typeName", None), "names", []))
        if tname:
            self.refs.add(_obj("type", tname))

    def _visit_with_clause(self, node) -> None:
        """Visit a WithClause: register every CTE name BEFORE any CTE body.

        WHY two passes: a WITH RECURSIVE body references its own CTE name
        (``tag_tree``), and later CTEs reference earlier ones (roll_d100's
        pop -> counts -> admit -> eligible -> target).  Registering all names
        first guarantees every CTE-body RangeVar is recognized as a CTE and
        suppressed instead of fabricating ``table:<cte>`` refs.  Side
        effects: mutates cte_names and refs via the visited bodies.
        """
        ctes = list(getattr(node, "ctes", []) or [])
        for cte in ctes:
            ctename = getattr(cte, "ctename", None)
            if ctename:
                self.cte_names.add(ctename)
        for cte in ctes:
            self.visit(getattr(cte, "ctequery", None))
            # SEARCH/CYCLE clauses (PG14+) carry column expressions.
            self.visit(getattr(cte, "search_clause", None))
            self.visit(getattr(cte, "cycle_clause", None))

    def _visit_range_function(self, node) -> None:
        """Visit a RangeFunction (FROM fn(...) [WITH ORDINALITY] [alias]).

        The function expressions are real dependency edges; the alias and
        the inline column-definition list are not plan objects.  A None
        sentinel is pushed so unqualified columns sharing the scope cannot
        resolve to a nonexistent single table (nova-mind#864 TC-864-002).
        """
        alias_name = self._alias_name_of(node)
        if alias_name:
            self.non_table_aliases.add(alias_name)
            # A non-table binding cleanly shadows any outer real-table
            # alias of the same name (nova-mind#864 QA Defect 2).
            self.table_aliases.pop(alias_name, None)
        for entry in getattr(node, "functions", []) or []:
            # Each entry is a (FuncCall/expr, coldeflist) pair; coldeflist
            # ColumnDefs carry only result-column types, which the ColumnDef
            # handler filters from refs anyway.
            if isinstance(entry, (list, tuple)):
                for item in entry:
                    self.visit(item)
            else:
                self.visit(entry)
        self.table_stack.append(None)

    def _visit_range_subselect(self, node) -> None:
        """Visit a RangeSubselect (FROM (SELECT ...) [alias]).

        The subquery is its own scope (SelectStmt handling resets the table
        stack); the alias is registered as a non-table alias and a None
        sentinel keeps outer unqualified-column resolution honest.
        """
        alias_name = self._alias_name_of(node)
        if alias_name:
            self.non_table_aliases.add(alias_name)
            # A non-table binding cleanly shadows any outer real-table
            # alias of the same name (nova-mind#864 QA Defect 2).
            self.table_aliases.pop(alias_name, None)
        self.visit(getattr(node, "subquery", None))
        self.table_stack.append(None)

    def _visit_dml(self, node) -> None:
        """Visit InsertStmt/UpdateStmt/DeleteStmt/MergeStmt.

        WHY withClause goes first: pglast slot order puts ``selectStmt``
        (which may contain ``FROM <cte>``) ahead of ``withClause``, so a
        generic attribute walk would visit the CTE usage before the CTE
        name is registered.  Registering first keeps ``WITH src AS (...)
        UPDATE ... FROM src`` free of fake ``table:src`` refs
        (nova-mind#864 TC-864-005d).
        """
        with_clause = getattr(node, "withClause", None)
        if with_clause is not None:
            self._visit_with_clause(with_clause)
        for attr in node:
            if attr == "withClause":
                continue  # already handled above
            self.visit(getattr(node, attr))

    def _visit_column_def(self, node) -> None:
        """Visit a ColumnDef, emitting a type ref only for non-builtin types.

        WHY the special case: raw-parse names for most built-in/extension
        column types are unqualified (``text``, ``serial``, ``vector``) while
        others are catalog-qualified (``pg_catalog.int4``); ``_type_name``
        filters only the latter.  A generic traversal reaches
        ``ColumnDef.typeName``, so without this filter every plain column
        would pollute refs with ``type:text`` / ``type:serial`` /
        ``type:vector`` (breaking TC-04 / TC-59).  Custom enum/domain column
        types still emit ``type:<name>`` so their ``CREATE TYPE`` orders
        ahead of the table (nova-mind#864 TC-864-007c).
        """
        type_name_node = getattr(node, "typeName", None)
        if type_name_node is not None:
            tname = _type_name(getattr(type_name_node, "names", []))
            if tname and tname not in _BUILTIN_COLUMN_TYPE_NAMES:
                self.refs.add(_obj("type", tname))
        for attr in node:
            if attr == "typeName":
                continue  # handled above; do not double-visit
            self.visit(getattr(node, attr))

    def _visit_select(self, node) -> None:
        """Visit a SelectStmt with correct scope handling.

        For a simple (non-set-operation) SELECT the table stack is reset to
        empty and the FROM clause is visited before everything else, so
        unqualified columns resolve only against this query's own tables
        (outer scope restored on exit; correlated subqueries still see
        outer aliases for qualified references).  Set operations visit both
        branches; each branch is itself a SelectStmt with fresh scope.
        """
        saved_stack = list(self.table_stack)
        saved_aliases = dict(self.table_aliases)
        saved_non_table_aliases = set(self.non_table_aliases)
        saved_cte_names = set(self.cte_names)
        try:
            with_clause = getattr(node, "withClause", None)
            if with_clause is not None:
                self._visit_with_clause(with_clause)

            op = getattr(node, "op", None)
            is_setop = op is not None and int(op) != 0  # SETOP_NONE == 0
            if is_setop:
                # UNION/INTERSECT/EXCEPT: dependencies live in the branches;
                # the set-op node itself normally carries only sort/limit.
                self.visit(getattr(node, "larg", None))
                self.visit(getattr(node, "rarg", None))
                for attr in ("targetList", "whereClause", "groupClause",
                             "havingClause", "sortClause", "limitCount",
                             "limitOffset"):
                    self._visit_children(getattr(node, attr, None))
            else:
                self.table_stack = []
                for from_item in getattr(node, "fromClause", []) or []:
                    self.visit(from_item)
                for attr in ("distinctClause", "targetList", "whereClause",
                             "groupClause", "havingClause", "windowClause",
                             "valuesLists", "sortClause", "limitCount",
                             "limitOffset"):
                    self._visit_children(getattr(node, attr, None))
                # WHY lockingClause is isolated: `FOR UPDATE OF t` re-visits
                # the table's RangeVar; pushing it onto the scope stack a
                # second time would make unqualified columns look ambiguous.
                saved_lock_stack = list(self.table_stack)
                self.table_stack = []
                self._visit_children(getattr(node, "lockingClause", None))
                self.table_stack = saved_lock_stack
                # intoClause is deliberately NOT visited: SELECT ... INTO
                # targets are not dependencies of the select, and in plpgsql
                # fragments the target is a local variable (the parser strips
                # INTO from the re-parsed query text anyway).
        finally:
            self.table_stack = saved_stack
            self.table_aliases = saved_aliases
            self.non_table_aliases = saved_non_table_aliases
            self.cte_names = saved_cte_names

    def visit(self, node) -> None:
        """Dispatch on AST node class name; scalars/lists are ignored."""
        if node is None or isinstance(node, (str, int, float, bool)):
            return
        if isinstance(node, (list, tuple)):
            for c in node:
                self.visit(c)
            return
        if not isinstance(node, _PGNode):
            # pglast enum members (str/int subclasses) and other non-AST
            # values carry no traversable children.
            return

        name = node.__class__.__name__

        if name == "RangeVar":
            self._visit_range_var(node)
            return

        if name == "ColumnRef":
            self._visit_column_ref(node)
            return

        if name == "FuncCall":
            self._visit_func_call(node)
            self._visit_children(node)
            return

        if name == "TypeName":
            self._visit_type_name(node)
            return

        if name == "TypeCast":
            self._visit_type_cast(node)
            self._visit_children(node)
            return

        if name == "SelectStmt":
            self._visit_select(node)
            return

        if name == "WithClause":
            self._visit_with_clause(node)
            return

        if name == "RangeFunction":
            self._visit_range_function(node)
            return

        if name == "RangeSubselect":
            self._visit_range_subselect(node)
            return

        if name in ("InsertStmt", "UpdateStmt", "DeleteStmt", "MergeStmt"):
            self._visit_dml(node)
            return

        if name == "ColumnDef":
            self._visit_column_def(node)
            return

        self._visit_children(node)

    def _visit_children(self, node) -> None:
        """Generic traversal over every attribute of a pglast AST node.

        Replaces the former hardcoded attribute tuple (nova-mind#864): any
        ``pglast.ast.Node`` yields its set attribute names under iteration,
        so expression nodes previously missed (RangeFunction.functions,
        RangeSubselect.subquery, SubLink.subselect, CaseExpr/CaseWhen,
        CoalesceExpr, BoolExpr, NullTest, windowClause, ...) are all covered.
        Scalar leaves (strings, ints, enums) terminate recursion.
        """
        if node is None:
            return
        if isinstance(node, (list, tuple)):
            for c in node:
                self.visit(c)
            return
        if not isinstance(node, _PGNode):
            return
        for attr in node:
            self.visit(getattr(node, attr))

# ---------------------------------------------------------------------------
# Statement-level analysis
# ---------------------------------------------------------------------------


def _extract_sql_refs(
    sql: str,
    *,
    non_table_aliases: Iterable[str] = (),
) -> set[str]:
    """Extract references from a SQL-language string.

    ``non_table_aliases`` names qualifiers that must never resolve to plan
    objects — PL/pgSQL datums (NEW/OLD/FOUND/parameters/DECLAREd variables)
    or CTE / non-table aliases established by the caller.  Qualified
    references through them are suppressed so ``NEW.col`` / ``rec.id``
    never fabricate ``table:`` refs.
    """
    extractor = _ReferenceExtractor()
    extractor.non_table_aliases.update(non_table_aliases)
    for raw_stmt in pglast.parse_sql(sql):
        extractor.visit(raw_stmt.stmt)
    return extractor.refs


def _extract_plpgsql_refs(sql: str, stmt: Any = None) -> set[str]:
    """Extract references from a plpgsql CREATE FUNCTION statement.

    ``stmt`` is the raw-parsed ``CreateFunctionStmt`` for ``sql``; it is
    only needed for the non-lowercase-LANGUAGE fallback below.

    Re-parses every static ``PLpgSQL_expr`` embedded in the body:

    * ``parseMode == 0`` — raw SQL text (``PLpgSQL_stmt_execsql``,
      ``PLpgSQL_stmt_perform`` [the parser rewrites PERFORM to ``SELECT
      ...``], ``PLpgSQL_stmt_return_query``, ``PLpgSQL_stmt_fors``);
    * ``parseMode == 2`` — an expression re-parsed as ``SELECT <expr>``
      (``RETURN expr``, ``IF cond``, ``EXIT WHEN cond``);
    * ``parseMode in (3, 4)`` — an assignment whose text still carries the
      ``<target> :=`` prefix; only the RHS is kept and re-parsed as
      ``SELECT <rhs>``.

    ``PLpgSQL_stmt_dynexecute`` subtrees are skipped entirely: dynamic SQL
    is a function-call expression, not parseable SQL (nova-mind#597 TC-58).
    PL/pgSQL datum refnames (parameters, NEW/OLD, FOUND, DECLAREd variables
    and records) are collected first and suppressed as non-table aliases.

    WHY the ``stmt`` fallback (nova-mind#864 QA Step 6, Defect 1): the C
    ``pglast.parse_plpgsql`` compares the ``CreateFunctionStmt`` language
    option case-sensitively against lowercase ``'plpgsql'`` and silently
    yields a contentless tree (empty datums, zero ``PLpgSQL_expr`` nodes —
    no error!) for ``LANGUAGE "PLPGSQL"`` / ``LANGUAGE PLPGSQL``.  When
    the primary parse is unusable and ``stmt`` is available, the body is
    re-parsed via ``_plpgsql_probe`` on a synthetic wrapper that differs
    from the original only in the LANGUAGE spelling.

    Failures in inner re-parsing are swallowed; the function is ordered
    using whatever static refs can be extracted (best-effort by design).
    """
    refs: set[str] = set()
    plpgsql: Any = None
    try:
        plpgsql = pglast.parse_plpgsql(sql)
    except Exception:
        plpgsql = None
    if not _plpgsql_tree_usable(plpgsql) and stmt is not None:
        probed = _plpgsql_probe(stmt)
        if _plpgsql_tree_usable(probed):
            plpgsql = probed
    if plpgsql is None:
        return refs
    datum_names = _plpgsql_datum_names(plpgsql)
    for query, mode in _iter_plpgsql_exprs(plpgsql):
        refs.update(_plpgsql_expr_refs(query, mode, datum_names))
    return refs


def _plpgsql_tree_usable(plpgsql: Any) -> bool:
    """Return True when a parse_plpgsql result actually parsed a body.

    WHY: a language-option mismatch (see ``_extract_plpgsql_refs``) makes
    ``pglast.parse_plpgsql`` return a contentless tree instead of raising,
    so success must be detected structurally.  A usable parse has at least
    one datum (``PLpgSQL_var``/``PLpgSQL_rec``/``PLpgSQL_row`` with a real
    refname) or one embedded ``PLpgSQL_expr`` node.  Inputs: the
    parse_plpgsql return value (list of nested dicts).  Returns: bool.
    Side effects: none.
    """
    if not isinstance(plpgsql, (list, tuple)):
        return False
    nodes: list[Any] = list(plpgsql)
    while nodes:
        node = nodes.pop()
        if isinstance(node, dict):
            for key, value in node.items():
                if key == "PLpgSQL_expr":
                    return True
                if key in ("PLpgSQL_var", "PLpgSQL_rec", "PLpgSQL_row") and isinstance(value, dict):
                    refname = value.get("refname")
                    # '(unnamed row)' is a synthetic parser datum, not a
                    # referenceable identifier.
                    if refname and refname != "(unnamed row)":
                        return True
                if isinstance(value, (dict, list, tuple)):
                    nodes.append(value)
        elif isinstance(node, (list, tuple)):
            nodes.extend(node)
    return False


def _plpgsql_probe(stmt: Any) -> Any:
    """Re-parse a plpgsql body whose LANGUAGE spelling broke parse_plpgsql.

    Rebuilds the function as ``CREATE FUNCTION _plpgsql_probe(...)`` with a
    lowercase ``LANGUAGE plpgsql`` option and runs ``pglast.parse_plpgsql``
    on the wrapper; only the language spelling and the function name differ
    from the original, so body datum resolution is faithful.  Two attempts:
    first with the reconstructed IN-ish parameter list (so parameter
    refnames resolve as datums exactly as in the real function), then — if
    that fails to parse — a parameterless ``RETURNS void`` wrapper, which
    still resolves DECLAREd variables and FROM-clause tables.

    Inputs: ``stmt`` — the raw-parsed ``CreateFunctionStmt``.  Returns: the
    ``pglast.parse_plpgsql`` result, or None when no attempt parses.
    Side effects: none (pure re-parse).
    """
    body_parts: list[str] = []
    for option in getattr(stmt, "options", []) or []:
        if getattr(option, "defname", None) != "as":
            continue
        arg = getattr(option, "arg", None)
        if isinstance(arg, (list, tuple)):
            for item in arg:
                sval = getattr(item, "sval", None)
                if isinstance(sval, str):
                    body_parts.append(sval)
        else:
            sval = getattr(arg, "sval", None)
            if isinstance(sval, str):
                body_parts.append(sval)
    body = "\n".join(body_parts)
    if not body.strip():
        return None
    params = _function_probe_params(stmt)
    # Pick a dollar-quote tag that cannot collide with tags used in the body.
    tag = "probe"
    while f"${tag}$" in body:
        tag += "_x"
    wrappers: list[str] = []
    if params:
        wrappers.append(
            f"CREATE FUNCTION _plpgsql_probe({params}) RETURNS record "
            f"LANGUAGE plpgsql AS ${tag}${body}${tag}$;"
        )
    wrappers.append(
        f"CREATE FUNCTION _plpgsql_probe() RETURNS void "
        f"LANGUAGE plpgsql AS ${tag}${body}${tag}$;"
    )
    for wrapper in wrappers:
        try:
            return pglast.parse_plpgsql(wrapper)
        except Exception:
            continue
    return None


def _function_probe_params(stmt: Any) -> str:
    """Rebuild the IN-ish parameter declaration list for _plpgsql_probe.

    Renders each ``FunctionParameter`` back to ``[IN|INOUT|VARIADIC] name
    type`` SQL text.  OUT/TABLE parameters are dropped: they are return
    columns, not body inputs, and keeping them out avoids RETURNS-clause
    conflicts.  Returns "" when the function has no usable parameters, or
    None when a parameter type cannot be rendered (caller then falls back
    to the parameterless probe).  Side effects: none.
    """
    mode_kw = {"i": "IN", "b": "INOUT", "v": "VARIADIC", "d": ""}
    decls: list[str] = []
    for param in getattr(stmt, "parameters", []) or []:
        mode = getattr(param, "mode", None)
        mode_str = str(getattr(mode, "value", mode) or "")
        if mode_str in ("o", "t"):
            continue  # OUT/TABLE: return columns, not body inputs
        type_text = _render_type_name(getattr(param, "argType", None))
        if type_text is None:
            return None
        parts: list[str] = []
        kw = mode_kw.get(mode_str, "")
        if kw:
            parts.append(kw)
        name = getattr(param, "name", None)
        if name:
            parts.append(name)
        parts.append(type_text)
        decls.append(" ".join(parts))
    return ", ".join(decls)


def _render_type_name(type_node: Any) -> str | None:
    """Render a pglast TypeName back to SQL text (best-effort).

    Joins the (possibly schema-qualified) name parts and appends one
    ``[]`` per array bound.  Returns None when the node carries no name
    parts (caller treats that as unrenderable).  Side effects: none.
    """
    if type_node is None:
        return None
    names = [getattr(p, "sval", None) for p in getattr(type_node, "names", []) or []]
    names = [n for n in names if n]
    if not names:
        return None
    rendered = ".".join(names)
    for _ in getattr(type_node, "arrayBounds", []) or []:
        rendered += "[]"
    return rendered


def _plpgsql_datum_names(plpgsql: Any) -> set[str]:
    """Collect PL/pgSQL datum refnames from a parsed body tree.

    The plpgsql parser resolves every variable reference to a datum, so the
    refnames are exactly the identifiers a body may qualify columns with
    (NEW, OLD, FOUND, parameters, DECLAREd variables/records).  Walks the
    whole tree (datums are declared at the top level but referenced inline
    in statement targets).  Returns lowercase names; side effects: none.
    """
    names: set[str] = set()
    nodes: list[Any] = list(plpgsql) if isinstance(plpgsql, (list, tuple)) else [plpgsql]
    while nodes:
        node = nodes.pop()
        if isinstance(node, dict):
            for key, value in node.items():
                if key in ("PLpgSQL_var", "PLpgSQL_rec", "PLpgSQL_row") and isinstance(value, dict):
                    refname = value.get("refname")
                    # '(unnamed row)' is a synthetic parser datum, not a
                    # referenceable identifier.
                    if refname and refname != "(unnamed row)":
                        names.add(refname.lower())
                if isinstance(value, (dict, list, tuple)):
                    nodes.append(value)
        elif isinstance(node, (list, tuple)):
            nodes.extend(node)
    return names


def _iter_plpgsql_exprs(plpgsql: Any) -> Iterable[tuple[str, Any]]:
    """Yield (query, parseMode) for every PLpgSQL_expr outside dynexecute.

    Skips any subtree rooted at ``PLpgSQL_stmt_dynexecute``: its ``query``
    holds a function-call expression (e.g. ``format(...)``), not SQL.
    Side effects: none (generator).
    """
    nodes: list[Any] = list(plpgsql) if isinstance(plpgsql, (list, tuple)) else [plpgsql]
    while nodes:
        node = nodes.pop()
        if isinstance(node, dict):
            for key, value in node.items():
                if key == "PLpgSQL_stmt_dynexecute":
                    # Function-call expression, not SQL; do NOT re-parse
                    # (nova-mind#597 TC-58).
                    continue
                if key == "PLpgSQL_expr" and isinstance(value, dict):
                    query = value.get("query")
                    if isinstance(query, str) and query.strip():
                        yield query, value.get("parseMode", 0)
                    continue
                if isinstance(value, (dict, list, tuple)):
                    nodes.append(value)
        elif isinstance(node, (list, tuple)):
            nodes.extend(node)


def _plpgsql_expr_refs(
    query: str,
    mode: Any,
    datum_names: set[str],
) -> set[str]:
    """Re-parse one plpgsql expression fragment into object refs.

    parseMode 0 is raw SQL; modes 2/3/4 are expressions re-parsed with a
    ``SELECT `` prefix.  Mode 3/4 text is an assignment
    (``'<target> := <rhs>'``), so only the RHS is kept.  Returns an empty
    set when the fragment does not parse (best-effort static analysis).
    """
    try:
        try:
            mode_num = int(mode) if mode is not None else 0
        except (TypeError, ValueError):
            mode_num = 0
        if mode_num == 0:
            return _extract_sql_refs(query, non_table_aliases=datum_names)
        if mode_num in (3, 4):
            # WHY split on ':=': the assignment expr text is
            # '<target> := <rhs>'; the target is a datum, not a dependency.
            parts = query.split(":=", 1)
            query = parts[1] if len(parts) == 2 else parts[0]
        return _extract_sql_refs("SELECT " + query, non_table_aliases=datum_names)
    except Exception:
        return set()


def _extract_sql_function_refs(create_stmt: Any, params: set[str]) -> set[str]:
    """Extract references from a SQL-language CREATE FUNCTION body string."""
    refs: set[str] = set()
    for option in getattr(create_stmt, "options", []):
        if getattr(option, "defname", None) != "as":
            continue
        arg = getattr(option, "arg", [])
        if not arg:
            continue
        body_text = getattr(arg[0], "sval", "") if hasattr(arg, "__getitem__") else ""
        if not body_text:
            continue
        try:
            body_refs = _extract_sql_refs(body_text)
        except Exception:
            continue
        # Filter out references that match function parameter names.
        filtered: set[str] = set()
        for ref in body_refs:
            if ref.startswith("column:"):
                _, col_spec = ref.split(":", 1)
                if "." in col_spec:
                    col_name = col_spec.split(".", 1)[1]
                    if col_name in params:
                        continue
            filtered.add(ref)
        refs.update(filtered)
    return refs


def _statement_kind_from_create(create_stmt: Any) -> str:
    """Map a CreateStmt/ViewStmt/IndexStmt/etc. to a dependency kind."""
    name_map = {
        "CreateStmt": "table",
        "ViewStmt": "table",
        "IndexStmt": "index",
        "CreateFunctionStmt": "function",
        "CreateTrigStmt": "trigger",
        "CreateEnumStmt": "type",
    }
    return name_map.get(create_stmt.__class__.__name__, "table")


def analyze_statement(sql: str) -> dict[str, Any]:
    """Return dependency metadata for a single SQL statement.

    Result keys:
      - defines:   set of objects created/altered/dropped by this statement
      - refs:      set of objects referenced (dependencies)
      - is_drop:   True if this is a DROP-type operation
      - non_txn:   True if the step cannot run inside a transaction
      - creates_table (nova-mind#866 Gap A): table name on CreateStmt; the
        graph builder gives it priority for the table:<t> provider slot and
        adds hard CreateStmt -> AlterTableStmt edges from it.
      - alters_table (nova-mind#866 Gap A): table name on a non-DROP,
        non-owner-change AlterTableStmt; the alteration target for those
        hard edges.
    """
    result: dict[str, Any] = {
        "defines": set(),
        "refs": set(),
        "is_drop": False,
        "non_txn": False,
        # nova-mind#866 Gap A metadata (None unless set by the matching
        # statement handlers; present on every analysis so tests can assert
        # `analysis["creates_table"] is None` on ALTER statements).
        "creates_table": None,
        "alters_table": None,
    }

    try:
        raw_stmts = list(pglast.parse_sql(sql))
    except Exception as exc:
        raise ParseError(
            f"Failed to parse statement: {exc}",
            statements=[{"sql": sql}],
        ) from exc

    if not raw_stmts:
        return result

    raw = raw_stmts[0]
    stmt = raw.stmt
    class_name = stmt.__class__.__name__

    # ------------------------------------------------------------------
    # DROP statements
    # ------------------------------------------------------------------
    if class_name == "DropStmt":
        result["is_drop"] = True
        remove_type = getattr(stmt, "removeType", None)
        kind_map = {
            "OBJECT_TABLE": "table",
            "OBJECT_VIEW": "table",
            "OBJECT_FUNCTION": "function",
            "OBJECT_TRIGGER": "trigger",
            "OBJECT_INDEX": "index",
            "OBJECT_TYPE": "type",
            "OBJECT_SEQUENCE": "sequence",
        }
        remove_type_name = getattr(remove_type, "name", str(remove_type)) if remove_type is not None else ""
        kind = kind_map.get(remove_type_name, "table")
        for obj in getattr(stmt, "objects", []) or []:
            if obj.__class__.__name__ == "ObjectWithArgs":
                # DROP FUNCTION / PROCEDURE includes the signature.
                identity = _function_identity_from_object_with_args(obj)
                if identity:
                    result["defines"].add(identity)
            else:
                name = _object_name_from_strings(obj, kind=kind)
                if name:
                    result["defines"].add(_obj(kind, name))
        return result

    # ------------------------------------------------------------------
    # ALTER TABLE
    # ------------------------------------------------------------------
    if class_name == "AlterTableStmt":
        relation = getattr(stmt, "relation", None)
        table = getattr(relation, "relname", None) if relation else None
        objtype = getattr(stmt, "objtype", None)
        cmds = getattr(stmt, "cmds", []) or []
        has_owner_change = any(
            getattr(getattr(cmd, "subtype", None), "name", "") == "AT_ChangeOwner"
            for cmd in cmds
        )
        if table:
            if has_owner_change:
                # OWNER TO is a metadata change; it depends on the object.
                kind = OBJECT_KIND_MAP.get(objtype, "table")
                result["refs"].add(_obj(kind, table))
            else:
                result["defines"].add(_obj("table", table))
        for cmd in cmds:
            subtype = getattr(cmd, "subtype", None)
            subtype_name = getattr(subtype, "name", str(subtype)) if subtype is not None else ""

            if subtype_name == "AT_AddColumn":
                coldef = getattr(cmd, "def_", None)
                if coldef and table:
                    colname = getattr(coldef, "colname", None)
                    if colname:
                        result["defines"].add(_obj("column", f"{table}.{colname}"))
                    # nova-mind#866 Gap B: a SERIAL / GENERATED ... AS
                    # IDENTITY column added by ALTER TABLE creates its
                    # owned sequence exactly like in CREATE TABLE; emit the
                    # define so sequence GRANT/REVOKE/COMMENT/ALTER OWNER
                    # statements order after this ALTER.
                    seq_name = _column_auto_sequence_name(table, coldef)
                    if seq_name:
                        result["defines"].add(_obj("table", seq_name))
                result["refs"].update(_extract_refs_from_node(coldef))

            elif subtype_name == "AT_DropColumn":
                result["is_drop"] = True
                colname = getattr(cmd, "name", None)
                if table and colname:
                    result["defines"].add(_obj("column", f"{table}.{colname}"))

            elif subtype_name == "AT_AddConstraint":
                con = getattr(cmd, "def_", None)
                if con:
                    con_type = getattr(con, "contype", None)
                    con_type_name = getattr(con_type, "name", str(con_type)) if con_type is not None else ""
                    if con_type_name == "CONSTR_FOREIGN":
                        pktable = getattr(con, "pktable", None)
                        ref_table = getattr(pktable, "relname", None) if pktable else None
                        if ref_table:
                            result["refs"].add(_obj("table", ref_table))
                            for attr in getattr(con, "pk_attrs", []):
                                col = getattr(attr, "sval", None)
                                if col:
                                    result["refs"].add(_obj("column", f"{ref_table}.{col}"))
                    if con_type_name == "CONSTR_CHECK" and table:
                        expr = getattr(con, "raw_expr", None) or getattr(con, "expr", None)
                        if expr is not None:
                            result["refs"].update(_extract_refs_with_table_context(expr, table))
                    result["refs"].update(_extract_refs_from_node(con))

            elif subtype_name == "AT_DropConstraint":
                result["is_drop"] = True
                conname = getattr(cmd, "name", None)
                if table and conname:
                    result["defines"].add(_obj("constraint", f"{table}.{conname}"))
        if table and not has_owner_change and not result["is_drop"]:
            # nova-mind#866 Gap A metadata: this statement ALTERs `table`
            # (it is not the creator).  The graph builder turns this key
            # into hard CreateStmt -> AlterTableStmt edges.  OWNER TO
            # (AT_ChangeOwner) and DROP-style subcommands (AT_DropColumn /
            # AT_DropConstraint) are pure followers of the CREATE and are
            # excluded; `defines`/`refs` above are intentionally unchanged
            # so TC-04 / TC-18b / TC-56 keep passing verbatim.
            result["alters_table"] = table
        return result

    # ------------------------------------------------------------------
    # CREATE TABLE
    # ------------------------------------------------------------------
    if class_name == "CreateStmt":
        relation = getattr(stmt, "relation", None)
        table = getattr(relation, "relname", None) if relation else None
        # nova-mind#866 Gap A metadata: this statement is the table's
        # creator.  The graph builder gives CreateStmt priority for the
        # `table:<t>` provider slot (over any earlier AlterTableStmt) and
        # adds hard CreateStmt -> AlterTableStmt edges from this key.
        # `defines`/`refs` below are intentionally unchanged so TC-18a/c
        # keep passing verbatim (plain `int` emits no sequence define).
        result["creates_table"] = table
        if table:
            result["defines"].add(_obj("table", table))
        for elt in getattr(stmt, "tableElts", []):
            elt_class = elt.__class__.__name__
            if elt_class == "ColumnDef":
                colname = getattr(elt, "colname", None)
                if table and colname:
                    result["defines"].add(_obj("column", f"{table}.{colname}"))
                # nova-mind#866 Gap B: SERIAL / GENERATED ... AS IDENTITY
                # columns implicitly create an owned sequence named by
                # PostgreSQL's makeObjectName(table, column, 'seq'); emit
                # the define so sequence GRANT/REVOKE/COMMENT/ALTER OWNER
                # statements gain a provider edge to this CREATE.
                seq_name = _column_auto_sequence_name(table, elt)
                if seq_name:
                    result["defines"].add(_obj("table", seq_name))
                result["refs"].update(_extract_refs_from_node(elt))
            elif elt_class == "Constraint":
                con_type = getattr(elt, "contype", None)
                con_type_name = getattr(con_type, "name", str(con_type)) if con_type is not None else ""
                if con_type_name == "CONSTR_FOREIGN":
                    pktable = getattr(elt, "pktable", None)
                    ref_table = getattr(pktable, "relname", None) if pktable else None
                    if ref_table:
                        result["refs"].add(_obj("table", ref_table))
                        for attr in getattr(elt, "pk_attrs", []):
                            col = getattr(attr, "sval", None)
                            if col:
                                result["refs"].add(_obj("column", f"{ref_table}.{col}"))
                if con_type_name == "CONSTR_CHECK" and table:
                    expr = getattr(elt, "raw_expr", None) or getattr(elt, "expr", None)
                    if expr is not None:
                        result["refs"].update(_extract_refs_with_table_context(expr, table))
                result["refs"].update(_extract_refs_from_node(elt))
        return result

    # ------------------------------------------------------------------
    # CREATE VIEW / CREATE MATERIALIZED VIEW
    # ------------------------------------------------------------------
    if class_name == "ViewStmt":
        view = getattr(stmt, "view", None)
        view_name = getattr(view, "relname", None) if view else None
        if view_name:
            # Views occupy the same namespace as tables for dependency ordering.
            result["defines"].add(_obj("table", view_name))
        result["refs"].update(_extract_refs_from_node(getattr(stmt, "query", None)))
        return result

    if class_name == "CreateTableAsStmt":
        # CREATE MATERIALIZED VIEW stores its target in into.rel.
        into = getattr(stmt, "into", None)
        relation = getattr(into, "rel", None) if into else None
        mv_name = getattr(relation, "relname", None) if relation else None
        if mv_name:
            # Materialized views share the table namespace.
            result["defines"].add(_obj("table", mv_name))
        query = getattr(stmt, "query", None)
        if query is not None:
            result["refs"].update(_extract_refs_from_node(query))
        return result

    # ------------------------------------------------------------------
    # CREATE INDEX
    # ------------------------------------------------------------------
    if class_name == "IndexStmt":
        idxname = getattr(stmt, "idxname", None)
        relation = getattr(stmt, "relation", None)
        table = getattr(relation, "relname", None) if relation else None
        if idxname:
            result["defines"].add(_obj("index", idxname))
        if table:
            result["refs"].add(_obj("table", table))
            for param in getattr(stmt, "indexParams", []):
                col = getattr(param, "name", None)
                if col:
                    result["refs"].add(_obj("column", f"{table}.{col}"))
                # Expression indexes: extract columns from the expression.
                expr = getattr(param, "expr", None)
                if expr is not None:
                    result["refs"].update(_extract_refs_with_table_context(expr, table))
            # Partial-index WHERE clauses reference columns too.
            where_clause = getattr(stmt, "whereClause", None)
            if where_clause is not None:
                result["refs"].update(_extract_refs_with_table_context(where_clause, table))
        if getattr(stmt, "concurrent", False):
            result["non_txn"] = True
        return result

    # ------------------------------------------------------------------
    # CREATE FUNCTION / CREATE PROCEDURE
    # ------------------------------------------------------------------
    if class_name == "CreateFunctionStmt":
        identity = _function_identity_from_create(stmt)
        if identity:
            result["defines"].add(identity)
        params: set[str] = set()
        for param in getattr(stmt, "parameters", []) or []:
            pname = getattr(param, "name", None)
            if pname:
                params.add(pname)
            # Parameter types are dependencies (e.g. a user-defined enum).
            arg_type = getattr(param, "argType", None)
            if arg_type:
                tname = _type_name(getattr(arg_type, "names", []))
                if tname:
                    result["refs"].add(_obj("type", tname))
        # Return type is also a dependency.
        return_type = getattr(stmt, "returnType", None)
        if return_type:
            tname = _type_name(getattr(return_type, "names", []))
            if tname:
                result["refs"].add(_obj("type", tname))
        language = None
        for option in getattr(stmt, "options", []) or []:
            if getattr(option, "defname", None) == "language":
                language = getattr(getattr(option, "arg", None), "sval", None)
        # WHY normalize: LANGUAGE PLPGSQL / LANGUAGE "PLPGSQL" parse to
        # uppercase identifiers; soft-edge classification and body parsing
        # compare against lowercase 'plpgsql'.
        normalized_language = (language or "").lower() or None
        # Exposed for soft-edge classification in the graph builder: only a
        # LANGUAGE plpgsql consumer's function:* references are late-bound
        # (relaxable); everything else (views, SQL functions, COMMENT/GRANT)
        # creates a hard edge.
        result["func_language"] = normalized_language
        if normalized_language == "plpgsql":
            # stmt is passed for the non-lowercase-LANGUAGE fallback probe
            # (nova-mind#864 QA Step 6, Defect 1).
            result["refs"].update(_extract_plpgsql_refs(sql, stmt))
        else:
            # SQL-language body parsed from the DefElem 'as' string.
            result["refs"].update(_extract_sql_function_refs(stmt, params))
        return result

    # ------------------------------------------------------------------
    # CREATE TRIGGER
    # ------------------------------------------------------------------
    if class_name == "CreateTrigStmt":
        trigname = getattr(stmt, "trigname", None)
        relation = getattr(stmt, "relation", None)
        table = getattr(relation, "relname", None) if relation else None
        if trigname and table:
            result["defines"].add(_obj("trigger", f"{table}.{trigname}"))
        if table:
            result["refs"].add(_obj("table", table))
        funcname = _function_name(getattr(stmt, "funcname", []))
        if funcname:
            # Trigger functions are referenced by name only; the signature is
            # implicit in the trigger context, so we keep the simple identity
            # and resolve it via the function-name fallback in the graph builder.
            result["refs"].add(_obj("function", funcname))
        return result

    # ------------------------------------------------------------------
    # CREATE TYPE (enum)
    # ------------------------------------------------------------------
    if class_name == "CreateEnumStmt":
        type_name = _type_name(getattr(stmt, "typeName", []))
        if type_name:
            result["defines"].add(_obj("type", type_name))
        return result

    # ------------------------------------------------------------------
    # CREATE SEQUENCE
    # ------------------------------------------------------------------
    if class_name == "CreateSeqStmt":
        seq = getattr(stmt, "sequence", None)
        seq_name = getattr(seq, "relname", None) if seq else None
        if seq_name:
            # Sequences share a namespace with tables in PostgreSQL.
            result["defines"].add(_obj("table", seq_name))
        return result

    # ------------------------------------------------------------------
    # ALTER ... OWNER TO
    # ------------------------------------------------------------------
    if class_name == "AlterOwnerStmt":
        objtype = getattr(stmt, "objectType", None)
        kind = OBJECT_KIND_MAP.get(objtype, "table")
        obj = getattr(stmt, "object", None)
        if obj is not None:
            if obj.__class__.__name__ == "ObjectWithArgs":
                identity = _function_identity_from_object_with_args(obj)
                if identity:
                    result["refs"].add(identity)
            else:
                name = _object_name_from_strings(obj, kind=kind)
                if name:
                    result["refs"].add(_obj(kind, name))
        return result

    # ------------------------------------------------------------------
    # SECURITY LABEL ON <object>
    # ------------------------------------------------------------------
    if class_name == "SecLabelStmt":
        objtype = getattr(stmt, "objtype", None)
        kind = OBJECT_KIND_MAP.get(objtype, "table")
        obj = getattr(stmt, "object", None)
        if obj is not None:
            if obj.__class__.__name__ == "ObjectWithArgs":
                identity = _function_identity_from_object_with_args(obj)
                if identity:
                    result["refs"].add(identity)
            else:
                name = _object_name_from_strings(obj, kind=kind)
                if name:
                    result["refs"].add(_obj(kind, name))
        return result

    # ------------------------------------------------------------------
    # COMMENT ON <object>
    # ------------------------------------------------------------------
    if class_name == "CommentStmt":
        objtype = getattr(stmt, "objtype", None)
        kind = OBJECT_KIND_MAP.get(objtype) if objtype is not None else None
        if kind:
            obj = getattr(stmt, "object", None)
            if obj is not None:
                if obj.__class__.__name__ == "ObjectWithArgs":
                    identity = _function_identity_from_object_with_args(obj)
                    if identity:
                        result["refs"].add(identity)
                elif obj.__class__.__name__ == "TypeName":
                    type_name = _object_name_from_strings(getattr(obj, "names", []), kind=kind)
                    if type_name:
                        result["refs"].add(_obj(kind, type_name))
                else:
                    name = _object_name_from_strings(obj, kind=kind)
                    if name:
                        result["refs"].add(_obj(kind, name))
        return result

    # ------------------------------------------------------------------
    # GRANT / REVOKE
    # ------------------------------------------------------------------
    if class_name in {"GrantStmt", "RevokeStmt"}:
        objtype = getattr(stmt, "objtype", None)
        kind = OBJECT_KIND_MAP.get(objtype) if objtype is not None else "table"
        for obj in getattr(stmt, "objects", []) or []:
            if obj.__class__.__name__ == "ObjectWithArgs":
                identity = _function_identity_from_object_with_args(obj)
                if identity:
                    result["refs"].add(identity)
            elif obj.__class__.__name__ == "RangeVar":
                name = getattr(obj, "relname", None)
                schema = getattr(obj, "schemaname", None)
                if name and not _is_external_ref(schema, name):
                    result["refs"].add(_obj(kind, name))
                    # WHY `or []`: REVOKE ALL (and GRANT/REVOKE ALL
                    # PRIVILEGES) parses with privileges == None — the
                    # attribute exists but is None, so the getattr default
                    # never fires and iteration raises TypeError.  Only
                    # column-level grants carry cols anyway, and a
                    # privileges list is None exactly when no column-level
                    # privileges exist (nova-mind#866 TC-866-012/021).
                    for priv in getattr(stmt, "privileges", None) or []:
                        cols = getattr(priv, "cols", []) or []
                        for col in cols:
                            cname = getattr(col, "sval", None)
                            if cname:
                                result["refs"].add(_obj("column", f"{name}.{cname}"))
            elif obj.__class__.__name__ == "TypeName":
                type_name = _object_name_from_strings(getattr(obj, "names", []), kind=kind)
                if type_name:
                    result["refs"].add(_obj(kind, type_name))
            else:
                name = _object_name_from_strings(obj, kind=kind)
                if name:
                    result["refs"].add(_obj(kind, name))
        return result

    # ------------------------------------------------------------------
    # Generic fallback: extract whatever refs we can find.
    # ------------------------------------------------------------------
    result["refs"].update(_extract_refs_from_node(stmt))
    return result


def _extract_refs_from_node(node: Any) -> set[str]:
    """Extract references from an arbitrary AST node."""
    extractor = _ReferenceExtractor()
    extractor.visit(node)
    return extractor.refs


def _extract_refs_with_table_context(node: Any, table: str) -> set[str]:
    """Extract references assuming unqualified columns belong to ``table``."""
    extractor = _ReferenceExtractor()
    extractor.table_stack.append(table)
    extractor.visit(node)
    return extractor.refs


# ---------------------------------------------------------------------------
# Plan loading / saving / validation
# ---------------------------------------------------------------------------


def _validate_plan(data: Any) -> None:
    """Validate a parsed plan JSON object in memory.

    ``groups`` may be absent, ``null``, or an array; all three are treated as
    a valid empty plan (no statements to reorder).  Any other type for
    ``groups`` is still a structural error.

    Every step must be an object carrying a string ``sql`` field: a
    ``sql: null`` / ``sql: 123`` / missing-``sql`` step would otherwise
    crash later analysis with an unhandled TypeError/KeyError instead of a
    clean PlanFormatError (exit 2) — nova-mind#864 TC-864-051.
    """
    if not isinstance(data, dict):
        raise PlanFormatError("Plan JSON must be an object")

    required_keys = {"version", "pgschema_version", "source_fingerprint"}
    missing = required_keys - set(data.keys())
    if missing:
        raise PlanFormatError(f"Malformed plan JSON: missing keys {sorted(missing)}")

    version = data.get("version")
    if version not in SUPPORTED_PLAN_VERSIONS:
        raise PlanFormatError(
            f"Unsupported plan format version {version!r}; "
            f"supported versions: {sorted(SUPPORTED_PLAN_VERSIONS)}"
        )

    groups = data.get("groups")
    if groups is None:
        return
    if not isinstance(groups, list):
        raise PlanFormatError("Malformed plan JSON: 'groups' must be an array")

    for gidx, group in enumerate(groups):
        if not isinstance(group, dict) or not isinstance(group.get("steps"), list):
            raise PlanFormatError(
                f"Malformed plan JSON: groups[{gidx}] must be an object with a 'steps' array"
            )
        for sidx, step in enumerate(group["steps"]):
            if not isinstance(step, dict):
                raise PlanFormatError(
                    f"Malformed plan JSON: groups[{gidx}].steps[{sidx}] must be an object"
                )
            if not isinstance(step.get("sql"), str):
                raise PlanFormatError(
                    f"Malformed plan JSON: groups[{gidx}].steps[{sidx}] "
                    "must have a string 'sql' field"
                )


def load_plan(path: Path | str) -> dict[str, Any]:
    """Load and validate a pgschema plan JSON file."""
    path = Path(path)
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        raise PlanFormatError(f"Invalid JSON in plan file {path}: {exc}") from exc
    except FileNotFoundError as exc:
        raise PlanFormatError(f"Plan file not found: {path}") from exc

    _validate_plan(data)
    return data


def save_plan(plan: dict[str, Any], path: Path | str) -> None:
    Path(path).write_text(json.dumps(plan, indent=2) + "\n", encoding="utf-8")


# ---------------------------------------------------------------------------
# Dependency graph + topological sort
# ---------------------------------------------------------------------------


def _object_dependency_map(analyses: list[dict[str, Any]]) -> dict[str, set[str]]:
    """Build object-level dependency map from all non-DROP analyses.

    For each object D defined by a non-DROP statement, record the set of
    objects O it depends on.  Self-dependencies (D == O) are skipped: a
    statement can never genuinely depend on itself, and retaining them
    causes false statement-level self-loops via the DROP reverse-dependency
    rule (nova-mind#605).
    """
    obj_deps: dict[str, set[str]] = defaultdict(set)
    for analysis in analyses:
        if analysis["is_drop"]:
            continue
        for defined in analysis["defines"]:
            for ref in analysis["refs"]:
                if ref == defined:
                    continue
                obj_deps[defined].add(ref)
    return obj_deps


def _build_statement_graph(
    steps: list[dict[str, Any]],
    analyses: list[dict[str, Any]],
) -> tuple[dict[int, set[int]], dict[int, int], set[tuple[int, int]]]:
    """Build statement-level dependency graph, in-degrees, and soft edges.

    Returns ``(graph, in_degree, soft_edges)`` where ``graph[u]`` is the
    set of statements that must run after ``u``.

    Soft edges (nova-mind#864): an edge (u, v) is soft exactly when *every*
    reference backing it is a ``function:*`` call made from a
    ``LANGUAGE plpgsql`` statement (v) — plpgsql bodies are late-bound, so
    the call does not have to resolve at CREATE time.  Any other backing
    (table/column/type/view/FK reference, a function call from a view, a
    SQL-language function, COMMENT/GRANT/ALTER OWNER, or a DROP ordering
    edge) makes the edge hard, and hard edges are never relaxed.
    """
    obj_deps = _object_dependency_map(analyses)

    # Map each defined object to the earliest non-DROP statement that defines
    # it, plus a separate map to any DROP statement that drops it (used for
    # DROP-DROP reverse-order edges when the same object is both created and
    # dropped).
    #
    # nova-mind#866 Gap A: DROP analyses must NEVER be recorded into
    # object_to_statement.  A plan like [DROP TABLE t; COMMENT ON t;
    # CREATE TABLE t] previously poisoned the provider slot with the DROP,
    # and _resolve_providers then skipped it (is_drop providers are
    # ignored), leaving dependents of t with NO edge at all — they could
    # float ahead of the re-CREATE.  The DROP belongs in
    # object_to_drop_statement only.
    object_to_statement: dict[str, int] = {}
    object_to_drop_statement: dict[str, int] = {}
    for idx, analysis in enumerate(analyses):
        for obj in analysis["defines"]:
            if analysis["is_drop"]:
                if obj not in object_to_drop_statement:
                    object_to_drop_statement[obj] = idx
                continue
            if obj not in object_to_statement:
                object_to_statement[obj] = idx

    # nova-mind#866 Gap A provider priority: CreateStmt beats AlterTableStmt.
    # Both handlers emit `table:<t>` in defines, so a plan whose ALTER TABLE
    # precedes its CREATE TABLE previously resolved `table:<t>` to the ALTER
    # — placing COMMENT/GRANT/CREATE INDEX dependents before the CREATE.
    # The EARLIEST non-DROP CreateStmt for each table takes the provider
    # slot (earliest keeps drop-and-recreate plans pointed at the first
    # create; a later create cannot steal the slot retroactively).
    create_table_provider: dict[str, int] = {}
    for idx, analysis in enumerate(analyses):
        if analysis["is_drop"]:
            continue
        created = analysis.get("creates_table")
        if not created:
            continue
        key = _obj("table", created)
        if key not in create_table_provider or idx < create_table_provider[key]:
            create_table_provider[key] = idx
    for key, idx in create_table_provider.items():
        object_to_statement[key] = idx

    # Multi-overload resolution (nova-mind#864): bare ``function:<name>``
    # call sites carry no argument types, so they fan out to EVERY
    # statement defining an overload of that name.  The former
    # single-signature map collapsed to "" whenever 2+ overloads existed,
    # silently dropping all call-site edges for overloaded functions.
    simple_func_to_statements: dict[str, set[int]] = defaultdict(set)
    for obj, idx in object_to_statement.items():
        if obj.startswith("function:") and "(" in obj:
            simple_func_to_statements[obj.split("(", 1)[0]].add(idx)

    def _resolve_providers(ref: str) -> list[int]:
        """Map a ref to the statement(s) that define its target object."""
        if ref in object_to_statement:
            return [object_to_statement[ref]]
        if ref.startswith("function:") and "(" not in ref:
            return sorted(simple_func_to_statements.get(ref, ()))
        return []

    n = len(steps)
    graph: dict[int, set[int]] = {i: set() for i in range(n)}
    hard_edges: set[tuple[int, int]] = set()
    soft_candidates: set[tuple[int, int]] = set()

    for idx, analysis in enumerate(analyses):
        if analysis["is_drop"]:
            # DROP statement idx drops object O. Any other DROP statement that
            # drops an object depending on O must run first, so O's drop must
            # come after the dependent's drop: edge dependent_drop -> this_drop.
            for obj in analysis["defines"]:
                # WHY the bare-name match: callers reference functions by
                # simple name in their bodies (``obj_deps`` holds
                # ``function:<name>``), while DROP carries signatures.  A
                # DROP FUNCTION f(sig) must therefore also match dependents
                # whose deps contain bare ``function:f``
                # (nova-mind#864 TC-864-023).
                bare = obj.split("(", 1)[0]
                for dependent_obj, deps in obj_deps.items():
                    if obj in deps or bare in deps:
                        other_idx = object_to_drop_statement.get(dependent_obj)
                        if other_idx is not None and other_idx != idx:
                            graph[other_idx].add(idx)
                            hard_edges.add((other_idx, idx))
            # DROP-and-recreate: a non-DROP statement defining the same object
            # must run after the DROP.
            for obj in analysis["defines"]:
                for other_idx, other_analysis in enumerate(analyses):
                    if other_idx == idx:
                        continue
                    if not other_analysis["is_drop"] and obj in other_analysis["defines"]:
                        graph[idx].add(other_idx)
                        hard_edges.add((idx, other_idx))
        else:
            # Non-DROP statement depends on non-DROP statements that define
            # objects it references.  Dependencies on objects being dropped in
            # the same plan are a user conflict; we do not try to order them.
            for ref in analysis["refs"]:
                is_soft_ref = (
                    ref.startswith("function:")
                    and analyses[idx].get("func_language") == "plpgsql"
                )
                for provider_idx in _resolve_providers(ref):
                    if provider_idx == idx:
                        # Self-edge (recursive body calling its own overload
                        # family, or an overload chain): never an edge.
                        continue
                    if analyses[provider_idx]["is_drop"]:
                        continue
                    # T defines O, S references O => T must come before S.
                    graph[provider_idx].add(idx)
                    if is_soft_ref:
                        soft_candidates.add((provider_idx, idx))
                    else:
                        hard_edges.add((provider_idx, idx))

    soft_edges = soft_candidates - hard_edges

    # nova-mind#866 Gap A hard edges: the table's creator must precede every
    # statement that ALTERs the table, even when the ALTER appears EARLIER
    # in the input — the production incident (SE #1657 Stage 3) had
    # `ALTER TABLE tasks ADD CONSTRAINT ...` stranded ahead of
    # `CREATE TABLE tasks` across a CREATE INDEX CONCURRENTLY barrier
    # (42P01 relation "tasks" does not exist).  These edges are never
    # relaxable: an ALTER on a missing table is a hard apply-time error.
    alters_by_table: dict[str, list[int]] = defaultdict(list)
    for idx, analysis in enumerate(analyses):
        altered = analysis.get("alters_table")
        if altered:
            alters_by_table[altered].append(idx)
    for create_idx, analysis in enumerate(analyses):
        if analysis["is_drop"]:
            continue
        created = analysis.get("creates_table")
        if not created:
            continue
        for alter_idx in alters_by_table.get(created, ()):
            if alter_idx == create_idx:
                # Defensive: a statement is never both creator and alterer.
                continue
            graph[create_idx].add(alter_idx)
            hard_edges.add((create_idx, alter_idx))

    in_degree = {i: 0 for i in range(n)}
    for src, targets in graph.items():
        for target in targets:
            in_degree[target] += 1

    return graph, in_degree, soft_edges


def _tarjan_sccs(adjacency: dict[int, list[int]], nodes: list[int]) -> list[list[int]]:
    """Compute strongly connected components with an iterative Tarjan pass.

    ``adjacency`` maps node -> successor list and must only reference nodes
    inside ``nodes`` (the caller filters).  Iterative by design: plan graphs
    can hold thousands of statements and a deep chain would blow Python's
    recursion limit.  Returns a list of SCCs, each a sorted node list;
    SCCs are disjoint and together cover ``nodes``.  Side effects: none.
    """
    index: dict[int, int] = {}
    lowlink: dict[int, int] = {}
    on_stack: set[int] = set()
    stack: list[int] = []
    sccs: list[list[int]] = []
    counter = 0
    for root in nodes:
        if root in index:
            continue
        index[root] = lowlink[root] = counter
        counter += 1
        stack.append(root)
        on_stack.add(root)
        work: list[tuple[int, Any]] = [(root, iter(adjacency.get(root, ())))]
        while work:
            v, successors = work[-1]
            pushed = False
            for w in successors:
                if w not in index:
                    index[w] = lowlink[w] = counter
                    counter += 1
                    stack.append(w)
                    on_stack.add(w)
                    work.append((w, iter(adjacency.get(w, ()))))
                    pushed = True
                    break
                if w in on_stack and index[w] < lowlink[v]:
                    lowlink[v] = index[w]
            if pushed:
                continue
            work.pop()
            if work:
                parent = work[-1][0]
                if lowlink[v] < lowlink[parent]:
                    lowlink[parent] = lowlink[v]
            if lowlink[v] == index[v]:
                scc: list[int] = []
                while True:
                    w = stack.pop()
                    on_stack.discard(w)
                    scc.append(w)
                    if w == v:
                        break
                sccs.append(sorted(scc))
    return sccs


def _is_acyclic_with(nodes: Iterable[int], edges: list[tuple[int, int]]) -> bool:
    """Kahn check: True iff the directed graph (nodes, edges) is acyclic."""
    node_set = set(nodes)
    successors: dict[int, list[int]] = {v: [] for v in node_set}
    in_degree: dict[int, int] = {v: 0 for v in node_set}
    for u, v in edges:
        if u in node_set and v in node_set:
            successors[u].append(v)
            in_degree[v] += 1
    ready = [v for v in sorted(node_set) if in_degree[v] == 0]
    seen = 0
    while ready:
        v = ready.pop()
        seen += 1
        for w in successors[v]:
            in_degree[w] -= 1
            if in_degree[w] == 0:
                ready.append(w)
    return seen == len(node_set)


def _topological_sort(
    steps: list[dict[str, Any]],
    analyses: list[dict[str, Any]],
) -> list[int]:
    """Kahn's algorithm with stable tie-breaking plus SCC soft-cycle relief.

    The input order is the original step order across all groups flattened.
    At each iteration the ready node with the smallest original index is
    chosen, which keeps independent statements in their original relative
    position whenever dependencies allow.

    When Kahn stalls (nova-mind#864), the remaining subgraph is decomposed
    into SCCs (Tarjan).  Each nontrivial SCC is handled in isolation:

    * hard internal edges are always kept;
    * internal soft edges are accepted greedily in priority order — edges
      into SCC nodes that still have dependents *outside* the SCC come
      first, so the whole cycle lands before those external dependents —
      each only if it keeps the internal graph acyclic; every other
      internal soft edge is relaxed (removed);
    * an SCC whose hard internal edges alone form a cycle cannot be
      relieved and is fatal (CycleError), reported with only its own
      statements so a hard cycle is never masked by an unrelated,
      relaxable plpgsql cycle in the same plan.

    Relaxation is SCC-scoped by construction: acyclic soft edges and hard
    edges elsewhere in the graph are never touched, so an acyclic plpgsql
    caller downstream of a cycle still orders after the entire cycle
    (nova-mind#864 TC-864-032).
    """
    graph, in_degree, soft_edges = _build_statement_graph(steps, analyses)
    n = len(steps)
    order: list[int] = []
    emitted = [False] * n
    ready = sorted(i for i in range(n) if in_degree[i] == 0)

    while True:
        while ready:
            node = ready.pop(0)
            order.append(node)
            emitted[node] = True
            for target in sorted(graph[node]):
                in_degree[target] -= 1
                if in_degree[target] == 0:
                    ready.append(target)
            ready.sort()
        if len(order) == n:
            return order

        # Kahn stalled on a subgraph that still has edges: find the cycles.
        remaining = [i for i in range(n) if not emitted[i]]
        remaining_set = set(remaining)
        sub_adj = {
            v: [w for w in graph[v] if w in remaining_set]
            for v in remaining
        }
        sccs = _tarjan_sccs(sub_adj, remaining)
        fatal_nodes: list[int] = []
        relaxed_any = False
        for scc in sccs:
            if len(scc) <= 1:
                continue
            scc_set = set(scc)
            internal_all = sorted(
                (u, v)
                for u in scc_set
                for v in sub_adj[u]
                if v in scc_set
            )
            internal_soft = [e for e in internal_all if e in soft_edges]
            if not internal_soft:
                # Cycle made purely of hard edges: cannot be relieved.
                fatal_nodes.extend(scc)
                continue
            kept = [e for e in internal_all if e not in soft_edges]
            if not _is_acyclic_with(scc_set, kept):
                # Hard edges alone close a loop inside the SCC: fatal even
                # though soft edges are present (nova-mind#864 TC-864-035).
                fatal_nodes.extend(scc)
                continue
            # SCC nodes with dependents outside the SCC: keeping internal
            # edges INTO them first means the whole cycle is ordered before
            # those external dependents (TC-864-032).
            exit_nodes = {
                v for v in scc_set
                if any(w not in scc_set for w in sub_adj[v])
            }
            for edge in sorted(
                internal_soft,
                key=lambda e: (e[1] not in exit_nodes, e[1], e[0]),
            ):
                if _is_acyclic_with(scc_set, kept + [edge]):
                    kept.append(edge)
            for edge in internal_soft:
                if edge in kept:
                    continue
                u, v = edge
                graph[u].discard(v)
                in_degree[v] -= 1
                relaxed_any = True

        if fatal_nodes or not relaxed_any:
            # WHY report only fatal SCC members: a hard cycle elsewhere in
            # the plan must not be masked by statements merely blocked
            # downstream of it, and an unrelated relaxable plpgsql cycle is
            # not the defect (TC-864-034/035).
            report = sorted(set(fatal_nodes)) or remaining
            raise CycleError(
                "Dependency cycle detected between statements",
                statements=[{"sql": steps[i]["sql"], "index": i} for i in report],
            )

        ready = sorted(
            i for i in range(n)
            if not emitted[i] and in_degree[i] == 0
        )


# ---------------------------------------------------------------------------
# Group restructuring
# ---------------------------------------------------------------------------


def _flatten_steps(plan: dict[str, Any]) -> list[dict[str, Any]]:
    """Flatten all steps from all groups, preserving group index for stability."""
    flat: list[dict[str, Any]] = []
    groups = plan.get("groups") or []
    for gidx, group in enumerate(groups):
        for sidx, step in enumerate(group["steps"]):
            enriched = dict(step)
            enriched["_group_index"] = gidx
            enriched["_step_index"] = sidx
            flat.append(enriched)
    return flat


def _rebuild_groups(
    ordered_steps: list[dict[str, Any]],
    analyses: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """Rebuild groups respecting directive/non-transactional isolation.

    Directive-free transactional steps are merged into a single atomic group.
    Directive-bearing and non-transactional steps stay isolated in their own
    groups, with their relative input order preserved.
    """
    transactional: list[dict[str, Any]] = []
    isolated_groups: list[list[dict[str, Any]]] = []

    for step in ordered_steps:
        analysis = analyses[step["_original_index"]]
        has_directive = step.get("directive") is not None
        if has_directive or analysis["non_txn"]:
            # If we have accumulated transactional steps, flush them first so
            # the isolated step lands after them in the new group order.
            if transactional:
                isolated_groups.append(transactional)
                transactional = []
            isolated_groups.append([step])
        else:
            transactional.append(step)

    if transactional:
        isolated_groups.append(transactional)

    groups: list[dict[str, Any]] = []
    for bucket in isolated_groups:
        group: dict[str, Any] = {"steps": []}
        for step in bucket:
            clean = {k: v for k, v in step.items() if not k.startswith("_")}
            group["steps"].append(clean)
        groups.append(group)

    return groups


# ---------------------------------------------------------------------------
# Main reorderer entry point
# ---------------------------------------------------------------------------


def reorder_plan(plan: dict[str, Any]) -> dict[str, Any]:
    """Return a new plan with reordered groups/steps.

    The top-level verbatim fields are preserved exactly; only ``groups`` is
    rewritten.  A missing or ``null`` ``groups`` is normalized to an empty
    array and returned with all metadata verbatim.
    """
    _validate_plan(plan)
    flat = _flatten_steps(plan)
    if not flat:
        return {
            "version": plan["version"],
            "pgschema_version": plan["pgschema_version"],
            "created_at": plan.get("created_at"),
            "source_fingerprint": plan["source_fingerprint"],
            "groups": [],
        }

    analyses: list[dict[str, Any]] = []
    for step in flat:
        analysis = analyze_statement(step["sql"])
        analyses.append(analysis)

    for idx, step in enumerate(flat):
        step["_original_index"] = idx

    order = _topological_sort(flat, analyses)
    ordered_steps = [flat[i] for i in order]
    new_groups = _rebuild_groups(ordered_steps, analyses)

    new_plan = {
        "version": plan["version"],
        "pgschema_version": plan["pgschema_version"],
        "created_at": plan.get("created_at"),
        "source_fingerprint": plan["source_fingerprint"],
        "groups": new_groups,
    }
    return new_plan


def validate_plan_invariants(plan: dict[str, Any]) -> None:
    """Verify that the reordered plan respects all extracted dependencies.

    For every dependency edge between two statements, the prerequisite must
    appear earlier in the flattened group/step order than the dependent.  This
    is the invariant the reordered output must satisfy regardless of group
    boundaries.

    Additionally checks a stricter column-level invariant: a statement that
    references ``table.column`` must not appear before the (non-DROP)
    statement that creates that column.  This catches missing view->column
    edges even if the main graph builder has a subtle identity mismatch.

    Soft-edge parity (nova-mind#864): edges backed solely by a
    ``LANGUAGE plpgsql`` body calling ``function:*`` are exempt from the
    ordering check exactly when both endpoints share a strongly connected
    component of this plan's graph — those are the edges the reorderer is
    allowed to relax when breaking a pure-plpgsql cycle.  Acyclic soft edges
    and every hard edge remain mandatory, so the validator never accepts a
    plan that simply dropped a real ordering requirement.

    Independent AST-level self-check parity (nova-mind#866): the graph
    invariant above is only as trustworthy as the metadata the analyzer
    and graph builder produce, so two additional checks re-derive their
    ordering requirements straight from the raw parse trees:
      (i)  every non-DROP OBJECT_TABLE AlterTableStmt on table <t>
           (including AT_ChangeOwner) appears strictly after any
           non-DROP CreateStmt for <t>;
      (ii) every sequence-metadata statement — GrantStmt / RevokeStmt /
           CommentStmt / AlterOwnerStmt / SecLabelStmt with
           OBJECT_SEQUENCE, ``ALTER SEQUENCE ... OWNER TO`` (pglast
           v6.16 parses it as an AlterTableStmt carrying objtype
           OBJECT_SEQUENCE, NOT AlterOwnerStmt) and AlterSeqStmt
           (``ALTER SEQUENCE ... OWNED BY / RESTART``) — targeting a
           sequence implicitly created by a SERIAL/IDENTITY column
           (CreateStmt ColumnDef or AT_AddColumn) appears strictly
           after that defining statement.
    """
    _validate_plan(plan)
    flat = _flatten_steps(plan)
    analyses = [analyze_statement(step["sql"]) for step in flat]
    n = len(flat)

    # Graph invariant: every edge's source must precede its target.
    graph, _, soft_edges = _build_statement_graph(flat, analyses)
    sccs = _tarjan_sccs(
        {v: sorted(graph[v]) for v in range(n)},
        list(range(n)),
    )
    scc_of: dict[int, int] = {}
    scc_size: dict[int, int] = {}
    for scc_idx, scc in enumerate(sccs):
        scc_size[scc_idx] = len(scc)
        for v in scc:
            scc_of[v] = scc_idx

    for src, targets in graph.items():
        for dst in targets:
            if (src, dst) in soft_edges:
                same_scc = (
                    scc_of.get(src) is not None
                    and scc_of.get(src) == scc_of.get(dst)
                    and scc_size.get(scc_of[src], 0) > 1
                )
                if same_scc:
                    # Exempt: this edge participated in a cycle the
                    # reorderer was allowed to break (relaxation parity).
                    continue
            if src >= dst:
                raise PlanReorderError(
                    f"Invariant violation: statement {src} must precede statement {dst}",
                    statements=[
                        {"sql": flat[src]["sql"], "index": src},
                        {"sql": flat[dst]["sql"], "index": dst},
                    ],
                )

    # Column invariant: every referenced column is defined no later than the
    # referencing statement (self-references inside CREATE TABLE are fine).
    column_def_index: dict[str, int] = {}
    for idx, analysis in enumerate(analyses):
        if analysis["is_drop"]:
            continue
        for defined in analysis["defines"]:
            if defined.startswith("column:"):
                # Keep the earliest definition index.
                if defined not in column_def_index:
                    column_def_index[defined] = idx

    for idx, analysis in enumerate(analyses):
        if analysis["is_drop"]:
            continue
        for ref in analysis["refs"]:
            if not ref.startswith("column:"):
                continue
            def_idx = column_def_index.get(ref)
            if def_idx is not None and def_idx > idx:
                raise PlanReorderError(
                    f"Invariant violation: statement {idx} references column "
                    f"{ref.split(':', 1)[1]} before it is defined at statement {def_idx}",
                    statements=[
                        {"sql": flat[def_idx]["sql"], "index": def_idx},
                        {"sql": flat[idx]["sql"], "index": idx},
                    ],
                )

    # ----------------------------------------------------------------
    # nova-mind#866 independent AST-level self-check parity.
    #
    # These checks deliberately re-parse every step and re-derive the
    # ordering requirements from the raw AST instead of trusting the
    # creates_table/alters_table metadata keys, so an analyzer or
    # graph-builder defect cannot coat its own bug and pass validation
    # (belt-and-suspenders parity with the graph invariant above).
    # Steps that fail to parse are skipped here: reorder_plan hard-fails
    # on unparseable SQL long before the validator is called on its
    # output, and defensive skips keep malformed hand-built plans from
    # crashing the validator with an unrelated exception.
    # ----------------------------------------------------------------
    create_table_at: dict[str, int] = {}
    alter_table_events: list[tuple[str, int]] = []
    implicit_seq_defined_at: dict[str, int] = {}
    sequence_meta_events: list[tuple[str, int]] = []
    for pos, step in enumerate(flat):
        try:
            raw_stmts = list(pglast.parse_sql(step["sql"]))
        except Exception:
            continue
        if not raw_stmts:
            continue
        stmt = raw_stmts[0].stmt
        cls = stmt.__class__.__name__
        if cls == "CreateStmt":
            rel = getattr(stmt, "relation", None)
            tname = getattr(rel, "relname", None) if rel else None
            if tname:
                if tname not in create_table_at:
                    create_table_at[tname] = pos
                for elt in getattr(stmt, "tableElts", []) or []:
                    seq = _column_auto_sequence_name(tname, elt)
                    if seq and seq not in implicit_seq_defined_at:
                        implicit_seq_defined_at[seq] = pos
        elif cls == "AlterTableStmt":
            rel = getattr(stmt, "relation", None)
            tname = getattr(rel, "relname", None) if rel else None
            # WHY objtype: in pglast v6.16 ``ALTER SEQUENCE s OWNER TO r;``
            # parses as an AlterTableStmt carrying objtype
            # ObjectType.OBJECT_SEQUENCE (the exact quirk TC-866-042
            # documents), and ``ALTER VIEW / ALTER INDEX ... OWNER TO``
            # route here too.  Only OBJECT_TABLE statements are
            # table-alteration events for check (i); OBJECT_SEQUENCE
            # ones are sequence metadata events for check (ii).  A
            # bare-``relname`` route of OBJECT_SEQUENCE into
            # alter_table_events would compare a SEQUENCE name against
            # create_table_at and silently skip the sequence rule
            # (SE #1664 QA Step 6 defect 1).
            objtype_name = getattr(getattr(stmt, "objtype", None), "name", None)
            cmds = getattr(stmt, "cmds", []) or []
            # Mirror analyze_statement's is_drop semantics: any
            # AT_DropColumn / AT_DropConstraint makes the statement a
            # DROP-type operation, excluded from the follower rule.
            is_drop_cmd = any(
                getattr(getattr(c, "subtype", None), "name", "")
                in ("AT_DropColumn", "AT_DropConstraint")
                for c in cmds
            )
            if objtype_name == "OBJECT_SEQUENCE":
                # ALTER SEQUENCE ... OWNER TO: metadata on the sequence,
                # never a table-alteration event.
                if tname:
                    sequence_meta_events.append((tname, pos))
            elif objtype_name in (None, "", "OBJECT_TABLE") and tname and not is_drop_cmd:
                # AT_ChangeOwner (OWNER TO) is included: it is a follower
                # of the CREATE, never a legitimate predecessor.
                alter_table_events.append((tname, pos))
                for cmd in cmds:
                    if getattr(getattr(cmd, "subtype", None), "name", "") == "AT_AddColumn":
                        seq = _column_auto_sequence_name(
                            tname, getattr(cmd, "def_", None)
                        )
                        if seq and seq not in implicit_seq_defined_at:
                            implicit_seq_defined_at[seq] = pos
        elif cls == "AlterSeqStmt":
            # ALTER SEQUENCE ... OWNED BY / RESTART / etc.: the target
            # sequence lives in ``stmt.sequence`` (a RangeVar), NOT in
            # ``stmt.relation``.  External sequences are naturally
            # ignored by check (ii) (implicit_seq_defined_at lookup).
            seq_rel = getattr(stmt, "sequence", None)
            sname = getattr(seq_rel, "relname", None) if seq_rel else None
            if sname:
                sequence_meta_events.append((sname, pos))
        elif cls in {"GrantStmt", "RevokeStmt", "CommentStmt",
                     "AlterOwnerStmt", "SecLabelStmt"}:
            # pglast represents REVOKE as a GrantStmt with is_grant=False,
            # so the GrantStmt class check covers both directions.
            if cls in {"GrantStmt", "RevokeStmt"}:
                objtype = getattr(stmt, "objtype", None)
                objects = list(getattr(stmt, "objects", []) or [])
            elif cls == "AlterOwnerStmt":
                objtype = getattr(stmt, "objectType", None)
                objects = [getattr(stmt, "object", None)]
            else:  # CommentStmt / SecLabelStmt carry a single `object`.
                objtype = getattr(stmt, "objtype", None)
                objects = [getattr(stmt, "object", None)]
            if getattr(objtype, "name", None) != "OBJECT_SEQUENCE":
                continue
            for obj in objects:
                if obj is None:
                    continue
                # OBJECT_SEQUENCE targets arrive either as a RangeVar
                # (GRANT/REVOKE) or as a String-name tuple
                # (COMMENT/SECURITY LABEL); both normalize to the
                # unqualified sequence name the defines use.
                seq_name = getattr(obj, "relname", None)
                if seq_name is None:
                    seq_name = _object_name_from_strings(obj, kind="table")
                if seq_name:
                    sequence_meta_events.append((seq_name, pos))

    # Check (i): non-DROP ALTER TABLE on <t> must follow the CREATE TABLE.
    for tname, alter_pos in alter_table_events:
        created = create_table_at.get(tname)
        if created is not None and alter_pos < created:
            raise PlanReorderError(
                f"Invariant violation: statement {alter_pos} ALTERs table "
                f"{tname} before it is created at statement {created}",
                statements=[
                    {"sql": flat[created]["sql"], "index": created},
                    {"sql": flat[alter_pos]["sql"], "index": alter_pos},
                ],
            )

    # Check (ii): sequence metadata statements must follow the statement
    # that implicitly creates their target sequence.
    for seq_name, meta_pos in sequence_meta_events:
        defined = implicit_seq_defined_at.get(seq_name)
        if defined is not None and meta_pos < defined:
            raise PlanReorderError(
                f"Invariant violation: statement {meta_pos} targets implicitly "
                f"created sequence {seq_name} before its defining statement "
                f"{defined}",
                statements=[
                    {"sql": flat[defined]["sql"], "index": defined},
                    {"sql": flat[meta_pos]["sql"], "index": meta_pos},
                ],
            )


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------


def _format_diagnostic(error: PlanReorderError) -> str:
    lines = [f"ERROR: {error.message}"]
    for stmt in error.statements:
        idx = stmt.get("index")
        sql = stmt.get("sql", "")
        if idx is not None:
            lines.append(f"  statement index: {idx}")
        if sql:
            lines.append(f"  SQL: {sql}")
    lines.append(
        "Suggested manual resolution: inspect the reported statements, "
        "resolve the cycle or syntax issue, and re-run the installer."
    )
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--plan", required=True, help="Input pgschema plan JSON")
    parser.add_argument("--output", required=True, help="Output reordered plan JSON")
    args = parser.parse_args(argv)

    try:
        plan = load_plan(args.plan)
        new_plan = reorder_plan(plan)
    except PlanFormatError as exc:
        print(_format_diagnostic(exc), file=sys.stderr)
        return 2
    except ParseError as exc:
        print(_format_diagnostic(exc), file=sys.stderr)
        return 3
    except CycleError as exc:
        print(_format_diagnostic(exc), file=sys.stderr)
        return 4

    save_plan(new_plan, args.output)
    return 0


if __name__ == "__main__":
    sys.exit(main())
