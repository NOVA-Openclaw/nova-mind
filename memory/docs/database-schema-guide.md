# Database Schema Guide

This guide explains nova-memory's PostgreSQL schema, its access control architecture, and how to effectively work with each table.

## Architecture Overview

Nova-memory uses PostgreSQL with innovative access control patterns designed for multi-agent systems:

1. **Table Comments as Documentation** - Every table has access rules in PostgreSQL comments
2. **Row-Level Locking** - `locked` columns prevent modifications to protected records
3. **Vector Extensions** - pgvector for semantic search capabilities
4. **Hierarchical Relationships** - Parent-child linking across entities, projects, and jobs

## Core Data Model

### People and Relationships

#### entities table
**Purpose:** Central registry of all people, AIs, organizations, and pets

```sql
CREATE TABLE entities (
    id SERIAL PRIMARY KEY,
    name VARCHAR(255) NOT NULL,
    type VARCHAR(50) DEFAULT 'person', -- person, ai, organization, pet, stuffed_animal
    full_name TEXT,
    description TEXT,
    created_at TIMESTAMP DEFAULT NOW(),
    updated_at TIMESTAMP DEFAULT NOW()
);

COMMENT ON TABLE entities IS 'Central entity registry. READ for all agents. WRITE for memory extraction only.';
```

**Key patterns:**
- **name** is the primary identifier (e.g., "druid", "nova", "clawdbot")
- **full_name** for display purposes (e.g., "I)ruid Blackthorne")
- **type** categorizes entity behavior and expectations
- Auto-timestamped for audit trail

**Common queries:**
```sql
-- Find an entity
SELECT * FROM entities WHERE name ILIKE 'druid';

-- List AI entities
SELECT * FROM entities WHERE type = 'ai';

-- Get entity with facts
SELECT e.name, e.full_name, ef.key, ef.value
FROM entities e
LEFT JOIN entity_facts ef ON e.id = ef.entity_id
WHERE e.name = 'druid';
```

#### entity_facts table
**Purpose:** Key-value storage for entity attributes

```sql
CREATE TABLE entity_facts (
    id SERIAL PRIMARY KEY,
    entity_id INT REFERENCES entities(id),
    key VARCHAR(255) NOT NULL,
    value TEXT NOT NULL,
    data JSONB,
    confidence FLOAT DEFAULT 1.0,
    learned_at TIMESTAMP DEFAULT NOW(),
    updated_at TIMESTAMP DEFAULT NOW(),
    visibility VARCHAR(20) DEFAULT 'public',
    privacy_scope INTEGER[],
    extraction_count INTEGER DEFAULT 1,
    last_confirmed_at TIMESTAMPTZ DEFAULT NOW(),
    decay_rate REAL,
    expires TIMESTAMPTZ,
    durability VARCHAR(20) NOT NULL DEFAULT 'long_term',
    category TEXT NOT NULL DEFAULT 'observation'
    -- Illustrative subset only — the live table has grown to 21 columns
    -- (adds visibility_reason, source_channel_transcript_id,
    -- source_channel_session_id, assertion_intent, mutability_class since
    -- this example was written). Do not treat this block as a complete
    -- column list; run `\d entity_facts` or see database/schema-reference.md
    -- for the authoritative current shape.
);
```

**Note:** Source attribution moved to `entity_fact_sources` table. See [schema-reference.md](../../database/schema-reference.md).

**Fact categories:**
- **location:** "San Francisco", "remote"  
- **role:** "founder", "engineer", "designer"
- **preference:** "loves coffee", "vegetarian"
- **contact:** "email@example.com", "@twitter"

**Example usage:**
```sql
-- Add a fact about someone (no `source` column on entity_facts —
-- source attribution goes in entity_fact_sources, see note above)
INSERT INTO entity_facts (entity_id, key, value, category)
SELECT id, 'location', 'Brooklyn', 'observation'
FROM entities WHERE name = 'john';

-- Query preferences
SELECT ef.value FROM entity_facts ef
JOIN entities e ON ef.entity_id = e.id
WHERE e.name = 'druid' AND ef.key = 'preference';
```

#### entity_relationships table
**Purpose:** Model connections between entities

```sql
CREATE TABLE entity_relationships (
    id SERIAL PRIMARY KEY,
    entity_a INT REFERENCES entities(id),
    entity_b INT REFERENCES entities(id),
    relationship VARCHAR(100) NOT NULL, -- friend, colleague, reports_to, member_of
    since TIMESTAMP,
    notes TEXT,
    is_long_distance BOOLEAN DEFAULT FALSE,
    seriousness VARCHAR(20) DEFAULT 'standard'
);
```

**Relationship types:**
- **friend, colleague, mentor** - Personal connections
- **partner, casual** - Romantic/relationship connections  
- **member_of, founder_of** - Group membership
- **collaborates_with** - Working relationships

### Places and Locations

#### places table
**Purpose:** Track locations, venues, networks, and virtual spaces

```sql
CREATE TABLE places (
    id SERIAL PRIMARY KEY,
    name VARCHAR(255) NOT NULL,
    type VARCHAR(50), -- restaurant, city, venue, network, virtual
    location TEXT, -- "Brooklyn, NY", "discord.gg/xyz", "virtual"
    description TEXT,
    created_at TIMESTAMP DEFAULT NOW()
);
```

**Place types:**
- **restaurant, cafe** - Dining locations
- **city, neighborhood** - Geographic areas
- **venue** - Event spaces, offices
- **network** - Discord servers, forums
- **virtual** - Online spaces, games

### Projects and Tasks

#### projects table  
**Purpose:** Track active work with optional Git integration

```sql
CREATE TABLE projects (
    id SERIAL PRIMARY KEY,
    name VARCHAR(255) UNIQUE NOT NULL,
    status VARCHAR(50) DEFAULT 'active', -- active, paused, completed, blocked
    goal TEXT,
    notes TEXT,
    git_config JSONB, -- Git settings for repo-backed projects
    repo_url TEXT, -- Canonical source of truth when locked=true
    locked BOOLEAN DEFAULT FALSE, -- Prevent accidental changes to repo-backed projects
    created_at TIMESTAMP DEFAULT NOW(),
    updated_at TIMESTAMP DEFAULT NOW()
);

COMMENT ON TABLE projects IS 'Project tracking. For repo-backed projects (locked=TRUE), use GitHub for management.';
```

**Project Types:**

| Type | locked | Task Tracking | Details |
|------|--------|---------------|---------|
| **Database-only** | false | tasks table | Full management in nova-memory |
| **Repo-backed** | true | GitHub Issues | Database holds pointer only |

**git_config structure:**
```json
{
  "repo": "owner/repo-name",
  "default_branch": "main", 
  "branch_strategy": "feature-branches",
  "branch_naming": "feature/{description}",
  "commit_style": "conventional-commits",
  "pr_required": true,
  "squash_merge": true
}
```

**Working with locked projects:**
```sql
-- Lock a repo-backed project (prevents accidental changes)
UPDATE projects 
SET repo_url = 'https://github.com/owner/repo', locked = TRUE 
WHERE name = 'nova-memory';

-- To modify locked project (must unlock first)
UPDATE projects SET locked = FALSE WHERE name = 'nova-memory';
UPDATE projects SET goal = 'Updated goal' WHERE name = 'nova-memory';  
UPDATE projects SET locked = TRUE WHERE name = 'nova-memory';
```

### Agent System

#### agents table
**Purpose:** Registry of AI agents for delegation and collaboration

```sql
CREATE TABLE agents (
    id SERIAL PRIMARY KEY,
    name VARCHAR(100) UNIQUE NOT NULL,     -- e.g., 'nova', 'newhart', 'graybeard', 'victoria', 'focus-research'
    description TEXT,
    role VARCHAR(100),                     -- general, coding, research, quick-qa, monitoring
    provider VARCHAR(50),                  -- google, openai, xai, deepseek, moonshot, local (Anthropic removed #1043989)
    model VARCHAR(100),                    -- google/gemini-4-carbon, openai/gpt-6.2-sol
    access_method VARCHAR(50) NOT NULL,    -- openclaw_session, cli, api, browser
    access_details JSONB,                  -- connection info (session_key, cli command, etc.)
    skills TEXT[],                         -- capabilities array
    credential_ref VARCHAR(200),           -- 1Password item reference
    status VARCHAR(20) DEFAULT 'active',   -- active, inactive, suspended, archived
    notes TEXT,
    persistent BOOLEAN DEFAULT TRUE,       -- always-running vs on-demand
    collaborative BOOLEAN DEFAULT FALSE,   -- work WITH vs work FOR
    instantiation_sop VARCHAR(100),        -- SOP name for spawning procedure
    nickname VARCHAR(50),                  -- friendly short name
    instance_type VARCHAR(20) DEFAULT 'subagent', -- subagent or peer
    home_dir VARCHAR(255),                 -- workspace path for peer agents
    unix_user VARCHAR(50),                 -- unix username for peer agents
    config_reasoning TEXT,                 -- why this agent is configured this way
    fallback_model VARCHAR(100),           -- alternative model if primary fails
    context_type TEXT DEFAULT 'persistent', -- ephemeral or persistent
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

COMMENT ON TABLE agents IS 'Agent definitions. READ-ONLY except Newhart (Agent Design/Management domain).';
```

**Agent Categories:**

| Type | persistent | collaborative | Use Case |
|------|------------|---------------|----------|
| **Main Instance** | true | false | Primary assistant (NOVA) |
| **Collaborative Peer** | true | true | Design discussions (Newhart, Graybeard, Victoria) |
| **Task Agent** | false | false | Research, coding tasks |
| **Monitoring Agent** | true | false | System health, alerts |

**Access Methods:**
- **openclaw_session:** Spawn via OpenClaw subagent system
- **cli:** Command-line tools (e.g., `gemini "prompt"`)
- **api:** Direct API endpoints
- **browser:** Web-based interfaces

#### agent_jobs table
**Purpose:** Task coordination with pipeline routing

```sql
CREATE TABLE agent_jobs (
    id SERIAL PRIMARY KEY,
    title VARCHAR(200),
    topic TEXT, -- For message matching/threading
    job_type VARCHAR(50), -- research, creation, review, delegation
    agent_name VARCHAR(50), -- Owner agent
    requester_agent VARCHAR(50), -- Who requested
    parent_job_id INT REFERENCES agent_jobs(id),
    root_job_id INT, -- Original job for pipeline tracing
    status VARCHAR(20) DEFAULT 'pending',
    priority INT DEFAULT 5, -- 1-10
    notify_agents TEXT[], -- Who to notify on completion (fan-out)
    deliverable_path TEXT, -- Output file location
    deliverable_summary TEXT,
    error_message TEXT,
    created_at TIMESTAMP DEFAULT NOW()
);
```

**Pipeline routing example:**
```sql
-- Create job that routes: focus-research → Newhart → NOVA
INSERT INTO agent_jobs (
    agent_name, requester_agent, job_type, title, topic,
    notify_agents
) VALUES (
    'focus-research', 'nova', 'research',
    'Research sustainable materials for Burning Man project',
    'burning man sustainable materials research',
    ARRAY['newhart', 'nova'] -- Fan-out to multiple agents
);
```

### Per-Turn Context Injection

#### agent_turn_context table
**Purpose:** Store short, high-priority context records injected into every agent turn

```sql
CREATE TABLE agent_turn_context (
    id SERIAL PRIMARY KEY,
    context_type TEXT NOT NULL CHECK (context_type IN ('UNIVERSAL', 'GLOBAL', 'DOMAIN', 'AGENT')),
    context_key TEXT NOT NULL,   -- '*' for UNIVERSAL/GLOBAL, domain name, or agent name
    file_key TEXT NOT NULL,      -- unique identifier for this record
    content TEXT NOT NULL CHECK (LENGTH(content) > 0 AND LENGTH(content) <= 500),
    enabled BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (context_type, file_key)
);
```

**Scope priority (UNIVERSAL → GLOBAL → DOMAIN → AGENT):**

| context_type | context_key | Who sees it |
|---|---|---|
| `UNIVERSAL` | `*` | All agents, always |
| `GLOBAL` | `*` | All agents, always |
| `DOMAIN` | domain name | Agents whose domains match via `agent_domains` |
| `AGENT` | agent name | That specific agent only |

**Size limits:**
- **Per record:** 500 characters max (enforced by CHECK constraint)
- **Per agent total:** 2000 characters max (enforced by `get_agent_turn_context()`)

If the budget is exceeded, a visible warning is appended: `⚠️ Turn context truncated — some critical rules may be missing. Alert I)ruid.`

**Related function:**
```sql
-- Get all context for an agent (used by the hook, cached for 5 min)
SELECT content, truncated, records_skipped, total_chars
FROM get_agent_turn_context('nova');
```

**Common queries:**
```sql
-- Add universal turn context (applies to all agents, every turn)
INSERT INTO agent_turn_context (context_type, context_key, file_key, content)
VALUES ('UNIVERSAL', '*', 'MY_RULE', 'Always confirm destructive operations before proceeding.');

-- List all enabled records
SELECT context_type, context_key, file_key, LEFT(content, 80) as preview
FROM agent_turn_context WHERE enabled = true ORDER BY context_type, file_key;

-- Disable a record without deleting it
UPDATE agent_turn_context SET enabled = false WHERE file_key = 'MY_RULE';
```

**Note:** This is separate from `agent_bootstrap_context`, which is injected once at session start. `agent_turn_context` fires on every `message:received` event.

**Migration:** `migrations/065_agent_turn_context.sql`  
**Plugin:** `plugins/turn-context/` — see `src/turn-reminders.ts` for full details.

> **Note:** The old `agent-turn-context` hook was removed and replaced by the turn-context Plugin SDK plugin (#182).

### Knowledge and Learning

#### lessons table
**Purpose:** Store learning from corrections and experience

```sql
CREATE TABLE lessons (
    id SERIAL PRIMARY KEY,
    lesson TEXT NOT NULL,
    context TEXT,
    source VARCHAR(100), -- conversation, observation, correction
    learned_at TIMESTAMP DEFAULT NOW(),
    original_behavior TEXT, -- What went wrong (for corrections)
    correction_source TEXT, -- Who corrected: druid, self, user
    reinforced_at TIMESTAMP, -- Last validation
    confidence FLOAT DEFAULT 1.0, -- Decays over time if unused
    last_referenced TIMESTAMP
);
```

**Confidence decay pattern:**
```sql
-- Run periodically to decay unused lessons
UPDATE lessons 
SET confidence = confidence * 0.95 
WHERE last_referenced < NOW() - INTERVAL '30 days' 
  AND confidence > 0.1;
```

### Library

#### library_works table
**Purpose:** Central storage for all written works — research papers, books, novels, poems, essays, articles, etc.

```sql
CREATE TABLE library_works (
    id SERIAL PRIMARY KEY,
    title TEXT NOT NULL,
    work_type TEXT NOT NULL,        -- paper, book, novel, poem, essay, article, etc.
    publication_date DATE NOT NULL,
    language TEXT NOT NULL DEFAULT 'en',
    summary TEXT NOT NULL,          -- Semantic summary for embedding (200-400 words)
    url TEXT,
    doi TEXT,
    arxiv_id TEXT,
    isbn TEXT,
    external_ids JSONB DEFAULT '{}',
    abstract TEXT,                  -- Original abstract verbatim
    content_text TEXT,              -- Full text (optional)
    insights TEXT NOT NULL,         -- Key takeaways and relevance notes
    subjects TEXT[] NOT NULL DEFAULT '{}',
    notable_quotes TEXT[],          -- 3-10 memorable passages; included in embedding
    publisher TEXT,
    source_path TEXT,
    shared_by TEXT NOT NULL,
    extra_metadata JSONB DEFAULT '{}',
    edition TEXT,                   -- Edition identifier (e.g., "5th Edition"); nullable
    embed BOOLEAN NOT NULL DEFAULT TRUE, -- Whether to include in semantic embedding
    search_vector tsvector,         -- Auto-generated via trigger
    added_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);
```

**Key design patterns:**
- **NOT NULL constraints enforce completeness** — the database rejects records without summary, insights, publication_date, etc.
- **rich embedding per work** — one high-density embedding combining title, authors, summary, notable quotes, and tags; on recall hit the full record is fetched
- **edition field** — nullable; identifies specific editions (e.g., "5th Edition", "2nd Edition")
- **embed flag** — controls whether a work is included in semantic embedding; defaults to `true`
- **Unique index** on `(LOWER(title), COALESCE(edition, ''))` — prevents duplicate records (same title+edition)
- **Partial index** on `embed WHERE embed = true` — optimizes embedding pipeline queries
- **Check constraints** validate summary length (>50 chars), insights length (>20 chars), and work_type values
- **tsvector trigger** auto-generates weighted search vectors (title=A, summary/abstract=B, insights=C, content=D)

#### library_authors table
**Purpose:** Normalized, deduplicated author records

```sql
CREATE TABLE library_authors (
    id SERIAL PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    biography TEXT,
    created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);
```

#### Supporting tables
- **library_work_authors** — Junction linking works to authors with ordering
- **library_tags** / **library_work_tags** — Flexible topic/subject tagging
- **library_work_relationships** — Citations, sequels, responses between works

**Common queries:**
```sql
-- Full-text search
SELECT id, title, ts_rank(search_vector, q) AS rank
FROM library_works, plainto_tsquery('english', 'agent safety') q
WHERE search_vector @@ q ORDER BY rank DESC;

-- Find by subject
SELECT title, work_type FROM library_works WHERE subjects @> ARRAY['AI Safety'];

-- Find by author
SELECT w.title FROM library_works w
JOIN library_work_authors wa ON w.id = wa.work_id
JOIN library_authors a ON wa.author_id = a.id
WHERE a.name ILIKE '%shapira%';
```

See [Library Schema](library-schema.md) for full documentation.

### Memory and Search

#### memory_embeddings table
**Purpose:** Vector embeddings for semantic search

```sql
CREATE TABLE memory_embeddings (
    id SERIAL PRIMARY KEY,
    source_type VARCHAR(50), -- entity_fact, event, lesson, library, research, etc.
    source_id TEXT, -- ID in source table
    content TEXT NOT NULL, -- Text that was embedded
    embedding VECTOR(1024), -- Ollama snowflake-arctic-embed2 dimension (see embedding-config.json)
    embedding_model TEXT, -- 'snowflake-arctic-embed2' provenance (migration 090, #430)
    confidence REAL DEFAULT 1.0,
    last_confirmed_at TIMESTAMPTZ DEFAULT NOW(),
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- Declarative vector & full-text indexes (database/schema.sql + migration 096):
CREATE INDEX idx_memory_embeddings_vector ON memory_embeddings USING ivfflat (embedding vector_cosine_ops);
CREATE INDEX idx_memory_embeddings_content_fts ON memory_embeddings USING gin (to_tsvector('english', content));
CREATE INDEX idx_memory_embeddings_model ON memory_embeddings (embedding_model) WHERE embedding IS NOT NULL;
```

**Semantic search example:**
```sql
-- Find similar content matching the pinned embedding model (#430 AC1)
SELECT source_type, source_id, content,
       1 - (embedding <=> $query_embedding) AS similarity
FROM memory_embeddings
WHERE embedding_model = 'snowflake-arctic-embed2'
ORDER BY embedding <=> $query_embedding
LIMIT 10;
```

#### `nova-mind-memory` companion tables (`#430`, migrations `091–097`)
- **`nova_intents`** (17 cols, migration `091`) — per-agent standing intents (`intent` tool + read-only every-boot import from `openclaw-agent.sqlite`).
- **`nova_maintenance_state`** (5 cols, migration `092`) — durable scheduler and `/dreaming` toggle/cycle state per agent.
- **`nova_reflections`** (15 cols, migrations `093` + `097`) — Pass-3 recurring-theme candidates and reasoning-model review verdicts (`review_status`, `review_model`, `review_pattern`, `review_rationale`, `review_attempts`).
- **`nova_sweep_extraction_queue`** (9 cols, migration `094`) — Pass-1 missed inbound channel transcripts queued for `extract_memories.py` replay.
- **`nova_flush_notes`** (8 cols, migration `095`) — pre-compaction notes written by `memory_flush_save` (`UNIQUE (flush_id)`, `vector(1024)` + GIN FTS).

## Access Control Architecture

Nova-memory implements innovative access control through two mechanisms:

### 1. Table Comments (Documentation-Driven Security)

Every table has a PostgreSQL comment explaining access rules:

```sql
-- View table access rules
SELECT c.relname as table_name, 
       obj_description(c.oid, 'pg_class') as access_rules
FROM pg_class c 
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relkind = 'r' 
ORDER BY c.relname;
```

**Example comments:**
- `agents` → "READ-ONLY for most agents. Modifications via NHR (Newhart) only."
- `projects` → "For repo-backed projects (locked=TRUE), use GitHub for management."

### 2. Row-Level Locks

Tables with `locked` columns prevent modifications via triggers:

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

**Current enforcement scope (`nova-mind#595`, `#801`, `#810`):**
- **Hard trigger-enforced guards:** `protect_bootstrap_context_writes_v2()` (peer `AGENT` `SOUL` rows), `protect_peer_agent_model_changes()` (peer model columns), `protect_turn_context_writes()` (`agent_turn_context`), and `prevent_locked_project_update()` (`projects.locked = TRUE`).
- **Advisory convention (no write-blocking trigger):** `library_*` and `research_*` tables (legacy `protect_library_writes()` / `protect_research_writes()` triggers removed in `nova-mind#810` so host-peer `Focus[Library]` / `Focus[Research]` and `focus-library` / `focus-research` sessions can write directly) and a peer's own / subagents' rows in `agents` (`#801`; Newhart remains consulting architect for new agent designs).

## Common Query Patterns

### Entity Information
```sql
-- Get complete entity profile
SELECT 
    e.name,
    e.full_name,
    e.description,
    json_agg(json_build_object('key', ef.key, 'value', ef.value)) as facts
FROM entities e
LEFT JOIN entity_facts ef ON e.id = ef.entity_id
WHERE e.name = 'druid'
GROUP BY e.id, e.name, e.full_name, e.description;
```

### Project Status
```sql
-- Active projects with task counts
SELECT 
    p.name,
    p.status,
    p.goal,
    CASE WHEN p.locked THEN p.repo_url ELSE 'Database managed' END as source,
    COUNT(t.id) as task_count
FROM projects p
LEFT JOIN tasks t ON p.id = t.project_id
WHERE p.status = 'active'
GROUP BY p.id, p.name, p.status, p.goal, p.locked, p.repo_url;
```

### Agent Capabilities
```sql
-- Find agents with specific skills
SELECT name, description, skills, access_method
FROM agents 
WHERE 'research' = ANY(skills) AND status = 'active';
```

### Recent Activity Timeline
```sql
-- Combined timeline of recent events and lessons
SELECT 'event' as type, event_date, title as description FROM events WHERE event_date > NOW() - INTERVAL '7 days'
UNION ALL
SELECT 'lesson', learned_at::date, lesson FROM lessons WHERE learned_at > NOW() - INTERVAL '7 days'
ORDER BY event_date DESC;
```

## Schema Maintenance

### Regular Maintenance Tasks

```sql
-- Update statistics for query optimization
ANALYZE;

-- Check for unused lessons (low confidence)
SELECT id, lesson, confidence, last_referenced
FROM lessons 
WHERE confidence < 0.3
ORDER BY confidence, last_referenced;

-- Find entities without facts
SELECT e.name, e.type
FROM entities e
LEFT JOIN entity_facts ef ON e.id = ef.entity_id
WHERE ef.id IS NULL;
```

### Index Maintenance

```sql
-- Essential indexes for performance
CREATE INDEX IF NOT EXISTS idx_entities_name ON entities(name);
CREATE INDEX IF NOT EXISTS idx_entities_type ON entities(type);
CREATE INDEX IF NOT EXISTS idx_entity_facts_entity_id ON entity_facts(entity_id);
CREATE INDEX IF NOT EXISTS idx_entity_facts_key ON entity_facts(key);
CREATE INDEX IF NOT EXISTS idx_events_date ON events(event_date);
```

### Data Integrity Checks

```sql
-- Orphaned entity facts
SELECT ef.id, ef.key, ef.value
FROM entity_facts ef
LEFT JOIN entities e ON ef.entity_id = e.id
WHERE e.id IS NULL;

-- Invalid relationships (self-referencing)
SELECT * FROM entity_relationships 
WHERE entity_a = entity_b;

-- Projects with invalid status
SELECT name, status FROM projects 
WHERE status NOT IN ('active', 'paused', 'completed', 'blocked');
```

## Schema Management

Nova-memory uses **declarative schema management** via [`pgschema`](https://github.com/pgplex/pgschema). The root file `database/schema.sql` is the single source of truth. When you run `agent-install.sh`, the schema pipeline executes strictly as `DB_USER` (`#756`):

1. Runs any scripts in `database/pre-migrations/` (data transformations before the diff) and declarative renames in `memory/database/renames.json` (Step 1.5)
2. Detects peer-shadowed FDW views/foreign tables (`database/detect_peer_shadowed.py`, matching `schema.sql` `TABLE`s against target `relkind IN ('f','v')` and `schema.sql` `VIEW`s against target `relkind = 'f'` only, `#1231`/`#838`) and injects ignores into a scratch `.pgschemaignore` (`database/inject_peer_shadowed_ignores.py`, injecting `relkind = 'f'` into both `[tables]` and `[views]`)
3. Calls `pgschema plan` (as `DB_USER`, `--plan-db "$DB_NAME"`) to diff `schema.sql` against the live DB
4. Reorders the plan by dependency (`database/plan_reorder.py`, `#597`, `#864`, `#866`) — a `pglast`-based SQL and `PLpgSQL_expr` topological sort (covering CTEs, set operations, `RangeFunction`/`LATERAL` calls, input-only `RETURNS TABLE`/`OUT` function signatures, multi-overload call fan-out, same-table `CreateStmt -> AlterTableStmt` hard edges with non-`DROP` `CreateStmt` provider priority, implicit `SERIAL`/`GENERATED ... AS IDENTITY` sequence `defines` via byte-exact PostgreSQL 16 63-byte `makeObjectName`, Tarjan SCC soft cycle-breaking for mutually-recursive `LANGUAGE plpgsql` functions, and independent raw-AST self-check parity in `validate_plan_invariants()`) so tables, implicit/explicit sequences, SQL/PLpgSQL functions, views, types, columns, and `GRANT`/`REVOKE`/`COMMENT`/`ALTER OWNER`/`ALTER SEQUENCE` statements never land before the objects they depend on
5. Strips destructive steps, peer-shadowed objects, and existing catalog objects not owned by `DB_USER` (`database/strip_destructive.py`, `#498`/`#765`/`#838`)
6. Runs the fail-closed superuser and ownership gate (`database/plan_check_superuser.py`, `#743`/`#838`), halting on genuine superuser DDL (`CREATE EXTENSION`/`SERVER`/`USER MAPPING`/`EVENT TRIGGER`, `RETURNS event_trigger`, untrusted `LANGUAGE c`/`internal`, non-`sql`/`plpgsql` `SECURITY DEFINER`) or non-owned targets while allowing `DB_USER`-owned `sql`/`plpgsql` `SECURITY DEFINER` functions, `CREATE OR REPLACE FUNCTION|PROCEDURE|VIEW` on missing targets, and `CREATE [OR REPLACE] TRIGGER` on `DB_USER`-owned or same-plan relations
7. Calls `pgschema apply` (as `DB_USER`) and reconciles hand-maintained `GRANT`/`REVOKE` statements via `database/filter_shadowed_grants.py` + `database/grant_reconcile_gate.py` (`#452`/`#756`)

A failure at any of these stages aborts the installer with a nonzero exit code. See `ARCHITECTURE.md#installer-architecture` and `database/schema-reference.md` for full pipeline details.

### Adding or Changing Schema Objects

Edit `database/schema.sql` at the repo root to reflect the desired end state. You do **not** write manual `ALTER TABLE` statements for structural schema updates — `pgschema` generates the necessary DDL automatically.

```sql
-- Example: to add a column, just add it to the CREATE TABLE in database/schema.sql:
-- BEFORE
CREATE TABLE entities (
    id SERIAL PRIMARY KEY,
    name VARCHAR(255) NOT NULL
);

-- AFTER (add avatar_url)
CREATE TABLE entities (
    id SERIAL PRIMARY KEY,
    name VARCHAR(255) NOT NULL,
    avatar_url TEXT
);
```

Then re-run `./agent-install.sh` and `pgschema` will apply the `ALTER TABLE ... ADD COLUMN` for you.

### Data Migration Scripts (pre-migrations)

When a schema change requires a data transformation to happen first (e.g., rename a column with a backfill), place a `.sql` script in **`database/pre-migrations/`** (not the unrelated root-level `pre-migrations/` directory — see below):

```
database/pre-migrations/
└── 001_rename_old_col_to_new.sql
```

Pre-migration scripts run in filename order, **before** `pgschema plan` executes. This ensures the live DB is in the correct state for the declarative diff.

> **Two `pre-migrations` directories exist in this repo — they are not interchangeable.**
> `agent-install.sh` hardcodes `PRE_MIGRATIONS_DIR="$SCRIPT_DIR/database/pre-migrations"`
> and reads **only** that directory. The root-level `pre-migrations/` (see its own
> `pre-migrations/README.md`) holds a separate, point-in-time set of manual data-migration
> scripts from SE Run #27 (portfolio schema cleanup) that are **not** picked up by the
> installer and must be run by hand in the order documented there. New pre-migration
> scripts for schema changes always belong in `database/pre-migrations/`.
>
> **Guard schema-mutating pre-migrations against a fresh, empty DB (nova-mind#662).**
> `database/pre-migrations/` scripts run *before* the base schema apply, so on a genuinely
> fresh first-install DB the tables they reference may not exist yet. A pre-migration that
> mutates an existing table (e.g. backfilling a column, normalizing values) must wrap its
> body in a `to_regclass('public.<table>') IS NOT NULL` existence check so it no-ops cleanly
> on first install instead of failing with `relation does not exist` — see
> `005-backfill-d100-roll-log-announced-at.sql` and `006-lowercase-irc-username-values.sql`
> for the pattern. When `PG_SUPERUSER != DB_USER`, each pre-migration file is also copied to
> a `mktemp`'d `/tmp` path before being handed to the superuser process (nova-mind#663) —
> the agent's `0750` home directory is not traversable by a distinct superuser unix user.

```sql
-- Example pre-migration: rename a column manually, then schema.sql reflects the new name
ALTER TABLE entities RENAME COLUMN old_name TO new_name;
UPDATE entities SET new_name = COALESCE(new_name, 'default') WHERE new_name IS NULL;
```

### Generating the Schema File

The schema file is generated using `pgschema dump`, not `pg_dump`:

```bash
pgschema dump \
  --host localhost --db nova_memory --user nova \
  --schema public > database/schema.sql
```

The raw `pgschema dump` output contains pure DDL — no `OWNER TO`, `GRANT/REVOKE`, `\connect`, or `SET ROLE` directives — which keeps a freshly-generated dump clean and portable across user setups.

**In practice, `database/schema.sql` also contains hand-maintained `GRANT`/`REVOKE` statements** for column- and table-level privileges (e.g., the `motivation_d100`/`d100_roll_log` grants added by issue #444) that are added directly to the file, not produced by `pgschema dump`. **`pgschema plan`/`pgschema apply` silently ignore these privilege statements** — they diff and apply only structural DDL. This means a fresh install running only `pgschema apply` would lose any hand-added grants. To close that gap, `agent-install.sh` runs a **post-apply grant reconciliation step** (`#452`, `#756`, `#1231`): after a successful `pgschema apply`, it extracts every `GRANT`/`REVOKE` line from the staged `schema.sql`, filters out peer-shadowed relations/sequences, owner/self `REVOKE`s, and non-`DB_USER`-owned objects via `database/filter_shadowed_grants.py`, applies the remaining grants as `DB_USER`, and verifies privilege/protected-object invariants via `database/grant_reconcile_gate.py`. If you add a `GRANT`/`REVOKE` statement to `schema.sql`, it will take effect on install via this reconciliation step, not via `pgschema` itself.

> **`ALTER DEFAULT PRIVILEGES` is stripped at dump time (nova-mind#659, phase 1).** `pgschema dump` used to emit `ALTER DEFAULT PRIVILEGES FOR ROLE nova ...` statements hardcoding the production owner role (`nova`) and NOVA's subagent roster as grantees — not portable to another install, and `FOR ROLE nova` requires the executing role to be a superuser or a member of role `nova`, a condition a fresh non-`nova` agent install never satisfies. `nova-workspace/scripts/pg-notify-listener.py`'s `sync_schema_to_github()` (relocated from `cognition/scripts/` in `nova-mind#612`) strips `ALTER DEFAULT PRIVILEGES` (`Type: DEFAULT_PRIVILEGE`) blocks from the in-memory dump buffer before writing `schema.sql`, running before the #624 manifest veto so the veto evaluates the same artifact that gets committed. Plain `GRANT`/`REVOKE` statements (the ones the reconciliation step above depends on) are **not** stripped — only the role-scoped default-privilege statements are removed. This is why most fresh installs no longer need a real PostgreSQL superuser at all; see `agent-install.sh`'s early `PG_SUPERUSER` superuser check (nova-mind#661) for the remaining cases (e.g. `CREATE EXTENSION`) where superuser privilege can still be required.

### Ignoring Objects (`database/.pgschemaignore` & `database/.pgschemaignore-peer`)

Use `database/.pgschemaignore` (and `database/.pgschemaignore-peer` on federation peers, `#608`/`#1231`/`#838`) to exclude unmanaged relations, functions, and triggers from `pgschema`:

- At install time, `database/inject_peer_shadowed_ignores.py` dynamically appends detected peer-shadowed `relkind = 'v'` matches to `[views]` and `relkind = 'f'` (`FOREIGN TABLE`) matches to **both** `[tables]` and `[views]` (`#838`).
- Both static ignore files exclude superuser-only `RETURNS event_trigger` functions (`"audit_soul_protect_*"` and `"notify_schema_change"`, with `notify_schema_change()` removed from `database/schema.sql`, `#838`) under `[functions]`.

```toml
# database/.pgschemaignore (excerpt)
[tables]
patterns = ["temp_*", "pgschema_tmp_*", "*_local"]

[functions]
patterns = ["audit_soul_protect_*", "notify_schema_change"]
```

## Performance Optimization

### Query Optimization

```sql
-- Use proper indexes
EXPLAIN ANALYZE SELECT * FROM entities WHERE name = 'druid';

-- Avoid N+1 queries with joins
SELECT e.name, array_agg(ef.value) as preferences
FROM entities e
JOIN entity_facts ef ON e.id = ef.entity_id
WHERE ef.key = 'preference'
GROUP BY e.id, e.name;
```

### Connection Pooling

For high-load applications, consider PgBouncer:
```ini
# pgbouncer.ini
[databases]
nova_memory = host=localhost dbname=nova_memory

[pgbouncer]
pool_mode = transaction
max_client_conn = 100
default_pool_size = 25
```

**Note for Documentation Team:** The multi-tier memory hierarchy and access control architecture would benefit from **Quill haiku collaboration** to create intuitive metaphors for complex concepts like table-comment-driven security and row-level locking patterns.

## Next Steps

1. **Add vector search:** Implement embedding generation for semantic queries
2. **Set up monitoring:** Track query performance and connection usage  
3. **Implement archiving:** Move old events/lessons to archive tables
4. **Add validation:** Create check constraints for data quality
5. **Security hardening:** Implement proper user roles and permissions

The database schema is designed to grow with your AI assistant's knowledge while maintaining performance and data integrity. Understanding these patterns will help you extend the system effectively.