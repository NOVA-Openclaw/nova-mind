# Test Cases — nova-mind#864 (+ bundled #862): `plan_reorder.py` SQL/PLpgSQL Function Dependencies, `RETURNS TABLE` Signatures, Multi-Overload Ordering & Soft Cycle-Breaking

**SE Run:** #1661 — Step 3 (Quality Assurance: Test Case Design)
**Author:** Gem (QA Lead)
**Issues:** `NOVA-Openclaw/nova-mind#864` + `NOVA-Openclaw/nova-mind#862`
**Worktree / Branch:** `/home/nova/worktrees/nova-mind-864` (`feature/issue-864-plan-reorder-sql-func-deps`)
**Pinned Base Commit:** `c48cd27592c0b3181dd9a7567b6010ceb4574c43` (`nova-mind` `main`)
**Status:** Ready for Step 4 mutual review (uncommitted in worktree; durable artifact MUST be committed to feature branch before PR per Workflow 4 Step 3)

---

## 0. Pinned Source Artifacts & Hard Safety / Secrets Hygiene Gates

### 0.1 Verified Baseline (`c48cd27592c0b3181dd9a7567b6010ceb4574c43`)
- `database/plan_reorder.py` (1,317 lines):
  - `_function_identity_from_create` (lines 169–181): includes `FUNC_PARAM_OUT` (`'o'`) and `FUNC_PARAM_TABLE` (`'t'`) in function signature identities, causing `RETURNS TABLE(...)` functions like `get_agent_skills(text)` and `roll_d100()` to emit 15-arg signatures that fail to match `ObjectWithArgs` in `COMMENT ON FUNCTION` / `GRANT` / `ALTER FUNCTION ... OWNER TO` / `DROP FUNCTION`.
  - `_ReferenceExtractor._visit_children` (lines 370–388): hardcoded 24-attribute tuple omits `RangeFunction.functions`, `RangeSubselect.subquery`, `SubLink.subselect`, `WithClause.ctes`/`CommonTableExpr.ctequery`, `CaseExpr`/`CaseWhen`, `CoalesceExpr`, `BoolExpr`, `NullTest`, etc.
  - `_ReferenceExtractor._visit_select` (lines 319–329): ignores `withClause`, `larg`/`rarg` (`UNION`/`INTERSECT`/`EXCEPT`), `windowClause`, `valuesLists`, `lockingClause`; does not reset `self.table_stack = []` on nested `SelectStmt`; does not suppress CTE names or `RangeFunction`/`RangeSubselect` aliases from emitting phony `table:<alias>` / `column:<alias>.*` refs.
  - `_walk_plpgsql_statements` (lines 439–473): only inspects `PLpgSQL_stmt_return` and `PLpgSQL_stmt_execsql` under `parseMode == 0`, missing `PLpgSQL_stmt_perform` (`PERFORM log_agent_modification(...)`), `PLpgSQL_stmt_return_query` (`RETURN QUERY SELECT ...`), `PLpgSQL_stmt_fors`, `PLpgSQL_stmt_if`/`PLpgSQL_if_elsif`/`PLpgSQL_stmt_exit` (`parseMode == 2`, requires `SELECT <expr>`), and `PLpgSQL_stmt_assign` (`parseMode in (3, 4)`, requires `SELECT <rhs>`).
  - `_build_statement_graph` (lines 1031–1040): `simple_func_to_identity` collapses 2+ overloads to `""`, dropping all call-site edges for overloaded functions.
  - `_topological_sort` & `validate_plan_invariants` (lines 1091–1128, 1226–1286): treats all edges as hard, lacking soft cycle-breaking for mutually-recursive `LANGUAGE plpgsql` functions.
- Existing suites verified at baseline: `tests/test_plan_reorder.py`, `tests/test_plan_reorder_comment_grant.py`, `tests/test_plan_reorder_invariants.py` (91 passed, 1 skipped); `tests/test_plan_reorder_chunk2.py::test_tc42_validate_invariants_catches_stranded_view` fails due to deleted SE-709 path (`#862`).

### 0.2 Hard Safety & Secrets Hygiene Rules
1. **Zero production DB access:** NEVER connect to or mutate `nova_memory`, `newhart_memory`, `victoria_memory`, `graybeard_memory`, `shared_memory`, or `agent_chat`. All live PostgreSQL / `pgschema` tests MUST create isolated scratch DBs `nova_mind_864_<test>_<pid>_<rand>`, pass `--plan-db "$SCRATCH_DB"` on every `pgschema plan` call, and drop the scratch DB unconditionally in `finally` / `teardown()`.
2. **Staging execution mandate:** Step 6 test execution runs on staging (`nova-staging@localhost`), never on the production PostgreSQL instance.
3. **Secrets hygiene:** NEVER `cat`, `head`, `tail`, `diff`, or print `postgres.json`, `.pgpass`, `openclaw.json`, or `.bash_env`.

---

## 1. Existing Test Interactions & Critical Implementation Guardrails (Step 3 Seam Analysis)

Verified by AST prototyping against `pglast v6.16`, all 4 existing `test_plan_reorder*.py` suites, and all 3,240 statements of `database/schema.sql`:

1. **`ColumnDef.typeName` vs existing `TC-04`, `TC-59`, `TC-06`, `TC-07`, `TC-58` (CRITICAL INTERACTION):**
   - In `tests/test_plan_reorder.py`:
     - `TC-04` (`ALTER TABLE foo ADD COLUMN bar text;`) asserts `analysis["refs"] == set()`.
     - `TC-59` (`CREATE TABLE embeddings (id serial, embedding vector(1536));`) asserts `"type:vector" not in c["refs"]`.
     - `TC-06` / `TC-07` / `TC-58` (`CREATE FUNCTION ...`) assert `"type:text"` (and `"type:void"` in `TC-58`) **ARE** present in `analysis["refs"]`.
     - `TC-06` / `TC-07` / `TC-08` assert `analysis["defines"] == {"function:<name>(<sig>)"}` (signature-only in `defines`; bare `function:<name>` MUST NOT be added to `defines` — resolve bare function refs in `_build_statement_graph` via `simple_func_to_statements`).
   - **Why:** Previously `_visit_children` omitted `"typeName"`, so `ColumnDef.typeName` was never visited while `CreateFunctionStmt` explicitly called `_type_name()` on parameter/return types. Unfiltered generic `for attr in node:` visits `ColumnDef.typeName` and breaks `TC-04` (`{'type:text'}`) and `TC-59` (`{'type:serial', 'type:vector'}`).
   - **Guardrail:** Keep `_type_name()` unchanged for `CreateFunctionStmt` / `TypeCast`, and on `ColumnDef` either skip built-in/extension non-`pg_catalog` type names (`text`, `serial`, `bigserial`, `smallserial`, `vector`, `jsonb`, `uuid`, `timestamptz`, `bytea`, etc.) when inspecting `ColumnDef.typeName` (recommended, so custom enum columns without a `DEFAULT` cast still emit `type:<custom_enum>`), or skip `ColumnDef.typeName` only for built-ins/extensions. **ZERO existing assertions in `test_plan_reorder.py` may be weakened.**
2. **Non-table range sources MUST push a `None` sentinel onto `table_stack` & reset `table_stack` per `SelectStmt`:**
   - In `FROM ai_models m CROSS JOIN LATERAL jsonb_each(m.default_params) k(key, value)` (`ai_model_param_issues`) or `FROM research_tags t JOIN tag_tree tt ON ...` (`get_research_tag_tree`), there are **2** range sources in scope. Pushing `None` onto `table_stack` for `RangeFunction`, `RangeSubselect`, and CTE `RangeVar`s (with `_resolve_column` checking `len(table_stack) == 1 and table_stack[0] is not None`) prevents unqualified columns from `k` or `tt` from falsely resolving to `column:ai_models.<col>` or `column:research_tags.<col>`.
   - Reset `self.table_stack = []` at the start of non-setop `_visit_select` (restoring `saved_stack` on exit) so correlated/nested `SubLink` subqueries (`WHERE EXISTS (SELECT 1 FROM t_inner WHERE inner_col = 1)`) resolve single-table unqualified columns against `t_inner`, not outer tables.
   - Register all `ctename`s in `withClause.ctes` (across `SelectStmt` AND DML `InsertStmt`/`UpdateStmt`/`DeleteStmt`/`MergeStmt`) **before** visiting `cte.ctequery` so both `WITH RECURSIVE` self-references (`tag_tree`) and multi-CTE forward chains (`roll_d100()`'s `pop -> counts -> admit -> eligible -> target`) suppress fake `table:<cte>` refs.
3. **PL/pgSQL statement & expression extraction (`_walk_plpgsql_statements`):**
   - Must extract all `PLpgSQL_expr` nodes (except inside `PLpgSQL_stmt_dynexecute`, preserving `TC-58`), handling `parseMode == 0` as SQL (`PLpgSQL_stmt_execsql`, `PLpgSQL_stmt_perform`, `PLpgSQL_stmt_return_query`, `PLpgSQL_stmt_fors`), `parseMode == 2` as `SELECT <query>` (`RETURN fn()`, `IF check_fn() THEN`, `EXIT WHEN ...`), and `parseMode in (3, 4)` as `SELECT <rhs_after_:=>` (`v := helper_fn()`), while treating PL/pgSQL datum `refname`s (`NEW`, `OLD`, `FOUND`, declared variables/records) as non-table aliases so `NEW.col` never fabricates `table:new` / `column:new.col`.
   - Normalize `func_language` to lowercase (`LANGUAGE PLPGSQL` and `LANGUAGE "PLPGSQL"` both produce `'plpgsql'`).
4. **SCC-scoped soft cycle-breaking & `validate_plan_invariants` parity:**
   - Only edges originating **solely** from a `LANGUAGE plpgsql` `CreateFunctionStmt` referencing `function:*` (and NOT also backed by a hard dependency) are `soft_edges`.
   - When Kahn's algorithm stalls, relax **only cycle-participating (SCC-internal)** `soft_edges` — never acyclic `soft_edges` that merely sit downstream of a cycle (e.g. acyclic `a_caller() -> b_cycle1() <-> c_cycle2()` must still order `b_cycle1, c_cycle2` before `a_caller`), and never hard edges (`LANGUAGE sql`, views, FKs, types, `COMMENT`/`GRANT`).
   - `validate_plan_invariants` must enforce `src < dst` on all hard edges AND all acyclic `soft_edges`, exempting only `soft_edges` whose endpoints share a strongly connected component in the full graph.
   - In `DROP` reverse-dependency resolution (`_build_statement_graph`), match `DROP FUNCTION f(sig)` against dependents whose `obj_deps` contain bare `function:f` (`obj.split("(", 1)[0] in deps`).

---

## 2. Test Suite Organization

- **Unit, AST, graph, cycle, full-`schema.sql` & live scratch-DB suite:** `tests/test_plan_reorder_issue_864.py` (pytest) + targeted `#862` fixture update in `tests/test_plan_reorder_chunk2.py::test_tc42_validate_invariants_catches_stranded_view`.
- **Full regression gate:** `pytest tests/test_plan_reorder.py tests/test_plan_reorder_chunk2.py tests/test_plan_reorder_comment_grant.py tests/test_plan_reorder_invariants.py tests/test_plan_reorder_issue_864.py` and `bats tests/install/test_plan_reorder_exit_codes.bats` (0 failures, `shellcheck` 0 warnings if any shell/bats file touched).

---

## 3. Section 1 — Generic `pglast.ast.Node` Traversal & `SelectStmt` Scope / CTE / Set-Operation Extraction

*Techniques: Equivalence Partitioning across PostgreSQL AST node classes, Scope-Stack Boundary Testing.*

| ID | Scenario | SQL Input / Fixture | Expected `analyze_statement` & Ordering Criteria |
|---|---|---|---|
| **TC-864-001** | `RangeFunction` in `FROM` (`build_skills_xml` exact `schema.sql` shape) | Exact `CREATE OR REPLACE FUNCTION build_skills_xml(p_agent_name text) RETURNS text LANGUAGE sql ... FROM get_agent_skills(p_agent_name) s WHERE s.enabled = TRUE;` | `defines == {"function:build_skills_xml(text)"}`; `"function:get_agent_skills" in refs`; `"table:s" not in refs`; no `column:s.*` in `refs`; `func_language == "sql"`. |
| **TC-864-002** | `CROSS JOIN LATERAL` `RangeFunction` with column-list alias (`ai_model_param_issues` exact `schema.sql` shape) + unqualified-column ambiguity guard | (a) Exact `CREATE OR REPLACE VIEW ai_model_param_issues AS ... FROM ai_models m CROSS JOIN LATERAL jsonb_each(m.default_params) k(key, value) WHERE k.key = 'thinking'...`; (b) `CREATE VIEW v_lat AS SELECT model_id, key FROM ai_models m CROSS JOIN LATERAL jsonb_each(m.default_params) k(key, value);` | (a) `refs` contains `table:ai_models`, `column:ai_models.model_id`, `column:ai_models.default_params`, `column:ai_models.capabilities`, `column:ai_models.capabilities_gateway_version`; `"table:k" not in refs` and no `column:k.*` in `refs`. (b) Unqualified `key` MUST NOT emit false `column:ai_models.key`. |
| **TC-864-003** | Scalar function calls inside `WHERE NOT` / `BoolExpr` / `COALESCE` / `CASE WHEN` / `SELECT` targetList (`get_next_coder_issue` exact shape + expressions) | (a) Exact `CREATE OR REPLACE FUNCTION get_next_coder_issue() ... WHERE status = 'tests_approved' AND NOT should_skip_issue(COALESCE(labels, '{}')) ...`; (b) `CREATE VIEW v_expr AS SELECT CASE WHEN fn_cond(a) THEN COALESCE(fn_then(b), fn_def()) ELSE fn_else(c) END FROM tbl;` | (a) `defines == {"function:get_next_coder_issue()"}`; `refs` includes `table:git_issue_queue`, `column:git_issue_queue.labels`, `function:should_skip_issue` (and NOT built-in `function:coalesce`). (b) `refs` includes `table:tbl`, `column:tbl.a`, `column:tbl.b`, `column:tbl.c`, `function:fn_cond`, `function:fn_then`, `function:fn_def`, `function:fn_else`. |
| **TC-864-004** | `SelectStmt` set operations: `UNION`, `UNION ALL`, `INTERSECT`, `EXCEPT`, and nested 3-way `UNION ALL` (`search_research_text` & `agent_bootstrap_context` shapes) | (a) 3-way `CREATE VIEW v_u3 AS SELECT a FROM t1 WHERE fn1(a) > 0 UNION ALL SELECT b FROM t2 INTERSECT SELECT c FROM t3 EXCEPT SELECT d FROM t4;`; (b) Exact `search_research_text(text, integer)` (`plpgsql` `RETURN QUERY SELECT * FROM (... 3-way UNION ALL ...) combined`) | (a) Extracts `table:t1..t4`, `column:t1.a..t4.d`, and `function:fn1` from all 4 branches. (b) Extracts `table:research_tasks`, `table:research_findings`, `table:research_conclusions` and NOT `table:combined`. |
| **TC-864-005** | `WITH` & `WITH RECURSIVE` CTEs (`v_task_tree`, `get_research_tag_tree`, and multi-CTE chain `roll_d100`) + DML `WITH` | (a) Exact `CREATE OR REPLACE VIEW v_task_tree`; (b) Exact `CREATE OR REPLACE FUNCTION get_research_tag_tree(integer)`; (c) Exact `CREATE OR REPLACE FUNCTION roll_d100()`; (d) `CREATE FUNCTION dml_cte() RETURNS void LANGUAGE sql AS $$ WITH src AS (SELECT id FROM base_t) UPDATE target_t SET x = 1 FROM src WHERE target_t.id = src.id; $$;` | (a) `table:tasks` in `refs`; `table:task_hierarchy` and `column:task_hierarchy.*` NOT in `refs`. (b) `table:research_tags` in `refs`; `table:tag_tree` and `column:tag_tree.*` NOT in `refs`. (c) `table:motivation_d100` in `refs`; `table:pop`, `table:counts`, `table:admit`, `table:eligible`, `table:target`, `table:ranked` NOT in `refs`. (d) `table:base_t` and `table:target_t` in `refs`; `table:src` NOT in `refs`. |
| **TC-864-006** | `SubLink` (`EXISTS`, `IN`, scalar `SELECT` subquery) & `RangeSubselect` (`FROM (SELECT ...) sub`) scope isolation | `CREATE VIEW v_sub AS SELECT sub.x, (SELECT fn_scalar(s.val) FROM t_scalar s LIMIT 1) AS sv FROM (SELECT a AS x FROM t_sub) sub WHERE EXISTS (SELECT 1 FROM t_inner WHERE inner_col = sub.x) AND sub.x IN (SELECT id FROM t_in);` | `refs` contains `table:t_sub`, `column:t_sub.a`, `table:t_scalar`, `column:t_scalar.val`, `function:fn_scalar`, `table:t_inner`, `column:t_inner.inner_col`, `table:t_in`, `column:t_in.id`. MUST NOT contain `table:sub`, `column:sub.*`, `table:s`, or leak `t_sub`/`t_inner` aliases into outer scope. |
| **TC-864-007** | `ColumnDef.typeName` custom enum vs built-in/extension compatibility guard | (a) `ALTER TABLE foo ADD COLUMN bar text;` (`TC-04`); (b) `CREATE TABLE embeddings (id serial, embedding vector(1536));` (`TC-59`); (c) `CREATE TABLE t_enum (id int, kind custom_mode_enum);` (no `DEFAULT` cast) | (a) `refs == set()` (`TC-04` preserved); (b) `"type:vector" not in refs` and `"type:serial" not in refs` (`TC-59` preserved); (c) `"type:custom_mode_enum" in refs` so `CREATE TYPE custom_mode_enum` orders ahead of `CREATE TABLE t_enum`. |

---

## 4. Section 2 — `RETURNS TABLE(...)` & `OUT` Parameter Signature Identity (`_function_identity_from_create`)

*Techniques: BVA on input parameter count (0, 1, N) × `FunctionParameterMode` (`IN`, `OUT`, `INOUT`, `VARIADIC`, `TABLE`, `DEFAULT`).*

| ID | Scenario | SQL Input / Plan Steps | Expected Identity & Ordering Criteria |
|---|---|---|---|
| **TC-864-010** | `RETURNS TABLE(...)` with 1 `IN` param (`get_agent_skills(text)` 14-col `RETURNS TABLE`) + metadata followers | Plan in reverse order: `GRANT EXECUTE ON FUNCTION get_agent_skills(text) TO gem;`, `COMMENT ON FUNCTION get_agent_skills(text) IS 'docs';`, `ALTER FUNCTION get_agent_skills(text) OWNER TO nova;`, `CREATE OR REPLACE FUNCTION get_agent_skills(p_agent_name text) RETURNS TABLE(...) LANGUAGE sql ...` | `CREATE` `defines == {"function:get_agent_skills(text)"}` (NOT 15-arg!). `reorder_plan` orders `CREATE FUNCTION` before `COMMENT`, `GRANT`, and `ALTER FUNCTION ... OWNER TO`; `validate_plan_invariants` passes. |
| **TC-864-011** | `RETURNS TABLE(...)` with 0 `IN` params (`roll_d100()` & `get_next_coder_issue()`) | `CREATE OR REPLACE FUNCTION roll_d100() RETURNS TABLE(... 15 cols ...)` + `COMMENT ON FUNCTION roll_d100() IS 'd100';` + `GRANT EXECUTE ON FUNCTION roll_d100() TO nova;` | `defines == {"function:roll_d100()"}`; `CREATE` precedes `COMMENT` and `GRANT`. |
| **TC-864-012** | All 6 `FunctionParameterMode` values (`IN`, `OUT`, `INOUT`, `VARIADIC`, `DEFAULT`, `TABLE`) | `CREATE FUNCTION mixed_modes(IN a integer, OUT b custom_out_enum, INOUT c bigint, d varchar DEFAULT 'x', VARIADIC e text[]) RETURNS record LANGUAGE sql AS $$ SELECT 'ok'::custom_out_enum, $2 $$; ` + `COMMENT ON FUNCTION mixed_modes(integer, bigint, varchar, VARIADIC text[]) IS 'm';` | `defines == {"function:mixed_modes(int4,int8,varchar,text[])"}` (`OUT b` excluded; `IN a`, `INOUT c`, `DEFAULT d`, `VARIADIC e` included). Matches `ObjectWithArgs` identity of `COMMENT ON FUNCTION`. |
| **TC-864-013** | Custom enum/domain types in `OUT` parameters and `RETURNS TABLE` columns STILL emit `type:<custom>` refs | Plan with `CREATE FUNCTION f_tbl(p int) RETURNS TABLE(id int, cls mutability_class_enum) LANGUAGE sql ...` and `CREATE FUNCTION f_out(p int, OUT cls assertion_intent_enum) LANGUAGE sql ...` placed BEFORE `CREATE TYPE mutability_class_enum` and `CREATE TYPE assertion_intent_enum` | `"type:mutability_class_enum"` in `f_tbl["refs"]` and `"type:assertion_intent_enum"` in `f_out["refs"]`; `reorder_plan` places both `CREATE TYPE` statements ahead of their respective `CREATE FUNCTION` statements. |

---

## 5. Section 3 — Multi-Overload Call Ordering, `DROP` Reverse Edges & Self-Recursion Safety (`_build_statement_graph`)

*Techniques: Equivalence Partitioning (1, 2, 3 overloads; self-recursion; `DROP` reverse dependency).*

| ID | Scenario | Plan Steps Input | Expected Graph & Ordering Criteria |
|---|---|---|---|
| **TC-864-020** | Multi-overload resolution (`queue_test_failure` / `helper(int)` + `helper(text)`) in reverse alphabetical order | Step 0: `CREATE FUNCTION a_caller() RETURNS int LANGUAGE sql AS $$ SELECT z_helper(1) + z_helper('a'); $$;`; Step 1: `CREATE FUNCTION z_helper(x text) RETURNS int LANGUAGE sql AS $$ SELECT length(x); $$;`; Step 2: `CREATE FUNCTION z_helper(x int) RETURNS int LANGUAGE sql AS $$ SELECT x + 1; $$;` | **BOTH** `z_helper(text)` and `z_helper(int4)` are ordered BEFORE `a_caller()` (preserving relative tie-break order `z_helper(text)` then `z_helper(int)` then `a_caller()`); `validate_plan_invariants` passes. |
| **TC-864-021** | Overload chaining where 5-arg wrapper calls 8-arg sibling overload | Step 0: `CREATE FUNCTION wrap_fn(a int) RETURNS int LANGUAGE sql AS $$ SELECT wrap_fn(a, 0); $$;`; Step 1: `CREATE FUNCTION wrap_fn(a int, b int) RETURNS int LANGUAGE sql AS $$ SELECT a + b; $$;` | `wrap_fn(int4,int4)` has no self-edge and calls no other overload; `wrap_fn(int4)` gets edge from `wrap_fn(int4,int4)` (skipping self-edge `idx == provider_idx`). Output orders `wrap_fn(int, int)` BEFORE `wrap_fn(int)` with no cycle! |
| **TC-864-022** | Direct self-recursive `LANGUAGE sql` and `LANGUAGE plpgsql` functions | (a) `CREATE FUNCTION fact_sql(n int) RETURNS int LANGUAGE sql AS $$ SELECT CASE WHEN n <= 1 THEN 1 ELSE n * fact_sql(n - 1) END; $$;`; (b) `CREATE FUNCTION fact_pl(n int) RETURNS int LANGUAGE plpgsql AS $$ BEGIN IF n <= 1 THEN RETURN 1; END IF; RETURN n * fact_pl(n - 1); END; $$;` | Neither raises `CycleError`; self-edges `provider_idx == idx` are omitted; `validate_plan_invariants` passes. |
| **TC-864-023** | `DROP FUNCTION` reverse-dependency ordering when caller references bare `function:<name>` | Plan with `DROP FUNCTION get_agent_skills(text);`, `CREATE FUNCTION build_skills_xml(p text) RETURNS text LANGUAGE sql AS $$ SELECT * FROM get_agent_skills(p); $$;`, `DROP FUNCTION build_skills_xml(text);` | `DROP FUNCTION build_skills_xml(text);` is ordered BEFORE `DROP FUNCTION get_agent_skills(text);` (and `DROP` before recreate). |

---

## 6. Section 4 — Soft Cycle-Breaking for `plpgsql` Mutual Recursion vs Hard `CycleError`

*Techniques: Decision Table (cycle topology × `plpgsql` vs `sql` vs `view`/`table`), SCC Isolation Testing.*

| ID | Scenario | Plan Steps Input | Expected Outcome |
|---|---|---|---|
| **TC-864-030** | Acyclic `LANGUAGE plpgsql` caller -> callee (`agent_set_model -> log_agent_modification` via `PERFORM`) | Step 0: `CREATE FUNCTION agent_set_model(...) RETURNS TABLE(...) LANGUAGE plpgsql AS $$ BEGIN PERFORM log_agent_modification(...); END; $$;`; Step 1: `CREATE FUNCTION log_agent_modification(...) RETURNS integer LANGUAGE plpgsql AS $$ ... $$;` | Acyclic soft edge is respected: `log_agent_modification` ordered BEFORE `agent_set_model`. Furthermore, passing the un-reordered defective order `[agent_set_model, log_agent_modification]` to `validate_plan_invariants` MUST raise `PlanReorderError`. |
| **TC-864-031** | Mutual `LANGUAGE plpgsql` recursion `fn_a() <-> fn_b()` (plus case-varied `LANGUAGE "PLPGSQL"`) with upstream table/type deps and downstream `COMMENT`/`VIEW` deps | Reverse-ordered plan: `COMMENT ON FUNCTION fn_a() IS 'a';`, `CREATE VIEW v_use AS SELECT fn_a();`, `CREATE FUNCTION fn_b() RETURNS my_enum LANGUAGE "PLPGSQL" AS $$ BEGIN RETURN fn_a(); END; $$;`, `CREATE FUNCTION fn_a() RETURNS my_enum LANGUAGE plpgsql AS $$ DECLARE v int; BEGIN SELECT id INTO v FROM base_t LIMIT 1; RETURN fn_b(); END; $$;`, `CREATE TABLE base_t (id int);`, `CREATE TYPE my_enum AS ENUM ('x');` | **NO `CycleError`**: deterministic output across 10 runs; `CREATE TYPE my_enum` and `CREATE TABLE base_t` precede BOTH `fn_a` and `fn_b`; BOTH `fn_a` and `fn_b` precede `COMMENT ON FUNCTION fn_a()` and `CREATE VIEW v_use`; `validate_plan_invariants(out)` passes! |
| **TC-864-032** | SCC-scoped relaxation guard: acyclic `plpgsql` caller upstream/downstream of a `plpgsql` 2-cycle | Step 0: `CREATE FUNCTION a_outer_caller() RETURNS int LANGUAGE plpgsql AS $$ BEGIN RETURN b_ping(); END; $$;` (alphabetically first, NOT part of cycle!); Step 1: `CREATE FUNCTION b_ping() RETURNS int LANGUAGE plpgsql AS $$ BEGIN RETURN c_pong(); END; $$;`; Step 2: `CREATE FUNCTION c_pong() RETURNS int LANGUAGE plpgsql AS $$ BEGIN RETURN b_ping(); END; $$;` | Only cycle-participating soft edge inside `{b_ping, c_pong}` is relaxed; acyclic edge `b_ping -> a_outer_caller` is preserved so BOTH `b_ping` and `c_pong` precede `a_outer_caller`! |
| **TC-864-033** | Mixed `LANGUAGE sql` <-> `LANGUAGE plpgsql` 2-cycle (`sql_a -> plpgsql_b -> sql_a`) | Tested in BOTH input orders `[sql_a, plpgsql_b]` and `[plpgsql_b, sql_a]` where `sql_a()` (`LANGUAGE sql`) calls `plpgsql_b()` (HARD edge `plpgsql_b -> sql_a`) and `plpgsql_b()` (`LANGUAGE plpgsql`) calls `sql_a()` (SOFT edge `sql_a -> plpgsql_b`) | **NO `CycleError`** in either input order: relaxing the single soft edge `sql_a -> plpgsql_b` leaves hard edge `plpgsql_b -> sql_a`, deterministically ordering `CREATE FUNCTION plpgsql_b()` FIRST and `CREATE FUNCTION sql_a()` SECOND (valid in PostgreSQL 16!). |
| **TC-864-034** | Pure `LANGUAGE sql` mutual recursion (`sql_a() <-> sql_b()`) & 3-node `LANGUAGE sql` cycle (`s1 -> s2 -> s3 -> s1`) | Two (and three) `LANGUAGE sql` functions calling each other | **HARD FAIL:** raises `CycleError` (CLI exit code `4`) reporting the cycle-participating statements. |
| **TC-864-035** | Hard cycles remain fatal even when an unrelated `plpgsql` cycle exists in the same plan | Plan containing `plpgsql_a <-> plpgsql_b` AND either mutual view cycle `v_a <-> v_b` or mutual FK `ALTER TABLE` cycle | **HARD FAIL:** raises `CycleError` (CLI exit code `4`) reporting only the hard-cycle statements. |

---

## 7. Section 5 — End-to-End Live Scratch-DB Pipeline & Full `database/schema.sql` Ordering

*Techniques: Production Incident Reproduction (SE #1657 Stage 3 `graybeard_memory`), Full-Schema Integration, Live PostgreSQL 16 Apply.*

| ID | Scenario | Preconditions / Scratch Setup | Pipeline & Pass Criteria |
|---|---|---|---|
| **TC-864-040** | **Full `database/schema.sql` (all ~3,240 statements) reorder & invariant validation** | Parse all top-level statements from `database/schema.sql` in reverse and natural order into a v1.0.0 plan | `reorder_plan` completes with **zero cycles** and `validate_plan_invariants(out)` passes; verifies exact index invariants: `skills` & `agents` & `agent_domains` < `get_agent_skills(text)` < `build_skills_xml(text)` < `COMMENT ON FUNCTION build_skills_xml(text)`; `git_issue_queue` & `should_skip_issue(text[])` < `get_next_coder_issue()`; `agents` < `current_agent_id()` < `tasks` < `v_task_tree`; `research_tags` < `get_research_tag_tree(integer)`; `log_agent_modification` < `agent_set_model`. |
| **TC-864-041** | **Live Scratch-DB Stage 3 `graybeard_memory` failure reproduction & full installer pipeline apply** | Isolated scratch DB `nova_mind_864_stage3_<pid>_<rand>` seeded with `agents` and `agent_domains` tables (already present on `graybeard_memory`), **missing** `skills`, `get_agent_skills(text)`, `build_skills_xml(text)`, `should_skip_issue(text[])`, and `get_next_coder_issue()` (plus `git_issue_queue`), so `pgschema plan --plan-db "$SCRATCH_DB"` emits `build_skills_xml` alphabetically ahead of `get_agent_skills` and `get_next_coder_issue` ahead of `should_skip_issue` | Run exact installer pipeline against `$SCRATCH_DB` (dropped in `finally`): `pgschema plan --plan-db "$SCRATCH_DB"` -> `plan_reorder.py` -> `validate_plan_invariants` -> `strip_destructive.py` -> `plan_check_superuser.py` (`exit 0`, 0 flags) -> `pgschema apply --auto-approve` (`exit 0`) -> execute `SELECT build_skills_xml('gem');` and `SELECT * FROM get_next_coder_issue();` on `$SCRATCH_DB` (`exit 0`) -> second `pgschema plan` confirms idempotent 0-step plan! |
| **TC-864-042** | **Live Scratch-DB PostgreSQL 16 verification of `plpgsql` mutual recursion & `plpgsql_b -> sql_a` mixed cycle** | Isolated scratch DB `nova_mind_864_cycles_<pid>_<rand>` (dropped in `finally`) | Target schema containing `fn_a() <-> fn_b()` (`LANGUAGE plpgsql`) and `sql_a() <-> plpgsql_b()` (`sql` + `plpgsql`): `pgschema plan --plan-db "$SCRATCH_DB"` -> `plan_reorder.py` -> `pgschema apply --auto-approve` succeeds (`exit 0`), proving PostgreSQL 16 accepts the reordered output and both functions execute cleanly at runtime! |

---

## 8. Section 6 — Bundled `nova-mind#862` (`TC-42`) + Adversarial & Malformed Inputs (Workflow 4 Step 3 Gate)

*Techniques: Self-Contained Fixture Derivation, Malformed Type Injection, Schema-Qualification / Quoted-Identifier / Dollar-Quote Adversarial Testing.*

| ID | Scenario | Input / Fault Injected | Pass / Fail Criteria |
|---|---|---|---|
| **TC-864-050** (`TC-42` / `#862`) | Self-contained `test_tc42_validate_invariants_catches_stranded_view` in `tests/test_plan_reorder_chunk2.py` | Load checked-in `FIXTURES / "pgschema-debug-plan-r2.json"`, run `reorder_plan`, relocate `CREATE OR REPLACE VIEW v_fact_grades` step from Group 3 back to the end of Group 0 (reproducing the exact SE-709 `staging-fail2` stranded-view plan ahead of `ALTER TABLE entity_facts ADD COLUMN assertion_intent` with zero external host paths; disclose fixture-source change in test docstring per lesson 788) | `validate_plan_invariants(defective_plan)` raises `PlanReorderError` with `"Invariant violation"` in message and `v_fact_grades` in `exc_info.value.statements` (keeping all original `TC-42` assertions intact and portable across every machine). |
| **TC-864-051** | Malformed JSON & wrong field types at CLI / `reorder_plan` seam | (a) Truncated JSON `{"version": "1.0.0"`; (b) missing file; (c) top-level JSON list `[]` or int `42`; (d) missing `source_fingerprint`; (e) unsupported `version: "9.9.9"`; (f) `groups: {"steps": []}` or `groups: [123]` or `groups: [{"steps": "not-list"}]`; (g) step with `sql: null` or `sql: 123` or missing `"sql"` key | (a)–(f) raise `PlanFormatError` / CLI exits `2` cleanly with `ERROR:` diagnostic on stderr. (g) MUST raise `PlanFormatError` (exit `2`) or `ParseError` (exit `3`) cleanly — **NEVER** crash with unhandled `TypeError` / `KeyError` traceback! |
| **TC-864-052** | Unparseable SQL & PG17-only syntax at CLI / API seam | Step with `"sql": "SELECT FROM WHERE ???;"` | Raises `ParseError` containing offending SQL in `exc.statements`; CLI exits `3`. |
| **TC-864-053** | Empty, `null`, and omitted `groups` pass-through | Plans with `"groups": []`, `"groups": null`, and omitted `"groups"` key | Returns exit `0`, `out["groups"] == []`, preserving `version`, `pgschema_version`, `created_at`, `source_fingerprint` verbatim. |
| **TC-864-054** | Schema-qualified & double-quoted identifiers vs `pg_catalog.*` / `information_schema.*` calls | `CREATE FUNCTION public."Build_Xml"(p text) RETURNS text LANGUAGE "SQL" AS $tag$ SELECT pg_catalog.lower(s.skill_name) FROM public."get_agent_skills"(p) AS "s" WHERE pg_catalog.coalesce(true, false); $tag$; ` + `CREATE FUNCTION "get_agent_skills"(p text) RETURNS TABLE(skill_name text) LANGUAGE sql AS $$ SELECT p; $$;` | `public."get_agent_skills"` call extracts `function:get_agent_skills` and orders `"get_agent_skills"` ahead of `public."Build_Xml"`; `pg_catalog.lower` and `pg_catalog.coalesce` emit **zero** function refs; alias `"s"` emits **zero** `table:s` / `column:s.*` refs. |
| **TC-864-055** | Adversarial string literals & comments inside SQL / PLpgSQL bodies | `LANGUAGE sql` and `LANGUAGE plpgsql` functions containing `'SELECT fake_fn() FROM fake_tbl'` string literals and `-- fake_comment_fn()` / `/* fake_block_fn() */` SQL comments alongside a real `real_helper()` call | Extracts `function:real_helper`; **NEVER** extracts `function:fake_fn`, `table:fake_tbl`, `function:fake_comment_fn`, or `function:fake_block_fn`. |

---

## 9. Definition of Done & Quality Gate Checklist

1. All **25** new/updated test cases (`TC-864-001..007`, `TC-864-010..013`, `TC-864-020..023`, `TC-864-030..035`, `TC-864-040..042`, `TC-864-050..055`) implemented and passing on staging (`nova-staging@localhost`).
2. All **4** existing Python suites (`test_plan_reorder.py`, `test_plan_reorder_chunk2.py`, `test_plan_reorder_comment_grant.py`, `test_plan_reorder_invariants.py`) and `tests/install/test_plan_reorder_exit_codes.bats` pass with **0 failures** and **0 weakened assertions** (`TC-04`, `TC-06`, `TC-07`, `TC-08`, `TC-41`, `TC-42`, `TC-43`, `TC-58`, `TC-59` all intact).
3. `tests/TEST-CASES-ISSUE-864.md` committed to `feature/issue-864-plan-reorder-sql-func-deps` alongside implementation.
4. All new/modified Python functions in `database/plan_reorder.py` and test modules carry complete docstrings (purpose, inputs, returns, side effects) and inline `WHY` comments on non-obvious AST/SCC logic per `CODE_DOCUMENTATION.md`.
