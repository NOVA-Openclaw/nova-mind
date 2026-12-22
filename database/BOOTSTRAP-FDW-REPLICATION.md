# Bootstrap Context FDW Replication

Architecture for sharing `agent_bootstrap_context` records across peer agent databases using PostgreSQL's Foreign Data Wrapper (FDW), replacing manual copy and write-time sync approaches for `UNIVERSAL`, `GLOBAL`, and (as of the topology correction below) `DOMAIN` records.

> **Topology correction (2026-12-05, nova-mind#850, SE #1572):** the canonical source moved out of `nova_memory` into a dedicated `shared_memory` database, `DOMAIN` rows are now federated too (previously only `UNIVERSAL`/`GLOBAL`), and `nova_memory` itself became a peer of this architecture rather than its source. This section describes the **current** topology; see "Known Drift Resolved During Rollout" and "Migration Gotchas" below for the original 2026-07-25 rollout, which predates this correction and is kept as a historical record. The priority-rank/drop-order mechanics layered on top of this topology (migrations 068/069) are documented in `cognition/focus/bootstrap-context/hook/HOOK.md` and `cognition/focus/bootstrap-context/README.md`; this file covers the FDW/replication shape only.

## Problem

Peer agents (Graybeard, Victoria, Newhart) **and `nova_memory` itself** each need identical `UNIVERSAL`, `GLOBAL`, and `DOMAIN` bootstrap context records. Previously these were manually copied between databases, and drift accumulated over time — missing records, stale content, and misclassified entries all crept in undetected.

## Solution: `postgres_fdw`

All peer databases, including `nova_memory`, live in the same PostgreSQL instance as the dedicated `shared_memory` database. `postgres_fdw` (Foreign Data Wrapper) gives every peer database — `nova_memory` included — zero-lag, live read access to `shared_memory`, the canonical source for `UNIVERSAL`, `GLOBAL`, and `DOMAIN` records, without copying data or running a sync job.

## Architecture

`shared_memory` is canonical for `UNIVERSAL`, `GLOBAL`, and `DOMAIN` bootstrap context records. Each peer database — `nova_memory`, `graybeard_memory`, `victoria_memory`, `newhart_memory` — is configured with:

1. **`postgres_fdw` extension** installed.
2. **Foreign server** `shared_memory_server`, pointing to `shared_memory` on `localhost:5432`.
3. **Foreign table** `shared_bootstrap_context`, mapping to `shared_memory.agent_bootstrap_context` (imported via `IMPORT FOREIGN SCHEMA`, then renamed to the production name).
4. **Read-only access** for the mapped connection — `shared_memory` grants `SELECT` on its federated base tables (`agent_bootstrap_context`, `ai_models`, and, as of migration `071` / `nova-mind#858`, `domain_categories`, `domain_category_members`, and `category_model_recommendations`) to the `bootstrap_reader` FDW user-mapping role and peer roles (`nova`, `newhart`, `graybeard`, `victoria`, `nova-staging`); no write privileges are granted, and no credentials are documented here — see your peer's `.pgpass` for connection details.
5. **User mapping** connecting each peer database's own user to the read-only connection on `shared_memory_server`.

Each peer database's original local table is `agent_bootstrap_context_local`. A **view** named `agent_bootstrap_context` sits on top of both the local table and the foreign table, so application code and queries continue to reference `agent_bootstrap_context` unchanged:

- `UNIVERSAL`, `GLOBAL`, `DOMAIN`, and the shared `GENERATED` rank-placeholder anchors → read from `shared_bootstrap_context` (the FDW foreign table, live from `shared_memory`), tagged `side = 'shared'`
- `AGENT` and `SYSTEM` rows, plus any local `DOMAIN` row whose `file_key` is **not** already present in the shared `DOMAIN` set → read from `agent_bootstrap_context_local`, tagged `side = 'local'` (the exclusion avoids a peer's stale pre-federation local `DOMAIN` copy duplicating or shadowing the now-canonical shared row of the same `file_key`)

Both branches also expose `priority_rank` (added by migrations 069 on the shared base and 068 on each peer's local base) so the bootstrap hook can load every record — across both sides — in a single global rank order and drop whole records from the highest-rank end when over budget. See `HOOK.md`'s "Priority-rank order and model-aware budget" section for the hook's ordering, tie-breaking (rank, then shared-before-local, then id), and budget mechanics; this file stays scoped to how the rows get from `shared_memory` into each peer's assembled view.

### Companion Federated Tables Over `shared_memory_server` (`ai_models` & `nova-mind#858` Domain Model Recommendations)

In addition to `shared_bootstrap_context`, each FDW-wired peer database uses the same `shared_memory_server` foreign server for read-only model metadata and domain recommendations:

- **`ai_models` / `shared_ai_models` (`nova-mind#854`):** Exposes `shared_memory.ai_models` locally so `db-bootstrap-context` sizes model-aware bootstrap budgets from each peer's own `<peer>_memory` database without connecting directly to `shared_memory`.
- **`shared_domain_categories`, `shared_domain_category_members`, `shared_category_model_recommendations` (`nova-mind#858` Part 1, `cognition/migrations/070_recommended_model_for_domain.sql` & `071_shared_domain_recommendation_grants.sql`):**
  - **Shared side (`071`, run on `shared_memory`):** Route-guarded idempotent `SELECT` grants on `public.domain_categories`, `public.domain_category_members`, and `public.category_model_recommendations` to `nova`, `newhart`, `graybeard`, `victoria`, `nova-staging`, and `bootstrap_reader`.
  - **Peer side (`070`, run on each FDW-wired `<peer>_memory`):** Route-guarded `CREATE FOREIGN TABLE IF NOT EXISTS` declarations for the three `shared_domain_*` foreign tables over `shared_memory_server`, plus the `public.recommended_model_for_domain(p_domain text, p_tier text DEFAULT 'primary')` wrapper function.
  - **Why foreign tables stay out of `database/schema.sql`:** `database/schema.sql` declares **only** the `LANGUAGE plpgsql STABLE` wrapper function (never `CREATE FOREIGN TABLE`), guarded by `3x` `to_regclass('public.shared_domain_*') IS NOT NULL` checks and executing via `RETURN QUERY EXECUTE ... USING p_domain, p_tier`. Consequently, standalone/zero-table installs without `postgres_fdw` or `shared_memory_server` compile cleanly and degrade to `0` rows (no `42P01` error), while FDW-wired peers return live per-domain / category recommendations directly from `<peer>_memory` without `42883` errors.

### `INSTEAD OF` Triggers

Because `agent_bootstrap_context` is now a view, writes are routed with `INSTEAD OF` triggers:

- `INSERT` / `UPDATE` / `DELETE` targeting `AGENT` or `SYSTEM` rows (or a local-only `DOMAIN` row not shadowed by a shared one) → routed to `agent_bootstrap_context_local`.
- `INSERT` / `UPDATE` / `DELETE` targeting `UNIVERSAL`, `GLOBAL`, or a federated `DOMAIN` row → **raises an error** directing the caller to make the change in `shared_memory` instead. This is by design — peer databases no longer hold writable copies of federated records.

## Schema Differences Across Peers

Peer databases were built at different times and have diverged slightly in schema shape:

- As of the 2026-12-05 topology correction, `nova_memory`'s local table (`agent_bootstrap_context_local`) uses `domain_names` (`text[]`); check a given peer's actual column before assuming the older singular `domain_name` (`text`) shape still applies anywhere — this doc previously claimed `nova_memory`/`graybeard_memory` still used the older singular column, which no longer matches `nova_memory`'s schema.
- `UNIVERSAL`/`GLOBAL` records always have `NULL` in the domain column regardless of schema version. `DOMAIN` records now carry their domain(s) through the shared `shared_bootstrap_context` foreign table instead of each peer's local column, so this cross-peer column-shape difference now only matters for local-only `AGENT`/`SYSTEM`/unfederated-`DOMAIN` rows, not for the federated set.
- `graybeard_memory`'s local table does not support the `SYSTEM` context type and has no heartbeat trigger. Victoria and Newhart's local tables support both.

## Context Type Hierarchy

| Context Type | Scope |
|---|---|
| `UNIVERSAL` | Mandatory instructions for all agents under our influence, regardless of system. |
| `GLOBAL` | Per-system records. All agents on a given system (e.g. `home.renaissancemachine.ai`) get the same `GLOBAL` records; a different system (e.g. `services.renaissancemachine.ai`) would have its own distinct set. |
| `DOMAIN` | Shared context for groups of agents that share a domain of expertise. |
| `AGENT` | Agent-specific context. |
| `SYSTEM` | System prompts. |

`UNIVERSAL`, `GLOBAL`, and `DOMAIN` are replicated via FDW from `shared_memory` (as of the 2026-12-05 topology correction). `AGENT` and `SYSTEM` remain local to each peer database, stored in `agent_bootstrap_context_local`; a peer may also still hold a local `DOMAIN` row for a `file_key` not present in the shared set.

## Installer & `pgschema` Coexistence on Federation Peers (`#608`, `#1231`, `#838`)

Because `database/schema.sql` declares canonical objects locally (e.g. `agent_bootstrap_context` and `ai_models` as `CREATE TABLE`, `ai_model_param_issues` as `CREATE VIEW`) while federation peers expose federated objects as `VIEW`s or `FOREIGN TABLE`s (`relkind IN ('f','v')`), running `pgschema` directly without exclusions would attempt to drop/recreate them and fail with `SQLSTATE 42809`. `agent-install.sh` prevents this automatically before planning:

1. **Dynamic peer-shadowed detection (`database/detect_peer_shadowed.py`, `#1231` + `#838`):** Extracts literal-masked `CREATE TABLE` and `CREATE [OR REPLACE] VIEW` declarations from `database/schema.sql` (with `PGHOST` defaulting to `/var/run/postgresql` in `_resolve_peer_shadowed_relations()`) and queries the target database's `public` schema using an asymmetrical decision rule:
   - `schema.sql` **`TABLE`** × target `relkind IN ('f', 'v')` → **shadowed** (e.g. `agent_bootstrap_context` `VIEW`, `ai_models` `FOREIGN TABLE`).
   - `schema.sql` **`VIEW`** × target `relkind = 'f'` (`FOREIGN TABLE`) → **shadowed** (`#838` Defect 3, e.g. `ai_model_param_issues` federated as a `FOREIGN TABLE` on peers).
   - `schema.sql` **`VIEW`** × target `relkind = 'v'` → **not shadowed** (normal local views stay managed by `pgschema`).
2. **Scratch `.pgschemaignore` selection & dual-section injection (`database/inject_peer_shadowed_ignores.py`, `#838`):** When shadowed relations are detected, `agent-install.sh` seeds the scratch ignore file from `database/.pgschemaignore-peer` (otherwise `database/.pgschemaignore`) and injects `relkind = 'v'` matches into `[views]` only and `relkind = 'f'` matches into **both** `[tables]` and `[views]` (so `pgschema` ignores a peer `FOREIGN TABLE` whether `schema.sql` declares it as a `TABLE` or a `VIEW`). Both static ignore files also exclude DBA-installed superuser event-trigger functions (`"audit_soul_protect_*"`) and the removed `nova_memory`-local helper (`"notify_schema_change"`) under `[functions]`.
3. **Post-plan & grant filtering (`database/strip_destructive.py`, `database/filter_shadowed_grants.py`):** `strip_destructive.py --ignore-objects` strips any residual plan steps referencing shadowed relations or non-`DB_USER`-owned objects before `database/plan_check_superuser.py` runs, and `filter_shadowed_grants.py` skips `GRANT`/`REVOKE` lines targeting shadowed relations (and their `<name>_id_seq` sequences) during post-apply grant reconciliation.

## Maintenance

- **Adding or updating a `UNIVERSAL`, `GLOBAL`, or federated `DOMAIN` record:** Edit it in `shared_memory` only. All peer databases, including `nova_memory`, see the change immediately — there is no propagation delay and no sync step to run.
- **Adding a new peer database to this architecture:**
  1. Install the `postgres_fdw` extension.
  2. Create the foreign server, user mapping, and foreign table pointing at `shared_memory.agent_bootstrap_context` (import via `IMPORT FOREIGN SCHEMA`, then rename the imported table to `shared_bootstrap_context`).
  3. Ensure the peer's existing local table is named `agent_bootstrap_context_local`.
  4. Create the `agent_bootstrap_context` view and its `INSTEAD OF` triggers as described above.
  5. Delete any old local `UNIVERSAL`/`GLOBAL`/federated-`DOMAIN` rows from the local table — they are dead weight since the view no longer reads those from it.

  #### Migration Gotchas (from the 2026-07-25 Newhart split)

  1. **Trigger ownership** — verify the bootstrap write-protection trigger passes for the peer's DB user before importing records.
  2. **Per-section postgres.json credentials** — the `bootstrap` section is separate from the primary DB config; each section holding credentials must be updated independently.
  3. **Bootstrap manifest** — `get_agent_bootstrap()` has an implicit table dependency set beyond `agent_bootstrap_context` (see the dependency chain in the sync-mechanisms section); all of it must be local and current.
  4. **Join keys** — domain strings in `workflow_steps.domain` must exactly match `agent_domains.domain_topic`; a mismatched string silently drops the workflow from bootstrap output.
  5. **Consumer predicate ≠ ownership** — migrate workflows by domain routing (what `get_agent_bootstrap()` selects), not by `created_by` provenance; the two sets overlap but are not identical.

  A sixth, process-level lesson from the same split: when a directive supersedes an already-approved plan, the scope change must be explicitly propagated to everyone holding the old plan before execution — stale approvals otherwise cause conflicting enforcement.
- **`bootstrap_reader` role:** Read-only FDW user-mapping role. Holds `SELECT` on `shared_memory`'s federated base tables (`agent_bootstrap_context`, `ai_models`, `domain_categories`, `domain_category_members`, `category_model_recommendations` — see migration `071`) with zero write privileges. Credential values are not documented here; retrieve them through the standard peer credential path.

## Relationship to Per-Peer Sync Mechanisms

On the same day this architecture was implemented (2026-07-25), a separate memory-database-split effort (Newhart) introduced a write-time dual-write mechanism plus a daily checksum sync cron job for `UNIVERSAL`/`GLOBAL` records.

**The FDW view supersedes those mechanisms for `UNIVERSAL`/`GLOBAL` records.** Peers no longer hold local copies of `UNIVERSAL`/`GLOBAL` rows at all — they read live through the foreign table. Any script that attempts to write a `UNIVERSAL` or `GLOBAL` row directly into a peer's `agent_bootstrap_context` view will hit the `INSTEAD OF` trigger error described above, by design.

Practical implication: the dual-write and checksum-sync cron for `UNIVERSAL`/`GLOBAL` records should be retired going forward. Those mechanisms remain relevant only for tables **outside** the scope of this FDW replication — specifically `agents`, `agent_domains`, `workflows`, and `workflow_steps` — these form the **bootstrap resolution dependency chain** for `get_agent_bootstrap()`. The function joins `agents` → `agent_domains` to resolve domain-routed `DOMAIN` records and workflow records. If a peer's local copies of these tables drift from `nova_memory`, the function silently drops records from its output (observed during the Newhart split: an empty local `agents` table produced zero WORKFLOW records with no error).

## Known Drift Resolved During Rollout (2026-07-25)

Before this architecture was in place, the following drift was found and reconciled as part of the migration:

- `graybeard_memory` had 6 stale records (dated February–April 2026) and was missing 14 records present in `nova_memory`.
- `victoria_memory` had 9 diverged records, was missing 5, and had 1 misplaced record (`GLOBAL/TRADING_PIPELINE`, which should have been classified as a `DOMAIN` record).
- A full drift analysis was sent to Newhart for record reconciliation directly in `nova_memory`, since `nova_memory` is now the sole writable source for `UNIVERSAL`/`GLOBAL` content.

## Related

- [`schema-reference.md`](./schema-reference.md) — Complete table reference and access control documentation.
- `ARCHITECTURE.md` (repo root) — See the Database Schema section for `agent_bootstrap_context`.
