# Pre-Apply Checklist — pgschema Schema Migrations

Created from SE #866 canary rollout (2026-09-21, newhart gateway).
These are **pre-existing data state issues**, not schema bugs. Each gateway may hit a different subset depending on its data history. **Check before blind-applying.**

Status reviewed 2026-12-22 against SE #1509 (`nova-mind#430` / `#860`), SE #1657 (`nova-mind#838`), SE #1661 (`nova-mind#864` / `#862`), SE #1664 (`nova-mind#866`), SE #1668 (`nova-mind#869`), and SE #1673 (`nova-mind#718` / `#810` / `#858` / `#876`) (items 1–2 and 8–10 resolved in installer; 3–5 remain for older databases; items 6–7 cover Focus-v3 standalone staging DBs and `nova-mind-memory` IVFFlat cutover; pre-migration `011` automatically removes legacy `protect_library_*` / `protect_research_*` triggers per `#810`).

---

## 1. pg_trgm Extension (pgschema temp schema)

**FIXED.** `agent-install.sh` now passes `--plan-db "$DB_NAME"` (introduced in f02ab38, #743), so pgschema plans against the live DB. No manual check needed for installs from current main.

**Historical note:** Previously, `pg_trgm` existed in the live DB but pgschema's temp planning schema didn't inherit it, causing `operator class "gin_trgm_ops" does not exist for access method "gin"`. The fix was to point pgschema's plan flags at the live DB instead of a fresh temp schema.

---

## 2. agent_bootstrap_context VIEW Trigger Dependencies

**OBSOLETE.** `bootstrap_context_view_update()` has been removed from `schema.sql` and the installer. The only remaining references are a test fixture (`tests/fixtures/plan_reorder/plan_605.json`) and a bats test.

**Historical note:** The old `agent_bootstrap_context` VIEW previously had triggers depending on functions the plan tried to DROP, causing `cannot drop function bootstrap_context_view_update() because other objects depend on it`. The fix was to manually drop the view before applying, then regenerate the plan.

---

## 3. entity_facts Enum Type Conversion

Applies only to databases that never received the SE #866 migration.

**Symptom:** `operator does not exist: text = mutability_class_enum` or `text = assertion_intent_enum`

**Cause:** `entity_facts.assertion_intent` and `entity_facts.mutability_class` are `text` columns; the schema expects enum types (`assertion_intent_enum`, `mutability_class_enum`).

**Fix:**
```sql
-- Create enums if not present
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'assertion_intent_enum') THEN
    CREATE TYPE assertion_intent_enum AS ENUM ('asserted','speculative','fictional','disclaimed','hypothetical');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'mutability_class_enum') THEN
    CREATE TYPE mutability_class_enum AS ENUM ('immutable','slow_changing','stateful');
  END IF;
END$$;

-- Cast columns
ALTER TABLE entity_facts ALTER COLUMN assertion_intent TYPE assertion_intent_enum USING assertion_intent::assertion_intent_enum;
ALTER TABLE entity_facts ALTER COLUMN mutability_class TYPE mutability_class_enum USING mutability_class::mutability_class_enum;

-- Backfill NULLs (required for NOT NULL check constraints)
UPDATE entity_facts SET assertion_intent = 'asserted' WHERE assertion_intent IS NULL;
UPDATE entity_facts SET mutability_class = 'slow_changing' WHERE mutability_class IS NULL;
```

**Note:** Gateways with clean/recent data may not have NULL rows or text-typed columns. Check before applying — the ALTER will no-op if already enum-typed.

---

## 4. entity_fact_sources New Columns

Applies only to databases that never received the SE #866 migration.

**Symptom:** `column efs.reporting_distance does not exist`

**Cause:** New views (`v_fact_grades`) reference columns that pgschema tries to create in the same transaction group. The view CREATE runs before the ALTER TABLE ADD COLUMN.

**Fix:**
```sql
ALTER TABLE entity_fact_sources ADD COLUMN IF NOT EXISTS reporting_distance real;
ALTER TABLE entity_fact_sources ADD COLUMN IF NOT EXISTS source_session_id bigint;
ALTER TABLE entity_fact_sources ADD COLUMN IF NOT EXISTS verification_quality real;
```

**⚠️ `source_session_id` is `bigint`** (FK to `channel_sessions.id`), NOT `text`. Getting the type wrong causes a second plan failure on the type cast.

---

## 5. lessons.learned_by Orphan FK References

Applies to any database; the installer has no guard.

**Symptom:** `insert or update on table "lessons" violates foreign key constraint "lessons_learned_by_fkey"`

**Cause:** Existing `lessons` rows reference `learned_by` agent IDs that don't exist in the `agents` table (e.g., from before agent ID renumbering).

**Fix:**
```sql
-- Check for orphans first
SELECT l.id, l.learned_by FROM lessons l
LEFT JOIN agents a ON l.learned_by = a.id
WHERE a.id IS NULL AND l.learned_by IS NOT NULL;

-- NULL out orphan refs
UPDATE lessons SET learned_by = NULL
WHERE learned_by IS NOT NULL
  AND learned_by NOT IN (SELECT id FROM agents);
```

---

## 6. Standalone (Severed-FDW) Bootstrap `priority_rank` Column (`#860` D13b)

**HANDLED BY PRE-MIGRATION `010`.** On pre-existing standalone staging databases where `shared_bootstrap_context` is a local regular table (`relkind = 'r'`) rather than an FDW foreign table and Focus-v3 migrations `067`/`068` have not run, `pgschema` cannot build `agent_bootstrap_context_local_priority_rank_uidx` until `priority_rank` exists. `database/pre-migrations/010-ensure-bootstrap-priority-rank.sql` adds `priority_rank` idempotently on regular (`relkind = 'r'`) bootstrap tables before `pgschema plan` (no-oping on fresh DBs and FDW foreign tables, and refusing `shared_memory` where migration `069` owns the column).

---

## 7. Empty-Built IVFFlat Centroids After Initial Bulk Embedding Load (`#430` TC-430-137)

When `idx_memory_embeddings_vector` is created on an empty `memory_embeddings` table and bulk embeddings are loaded afterward, IVFFlat k-means centroids can be degenerate (returning 0 rows on index scans). `nova-mind-memory` detects this automatically via its read-only canary (`openclaw memory status` / `health()` degraded notice). Run after initial bulk backfill:

```sql
REINDEX INDEX CONCURRENTLY idx_memory_embeddings_vector;
```

---

## 8. Non-Superuser Plan Gate, Peer-Shadowed Views & Event-Trigger Exclusions (`#838`, SE #1657)

**FIXED IN INSTALLER.** Earlier non-superuser `DB_USER` installs could halt before `pgschema apply` on false-positive plan-gate or peer-FDW checks:

- **Ownership-gated `SECURITY DEFINER` & `CREATE OR REPLACE` / trigger checks (`database/plan_check_superuser.py`):** Trusted-language (`sql`/`plpgsql`) `SECURITY DEFINER` functions/procedures owned by `DB_USER` (or newly created), `CREATE OR REPLACE FUNCTION | PROCEDURE | VIEW` on missing targets, and `CREATE [OR REPLACE] TRIGGER` on `DB_USER`-owned or same-plan relations are now allowed on literal/comment-masked SQL. If `plan_check_superuser.py` halts on a current install, the flagged step is either a genuine superuser-only statement (`CREATE EXTENSION`/`SERVER`/`USER MAPPING`/`EVENT TRIGGER`, `RETURNS event_trigger`, untrusted `LANGUAGE c`/`internal`, non-`sql`/`plpgsql` `SECURITY DEFINER`) or targets an existing object owned by another role (e.g. `postgres`) that a DBA must apply out of band.
- **Peer `FOREIGN TABLE` shadowing a `schema.sql` `VIEW` (`database/detect_peer_shadowed.py`, `database/inject_peer_shadowed_ignores.py`):** Peers carrying a `schema.sql` `VIEW` (such as `ai_model_param_issues`) as an FDW `FOREIGN TABLE` (`relkind = 'f'`) are now detected automatically and injected into **both** `[tables]` and `[views]` in the scratch `.pgschemaignore` (while normal local `relkind = 'v'` views remain managed). `_resolve_peer_shadowed_relations()` also defaults `PGHOST="${PGHOST:-/var/run/postgresql}"` under `set -u`.
- **Event-trigger functions (`database/.pgschemaignore`, `database/.pgschemaignore-peer`, `database/schema.sql`):** `notify_schema_change()` (`RETURNS event_trigger`) has been removed from `database/schema.sql`, and both `"audit_soul_protect_*"` and `"notify_schema_change"` are excluded under `[functions]` in both ignore files.

---

## 9. SQL/PLpgSQL Function Dependencies, `RETURNS TABLE` Signatures, Multi-Overload Ordering & PL/pgSQL Soft Cycle-Breaking (`#864`, SE #1661)

**FIXED IN INSTALLER.** Earlier partial-state peer upgrades (such as the SE #1657 Stage 3 `graybeard_memory` rollout) could fail during `pgschema apply` when `pgschema plan` emitted SQL/PLpgSQL callers alphabetically ahead of their callees (e.g. `build_skills_xml(text)` ahead of `get_agent_skills(text)` in a `FROM` `RangeFunction`, or `get_next_coder_issue()` ahead of `should_skip_issue(text[])` inside `WHERE NOT ...`), mismatched `RETURNS TABLE(...)` signatures against `COMMENT`/`GRANT`/`DROP`, dropped edges on overloaded functions, or hit mutually-recursive `LANGUAGE plpgsql` functions:

- **Full SQL & `PLpgSQL` dependency extraction (`database/plan_reorder.py`):** Generic `pglast.ast.Node` traversal with query-scope isolation extracts table, column, type, and function dependencies across `RangeFunction` / `CROSS JOIN LATERAL`, `WITH` / `WITH RECURSIVE` CTEs (on `SELECT` and DML), `UNION` / `INTERSECT` / `EXCEPT` set operations, `SubLink` / `RangeSubselect` subqueries, and every `PLpgSQL_expr` mode (`execsql`, `PERFORM`, `RETURN QUERY`, `FOR-in`, `RETURN`/`IF`/`EXIT WHEN`, and `:=` assignments, including a fallback probe for uppercase/quoted `LANGUAGE "PLPGSQL"`).
- **Input-only `RETURNS TABLE` / `OUT` signatures & multi-overload fan-out:** `_function_identity_from_create` excludes `OUT` and `RETURNS TABLE` columns so `CREATE FUNCTION` matches `ObjectWithArgs` in `COMMENT`/`GRANT`/`ALTER OWNER`/`DROP`, while bare `function:<name>` call sites fan out across all plan overloads.
- **Tarjan SCC soft cycle-breaking:** Mutually-recursive `LANGUAGE plpgsql` function cycles (and mixed cycles whose `plpgsql -> function` soft edges break the loop) are ordered deterministically without manual intervention, whereas genuine hard cycles (`LANGUAGE sql` mutual recursion, circular views, or circular FKs) still abort cleanly with `CycleError` (exit `4`).

---

## 10. Cross-Group `CREATE TABLE` -> `ALTER TABLE` Ordering & Implicit `SERIAL`/`IDENTITY` Sequence Dependencies (`#866`, SE #1664)

**FIXED IN INSTALLER.** Graybeard's full 37-group (`G1..G37`) topological audit on `graybeard_memory` uncovered two remaining table/sequence ordering gaps when `CREATE TABLE` statements move across `CREATE INDEX CONCURRENTLY` barriers or when sequence privileges precede table creation:

- **Same-table `CreateStmt -> AlterTableStmt` hard edges & provider priority (`database/plan_reorder.py`, Gap A):** `_build_statement_graph()` excludes `is_drop=True` statements from `object_to_statement`, gives the earliest non-`DROP` `CreateStmt` priority over any earlier `AlterTableStmt` for the `table:<t>` provider slot (covering `COMMENT`, `GRANT`, `CREATE INDEX [CONCURRENTLY]`, and cross-table FK circularity breakers), and adds hard non-relaxable `create_idx -> alter_idx` edges across transaction/`CONCURRENTLY` group barriers so an `ALTER TABLE <t>` can never execute before `CREATE TABLE <t>`.
- **Implicit `SERIAL` / `GENERATED ... AS IDENTITY` sequence `defines` & PG 16 63-byte truncation (`database/plan_reorder.py`, Gap B):** `CreateStmt` and `AlterTableStmt` (`AT_AddColumn`) emit `table:<seq>` defines for `serial`/`smallserial`/`bigserial`/`serial2`/`serial4`/`serial8` and `CONSTR_IDENTITY` columns (guarding against `pglast v6.16`'s `ColumnDef.identity == '\x00'` trap) using `_pg_make_object_name(table, col, 'seq')` (exact PostgreSQL 16 `indexcmds.c` UTF-8 byte-decrement loop + `pg_mbcliplen` boundary clip), ordering all 1,253 sequence `GRANT`/`REVOKE`/`COMMENT`/`ALTER OWNER`/`ALTER SEQUENCE` steps across `database/schema.sql`'s 91 implicit sequences after table/column creation.
- **Independent AST invariant parity & zero-table scratch-DB apply gate:** `validate_plan_invariants()` independently re-parses flattened steps from raw ASTs to verify `CreateStmt < AlterTableStmt (OBJECT_TABLE)` and `CreateStmt / AT_AddColumn < sequence metadata / AlterTableStmt(OBJECT_SEQUENCE) / AlterSeqStmt`, verified across 6 `tests/test_plan_reorder*.py` suites (`189 passed, 1 skipped`, including live zero-preexisting-application-table full-`schema.sql` scratch-DB `pgschema` apply in `TC-866-030`/`031`) and `19/19` BATS.

---

## Apply Sequence

1. Run `agent-install.sh` (runs as `DB_USER`: `database/pre-migrations/` `004..011` [including `010-ensure-bootstrap-priority-rank.sql` `#860` and `011-drop-library-research-write-guards.sql` `#810`] → `renames.json` → peer-shadowed detection & ignore injection → `pgschema plan` → `plan_reorder.py` (`#597`/`#864`/`#866`) → `strip_destructive.py` → `plan_check_superuser.py` → `pgschema apply` [installing standalone-safe `recommended_model_for_domain()`, `#858`] → `filter_shadowed_grants.py` / `grant_reconcile_gate.py` → `_install_nova_mind_memory_plugin` autocommit migrations `090..098`, enforcing `0600` on `openclaw.json` and deleting temporary `.backup-*` files on `openclaw config validate` pass, `#869`). On FDW-wired peers, also ensure `cognition/migrations/071_shared_domain_recommendation_grants.sql` has been applied on `shared_memory` and `070_recommended_model_for_domain.sql` on each peer DB (`#858`).
2. Work through items 3–5 above as needed (check each, don't blind-apply)
3. Run `pgschema plan` → `pgschema apply` with `--auto-approve`
4. If any group fails, fix the data issue, regenerate the plan (fingerprint changes), re-apply
5. Final verification: `pgschema plan` should report "No changes detected"
6. Verify 3 target tables: `work_queue`, `agent_model_denylists`, `social_interactions`
7. Gateway restart, confirm active / 0 restarts
