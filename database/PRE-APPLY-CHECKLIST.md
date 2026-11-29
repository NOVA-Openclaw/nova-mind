# Pre-Apply Checklist — pgschema Schema Migrations

Created from SE #866 canary rollout (2026-09-21, newhart gateway).
These are **pre-existing data state issues**, not schema bugs. Each gateway may hit a different subset depending on its data history. **Check before blind-applying.**

Status reviewed 2026-11-29 against origin/main (items 1-2 resolved; 3-5 remain).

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

## Apply Sequence

1. Run `agent-install.sh` (pre-migrations 007+008 run first, installer handles the easy parts)
2. Work through items 3–5 above as needed (check each, don't blind-apply)
3. Run `pgschema plan` → `pgschema apply` with `--auto-approve`
4. If any group fails, fix the data issue, regenerate the plan (fingerprint changes), re-apply
5. Final verification: `pgschema plan` should report "No changes detected"
6. Verify 3 target tables: `work_queue`, `agent_model_denylists`, `social_interactions`
7. Gateway restart, confirm active / 0 restarts
