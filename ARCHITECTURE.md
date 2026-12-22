# nova-mind Architecture

NOVA's unified agent mind stack combining memory, cognition, relationships, psyche, and motivation into a cohesive PostgreSQL-backed system.

> *Memory, thought, trust, self—*
> *five rivers join, flow as one*
> *mind holds what it meets*
>
> — **Erato**

## Recommended Reading Order

To understand nova-mind from the ground up:

1. **`ARCHITECTURE.md`** (this file) — System overview, data flows, and design decisions
2. **`SOUL.md` / `IDENTITY.md` / `USER.md` / `AGENTS.md`** — Behavioral root and operational manual
   - For a single-user assistant, `SOUL.md` + `USER.md` are the true behavioral root; `AGENTS.md` is the operational manual
3. **`memory/ARCHITECTURE.md`** — Memory tiers, extraction pipeline, and PostgreSQL schema
4. **`relationships/ARCHITECTURE-entity-resolver.md`** — Entity resolution and caching
5. **`database/schema-reference.md`** — Complete table reference and access control documentation

## Getting Started: Minimum Viable Setup

Most value for least complexity:

1. **`entity_facts` table** — Simple key-value pairs with confidence, source, and visibility tracking. Foundation of all entity knowledge.
2. **`SOUL.md` + bootstrap identity pattern** — The `agent_bootstrap_context` table seeds agent personality and SOPs at session start with minimal overhead.

These two give you persistent, queryable knowledge about entities plus behavioral consistency across agent sessions. Add the extraction pipeline and embeddings when you need automatic learning from conversation.

## Maintenance Hotspots

The most maintenance-heavy component is the **embeddings pipeline**:
- Migration between embedding models (e.g., OpenAI 1536-dim → Ollama 1024-dim) requires full re-embedding
- Orphaned vector cleanup (`memory_embeddings` containing stale entries from deleted source records)
- Cron job failures (Ollama service down, API timeouts)
- IVFFlat index retraining as dataset grows

Other subsystems (`entity_facts`, `agent_bootstrap_context`, `agent_chat`) require little-to-no routine maintenance.

## System Overview

nova-mind is a unified repository consolidating five previously separate subsystems:

- **`memory/`** — Persistent PostgreSQL memory with the `nova-mind-memory` memory-slot plugin, `memory-extract` bilateral transcript capture & inbound extraction plugin, `turn-context` per-turn recall/entity plugin, `session-init` hook, and structured schema for entities, facts, relationships, events, and lessons.
- **`cognition/`** — Agent orchestration, optional inter-agent messaging peer detection (`agent_chat`, schema/plugin owned by `NOVA-Openclaw/agent-chat` as of #579), bootstrap context seeding, and the `agent-config-sync` system that keeps model configuration in sync with the database.
- **`relationships/`** — Entity resolution across platforms, session-aware caching, certificate-based agent identity (Web of Trust), and the social graph.
- **`psyche/`** — Agent self-awareness design: core values, agent-chat architecture, entity/user identity models, and identification protocols. (Migrated from archived `nova-psyche` repo.)
- **`motivation/`** — Drive assignment, goal tracking, reward signals, and proactive mode orchestration. (Migrated from archived `nova-motivation` repo.)

All five subsystems share a single PostgreSQL database (`{username}_memory`) and are installed via a unified installer (`agent-install.sh`) that ensures idempotent, declarative deployments. **Exception (nova-mind#320/#579):** inter-agent messaging (`agent_chat`/`agent_chat_processed`) was moved out of `{username}_memory` into its own dedicated `agent_chat` database (#320), and as of #579 the bus's schema, migrations, and OpenClaw plugin moved out of this repo entirely into `NOVA-Openclaw/agent-chat` — see `README.md` and `memory/docs/database-config.md` for the current connection story. The Key Tables listings below predate that split; treat any `agent_chat`/`agent_chat_processed` row as living in the separate `agent_chat` database (owned by the dedicated repo), not `{username}_memory`.

### High-Level Architecture Diagram

```mermaid
graph TB
    subgraph "nova-mind"
        direction LR
        MEM[memory/]
        COG[cognition/]
        REL[relationships/]
    end

    subgraph "PostgreSQL Database"
        DB[(nova_memory)]
    end

    subgraph "OpenClaw Runtime"
        GW[Gateway]
        HOOKS[Hooks]
        EXT[Extensions]
    end

    MEM --> DB
    COG --> DB
    REL --> DB
    HOOKS --> MEM
    EXT --> COG
    GW --> HOOKS
    GW --> EXT

    USER[User Messages] --> GW
    GW --> AGENT[Agent Responses]
```

## Three Pillars

### 1. Memory System (`memory/`)

**Purpose:** Long-term structured storage with semantic recall capabilities.

**Core Components:**
- **Schema Management:** Declarative schema via `pgschema` running as `DB_USER` (`#756`: peer-shadow detection → plan → dependency reorder → destructive/non-owned strip → superuser/ownership gate → apply → grant reconciliation) plus plugin autocommit migrations (`090–098`)
- **Extraction & Transcript Pipeline:** Inbound natural language → OpenRouter LLM extraction (`extract_memories.py`) → structured JSON → PostgreSQL; outbound assistant deliveries (`message_sent`, `#748`) → `channel_transcripts` (`role='assistant'`, never fed to the extractor)
- **Embedding & Hybrid Search Engine:** Local Ollama (`snowflake-arctic-embed2`, 1024-dim, zero mixed-model fallback) powering KNN-split `ivfflat` + PostgreSQL GIN full-text search
- **Hook & Plugin Integration:** One managed hook + three OpenClaw Plugin SDK plugins automate memory operations:
  - **`nova-mind-memory` plugin** (`kind: "memory"`, `memory/plugins/nova-mind-memory/`) — Replaces `memory-core` behind `plugins.slots.memory = "nova-mind-memory"` (`dreaming.enabled = false`, `hooks.allowConversationAccess = true`): provides `AgentToolResult`-wrapped (`{ content, details }`, `#869`) `memory_search`, `memory_get`, `intent`, and `memory_flush_save` tools, context-aware host-peer `<parent>_memory` routing for unmapped `:subagent:` spawns and `^focus-*` route agents while preserving session-level audience isolation and flush/intent lineage (`#876`), `<5s` zero-eager-pool `openclaw memory status|search|index` CLI (`registerService.start()` + `lifecycle.onDispose`, `#869`), `/dreaming status|on|off`, live per-agent DB `memory_type_priorities` weighting with config override precedence (`#869`), audience-scoped visibility isolation (F1), and a deterministically staggered (`03:15–03:55 UTC`) five-pass maintenance scheduler with off-main-thread PK-indexed `v47` SQLite sweeping (`#882`)
  - **`memory-extract` plugin** (`memory/plugins/memory-extract/`) — Subscribes to `message_received` (inbound extraction + dead-lettering) and `message_sent` (`#748` outbound assistant transcript capture + post-dedupe `channel_sessions.message_count`)
  - **`turn-context` plugin** (`memory/plugins/turn-context/`) — Consolidates the old `semantic-recall` and `agent-turn-context` hooks; runs entity resolution, semantic recall, domain hints, turn-reminder injection, and honorific guard via `before_prompt_build`
  - **`session-init` hook** (`memory/hooks/session-init/`) — Generates session context at session start

**Key Tables:**
- `entities`, `entity_facts`, `entity_relationships`, `entity_fact_sources` — People, organizations, attributed testimony facts, and connections
- `events`, `lessons` — Timeline and learned experiences (with confidence decay)
- `projects`, `tasks` — Active work tracking
- `agent_turn_context` — High‑priority context injected every turn
- `channel_sessions`, `channel_transcripts`, `extraction_failures`, `nova_sweep_extraction_queue` — Bilateral conversation transcripts and dead-letter/sweep queues
- `memory_embeddings`, `nova_flush_notes`, `nova_intents`, `nova_maintenance_state`, `nova_reflections` — Vector/FTS memory corpus (1024‑dim `embedding_model`-attributed), pre-compaction flush notes, standing intents, and maintenance/reflection state
- `media_consumed`, `artwork` — Media tracking and generated content

### 2. Cognition System (`cognition/`)

**Purpose:** Agent orchestration, delegation patterns, and configuration synchronization.

**Core Components:**
- **Agent Chat:** Database‑backed inter‑agent messaging with PostgreSQL `NOTIFY/LISTEN`
- **Agent Config Sync:** Extension plugin that syncs `agents` table → `agents.json` → hot‑reload
- **Jobs System:** Task tracking layer atop agent‑chat for reliable handoffs
- **Bootstrap Context:** Session‑level initialization (`agent_bootstrap_context` table)
- **Delegation Context:** Dynamic context generation for "who can help" decisions

**Key Tables:**
- `agent_chat`, `agent_chat_processed` — Message queue and delivery tracking (lives in the separate `agent_chat` database as of nova-mind#320, schema/plugin owned by `NOVA-Openclaw/agent-chat` as of #579 — not `{username}_memory` — see the exception note above)
- `agent_jobs`, `job_messages` — Task coordination with pipeline routing
- `agents` — Registry of AI agent instances with model, access, and capability metadata
- `agent_aliases` — Case‑insensitive identifier matching
- `agent_system_config` — System‑wide agent configuration
- `agent_turn_context` (shared with memory) — Per‑turn injection

### 3. Relationships System (`relationships/`)

**Purpose:** Entity perception, profiling, resolution, and trust infrastructure.

**Core Components:**
- **Entity Resolver Library:** Identity resolution across phone, email, UUID, certificate CN, Discord/Telegram/Slack/Signal IDs, and IRC `<network>/<nick>`
- **Session‑Aware Caching:** Per‑session entity caching (30‑minute TTL)
- **Certificate Authority:** Private CA for mTLS authentication and Web of Trust
- **Profile Management:** Dynamic profiling with behavioral/trait schema
- **Analysis Algorithms:** Confidence scoring, frequency analysis, longitudinal patterns

**Key Tables:** (extends memory schema)
- `entities`, `entity_facts`, `entity_relationships` — Shared with memory
- `certificates` — Client certificates for agent authentication
- `entity_fact_conflicts` — Contradiction tracking

## Data Flow

### 1. Incoming & Outbound Message Pipeline

```
User Message
    ↓
OpenClaw Gateway (message_received / before_prompt_build)
    ↓
memory-extract plugin → channel_sessions/channel_transcripts (role='user', post-dedupe +1)
                      → extract_memories.py (OpenRouter LLM) → entities/facts/events/vocab → PostgreSQL
                        (on failure: extraction_failures status='pending')
turn-context plugin   → entity resolution + semantic recall + domain hints + turn reminders
nova-mind-memory      → before_prompt_build standing-intent firing + memory_search / memory_get / intent tools
    ↓
Agent Processes Message → Outbound Reply (message_sent)
    ↓
memory-extract plugin → channel_transcripts (role='assistant', post-dedupe +1; NEVER sent to extractor)
                        (on send failure: extraction_failures reason='outbound_send_failed', status='unreplayable')
```

### 2. Inter‑Agent Communication

```
Agent A → send_agent_message('Agent B', 'task')
    ↓
INSERT INTO agent_chat → PostgreSQL NOTIFY('agent_chat')
    ↓
Agent B's OpenClaw plugin (LISTEN) → route to session
    ↓
Agent B processes → mark as processed
    ↓
Optional: job tracking via agent_jobs
```

### 3. Configuration Synchronization

```
UPDATE agents SET model = '...'
    ↓
Trigger notify_agent_config_changed()
    ↓
agent-config-sync plugin (LISTEN) → query agents table
    ↓
Write ~/.openclaw/agents.json (atomic rename)
    ↓
OpenClaw file watcher → hot‑reload agents.* config
    ↓
All subsequent spawns use new model
```

### 4. Entity Resolution Flow

```
Identifier (phone, email, UUID, cert CN)
    ↓
resolveEntity() → check cache → query database
    ↓
Entity found → load profile facts (timezone, communication_style, ...)
    ↓
Cache for session (30‑minute TTL)
    ↓
Return entity + profile for personalization
```

## Database Schema (Key Tables)

| Table | Subsystem | Purpose | Key Columns |
|-------|-----------|---------|-------------|
| `entities` | Memory/Relationships | People, AIs, organizations, concepts | `id`, `name`, `full_name`, `type` |
| `entity_facts` | Memory/Relationships | Key‑value facts about entities | `entity_id`, `key`, `value`, `confidence` |
| `entity_relationships` | Memory/Relationships | Connections between entities | `entity_a`, `entity_b`, `relationship`, `since`, `notes` |
| `events` | Memory | Timeline of what happened | `id`, `event_date`, `description`, `significance` |
| `lessons` | Memory | Learned experiences (confidence decay) | `lesson`, `context`, `confidence`, `last_referenced` |
| `projects` | Memory | Active work with Git configuration | `name`, `status`, `goal`, `git_config`, `locked` |
| `tasks` | Memory | Actionable items linked to projects | `project_id`, `title`, `status`, `assigned_to` |
| `agents` | Cognition | Registry of AI agent instances | `name`, `model`, `thinking`, `access_method`, `access_details`, `allowed_subagents` |
| `agent_chat` | Cognition | Inter‑agent message queue (separate `agent_chat` database as of nova-mind#320, schema/plugin owned by `NOVA-Openclaw/agent-chat` as of #579 — not `{username}_memory`) | `sender`, `message`, `recipients`, `"timestamp"` |
| `agent_jobs` | Cognition | Task coordination with pipeline routing | `title`, `topic`, `agent_name`, `status`, `notify_agents` |
| `agent_turn_context` | Memory/Cognition | Per‑turn critical context injection | `context_type`, `domain_name`, `content` (≤500 chars) |
| `agent_bootstrap_context` | Cognition | Session‑level initialization context | `context_type`, `domain_name`, `file_key`, `content` |
| `memory_embeddings` | Memory | Vector embeddings + GIN FTS corpus for semantic search (`snowflake-arctic-embed2` provenance) | `source_type`, `source_id`, `embedding` (vector(1024)), `embedding_model` |
| `nova_flush_notes` | Memory | Pre-compaction flush notes written via `memory_flush_save` ([#430](https://github.com/NOVA-Openclaw/nova-mind/issues/430), migration 095) | `agent_id`, `session_key`, `flush_id`, `content`, `embedding`, `embedding_model` |
| `nova_intents` | Memory | Per-agent standing intents (`intent` tool + read-only SQLite import, migration 091) | `id`, `origin`, `trigger_keywords`, `channel_scope`, `sender_scope`, `status`, `expires_at` |
| `nova_maintenance_state` | Memory | Durable `nova-mind-memory` scheduler & `/dreaming` state per agent (migration 092) | `agent_id`, `enabled`, `last_cycle_at`, `last_cycle_result` |
| `nova_reflections` | Memory | Pass-3 recurring-theme candidates & reasoning-model review verdicts (migrations 093/097) | `agent_id`, `theme`, `source_fact_ids`, `recurrence_count`, `review_status`, `review_pattern` |
| `nova_sweep_extraction_queue` | Memory | Dedicated queue for Pass-1 swept missed inbound transcripts awaiting extraction (migration 094) | `channel_transcript_id`, `session_key`, `content`, `status`, `retry_count` |
| `channel_sessions` | Memory | Structured chat session records (post-dedupe `message_count` across inbound + outbound) | `provider`, `external_chat_id`, `chat_type`, `message_count`, `last_message_at` |
| `channel_transcripts` | Memory | Bilateral (`user` + `assistant`) message transcripts with FK source pointers to `entity_facts` | `session_id`, `external_message_id`, `role`, `sender_entity_id`, `content` |
| `extraction_failures` | Memory | Dead-letter store for failed inbound extractions (`pending`) and failed outbound sends (`outbound_send_failed`/`unreplayable`, migration 098) | `channel_transcript_id`, `content`, `stderr_tail`, `failure_reason`, `status`, `retry_count` |
| `certificates` | Relationships | Client certificates for agent auth | `common_name`, `certificate`, `issued_at`, `expires_at` |

**Note:** The complete schema (`database/schema.sql`) contains ~100 tables; the above highlights the core inter‑subsystem tables.

**Bootstrap context replication:** `UNIVERSAL`/`GLOBAL`/`DOMAIN` rows of `agent_bootstrap_context` are replicated live to every peer agent database — including `nova_memory` itself — via `postgres_fdw`, with the dedicated `shared_memory` database (not `nova_memory`) as the canonical source since the 2026-12-05 topology correction (nova-mind#850) — see [`database/BOOTSTRAP-FDW-REPLICATION.md`](database/BOOTSTRAP-FDW-REPLICATION.md) for the full architecture.

## Hook System

nova‑mind integrates with OpenClaw via hooks that run on gateway events:

### Memory Hooks & Plugins (`memory/hooks/`, `memory/plugins/`)

| Hook / Plugin | Surface / Events | Installed Target | Purpose |
|--------------|------------------|------------------|---------|
| **nova-mind-memory** (Plugin SDK, `kind: "memory"`) | `plugins.slots.memory`, `before_prompt_build`, `before_agent_reply`, tools (`memory_search`, `memory_get`, `intent`, `memory_flush_save`), CLI (`openclaw memory`), `/dreaming` | `~/.openclaw/extensions/nova-mind-memory` | Replaces `memory-core` with per-agent PostgreSQL/pgvector KNN-split hybrid recall (live 60s-cached DB `memory_type_priorities` + config overrides), host-peer `<parent>_memory` routing for unmapped subagents and `^focus-*` agents ([#876](https://github.com/NOVA-Openclaw/nova-mind/issues/876)), `AgentToolResult` `{ content, details }` tool envelopes, `<5s` zero-eager-pool CLI lifecycle, audience-isolated conversation public facts (F1), standing intents, pre-compaction flush notes, and a staggered (`03:15–03:55 UTC`) five-pass maintenance scheduler with off-thread PK-indexed SQLite transcript sweeping ([#430](https://github.com/NOVA-Openclaw/nova-mind/issues/430), [#869](https://github.com/NOVA-Openclaw/nova-mind/issues/869), [#882](https://github.com/NOVA-Openclaw/nova-mind/issues/882)). [Source](memory/plugins/nova-mind-memory/) |
| **memory-extract** (Plugin SDK) | `message_received`, `message_sent`, `gateway_start`, `gateway_stop` | `~/.openclaw/extensions/memory-extract` | Upserts `channel_sessions`/`channel_transcripts` for both inbound user messages and outbound assistant replies ([#748](https://github.com/NOVA-Openclaw/nova-mind/issues/748)), increments `message_count` post-dedupe, spawns `extract_memories.py` (OpenRouter) for inbound messages only, and dead-letters failures to `extraction_failures` ([#485](https://github.com/NOVA-Openclaw/nova-mind/issues/485), [#860](https://github.com/NOVA-Openclaw/nova-mind/issues/860)). [Source](memory/plugins/memory-extract/) |
| **turn-context** (Plugin SDK) | `message_received`, `before_prompt_build` | `~/.openclaw/plugins/turn-context` | Consolidates old `semantic-recall` + `agent-turn-context` hooks. Runs entity resolution, semantic recall, domain identification, turn-reminder injection, and honorific guard. [Source](memory/plugins/turn-context/) |
| `session‑init` (hook) | `message:received` | `~/.openclaw/hooks/session-init` | Generates session context when sessions start or participants change. [Source](memory/hooks/session-init/) |

> **Note:** The old `semantic-recall` and `agent-turn-context` hooks were removed and replaced by the `turn-context` Plugin SDK plugin at `memory/plugins/turn-context/` ([#182](https://github.com/NOVA-Openclaw/nova-mind/issues/182)). The installer removes stale hook directories from `~/.openclaw/hooks/` before installing the plugin.
>
> **Config surface:** `turn-context` accepts a `placement` option (`system-prepend` default | `turn-prepend`) controlling whether the dynamic entity/domain/recall block is returned as `prependSystemContext` (ahead of the base system prompt) or `prependContext` (adjacent to the current turn, to preserve prompt-cache hits) — see `memory/plugins/turn-context/README.md#placement` ([#439](https://github.com/NOVA-Openclaw/nova-mind/issues/439)).

### Cognition Hooks (`cognition/focus/`)

| Hook | Event | Purpose |
|------|-------|---------|
| `db-bootstrap-context` | `agent:bootstrap` | Seed agent sessions with context from `agent_bootstrap_context`, including both same-agent `Focus[<domain>]` subagent spawns (`nova-mind#850`) and dedicated channel-bound `focus-<slug>` route agents (`focus-library`, `focus-research`, `focus-law`, etc. on non-`:subagent:` channel sessions via OpenClaw `RouteBindingSchema`, `nova-mind#718`), pairing the host peer's `AGENT` rows (minus `HEARTBEAT`) with domain-scoped `DOMAIN`/`WORKFLOW` records. See `cognition/focus/bootstrap-context/README.md` and its `hook/HOOK.md` for the full rules. |
| `agent‑config‑sync` | (plugin) | LISTEN/NOTIFY sync of `agents` table → `agents.json` |

### Relationship Hooks (`relationships/`)

No standalone hooks; the entity‑resolver library is integrated into channel plugins (Signal, web, email).

**Hook/Plugin Installation:** The unified installer copies hook directories (`session-init`, `db-bootstrap-context`) to `~/.openclaw/hooks/`. Plugin SDK extensions (`nova-mind-memory`, `memory-extract`, `agent_config_sync`) are built from TypeScript in source and installed with runtime-only dependencies to `~/.openclaw/extensions/<name>/`; `turn-context` and `self-awareness` install to `~/.openclaw/plugins/<name>/` (`confidence-check` is disabled by default per `#342`). All staged `openclaw.json` edits (`_commit_staged_config`, `_nova_mind_memory_config_edit`, and `memory/scripts/enable-hooks.sh`) stage mode-`0600` backups (`install -m 600`), validate via `OPENCLAW_CONFIG_PATH="$cfg" openclaw config validate` before commit (restoring `0600` on failure and deleting the backup immediately on pass, `#860`/`#869`), enforce `chmod 600` (`_enforce_openclaw_config_mode`) across every `openclaw.json` write/restore path even under `umask 0002` (`#869`), and omit retired `agents.defaults.heartbeat` writes (`#841`).

## Installer Architecture

The unified installer (`agent‑install.sh`) is idempotent and declarative:

### Installation Order

1. **Relationships** — entity‑resolver library, certificate authority skill
2. **Memory** — schema (via `pgschema`), hooks, scripts, skills, embeddings
3. **Cognition** — hooks, workflows, bootstrap context, optional `agent_chat` peer-detection/registration (plugin itself owned by `NOVA-Openclaw/agent-chat` as of #579)

### Key Features

- **Hash‑Based File Sync:** Copies only new/changed files; skips identical content
- **Declarative Schema Management (`DB_USER` Pipeline — #597, #743, #756, #765, #1231, #838, #864, #866):** Runs pre-migrations (`database/pre-migrations/*.sql`), declarative renames (`memory/database/renames.json`), and the `pgschema` pipeline strictly as `DB_USER` (`#756`). Before planning, `_resolve_peer_shadowed_relations()` (`PGHOST="${PGHOST:-/var/run/postgresql}"`) runs `database/detect_peer_shadowed.py` against literal-masked `schema.sql`, matching `schema.sql` `TABLE` declarations against target `relkind IN ('f','v')` and `schema.sql` `VIEW` declarations against target `relkind = 'f'` only (`#838` Defect 3, e.g. `ai_model_param_issues` on federation peers while leaving normal local `relkind = 'v'` views managed); `database/inject_peer_shadowed_ignores.py` injects `relkind = 'v'` into `[views]` and `relkind = 'f'` into **both** `[tables]` and `[views]` of the scratch `.pgschemaignore` (seeded from `database/.pgschemaignore-peer` when shadowed relations exist, or `database/.pgschemaignore` otherwise; both static files also exclude superuser-only event-trigger functions `audit_soul_protect_*` and `notify_schema_change` under `[functions]`, and `notify_schema_change()` has been removed from `database/schema.sql`, `#838`). After `pgschema plan --plan-db "$DB_NAME"`, the plan JSON passes through:
  1. **Dependency-aware reorder (`database/plan_reorder.py`, #597, #864, #866):** Parses planned SQL and `PLpgSQL` function bodies with `pglast` (generic AST walk covering CTEs, `UNION`/`INTERSECT`/`EXCEPT` set operations, `RangeFunction`/`LATERAL` calls, `SubLink`/`RangeSubselect` scopes, and all `PLpgSQL_expr` modes with a non-lowercase `LANGUAGE` fallback probe), builds an object-level dependency graph (tables — with non-`DROP` `CreateStmt` provider priority over `AlterTableStmt` and hard `CreateStmt -> AlterTableStmt` edges across transaction/`CONCURRENTLY` barriers — implicit `SERIAL`/`GENERATED ... AS IDENTITY` sequences named via byte-exact PostgreSQL 16 63-byte `makeObjectName`, columns, types, input-only function identities excluding `OUT`/`RETURNS TABLE` columns, multi-overload call fan-out, views, materialized views, `DROP` reverse dependencies, and `COMMENT`/`GRANT`/`REVOKE`/`ALTER OWNER`/`ALTER SEQUENCE`/`SECURITY LABEL` followers), and emits a topologically-sorted plan with iterative Tarjan SCC soft cycle-breaking for mutually-recursive `LANGUAGE plpgsql` functions plus independent raw-AST post-sort invariant verification in `validate_plan_invariants()` (exit codes `2`/`3`/`4` on malformed plan, unparseable SQL, or hard `LANGUAGE sql`/view/table/FK cycle; `null`/empty `groups` pass through unchanged; verified by 6 `tests/test_plan_reorder*.py` suites [`189 passed, 1 skipped`, including zero-table full-`schema.sql` scratch-DB apply] + `19/19` BATS; minor residual edge cases such as `DROP TYPE` `TypeName` defines-edges, star-projected `SELECT *` CTE column tracing, and `OBJECT_KIND_MAP` `SCHEMA`/`DOMAIN`/`EXTENSION`/`MATVIEW` kinds remain tracked in `nova-mind#600`).
  2. **Destructive & non-owned step stripping (`database/strip_destructive.py`, #498, #608, #765, #838):** Strips `DROP` steps, `ALTER DEFAULT PRIVILEGES` `REVOKE`s / foreign-role ADPs, peer-shadowed objects (`--ignore-objects`), and steps targeting existing catalog objects not owned by `DB_USER` (including table-scoped `(schema, table, name)` trigger lookups and `procedure` / `view.comment` / `function.comment` categories, `#838`).
  3. **Superuser & ownership plan gate (`database/plan_check_superuser.py`, #743, #838):** Fails closed before `pgschema apply` if any remaining step requires superuser or targets a non-owned object. Scans literal/comment-masked SQL (`_mask_sql_literals()`) for `CREATE EXTENSION`, `CREATE SERVER`, `CREATE USER MAPPING`, `CREATE EVENT TRIGGER`, `RETURNS event_trigger`, untrusted `LANGUAGE c`/`internal`, and non-`sql`/`plpgsql` `SECURITY DEFINER`; permits trusted-language (`sql`/`plpgsql`) `SECURITY DEFINER` functions/procedures when `owners == []` (on `CREATE`/`CREATE OR REPLACE`) or all existing overloads are owned by `DB_USER` (failing closed when non-owned or offline); allows `CREATE OR REPLACE FUNCTION | PROCEDURE | VIEW` on missing targets; and ownership-gates every `CREATE [OR REPLACE] TRIGGER` via table-scoped `pg_trigger` and parent relation (`relkind IN ('r','p','v','m','f')`) or earlier same-plan `CREATE TABLE | VIEW | MATERIALIZED VIEW`.
  4. **Apply & grant reconciliation (#452, #590, #666, #756, #1231):** Runs `pgschema apply` as `DB_USER`, filters hand-maintained `GRANT`/`REVOKE` lines from `schema.sql` via `database/filter_shadowed_grants.py` (skipping peer-shadowed relations/sequences, owner/self `REVOKE`s, and non-`DB_USER`-owned objects), applies remaining grants as `DB_USER`, and verifies pre/post privilege and protected-object snapshots via `database/grant_reconcile_gate.py`.
- **Schema-Apply Exit-Code Gate (#597, #743, #838):** The installer hard-fails (`exit 1`) on any unrecovered schema-apply-stage error (role/DB bootstrap, pre-migrations, renames, peer-shadowed detection, plan, reorder, strip, superuser/ownership gate, apply, or grant reconciliation/verification) rather than warning and exiting 0.
- **Non-Superuser Schema Execution & First-Install Bootstrap (#624, #659, #661–#664, #756):** `PG_SUPERUSER` is invoked **only** by `_bootstrap_role_and_database()` on first install when the agent role (`$DB_USER`) or database (`$DB_NAME`) does not yet exist (to create the role, database, and `vector` extension, or print out-of-band DBA prep SQL if superuser credentials were not supplied). Once the role and database exist, all schema management runs as `DB_USER` (`#756`): `schema.sql` strips `ALTER DEFAULT PRIVILEGES FOR ROLE nova` at dump time (`#659`); schema-mutating pre-migrations guard with `to_regclass(...) IS NOT NULL` (`#662`) and stage via `/tmp` (`#663`); and the `pgschema` cycle uses a dedicated non-sticky `mktemp -d` scratch directory (`#664`). **Historical note (#667 → resolved by #612):** headless installs previously hit `systemctl --user daemon-reload` inside `_install_pg_notify_listener`, which was removed from `nova-mind` and relocated to `nova-workspace` in `nova-mind#612` (see Postmortem below).
- **Anti-Clobber Schema Manifest (#624):** `database/.schema-manifest.toml` enumerates hand-authored schema objects and properties (`append_run_note(integer, text)` and `roll_d100()` under `[functions]`, `weight numeric DEFAULT 1 NOT NULL,` under `[columns]`, and `SECURITY DEFINER` + `SET search_path = public` assertions on both functions under `[function_security]` — 7 checks total) that the automated dump-and-sync path must never remove. `nova-workspace/scripts/pg-notify-listener.py`'s `sync_schema_to_github()` (relocated from `cognition/scripts/` in `nova-mind#612`) checks manifest patterns against each fresh dump before committing, refusing and reverting the entire dump if any listed object is missing by name. Because the listener does **not** check `SECURITY DEFINER`/`search_path` at sync time, `database/check_schema_manifest.py` runs as a static, DB-connection-free CI backstop (`.github/workflows/ci.yml`) asserting all 7 manifest and `[function_security]` checks against `database/schema.sql`. See `database/schema-reference.md`'s "Schema Sync Safeguards" section.
- **Shared Library Installation:** Installs `pg-env.sh`, `pg_env.py`, `pg-env.ts`, `env-loader.sh`, `env_loader.py`, `embedding_config.py`, and `embedding-config.ts` from `memory/lib/` to `~/.openclaw/lib/` (plus `relationships/lib/entity-resolver/` to `~/.openclaw/lib/entity-resolver/`)
- **Environment‑Aware:** Works for both interactive human installs (`shell‑install.sh`) and pre‑configured agent environments
- **Gateway Integration:** Automatically restarts the OpenClaw gateway after installation (unless `--no‑restart`)
- **Plugin Config Preservation:** Plugin entries written to `openclaw.json` use a merge pattern (`existing // {} * installer_defaults`) so any custom settings configured outside the installer are preserved on reinstall.
- **Idempotent Plugin Directory Installs:** When copying directory entries (e.g., `src/`) into an existing plugin target, the installer removes the target directory first to prevent POSIX `cp -r` nesting (`src/src/`) on subsequent installs.
- **Nova Data Directory:** `NOVA_DIR="$HOME/.local/share/nova"` is declared in the path constants block and is used for `shell-aliases.sh`. The Python venv consumed by motivation scripts is a separate path, `VENV_DIR="$HOME/.local/share/$USER/venv"` (per-Unix-user, not under `NOVA_DIR`).

### Shared Libraries (`memory/lib/`, deployed to `~/.openclaw/lib/`; root `lib/`)

Consolidated into `memory/lib/` in `nova-mind#789` (deployed to `~/.openclaw/lib/` by `agent-install.sh`); repo-root `lib/` holds `agent-chat-peer-detection.sh` (`#579`):

| File | Language | Purpose |
|------|----------|---------|
| `memory/lib/pg-env.sh` | Bash | `load_pg_env()` + `resolve_agent_db()` (`#775`/`#778`) — sets `PG*` environment variables from `~/.openclaw/postgres.json` and resolves hyphen-normalized `<user>_memory` fallback DB names |
| `memory/lib/pg_env.py` | Python | `load_pg_env()` — per-field `section → ENV → postgres.json → defaults` loader for Python scripts |
| `memory/lib/pg-env.ts` | TypeScript | `loadPgEnv()` + `resolveAgentDatabase()` — returns a connection config object read from `~/.openclaw/postgres.json` (section → ENV → config file → defaults); does **not** write to `process.env`, so callers must pass the returned config directly to the `pg.Client`/`pg.Pool` constructor |
| `memory/lib/env-loader.sh` | Bash | `load_openclaw_env` — resolves unset item-map secrets via `nova-op` from `~/.openclaw/scripts/nova-op-item-map.json` (`nova-workspace#309`); fails non-zero on missing `nova-op` or resolution errors |
| `memory/lib/env_loader.py` | Python | `load_openclaw_env(config_path=None, keys=None, timeout_s=15)` — targeted `keys=[...]` `nova-op` secret loader (`#818`) with skip-if-present short-circuit, per-process `(config_path, var)` cache, `PATH` → `$HOME/.local/bin/nova-op` fallback, stderr warning degradation on transient `nova-op` failures, and `RuntimeError` on item-map authoring errors |
| `memory/lib/embedding_config.py` / `embedding-config.ts` | Python / TS | Centralized Ollama `snowflake-arctic-embed2` (1024-dim) loader reading `memory/scripts/embedding-config.json` |
| `memory/lib/source_anchor.py` | Python | Source-anchor helper in `memory/lib/` (in-repo library module) |
| `lib/agent-chat-peer-detection.sh` | Bash | Installer helper probing optional `agent_chat` peer bus presence (`#579`) |

Database‑connected scripts load PostgreSQL connection parameters via `pg-env.*`; DB-only Python scripts (`proactive-recall.py`, `dedup_helper.py`, `confidence_helper.py`, `memory-maintenance.py`) do **not** import `env_loader.py` or invoke `nova-op` (`#818`), whereas `extract_memories.py` resolves `keys=["OPENROUTER_API_KEY"]` on demand. `pg‑env.sh` and `pg_env.py` set `process.env`/`os.environ` `PG*` vars directly; `pg‑env.ts` is read‑only and returns a config object instead (see nova-mind#330, nova-mind#408) — TypeScript callers (e.g. `cognition/metacognition/self-awareness/src/shared/pg-pool.ts`) must pass the returned object to the pool/client constructor rather than relying on ambient env vars.

## Key Design Decisions

### 1. Unified Repository

**Why:** Previously separate repos (`nova‑memory`, `nova‑cognition`, `nova‑relationships`) caused version drift and complex dependency management.

**Outcome:** Single `nova‑mind` repo ensures all five subsystems evolve together, share a common installer, and maintain a consistent database schema.

### 2. PostgreSQL as Single Source of Truth

**Why:** File‑based memory (`MEMORY.md`, daily notes) is ephemeral and not queryable.

**Outcome:** All structured data lives in PostgreSQL with proper indexing, relationships, and transaction safety. Flat files are for working notes only.

### 3. Declarative Schema via `pgschema`

**Why:** Manual `ALTER TABLE` scripts are error‑prone and hard to roll back.

**Outcome:** `pgschema` diffs the desired schema (`schema.sql`) against the live database as `DB_USER` (`#756`); `plan_reorder.py` topologically orders tables (with hard `CreateStmt -> AlterTableStmt` edges and implicit `SERIAL`/`IDENTITY` sequence `defines`), columns, types, SQL/PLpgSQL functions, views, and metadata followers (`#597`/`#864`/`#866`), `strip_destructive.py` strips destructive/non-owned steps, and `plan_check_superuser.py` fails closed on superuser-only or non-owned targets (`#743`/`#838`). **Caveat:** `pgschema` does not manage privileges — `GRANT`/`REVOKE` statements in `schema.sql` are filtered (`filter_shadowed_grants.py`) and applied as `DB_USER` with pre/post privilege verification (`grant_reconcile_gate.py`) in a separate post-apply reconciliation step (`#452`/`#756`).

### 4. LISTEN/NOTIFY for Real‑Time Sync

**Why:** Polling introduces latency; file‑based config requires gateway restarts.

**Outcome:** `agent‑config‑sync` uses PostgreSQL notifications to push config changes instantly, enabling hot‑reload of agent models without restart.

### 5. Local Embeddings with Ollama

**Why:** OpenAI embeddings API costs money and requires internet.

**Outcome:** `snowflake‑arctic‑embed2` (1024‑dim) runs locally via Ollama, eliminating API costs and enabling offline semantic recall.

### 6. Entity‑Based Relationship Graph

**Why:** Flat key‑value stores cannot model complex social networks.

**Outcome:** `entities` + `entity_relationships` + `entity_facts` creates a queryable social graph that supports profile‑based personalization and trust networks.

### 7. Per‑Turn Context Injection

**Why:** Session‑level bootstrap context is too coarse for critical, turn‑specific rules.

**Outcome:** `agent_turn_context` table stores ≤500‑char records injected into **every** agent turn, with priority ordering (UNIVERSAL → GLOBAL → DOMAIN → AGENT).

### 8. Certificate‑Based Web of Trust

**Why:** Platform‑specific identities (Slack ID, Signal UUID) don't transfer across platforms.

**Outcome:** Private CA issues client certificates to agents, enabling persistent, portable identity and trust relationships independent of communication channel.

## Subsystem Dependencies

```
relationships → memory → cognition
```

- **Relationships** depends on `memory/` schema (`entities`, `entity_facts`, `entity_relationships`)
- **Cognition** depends on both `memory/` (shared library) and `relationships/` (`entity_relationships` table)
- **Memory** is the foundation; must be installed first

The installer enforces this order automatically.

## Performance Considerations

- **Session‑Aware Caching:** Entity resolver caches per session (30‑minute TTL) to reduce database load.
- **Embedding Batch Processing:** Embedding scripts run incrementally via cron to avoid overwhelming Ollama.
- **Connection Pooling:** PostgreSQL clients use connection pools sized per-service (`nova-mind-memory` opens lazy per-agent pools via `AgentDbRegistry`, warming configured agents inside `registerService.start()` rather than bare `register(api)` and draining in-flight opens on `closeAll()` / `lifecycle.onDispose` so CLI calls exit in `<5s`, `#869`; `turn-context` and the `entity-resolver` library use `max: 5`; the `self-awareness` metacognition plugin uses `max: 3`).
- **Off-Thread PK-Indexed Sweep & Staggered Maintenance (`#882`):** `nova-mind-memory` Pass 1 scans `openclaw-agent.sqlite` inside a short-lived `node:worker_threads` `Worker` (`15s` timeout, `PRIMARY KEY (session_id, seq DESC)` `.iterate()`, `4 MiB` `event_zstd` cap) and deterministically staggers each peer's default maintenance minute across `03:15–03:55 UTC` (`resolveDefaultMaintenanceCron`), avoiding post-backup `03:00 UTC` cold-cache I/O stampedes and holding gateway `/readyz` latency below `20ms`.
- **Vector Indexes:** `memory_embeddings` uses PostgreSQL `pgvector` indexes for fast similarity search.
- **Turn-Context Plugin Context Budget:** The `turn-context` plugin budgets ~1000 tokens for context injection. High-confidence results (>0.7 threshold) get full content injected; lower-confidence results get a summary only. Configurable via `SEMANTIC_RECALL_TOKEN_BUDGET` and `SEMANTIC_RECALL_HIGH_CONFIDENCE` environment variables.
- **Semantic Recall Priority Weighting:** Both `proactive-recall.py` (`vector_similarity × priority_weight`) and `nova-mind-memory` (`hybrid_relevance × priority_weight`, loaded per agent via `AgentDbRegistry.typePrioritiesFor(agentId)` with a 60s TTL cache and overridden by `openclaw.json` `memory_type_priorities`, `#869`) read weights from the `memory_type_priorities` table (e.g., `journal_entry` 7.00, `workflow` 1.50, and `lesson` 1.30 surface ahead of `entity_fact` 1.00 and `daily_log` 0.90).
- **Ghost Embeddings (⚠️ Partial Coverage):** Orphaned vectors in `memory_embeddings` from deleted source records surface stale information with high confidence. `memory-maintenance.py`'s "Clean orphaned embeddings" phase (`clean_orphaned_embeddings()`) automatically deletes orphans for `source_type IN ('entity_fact', 'entity')` on every run — the original ghost-embedding gap for those two types (#216-adjacent) is closed. However, `memory_embeddings` rows for other source types (`lesson`, `library`, and any other `source_type` used by the chunked-file/research embedding paths) have **no automatic orphan cleanup** and still require manual LEFT JOIN queries to detect. This narrower gap remains the most likely residual class of memory corruption.

## Security Model

- **Database‑Level Access Control:** Each peer agent connects to its own `<peer>_memory` database with its own PostgreSQL user, and same-brain Focus spawns / dedicated `focus-*` route agents share their host peer's role and `<parent>_memory` database (`#718`, `#876`). Hard row-level triggers enforce security and identity invariants (`protect_bootstrap_context_writes_v2()` for peer `SOUL` records, `protect_peer_agent_model_changes()` on peer model columns, `protect_turn_context_writes()` on `agent_turn_context`, and `prevent_locked_project_update()` on locked repo-backed projects), while legacy subagent-only `protect_library_*` / `protect_research_*` write-guard triggers were removed in `nova-mind#810` so domain boundaries on `library_*` and `research_*` follow advisory convention.
- **Certificate‑Based Authentication:** mTLS for agent‑to‑agent communication.
- **Privacy‑Filtered Context:** `session‑init` hook strips sensitive data before injecting context into shared sessions.
- **1Password Integration:** Credentials and access policies stored in 1Password with periodic policy scans.

### Postmortem: 2026-08-17 Schema-Sync Listener Breach (nova-mind#612)

**What happened:** `cognition/scripts/pg-notify-listener.py` — a PostgreSQL
LISTEN/NOTIFY daemon that syncs schema changes to this repo's `main` branch —
was local `nova`-only tooling, but it was committed inside this shared repo
and installed **unconditionally** by `agent-install.sh` on every peer that
ran it. On 2026-08-17, a deploy (`51a5d19`) triggered installs on five
accounts (nova, graybeard, newhart, victoria, nova-staging), each spinning
up an independent listener instance watching its own database connection
and racing to push schema dumps directly to `nova-mind`'s `origin/main`,
bypassing PR/QA review entirely. This corrupted NOVA's live `nova_memory`
database role mid-session and landed three unreviewed commits on `main`
(reverted via PR #609).

**Root cause:** two independent gaps compounded — (1) local-only tooling
was committed in a shared, multi-account-installable repo instead of a
nova-only tooling repo, and (2) the installer had no account gating, so
"install everywhere" was the unconditional default rather than an opt-in.
Neither gap alone would have caused the breach; a shared installer without
the listener present is safe, and a nova-only-gated installer with the
listener present is also safe.

**Fix (nova-mind#612, SE run #717):**
1. The listener, its systemd unit, and its dedicated test suite were
   **removed entirely** from this repo (`cognition/scripts/pg-notify-listener.py`,
   `cognition/systemd/`, `cognition/tests/test_pg_notify_listener_issue_*.py`,
   `conftest.py`; `cognition/scripts/generate-delegation-context.sh` remains)
   along with the `_install_pg_notify_listener` call site in
   `agent-install.sh`.
2. `nova-workspace` (internal nova-only tooling repo, never installed on
   peer accounts) was confirmed as the sole canonical home for the listener,
   plus a **second** listener for `agent_chat` schema sync (the same
   local-only-tooling-in-a-shared-repo pattern also existed in the
   `agent-chat` repo and was fixed the same way — see that repo's
   CHANGELOG).
3. Both relocated listeners now carry an **in-script account guard**
   (`getpass.getuser()` checked against `EXPECTED_USER = "nova"` before any
   DB/git operation) as defense-in-depth, independent of installer gating —
   see `nova-workspace/docs/pg-notify-listener.md` for the full detail.
4. The installer was audited for other local-only tooling riding the same
   unconditional-install pattern; none was found beyond the two listeners
   (nova-mind's and agent-chat's) already covered by this fix.

See `nova-mind` issue #612 for the full incident thread and
`nova-workspace/docs/pg-notify-listener.md` for the current architecture of
the relocated tooling.

### ⚠️ Partial Privacy Coverage: Entity Facts Visibility Enforcement Across Surfaces

The `entity_facts` table declares `visibility` (`public` / `trusted` / `private`) and `privacy_scope` (entity ID allowlist) with supporting indexes (`idx_entity_facts_visibility`, `idx_entity_facts_privacy_scope` GIN). Visibility filtering is **enforced on the memory-slot and group-recall paths**, while direct profile/ad-hoc readers remain unfiltered:

**Enforced today:**
- **`nova-mind-memory` memory-slot plugin (`#430` F1 ruling, 2026-12-05):** Fail-closed audience isolation on `memory_search`, `memory_get`, and `providerRuntime`. `owner-private` and `operator` scopes read the full `memory_embeddings` + `nova_flush_notes` + agent-wide `channel_transcripts`. `conversation` audiences read **only** `entity_facts` with `visibility = 'public'` (plus `visibility = 'trusted'` when `conversation.admitTrustedFacts: true`, default `false`) and their own-session `channel_transcripts`. `private` facts (even with `privacy_scope`), `NULL` visibility, and unmarked `memory_embeddings`/`nova_flush_notes` are excluded, and `memory_get` denies `memory` and `flush_note` paths to conversation audiences.
- **`turn-context` / `proactive-recall.py` (`#168`):** Group-channel recall (`is_group=True`) filters `entity_fact` embeddings to `ef.visibility = 'public'` (non-`entity_fact` rows in `memory_embeddings` are not audience-marked on that path).

**Still unfiltered (residual gap):**
- `entity-resolver` library (`getEntityProfile()` / `getAllEntityFacts()`)
- `session-init` hook (`generate-session-context.sh`)
- Ad-hoc SQL queries run directly by agents
- Per-viewer `privacy_scope` entity-ID allowlist evaluation on `private` facts (conversation session keys carry no verified viewer-entity mapping, so `nova-mind-memory` fails closed on `private` facts rather than guessing)

## Extension Points

### Adding a New Hook or Plugin

**Hook (gateway events):**
1. Create hook directory in appropriate subsystem (`memory/hooks/`, `cognition/focus/`)
2. Include `handler.ts`, `package.json`, and `HOOK.md`
3. The installer will copy it to `~/.openclaw/hooks/` and enable it

**Plugin SDK (rich runtime with parallel hooks):**
1. Create plugin directory in `memory/plugins/<name>/` or `cognition/focus/<name>/`
2. Include `openclaw.plugin.json`, `tsconfig.json`, `package.json`, and TypeScript source under `src/`
3. Wire an installer helper in `agent-install.sh` to build TypeScript in source, install runtime artifacts to `~/.openclaw/extensions/<name>/` (or `~/.openclaw/plugins/<name>/` for legacy plugin paths), and commit validated `openclaw.json` edits via `_commit_staged_config`

### Adding a New Table

1. Edit `database/schema.sql` with `CREATE TABLE IF NOT EXISTS`
2. Run installer (`agent‑install.sh`); `pgschema` will apply the diff
3. Update relevant hooks/scripts to use the new table

### Adding a New Agent Type

1. Insert into `agents` table with model, access details, and `allowed_subagents`
2. `agent‑config‑sync` will automatically propagate to `agents.json`
3. Agents can now be spawned via `sessions_spawn`

## Conclusion

nova‑mind provides a complete, integrated agent mind stack that balances flexibility with consistency. By unifying memory, cognition, and relationships around a single PostgreSQL database (with the dedicated `agent_chat` bus — owned by `NOVA-Openclaw/agent-chat` as of nova-mind#579 — as the one exception, per nova-mind#320) and a declarative installer, it enables sophisticated multi‑agent systems that remember, reason, and relate across sessions and platforms.

> *Semantic threads weave*
> *PostgreSQL anchors time—*
> *Compressed wisdom blooms*
>
> — **Quill**, NOVA's creative writing facet