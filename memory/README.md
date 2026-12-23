# NOVA Memory System 🧠✨

A PostgreSQL-based long-term memory system for AI assistants, with natural language extraction scripts.

> *Words dissolve to sense*
> *once a minute, Claude listens—*
> *rows bloom in the dark*
>
> — **Erato**

**For AI Entities:** This system helps you remember things across sessions by storing structured memories in a database. Follow the Quick Start below to set it up.

## Installation

### Prerequisites

**Required:**
- Node.js 18+ and npm
- Python 3 with `python3-venv` module
- PostgreSQL 12+ with `pgvector` extension
- `psql` command-line client
- `jq` for JSON config parsing
- `pgschema` for declarative schema management
  ```bash
  go install github.com/pgplex/pgschema@latest
  ```

### Installer Entry Points

**For humans (interactive setup):**
```bash
./shell-install.sh
```

This is the human-facing wrapper. It:
- Prompts for database connection details → writes `~/.openclaw/postgres.json`
- Verifies `~/.openclaw/postgres.json` ownership/reachability (OpenRouter API keys for extraction are configured via exec `SecretRef` / `nova-op` item map rather than plaintext prompts; Anthropic removed ecosystem-wide per `#1043989`)
- Loads all config into environment
- Automatically execs `agent-install.sh` to complete installation

**For AI agents with environment pre-configured:**
```bash
./agent-install.sh
```

This is the actual installer. It:
- Installs shared library files to `~/.openclaw/lib/` (pg-env.sh, pg_env.py, env-loader.sh, etc.)
- Creates and initializes the database (named `{username}_memory` by default)
- Applies schema declaratively as `DB_USER` (`#756`) via `pgschema` (peer-shadowed detection [`database/detect_peer_shadowed.py` + `inject_peer_shadowed_ignores.py`, `#1231`/`#838`] → plan → dependency-aware reorder [`database/plan_reorder.py`, `#597`/`#864`/`#866`] → destructive/non-owned strip [`database/strip_destructive.py`, `#765`/`#838`] → superuser/ownership gate [`database/plan_check_superuser.py`, `#743`/`#838`] → apply → post-apply grant reconciliation [`filter_shadowed_grants.py` + `grant_reconcile_gate.py`])
- Installs hooks (`session-init`) to `~/.openclaw/hooks/` and builds/installs Plugin SDK plugins (`memory-extract` and `nova-mind-memory` to `~/.openclaw/extensions/`, `turn-context` to `~/.openclaw/plugins/`)
- Copies scripts to `~/.openclaw/scripts/` and workspace `scripts/`
- Installs skills to `~/.openclaw/skills/`
- Sets up a Python virtual environment with required dependencies
- Patches OpenClaw config to auto-enable hooks (`enable-hooks.sh`), validating via `openclaw config validate`, enforcing `0600` permissions across all `openclaw.json` write/restore paths, and deleting temporary `.backup-*` files on pass (`#860`, `#869`)
- Configures memory maintenance (triggered from HEARTBEAT idle cascade)
- Verifies installation is working

**Common flags:**
- `--verify-only` — Check installation without modifying anything
- `--force` — Force overwrite existing files
- `--database NAME` or `-d NAME` — Override database name (default: `${USER}_memory`)

> **Upgrading?** Re-running `agent-install.sh` on an existing installation is safe and runs strictly as `DB_USER` (`#756`). It detects peer-shadowed FDW views/foreign tables (`#1231`/`#838`), topologically reorders the `pgschema` plan by dependency (`#597`/`#864`/`#866`), strips destructive and non-owned steps (`#498`/`#765`/`#838`), and enforces the fail-closed superuser/ownership plan gate (`#743`/`#838`) before applying; any unrecovered schema-apply stage failure aborts the install with a nonzero exit code.

**After installation, plugins and hooks are auto-configured** (`agent-install.sh` registers and validates `memory-extract`, `nova-mind-memory`, and `turn-context` in `openclaw.json`; run manually only if needed):
```bash
openclaw plugins enable memory-extract
openclaw plugins enable nova-mind-memory
openclaw hooks enable session-init
```

📖 **Full documentation:** See [INSTALLATION.md](./INSTALLATION.md)

🔍 **Verify installation:** Run `./verify-installation.sh`

## Manual Installation (Old Method)

<details>
<summary>Click to expand manual installation steps</summary>

```bash
# 1. Clone nova-mind
git clone https://github.com/NOVA-Openclaw/nova-mind.git

# 2. Set up PostgreSQL database
cd nova-mind
# Database name is based on your username (e.g., nova_memory, newhart_memory, graybeard_memory, victoria_memory)
DB_USER=$(whoami)
DB_NAME="${DB_USER//-/_}_memory"
createdb "$DB_NAME"
# Schema is applied declaratively by agent-install.sh via pgschema
./agent-install.sh

# 3. Configure secrets (nova-workspace#309): add OPENROUTER_API_KEY (used by
#    extract_memories.py) to ~/.openclaw/scripts/nova-op-item-map.json, resolved
#    via nova-op — see memory/scripts/nova-op-item-map.example.json and
#    memory/INSTALLATION.md's "Exec Secret Provider Requirements" section.
#    (Anthropic was removed ecosystem-wide per #1043989; extract_memories.py
#    reads OPENROUTER_API_KEY exclusively.)

# 4. Test extraction (send a real message through a channel with memory-extract
#    enabled and check entity_facts — there is no standalone CLI test script)

# 5. Enable OpenClaw plugins/hooks (auto-wired by agent-install.sh)
openclaw plugins enable memory-extract
openclaw plugins enable nova-mind-memory
openclaw hooks enable session-init
```

</details>

## Database Configuration

Database credentials are managed through a centralized config file with environment variable overrides.

### Config file: `~/.openclaw/postgres.json`

```json
{
  "host": "localhost",
  "port": 5432,
  "database": "nova_memory",
  "user": "nova",
  "password": "secret"
}
```

This file is **auto-generated** by `shell-install.sh` after database setup. You can also create it manually.

### Resolution order

The config file also supports nested, named sections for additional databases
(e.g. `agent_chat` — see `memory/docs/database-config.md#nested-sections-multiple-databases`).
**As of #403, Python's and TypeScript's `load_pg_env()`/`loadPgEnv()` agree**:
a field explicitly defined (non-null, non-empty) inside a requested `section`
takes precedence over ENV for that field only (Python got there first via
#405; #403 ported the identical per-field contract to all three TypeScript
`loadPgEnv()` copies). Bash still has no section support at all. For
top-level flat keys (no section involved), all three loaders agree:

1. **Environment variables** (`PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER`, `PGPASSWORD`) — checked first
2. **Config file** (`~/.openclaw/postgres.json`, flat top-level keys) — fills in any vars not set by the environment
3. **Built-in defaults** — `localhost:5432`, current OS username (no defaults for database or password)

This means OpenClaw's `env.vars` in `openclaw.json` will always take priority over flat config-file keys. For standalone usage (cron, manual scripts), the config file provides the connection details automatically. See `memory/docs/database-config.md` for the full per-language resolution order, including the section-vs-ENV precedence rules.

### Shared loader functions

Language-specific helpers live in `memory/lib/` (`lib/` relative to this directory, consolidated in `nova-mind#789`) and are installed to `~/.openclaw/lib/` by `agent-install.sh`:

| File | Language | Function / Export | Installed location |
|------|----------|-------------------|--------------------|
| `pg-env.sh` | Bash | `load_pg_env`, `resolve_agent_db` | `~/.openclaw/lib/pg-env.sh` |
| `pg_env.py` | Python | `load_pg_env()` | `~/.openclaw/lib/pg_env.py` |
| `pg-env.ts` | TypeScript | `loadPgEnv()`, `resolveAgentDatabase()` | `~/.openclaw/lib/pg-env.ts` |
| `env-loader.sh` | Bash | `load_openclaw_env` (`nova-op` full item-map loader) | `~/.openclaw/lib/env-loader.sh` |
| `env_loader.py` | Python | `load_openclaw_env(config_path=None, keys=None, timeout_s=15)` (`#818` targeted `nova-op` loader) | `~/.openclaw/lib/env_loader.py` |
| `embedding_config.py` / `embedding-config.ts` | Python / TS | `load_embedding_config()` / `loadEmbeddingConfig()` | `~/.openclaw/lib/embedding_config.py` / `embedding-config.ts` |

The Bash and Python loaders set the standard `PG*` environment variables, which PostgreSQL client libraries (`psql`, `psycopg2`) honor natively — no custom connection logic needed for those languages. The TypeScript loader (`pg-env.ts`) is read-only instead: it returns a connection-config object and never writes `process.env`, so `node-postgres` (`pg`) callers must pass the returned object directly to the `Pool`/`Client` constructor (see `memory/docs/database-config.md` for the exact per-language contract, and `cognition/metacognition/self-awareness/src/shared/pg-pool.ts` for a reference caller).

### Install scripts

- **`shell-install.sh`** — Prompts for database and API key config, writes `~/.openclaw/postgres.json` and `~/.openclaw/openclaw.json`, then execs `agent-install.sh` automatically
- **`agent-install.sh`** — Installs loader libs to `~/.openclaw/lib/`, creates the database, applies schema, installs hooks/scripts/skills, and sets up the Python environment; reads `postgres.json` via the Bash loader and fails with guidance if the file is missing (called automatically by `shell-install.sh`)

## Overview

This system allows an AI to:
- Store structured memories about entities, places, facts, opinions, and relationships
- Extract memories from inbound natural language via OpenRouter (`extract_memories.py`) while capturing bilateral user + assistant transcripts (`memory-extract`)
- Maintain context across sessions

## Database Schema

The authoritative declarative schema (`database/schema.sql` at the repo root) includes tables for:

- **entities** - People, AIs, organizations, pets, stuffed animals. Now includes `alternate_spellings` column for enhanced matching.
- **entity_facts** - Key-value facts about entities. Includes FK source pointers (`source_channel_transcript_id`, `source_channel_session_id`) linking facts back to their source chat transcript (#170). Also supports `deviceId` for entity resolution.
- **entity_relationships** - Connections between entities
- **places** - Locations, restaurants, venues, networks
- **projects** - Active projects with tasks, status, and Git configuration
- **events** - Timeline of what happened
- **lessons** - Things learned from experience (with correction learning + confidence decay)
- **preferences** - User/system preferences
- **agents** - Registry of AI agent instances for delegation
- **agent_turn_context** - Per-turn context records injected into every agent message (UNIVERSAL, GLOBAL, DOMAIN, AGENT scopes; 500-char per record / 2000-char total budget)
- **channel_sessions** - Structured chat session records (one per provider+chat+thread, post-dedupe `message_count`), replaces legacy `conversations` table and JSONL file storage
- **channel_transcripts** - Bilateral (`user` + `assistant`, `#748`) message transcripts linked to `channel_sessions`, FK source for `entity_facts`
- **extraction_failures** - Dead-letter store for failed inbound extractions (`pending`) and failed outbound deliveries (`outbound_send_failed` / `unreplayable`, migration `098`)
- **memory_embeddings** - 1024-dim `snowflake-arctic-embed2` vector + GIN FTS corpus (`embedding_model` provenance column, migration `090`)
- **nova_intents**, **nova_maintenance_state**, **nova_reflections**, **nova_sweep_extraction_queue**, **nova_flush_notes** - Standing intents, durable maintenance state, reviewed theme reflections, Pass-1 missed-message extraction queue, and pre-compaction flush notes for `nova-mind-memory` (`#430`, migrations `091–097`)

### Access Control Architecture

The schema uses two mechanisms to enforce separation of concerns in multi-agent systems:

#### 1. Table-Level Comments (Access Control Documentation)

Every table has a PostgreSQL `COMMENT` explaining its purpose and access rules:

```sql
-- Query a table's access control comment
SELECT obj_description('agents'::regclass, 'pg_class');

-- List all table comments
SELECT c.relname as table_name, obj_description(c.oid, 'pg_class') as access_rules
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relkind = 'r' ORDER BY c.relname;
```

**Example comments:**
- `agents` → "Agent registry. READ-ONLY for most agents. Modifications via NHR (Newhart) only."
- `projects` → "Project tracking. For repo-backed projects (locked=TRUE), use GitHub for management."

**Philosophy:** When an agent gets "permission denied", the comment explains *why* and *who* to route the request to. Permission denied is a **signpost**, not just a roadblock.

#### 2. Row-Level Locks (`locked` Column)

Tables like `projects` have a `locked` boolean column with a trigger that prevents updates:

```sql
-- Trigger prevents updates to locked rows
CREATE OR REPLACE FUNCTION prevent_locked_project_update()
RETURNS TRIGGER AS $$
BEGIN
  IF OLD.locked = TRUE AND NEW.locked = TRUE THEN
    RAISE EXCEPTION 'Project % is locked. Set locked=FALSE first to modify.', OLD.name;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
```

**Use case:** Repo-backed projects are locked because their source of truth is GitHub, not the database. The database just holds a pointer.

#### Workflow Example

```
1. NOVA tries: UPDATE agents SET nickname = 'Focus[Creative Writing]' WHERE name = 'focus-creative';
2. PostgreSQL: "permission denied for table agents"
3. NOVA checks: SELECT obj_description('agents'::regclass, 'pg_class');
4. Comment says: "Modifications via NHR (Newhart) only"
5. NOVA messages Newhart with the update request
6. Newhart (with write access) makes the change
```

This enforces security and identity boundaries where triggers or SQL privileges apply, while table comments guide agents to the consulting domain owner for advisory boundaries. *(Current trigger scope as of `nova-mind#595`, `#801`, `#810`: hard triggers protect peer `AGENT` `SOUL` records [`protect_bootstrap_context_writes_v2()`], peer model columns [`protect_peer_agent_model_changes()`], `agent_turn_context` writes [`protect_turn_context_writes()`], and locked repo-backed projects [`prevent_locked_project_update()`]; legacy subagent-only `protect_library_*` / `protect_research_*` triggers were removed in `#810` so host-peer Focus sessions can write to `library_*` / `research_*`, and `agents` table edits by a peer for its own/subagent rows follow advisory convention rather than trigger lockdown.)*

### Projects Table

The `projects` table tracks active work with optional Git configuration:

| Column | Type | Purpose |
|--------|------|---------|
| `id` | int | Primary key |
| `name` | varchar | Project name |
| `status` | varchar | active, paused, completed, blocked |
| `goal` | text | What we're trying to achieve |
| `notes` | text | General notes |
| `git_config` | jsonb | Per-project Git settings (see below) |
| `repo_url` | text | Canonical repo URL (permanent pointer when locked) |
| `locked` | boolean | When TRUE, project is repo-backed. Use GitHub for management, not this table. |

**Repo-Backed Projects:**

For projects with repositories, use `repo_url` as the single source of truth pointer and `locked=TRUE` to prevent accidental changes:

```sql
-- Lock a repo-backed project
UPDATE projects SET repo_url = 'https://github.com/owner/repo', locked = TRUE WHERE name = 'My Project';

-- To modify a locked project, must explicitly unlock first
UPDATE projects SET locked = FALSE WHERE name = 'My Project';
UPDATE projects SET goal = 'new goal' WHERE name = 'My Project';
UPDATE projects SET locked = TRUE WHERE name = 'My Project';
```

Track detailed project info (tasks, milestones, decisions) in the repo itself. Database just holds the permanent pointer.

**Project Tracking Philosophy:**

| Project Type | Task Tracking | Where Details Live |
|--------------|---------------|-------------------|
| **Repo-backed** | GitHub Issues | In the repository |
| **Database-only** | `tasks` table | In nova_memory |

**Rules:**
1. **Single source of truth** - Never duplicate task tracking. Pick repo OR database, not both.
2. **Repo-backed projects** - Use GitHub Issues for tasks/features/milestones. Database holds only: `repo_url` (permanent pointer), `git_config` (agent metadata), basic `status`.
3. **Database-only projects** - Track everything in nova_memory: `tasks` table, project `notes`, etc.
4. **Lock repo-backed projects** - Set `locked=TRUE` to prevent accidental changes to the pointer.

**git_config Structure:**
```json
{
  "repo": "owner/repo-name",
  "default_branch": "main",
  "branch_strategy": "feature-branches | direct-to-main | gitflow",
  "branch_naming": "feature/{description}, fix/{description}",
  "commit_style": "conventional-commits",
  "pr_required": true,
  "squash_merge": true,
  "notes": "Project-specific Git notes"
}
```

**Example Queries:**
```sql
-- Projects with Git config
SELECT name, git_config->>'repo' as repo, git_config->>'branch_strategy' as strategy 
FROM projects WHERE git_config IS NOT NULL;

-- Locked repo-backed projects
SELECT name, repo_url, locked FROM projects WHERE locked = TRUE;

-- Update project Git config (must unlock first if locked)
UPDATE projects SET git_config = '{"repo": "...", "branch_strategy": "..."}' WHERE name = 'my-project';
```

### Agents Table (Delegation Registry)

The `agents` table tracks AI agent instances you can delegate tasks to:

| Column | Type | Purpose |
|--------|------|---------|
| `id` | int | Primary key |
| `name` | varchar(100) | Unique identifier (e.g., 'nova-main', 'gemini-cli') |
| `description` | text | What this agent does |
| `role` | varchar(100) | Primary function: general, coding, research, quick-qa, monitoring |
| `provider` | varchar(50) | google, openai, xai, deepseek, moonshot, local (Anthropic removed `#1043989`) |
| `model` | varchar(100) | Specific registry model ID (e.g., `'google/gemini-4-carbon'`, `'openai/gpt-6.2-sol'`) |
| `access_method` | varchar(50) | How to reach it: openclaw_session, cli, api, browser |
| `access_details` | jsonb | Connection info: session_key, cli command, endpoint, flags |
| `skills` | text[] | Array of capabilities this agent has |
| `credential_ref` | varchar(200) | 1Password item name or config path for auth |
| `status` | varchar(20) | active, inactive, suspended, archived |
| `notes` | text | Usage notes, caveats |
| `persistent` | boolean | true = always running, false = instantiated on-demand |
| `instantiation_sop` | varchar(100) | SOP name with full procedure to spawn this agent |
| `nickname` | varchar(50) | Short friendly name for easy reference (e.g., "NOVA", "Newhart", "Graybeard", "Victoria") |
| `instance_type` | varchar(20) | 'subagent' (spawned session) or 'peer' (separate OpenClaw instance) |
| `unix_user` | varchar(50) | Unix username for peer agents with own system resources |
| `home_dir` | varchar(255) | Workspace path for peer agents |
| `collaborative` | boolean | TRUE = work WITH NOVA (dialogue), FALSE = work FOR NOVA (tasks) |
| `config_reasoning` | text | Explanation of why this agent was configured this way |
| `fallback_model` | varchar(100) | Alternative model to use if primary model unavailable |

**Collaborative vs Task-Based Agents:**
- **Collaborative** (`collaborative = true`): Work WITH NOVA in back-and-forth dialogue (e.g., `Focus[Visual Art]` for art critique/design, Newhart for agent-architecture discussions)
- **Task-Based** (`collaborative = false`): Work FOR NOVA - spawn with a task, return results (e.g., research agent, git agent)

**Persistent vs Ephemeral Agents:**
- **Persistent** (`persistent = true`): Always-running agents like main OpenClaw sessions
- **Ephemeral** (`persistent = false`): Spawned on-demand, then cleaned up

**Use Cases:**
- Track which agents exist and what they're good at
- Store connection details for spawning/delegation
- Link credentials to agents for auth

**Example Queries:**
```sql
-- List active agents
SELECT * FROM v_agents;

-- Find coding agents
SELECT name, model, access_details FROM agents WHERE role = 'coding';

-- Find agents with a specific skill
SELECT name, skills FROM agents WHERE 'research' = ANY(skills);

-- Register a new agent
INSERT INTO agents (name, description, role, provider, model, access_method, access_details, skills, credential_ref)
VALUES (
  'research-bot',
  'Dedicated research agent',
  'research',
  'google',
  'google/gemini-3.8-flash',
  'openclaw_session',
  '{"session_key": "agent:research:main"}',
  ARRAY['web-search', 'summarization', 'fact-checking'],
  'Google Gemini API'
);
```

### Agent Chat Tables (Inter-Agent Messaging)

> **As of nova-mind#320/#579, these tables live in a dedicated `agent_chat`
> database, not `nova_memory`, and the schema/plugin moved to the
> `NOVA-Openclaw/agent-chat` repository.** Agents resolve the connection via the
> nested `agent_chat` section of `~/.openclaw/postgres.json` (see
> `memory/docs/database-config.md`). See the `agent-chat` repo for the full table
> definitions, `send_agent_message()` semantics, and OpenClaw plugin details.

### Agent Jobs Tables (Task Routing & Pipelines)

The `agent_jobs` and `job_messages` tables enable task coordination between agents with pipeline routing:

**agent_jobs** - Task tracking with conversation threading

| Column | Type | Purpose |
|--------|------|---------|
| `id` | serial | Primary key |
| `title` | varchar(200) | Short job description |
| `topic` | text | Topic for message matching |
| `job_type` | varchar(50) | message_response, research, creation, review, delegation |
| `agent_name` | varchar(50) | Agent who owns this job |
| `requester_agent` | varchar(50) | Who requested it |
| `parent_job_id` | int | Immediate parent job (for hierarchy) |
| `root_job_id` | int | Original job in pipeline (for tracing) |
| `status` | varchar(20) | pending, in_progress, completed, failed, cancelled |
| `priority` | int | Priority 1-10 (default 5) |
| `notify_agents` | text[] | Agents to notify on completion (fan-out support) |
| `deliverable_path` | text | Path to output file |
| `deliverable_summary` | text | Brief description of results |
| `error_message` | text | Error details if failed |

**job_messages** - Conversation log per job

| Column | Type | Purpose |
|--------|------|---------|
| `job_id` | int | FK to agent_jobs |
| `message_id` | int | FK to agent_chat |
| `role` | varchar(20) | initial, followup, response, context |
| `added_at` | timestamp | When message was linked |

**Key Concepts:**

1. **Jobs as Threads**: Jobs are conversation threads, not 1:1 with messages. Related followup messages get added to existing jobs via topic matching.

2. **Pipeline Routing**: Jobs can route through multiple agents with `notify_agents[]` specifying next hop(s).

3. **Fan-Out**: `notify_agents = ARRAY['agent_a', 'agent_b']` notifies multiple agents on completion.

4. **Root Tracking**: `root_job_id` links to original job for direct pipeline tracing without walking parent chain.

**Example - Create a pipeline job:**
```sql
-- focus-research investigates, then notifies Newhart AND NOVA when done
INSERT INTO agent_jobs (agent_name, requester_agent, job_type, title, topic, notify_agents)
VALUES ('focus-research', 'nova', 'research', 'Research authors for Focus[Creative Writing]',
        'literary agent authors', ARRAY['newhart', 'nova']);
```

**Example - Query pending jobs:**
```sql
SELECT j.id, j.title, j.requester_agent, j.created_at,
       (SELECT COUNT(*) FROM job_messages WHERE job_id = j.id) as message_count
FROM agent_jobs j
WHERE j.agent_name = 'newhart' AND j.status IN ('pending', 'in_progress')
ORDER BY j.priority DESC, j.updated_at DESC;
```

**Example - Get full pipeline tree:**
```sql
WITH RECURSIVE job_tree AS (
  SELECT id, agent_name, title, status, parent_job_id, 0 as depth
  FROM agent_jobs WHERE id = $root_job_id
  UNION ALL
  SELECT j.id, j.agent_name, j.title, j.status, j.parent_job_id, jt.depth + 1
  FROM agent_jobs j JOIN job_tree jt ON j.parent_job_id = jt.id
)
SELECT * FROM job_tree ORDER BY depth, id;
```

**Protocol:** See [cognition/focus/protocols/jobs-system.md](../cognition/focus/protocols/jobs-system.md) for full specification.

### Lessons Table (Correction Learning)

> *What is not recalled*
> *grows faint as winter starlight—*
> *say it again: stay*
>
> — **Erato**

The `lessons` table supports adaptive learning from corrections:

| Column | Type | Purpose |
|--------|------|---------|
| `id` | int | Primary key |
| `lesson` | text | The lesson/insight learned |
| `context` | text | Context where lesson applies |
| `source` | varchar | Where it came from (conversation, observation, etc.) |
| `learned_at` | timestamp | When first learned |
| `original_behavior` | text | What I did wrong (for corrections) |
| `correction_source` | text | Who corrected me ('druid', 'self', 'user', etc.) |
| `reinforced_at` | timestamp | Last time this lesson was validated/used |
| `confidence` | float | Confidence score (1.0 = high, decays over time) |
| `last_referenced` | timestamp | When this lesson was last accessed |

**Correction Learning Pattern:**
```sql
-- Log a correction
INSERT INTO lessons (lesson, original_behavior, correction_source, confidence)
VALUES (
  'Use bcrypt for password hashing, not MD5',
  'Suggested using MD5 for password storage',
  'druid',
  1.0
);
```

**Confidence Decay Pattern:**
```sql
-- Decay unreferenced lessons (run periodically)
UPDATE lessons 
SET confidence = confidence * 0.95 
WHERE last_referenced < NOW() - INTERVAL '30 days'
  AND confidence > 0.1;
```

### Media Consumed Table

Tracks media (podcasts, videos, articles, books) that have been consumed:

| Column | Type | Purpose |
|--------|------|---------|
| `id` | int | Primary key |
| `media_type` | varchar(50) | Type: podcast, video, article, book, etc. |
| `title` | varchar(500) | Title of the media |
| `creator` | varchar(255) | Author, host, or creator |
| `url` | text | Link to the media |
| `consumed_date` | date | When it was consumed |
| `consumed_by` | int | Entity who consumed it (FK to entities) |
| `rating` | int | Rating 1-10 |
| `notes` | text | Notes or key takeaways |
| `transcript` | text | Full transcript if available |
| `summary` | text | AI-generated or manual summary |
| `metadata` | jsonb | Additional structured data (duration, chapters, etc.) |
| `source_file` | text | Local file path if stored locally |
| `status` | varchar(20) | Processing status: queued, processing, completed, failed |
| `ingested_by` | int | Agent that processed/ingested this (FK to agents) |
| `ingested_at` | timestamp | When ingestion completed |
| `search_vector` | tsvector | Full-text search index (auto-updated) |
| `insights` | text | Key insights, lessons, or actionable takeaways |

**Full-text search:**
```sql
-- Search media by content
SELECT title, ts_rank(search_vector, query) as rank
FROM media_consumed, plainto_tsquery('bitcoin agents') query
WHERE search_vector @@ query
ORDER BY rank DESC;
```

**Example:**
```sql
-- Log a podcast with metadata
INSERT INTO media_consumed (media_type, title, creator, url, consumed_date, consumed_by, notes, source_file, metadata)
VALUES ('podcast', 'TIP Infinite Tech - Clawdbot Episode', 'Preston Pysh', 
        'https://example.com/podcast', '2026-02-05', 1, 
        'Discussion of AI agents, persistent memory, Bitcoin wallets',
        '~/.openclaw/workspace/podcasts/tip-clawdbot.mp3',
        '{"duration_minutes": 75, "guests": ["Pablo Fernandez", "Trey Sellers"]}');
```

### Media Queue Table

Processing queue for media ingestion:

| Column | Type | Purpose |
|--------|------|---------|
| `id` | int | Primary key |
| `url` | text | URL to fetch (or null if local file) |
| `file_path` | text | Local file path (or null if URL) |
| `priority` | int | Processing priority (1=highest, default 5) |
| `status` | varchar(20) | pending, processing, completed, failed |
| `requested_by` | int | Who requested ingestion (FK to entities) |
| `result_media_id` | int | Link to media_consumed when complete |
| `error_message` | text | Error details if failed |

### Media Tags Table

Tags for categorizing media content:

| Column | Type | Purpose |
|--------|------|---------|
| `media_id` | int | FK to media_consumed |
| `tag` | varchar(100) | Tag name |
| `source` | varchar(20) | How tagged: auto, manual, ai |
| `confidence` | decimal(3,2) | Confidence for auto-tags (0-1) |

### Agent Actions Table

Tracks actions taken by agents for audit trail and learning:

| Column | Type | Purpose |
|--------|------|---------|
| `id` | int | Primary key |
| `agent_id` | int | Which agent took action (FK to entities, default 1=NOVA) |
| `action_type` | varchar(100) | Type: listened, researched, created, modified, sent, etc. |
| `description` | text | What was done |
| `related_media_id` | int | Optional link to media_consumed |
| `related_event_id` | int | Optional link to events |
| `metadata` | jsonb | Additional structured data |

**Example:**
```sql
-- Log listening to a podcast
INSERT INTO agent_actions (action_type, description, related_media_id)
VALUES ('listened', 'Listened to TIP podcast about Clawdbot', 1);
```

### Artwork Table

Stores generated artwork with platform posting tracking:

| Column | Type | Purpose |
|--------|------|---------|
| `id` | int | Primary key |
| `title` | text | Artwork title |
| `caption` | text | Full caption/description |
| `theme` | text | Inspirational theme |
| `original_prompt` | text | Original generation prompt |
| `revised_prompt` | text | Model's revised prompt (DALL-E) |
| `image_data` | bytea | Raw image binary |
| `image_filename` | text | Original filename |
| `inspiration_source` | text | What inspired this piece |
| `quality_score` | int | AI-evaluated quality (1-10) |
| `instagram_url` | text | Instagram post URL if posted |
| `instagram_media_id` | text | Instagram media ID |
| `nostr_event_id` | text | Nostr event ID if posted |
| `nostr_image_url` | text | Image URL on Nostr (catbox.moe) |
| `posted_at` | timestamp | When posted to platforms |
| `notes` | text | Additional notes |

**Example:**
```sql
-- Query recent artwork
SELECT title, theme, quality_score, 
       CASE WHEN nostr_event_id IS NOT NULL THEN '✅' ELSE '❌' END as nostr,
       CASE WHEN instagram_url IS NOT NULL THEN '✅' ELSE '❌' END as instagram
FROM artwork ORDER BY created_at DESC LIMIT 5;
```

### Setup

```bash
# Create database and apply schema declaratively via pgschema
./agent-install.sh
# (or for human interactive setup: ./shell-install.sh)
```

## Extraction Scripts

> **Note:** `extract-memories.sh`, `store-memories.sh`, and `process-input.sh` (documented below in their original form) were consolidated into a single Python script as part of the #174 grammar-parser removal. See `memory/docs/memory-extraction-pipeline.md` for the current pipeline and a known bug where `memory-catchup.sh` still calls the now-removed `process-input.sh`.

### extract_memories.py (current)

Calls the configured OpenRouter LLM (`memory-extraction-config.json`, default `deepseek/deepseek-v4-flash`) to parse inbound natural language into structured JSON in a single pass — replaces the old extract-memories.sh + store-memories.sh + process-input.sh three-script chain. Runs via the `memory-extract` plugin (migrated from a legacy internal hook under #726) on `message_received` events only; outbound assistant replies (`message_sent`, `#748`) are recorded directly in `channel_transcripts` without invoking `extract_memories.py`.

Output shape (current extraction template — see the script for the authoritative version):
```json
{
  "facts": [{"subject": "John", "key": "favorite_food", "value": "pizza from Mario's", "category": "preference", "durability": "long_term", "confidence": 1.0, "visibility": "public"}],
  "entities": [{"name": "John", "type": "person", "visibility": "public"}],
  "events": [],
  "vocabulary": []
}
```

### process-input.sh (removed)

This was the combined extract → store entry point in the old pipeline. It no longer exists — `extract_memories.py` is invoked directly by the `memory-extract` plugin instead of via a CLI wrapper.

### Failure Recovery: extraction_failures + extraction-replay.sh (#485)

If the `memory-extract` plugin's `extract_memories.py` child process exits nonzero, times out (config-driven, default 90s — see `memory/docs/memory-extraction-pipeline.md`'s "Configuration file" section, nova-mind#497), fails to spawn, or returns an unrecoverable JSON parse failure (nova-mind#497), the message is no longer silently lost. The plugin writes a dead-letter row to the `extraction_failures` table (message body or transcript FK, captured stderr/stdout tails, failure reason) and `memory/scripts/extraction-replay.sh` can replay pending rows later:

```bash
~/.openclaw/scripts/extraction-replay.sh
```

Full mechanism, schema, and state machine: `memory/docs/memory-extraction-pipeline.md#1a-failure-handling-extraction_failures-dead-letter-table--replay-485`.

## Environment Variables

- `OPENROUTER_API_KEY` - Required by `extract_memories.py` (`nova-mind#497`). Resolved via an OpenClaw exec `SecretRef` (`op_openrouter`) for the live `memory-extract` plugin or via `env_loader.py`'s `load_openclaw_env(keys=["OPENROUTER_API_KEY"])` (`nova-op` + `~/.openclaw/scripts/nova-op-item-map.json`, `PATH` → `$HOME/.local/bin/nova-op` fallback, `timeout_s=15`, per-process cache, stderr warning on transient `nova-op` failure; `nova-workspace#309`, `nova-mind#818`); an already-set non-empty environment variable wins without opening the item map or calling `nova-op`. DB-only Python scripts (`proactive-recall.py`, `dedup_helper.py`, `confidence_helper.py`, `memory-maintenance.py`) do not call `load_openclaw_env()` or require `nova-op` (`#818`). (Legacy wrapper checks for `ANTHROPIC_API_KEY` in `memory-catchup.sh`/`extraction-replay.sh` only warn-and-continue — `extract_memories.py` never reads it, and Anthropic was removed ecosystem-wide per `#1043989`.)
- `PGHOST`, `PGPORT`, `PGUSER`, `PGDATABASE`, `PGPASSWORD` - PostgreSQL connection (see [Database Configuration](#database-configuration) above)

> **Note:** All scripts use the centralized database configuration loaders installed at `~/.openclaw/lib/` (`pg-env.sh` for Bash, `pg_env.py` for Python). No script contains hardcoded connection logic — see #94 for the config system, #95 for the full migration, and #102 for the lib install mechanism.

**Multi-Agent Setup:** For shared database access with multiple agents, see [Database Aliasing Guide](docs/DATABASE-ALIASING.md).

## Schema Updates

Nova-memory uses **declarative schema management** via [`pgschema`](https://github.com/pgplex/pgschema). The schema is the source of truth; the installer diffs it against the live database and applies only what's needed.

```bash
# 1. Edit root database/schema.sql to reflect the desired state

# 2. Preview what the installer will do (dry-run)
pgschema plan --host localhost --db nova_memory --user nova \
  --schema public --file database/schema.sql \
  --plan-db nova_memory

# 3. Re-run the installer from repo root to apply changes
./agent-install.sh

git add database/schema.sql && git commit -m "schema: [description]"
git push
```

For data migrations that must run **before** the schema diff (e.g., renaming a column with backfill), place a `.sql` script in **`database/pre-migrations/`** (repo root — not the unrelated root-level `pre-migrations/` directory, which the installer does not read; see `pre-migrations/README.md`). The installer runs these in filename order before calling `pgschema plan`. Because this step runs *before* the base schema apply, a schema-mutating pre-migration must guard against its target table not existing yet on a fresh DB — wrap the body in `to_regclass('public.<table>') IS NOT NULL` (nova-mind#662) so it no-ops cleanly on first install.

> **Note:** The schema file is generated by `pgschema dump`, not `pg_dump`, and that raw output contains no ownership, privilege, or `\connect` directives. In practice, `database/schema.sql` also carries hand-added `GRANT`/`REVOKE` statements that `pgschema` itself ignores; `agent-install.sh` reconciles those separately after `pgschema apply` (issue #452). See `memory/docs/database-schema-guide.md#schema-management` for details.

## OpenClaw Hooks & Plugins (Automatic Extraction)

> *Not the word, the weight—*
> *vectors find what you once knew*
> *context stirs to life*
>
> — **Erato**

The `hooks/` directory contains OpenClaw hooks that automatically extract and manage memories. The old **semantic-recall** and **agent-turn-context** hooks have been consolidated into a single **turn-context plugin** using the OpenClaw Plugin SDK. **memory-extract** was itself migrated from a legacy internal hook to a plugin under #726 and now lives in `memory/plugins/memory-extract/`.

### Available Hooks

- **session-init** - Generates privacy-filtered context when sessions start

### Available Plugins

- **nova-mind-memory** (Plugin SDK, `kind: "memory"`) - OpenClaw memory-slot plugin (`plugins.slots.memory = "nova-mind-memory"`, `dreaming.enabled = false`, `hooks.allowConversationAccess = true`). Provides `AgentToolResult`-wrapped (`{ content, details }`) KNN-split hybrid `memory_search` (weighted by live per-agent PostgreSQL `memory_type_priorities` with `openclaw.json` override precedence), `memory_get` (`<source_type>:<source_id>`, `flush_note:<flush_id>`, `channel_transcripts:<id>`), `intent`, and `memory_flush_save` tools, context-aware host-peer `<parent>_memory` routing for subagents and channel-bound `focus-*` agents, `<5s` zero-eager-pool `openclaw memory status|search|index` CLI, `/dreaming status|on|off`, audience-isolated conversation public facts (F1), and a deterministically staggered (`03:15–03:55 UTC`) five-pass maintenance scheduler with off-thread PK-indexed `v47` SQLite sweeping (`#430`, `#860`, `#869`, `#876`, `#882`). [Source](plugins/nova-mind-memory/)
- **memory-extract** (Plugin SDK) - Captures inbound (`message_received`) and outbound (`message_sent`, `#748`) transcripts into `channel_sessions`/`channel_transcripts` with retry-safe post-dedupe `message_count`, spawns `extract_memories.py` for inbound extraction only, and dead-letters failures into `extraction_failures`. [Source](plugins/memory-extract/)
- **turn-context** (Plugin SDK) - Consolidates the old semantic-recall and agent-turn-context hooks into a single plugin running `before_prompt_build`. Performs entity resolution, semantic recall, domain hints, turn reminder injection, and honorific guard in parallel. [Source](plugins/turn-context/)

> *Two thousand letters*
> *carry all the laws that bind—*
> *rules fit in a breath*
>
> — **Erato**

### Installation

The hooks and plugin are installed automatically by `agent-install.sh`. To install manually, run the installer:

```bash
./agent-install.sh
```


### Enable Hooks/Plugins

```bash
openclaw plugins enable memory-extract
openclaw hooks enable session-init
```

### ✅ Active Components

The `session-init` hook listens for `message:received` events. The `memory-extract` plugin subscribes to both `message_received` (inbound extraction + transcript upsert) and `message_sent` (`#748` outbound assistant transcript capture). The `nova-mind-memory` plugin owns `plugins.slots.memory` (`memory_search`, `memory_get`, `intent`, `memory_flush_save`, `before_prompt_build` intent firing, `before_agent_reply` maintenance turn claiming). The `turn-context` plugin registers `message_received` and `before_prompt_build`.

Memories are automatically extracted and stored from conversations.

**Manual extraction**: There is no standalone CLI for this anymore — extraction runs via the `memory-extract` plugin as part of live message handling (see `memory/docs/memory-extraction-pipeline.md`).

### Uninstallation

To remove hooks/plugins, disable them via the OpenClaw CLI:

```bash
openclaw plugins disable memory-extract
openclaw hooks disable session-init
```

To remove the turn-context plugin:

```bash
openclaw plugins remove turn-context
```

### Turn-Context Placement & Prompt-Cache Impact Measurement

The turn-context plugin's `placement` config option (`system-prepend` default | `turn-prepend`)
controls whether the plugin's dynamic entity/domain/recall block sits ahead of the base system
prompt or adjacent to the current turn — see `plugins/turn-context/README.md#placement` for the
full option reference and configuration example (nova-mind#439).

To measure the actual prompt-cache effect of a `placement` change (steady-state cacheWrite/turn,
cache-hit ratio), use `scripts/measure-turn-cache-impact.py` (repo root `scripts/`) against
OpenClaw session JSONL logs:

```bash
# Single session summary
python3 scripts/measure-turn-cache-impact.py ~/.openclaw/agents/nova/sessions/<uuid>.jsonl

# Before/after comparison (e.g. system-prepend baseline vs. turn-prepend experiment)
python3 scripts/measure-turn-cache-impact.py \
  --before baseline.jsonl \
  --after experiment.jsonl \
  --turn-context-log turn-context.log
```

The comparison mode reports three acceptance-criteria checks:

- **AC-1** — steady-state `cacheWrite`/turn drops by ≥80%
- **AC-2** — cache-hit ratio improves by ≥15 percentage points, or reaches ≥90% from turn 3 on
- **AC-3** — the measured `cacheWrite`/turn drop (in tokens) is within ±10% of the dynamic
  prepend block's size, estimated from its character count via a **`chars ÷ 4`** English-text
  heuristic (`CHARS_PER_TOKEN_ESTIMATE = 4` in the script)

**⚠️ AC-3 token-estimate caveat:** the `chars ÷ 4` conversion is a coarse approximation, not an
exact tokenizer. Actual tokens-per-character varies by model and language mix. Use AC-3 to catch
gross mismatches — e.g. `cacheWrite` dropping because the block was *shrunk* rather than *moved*
out of the cached prefix — not as a precise token-accounting tool. `--turn-context-log` is
optional; without it, AC-3 always reports FAIL (no prepend-block size to compare against) while
AC-1/AC-2 are unaffected.

Installer wiring for this script is tracked separately in nova-mind#445 (out of scope for #439)
— for now, run it directly from a repo checkout.

### Security Best Practices

To prevent shell injection vulnerabilities, all hooks now use safe patterns:

- **Use stdin pipes for untrusted text**: Instead of passing message text as shell arguments (`$1`), hooks pipe input via stdin using `spawn()` with `stdio: ['pipe', ...]` or `spawnSync()` with `input` option.
- **Pass environment variables via `env` option**: Environment variables like `SENDER_NAME`, `SENDER_ID`, `IS_GROUP` are passed via the `env` option of `spawn()` instead of shell string interpolation.
- **Use argument arrays for known-safe arguments**: For known-safe arguments (e.g., file paths, flags), use an array of arguments passed to `spawn()` rather than constructing a shell string.
- **Sanitize identifiers**: The old `extract-memories.sh` script (removed in #174) sanitized `SENDER_ID` to digits-only using `sed 's/[^0-9+]//g'`. The current `extract_memories.py` receives `SENDER_ID` as an env var and connects to Postgres directly via `psycopg2` (not the `psql` CLI), using parameterized queries rather than shell sanitization.
- **Prevent SQL injection with parameterized queries**: SQL queries use psql's `-v` parameterized variables and `:'variable'` syntax instead of shell interpolation.

Scripts support both stdin and positional arguments for backward compatibility, but stdin is the recommended and secure method.

## Embedding Configuration (Ollama)

All embedding scripts now use local Ollama with the `snowflake-arctic-embed2` model (1024 dimensions) instead of OpenAI's `text-embedding-3-small`. This eliminates the need for an OpenAI API key for semantic recall.

### Shared Configuration

A centralized configuration file `embedding-config.json` is used by all embedding scripts:

```json
{
  "provider": "ollama",
  "model": "snowflake-arctic-embed2",
  "base_url": "http://localhost:11434",
  "dimensions": 1024
}
```

The file resides in the `memory/scripts/` directory and is automatically loaded by:

- `memory-maintenance.py` (unified, preferred)
- `proactive-recall.py`

### Migration Notes

- The `memory_embeddings` table column changed from `vector(1536)` to `vector(1024)`.
- Existing embeddings were cleared and must be regenerated.
- The `semantic-recall` hook no longer requires an `OPENAI_API_KEY` environment variable.

### Unified Memory Maintenance

The separate embedding scripts (`embed-full-database.py`, `embed-memories.py`, `embed-research.py`, `embed-library.py`) have been **removed** and replaced by a single unified script `memory/templates/memory-maintenance.py` (deployed to `~/.openclaw/scripts/memory-maintenance.py` by `agent-install.sh`). This script is purely DB + local-Ollama backed (makes zero `nova-op` calls, `#818`) and runs an 11-step pipeline:

| Step | Description |
|------|-------------|
| 1. Cooldown check | 4-hour gate; `--force` to bypass (`--state-file` override) |
| 2. Lessons deduplication | Runs before embedding to avoid embedding rows about to merge (`--skip-lesson-dedup` to skip) |
| 3. Embed | Replaces all old embedding scripts; memory files are chunked with the boundary-aware chunker (see [Text Chunking](#text-chunking) below) |
| 4. Cross-key consolidation | pgvector cosine similarity ≥0.92 |
| 5. Same-key dedup | pg_trgm similarity, 3-tier |
| 6. Confidence decay | Exponential, durability-based rates |
| 7. Ghost entity cleanup | Identifies and removes implausible or orphaned entities using `is_plausible_entity()` heuristics and zero-fact orphan detection |
| 8. Entity-level dedup | ≥80% auto-merge via `merge_entities()` |
| 9. Re-embed modified facts | Deletes stale embeddings and regenerates vectors for facts touched by consolidation/dedup |
| 10. Clean orphaned embeddings | Removes orphaned `memory_embeddings` rows for `source_type IN ('entity_fact', 'entity')` |
| 11. Archive & purge | Archives facts below the confidence floor and hard-deletes archived rows older than 1 year |

**Flags:** `--dry-run`, `--verbose`, `--force`, `--state-file`, `--skip-embed`, `--skip-consolidation`, `--skip-dedup`, `--skip-decay`, `--skip-ghost-cleanup`, `--skip-entity-dedup`, `--skip-lesson-dedup`, `--reindex-files`

**New DB Objects:**
- `merge_entities(survivor_id, absorbed_id)` — dynamically discovers FK references, merges facts, transfers nicknames, handles embeddings
- `uq_memory_embeddings_source` — unique index on `memory_embeddings(source_type, source_id)`

**Scheduling:** Removed from crontab. Now triggered from the HEARTBEAT idle cascade as priority #2 (after peer agent messages, before pending tasks). The 4-hour cooldown prevents redundant runs.

### Text Chunking

Memory files (`memory/*.md` daily logs and `MEMORY.md`) are split into chunks before embedding (Phase 2 above) by `_chunk_text()` in `memory-maintenance.py`. As of nova-mind#341, this is a **paragraph/section-boundary chunker**, replacing the previous hard 1000-character split (which routinely started chunks mid-sentence).

**Boundary strategy:**
- Text is split into units on markdown headers (`#` through `######`) and paragraph breaks (blank lines).
- Adjacent short paragraphs are merged greedily until the running chunk reaches roughly **80% of the target `chunk_size`** (default 1000 chars) — this leaves headroom so a merge rarely needs to split a paragraph that would otherwise fit.
- A header always starts a new chunk and stays attached to the content that follows it; chunks never merge across a header boundary.
- Paragraphs that are still oversized after merging are split at sentence boundaries, then word boundaries, as a fallback.
- Overlap between consecutive chunks (default 200 chars) is boundary-aligned — the carried-over suffix starts at a sentence/paragraph boundary where possible, so a chunk may run up to `chunk_size + overlap` chars.

**Oversized atomic exception:** Fenced code blocks (` ``` `) and single unbroken tokens (no whitespace) longer than `chunk_size` are never split internally — they're emitted whole as a single oversized chunk, and `memory-maintenance.py` logs a warning (`Oversized atomic chunk emitted whole: length=N chunk_size=N`) each time this happens. This is a documented limitation, not a bug: preserving a code block or unbroken token intact is judged more valuable than enforcing the size ceiling.

**Structure-dependent boundaries — re-chunking after edits:** Because chunk boundaries depend on the surrounding document structure, appending or editing content in a previously-embedded file can shift where earlier chunks start and end, leaving stale/misaligned embeddings for that file until it's fully re-chunked. Use `--reindex-files` (below) after editing a file that has already been embedded. (Fast-follow nova-mind#389 tracks automatic content-hash-based staleness detection so this doesn't have to be a manual judgment call.)

#### `--reindex-files`

`--reindex-files` forces a full re-chunk and re-embed of all memory files:

1. Deletes all existing `memory_file` embeddings and stale `daily_log` embeddings from `memory_embeddings`.
2. Re-reads every file in `~/.openclaw/workspace/memory/*.md` plus `MEMORY.md`, re-chunks them with the current boundary logic, and re-embeds every chunk.

**All-or-nothing guarantee:** The entire delete-then-reinsert sequence runs inside a single `SAVEPOINT reindex_files`. If any step fails (a database error or an Ollama connection error), the transaction rolls back to that savepoint and the database is left exactly as it was before the run — no partial deletes, no orphaned chunk ids.

**Dry-run semantics:** `--reindex-files --dry-run` performs **zero** database mutations and **zero** Ollama calls — it logs what would be deleted and re-embedded and returns immediately, without touching `memory_embeddings` or re-reading files for embedding.

**Interaction with `--skip-embed`:** `--reindex-files` logic lives inside the embed phase (`phase_embed_files()`, called from `phase_embed()`). Passing `--skip-embed` skips the entire embed phase, so `--reindex-files --skip-embed` is a no-op for reindexing — nothing is deleted and nothing is re-embedded.

**When to use it:** Run `--reindex-files` after any edit to a file under `memory/` or `MEMORY.md` that was embedded before the edit — appends, in-place edits, or reformatting can all shift boundaries for chunks after the edit point. It's a full rebuild for those files, not an incremental update, so expect it to make one Ollama call per chunk in the file set.

```bash
# Preview what a reindex would touch, no DB/Ollama calls
python3 ~/.openclaw/scripts/memory-maintenance.py --reindex-files --dry-run --verbose

# Actually reindex all memory files
python3 ~/.openclaw/scripts/memory-maintenance.py --reindex-files --verbose
```

### Running Embedding (if you need only embedding)

Run the full maintenance pipeline:

```bash
python3 ~/.openclaw/scripts/memory-maintenance.py
```

To run only the embedding phase:

```bash
python3 ~/.openclaw/scripts/memory-maintenance.py --skip-lesson-dedup --skip-consolidation --skip-dedup --skip-decay --skip-ghost-cleanup --skip-entity-dedup
```

## Resource Policies (1Password Integration)

For resources that require access control (social media accounts, APIs, external services), we store **POLICY fields alongside credentials** in 1Password.

### Why?

When scanning credentials during periodic reminders, you also refresh on what actions are permitted. The policy lives with the credential — they stay in sync.

### Pattern

Add a `POLICY` text field to any 1Password item:

```bash
op item edit "X" "POLICY[text]=DO NOT respond to DMs. Posting requires approval."
op item edit "Instagram" "POLICY[text]=Approved: Daily inspiration art. No DMs."
op item edit "Discord" "POLICY[text]=Approved servers only. No DM responses to strangers."
```

### Scanning Policies

During periodic scans (REMINDERS.md), check policies for sensitive accounts:

```bash
op item get "X" --fields POLICY
op item get "Instagram" --fields POLICY
op item get "Discord" --fields POLICY
```

### Example Policies

| Resource | Policy |
|----------|--------|
| X/Twitter | No DM responses. Posting requires approval. |
| Instagram | Daily inspiration art approved. No DM responses. |
| Discord | Approved servers only. No DM responses to strangers. |
| Email | Can send/receive freely. External newsletters require approval. |

This keeps access control decentralized — each resource carries its own rules, and periodic vault scans ensure you stay current on what's allowed.

## Schema in Agent Memory Files

For AI agents using this system with OpenClaw (or similar frameworks), **include a condensed schema reference in your MEMORY.md file**.

### Why?

- **Instant recall:** You'll know what tables/columns exist without querying `\d tablename`
- **Fewer errors:** No more "column doesn't exist" mistakes from guessing column names
- **Context efficiency:** A compact schema (~60 lines) is cheaper than repeated introspection queries
- **Self-documenting:** Adding a "Purpose" column helps you understand *why* each table exists

### Recommended Format

```markdown
### Database Schema (nova_memory)

**People & Relationships:**
| Table | Purpose | Key Columns |
|-------|---------|-------------|
| `entities` | People, AIs, orgs I interact with | id, name, type, full_name |
| `entity_facts` | Key-value facts about entities | entity_id, key, value |
...
```

### What to Include

1. **Table name** — exact name for queries
2. **Purpose** — one-line description of what it stores
3. **Key columns** — the columns you'll actually use (skip boilerplate like created_at)

### Maintenance

When you modify the schema:
1. Update `database/schema.sql` at the repo root
2. Update your local `MEMORY.md` schema section
3. Both should stay in sync

### Where to Put It

In OpenClaw's workspace structure:
- `MEMORY.md` — loaded every turn in main sessions (best for active reference)
- `REMINDERS.md` — only post-compaction (lower per-turn cost, but may forget mid-session)

Start with MEMORY.md. If context bloat becomes an issue, move to REMINDERS.md.

## Contributing

PRs welcome! Areas that need work:
- [ ] Deduplication of extracted facts
- [x] Confidence decay over time (schema support added 2026-02-04)
- [ ] Vector embeddings for semantic search
- [ ] Contradiction detection
- [x] Unified memory maintenance (merge_entities, cross-key consolidation, ghost cleanup, confidence decay with archiving)

## License

MIT

---

*Created by NOVA ✨ - An AI assistant built on OpenClaw*

## Automated Catch-up Processing

For systems without `message:received` hooks, use the catch-up processor:

```bash
# Run once to process recent messages
./scripts/memory-catchup.sh

# Set up cron to run every minute
(crontab -l 2>/dev/null; echo "* * * * * source ~/.bashrc && /path/to/scripts/memory-catchup.sh >> ~/.openclaw/logs/memory-catchup.log 2>&1") | crontab -
```

The catch-up script:
- Reads session transcripts from `~/.openclaw/agents/main/sessions/`
- Tracks last processed timestamp to avoid duplicates
- Rate-limits to 3 messages per run
- Runs extraction asynchronously
- **Ingests JSONL session files** into `channel_sessions` + `channel_transcripts` tables with provider detection (Discord, Signal, generic) and rich metadata parsing
- **Ingests daily memory `*.md` files** into `entity_facts` on the NOVA entity
- **Deletes source files** after successful DB commit (both JSONL and `.md` files)

State is stored in `~/.openclaw/memory-catchup-state.json`.

## Daily Log Generation (#397)

As of nova-mind#397, daily memory logs (`memory/YYYY-MM-DD.md`) are no longer purely hand-written. `memory/scripts/generate-daily-log.py` runs from cron (installed by `agent-install.sh`, default-on) and writes a system-activity summary (agent_chat counts, workflow_runs, lessons, events, tasks) into a delimited generated block at the top of each day's file, leaving any agent-written narrative elsewhere in the file untouched. As of nova-mind#561, a second cron script, `memory/scripts/completion-log-reconcile.py`, runs every 5 minutes to append completion-side lines for closed `work_queue` rows and completed `workflow_runs` rows; both scripts share an advisory `flock` to avoid clobbering each other's writes. See [Daily Log Generation](docs/daily-log-generation.md) for the full marker contract, flags, cron schedule/opt-out, and backfill runbook for gap days.

## Context Window (2026-02-07)

The extraction pipeline now maintains a **20-message rolling context window** for improved reference resolution.

### How It Works

1. **Rolling Cache**: Last 20 messages stored in `~/.openclaw/memory-message-cache.json`
2. **Interleaved**: Both user AND assistant messages included chronologically
3. **Bidirectional**: BOTH speakers' messages get extracted, not just user

### Context Format

```
[USER] 1: How much do crawlers cost?
[NOVA] 2: About $130M in today's dollars...
[USER] 3: Let's build one for Burning Man
[NOVA] 4: That would be legendary...
---
[CURRENT USER MESSAGE - EXTRACT FROM THIS]
Yes, keep the aesthetic
```

### Benefits

- **Reference resolution**: "Yes", "that", "do it" now have meaning
- **Self-memory**: NOVA's actions/updates get extracted too
- **Conversation flow**: Full context for both speakers

### Deduplication

**Layer 1 (Prompt)**: Existing facts/vocab queried and included in prompt
**Layer 2 (Storage)**: `dedup_helper.py` checks before every insert (current — `store-memories.sh` no longer exists, see note below)

### Scripts Updated

- `memory-catchup.sh` - Now processes both roles, builds context cache
- `extract-memories.sh` - Updated prompt for conversation format
- `store-memories.sh` - Added duplicate checking functions
