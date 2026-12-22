# Nova-Memory Documentation

Comprehensive guides for deploying, configuring, and using the nova-memory system.

## Quick Start

New to nova-memory? Start here:

1. **[Deployment and Setup Guide](deployment-setup-guide.md)** - Install from scratch
2. **[Database Schema Guide](database-schema-guide.md)** - Understand the data model
3. **[Memory Extraction Pipeline](memory-extraction-pipeline.md)** - Configure automatic learning
4. **[Semantic Search Guide](semantic-search-guide.md)** - Enable intelligent queries

## Architecture Overview

Nova-memory is a PostgreSQL-based long-term memory system for AI assistants that:

- **Automatically extracts** structured memories from natural language conversations
- **Stores relationships** between entities, events, and facts with confidence tracking
- **Provides semantic search** through vector embeddings and natural language queries
- **Enables inter-agent communication** via database-driven messaging
- **Maintains access control** through innovative table-comment-driven security

```
┌─────────────────────────────────────────────────────────────┐
│                    NOVA-MEMORY SYSTEM                       │
├─────────────────────────────────────────────────────────────┤
│  Natural Language Input                                     │
│       ↓                                                     │
│  Memory Extraction Pipeline (memory-extract + OpenRouter)  │
│       ↓                                                     │
│  PostgreSQL Database (Structured Storage)                  │
│       ↓                                                     │
│  Vector Embeddings (Semantic Search)                       │
│       ↓                                                     │
│  Query Interface (SQL, API, Tools)                         │
└─────────────────────────────────────────────────────────────┘
```

## Documentation Sections

### 🚀 Getting Started
- [Deployment and Setup Guide](deployment-setup-guide.md) - Complete installation and configuration
- [Quick Reference](#quick-reference) - Common commands and queries

### 📊 Core Systems  
- [Database Schema Guide](database-schema-guide.md) - Tables, relationships, and access patterns
- [Database Aliasing Guide](DATABASE-ALIASING.md) - pgbouncer setup for multi-agent database sharing
- [Memory Extraction Pipeline](memory-extraction-pipeline.md) - Automated conversation processing
- [Semantic Search Guide](semantic-search-guide.md) - Vector embeddings and intelligent queries
- [Daily Log Generation](daily-log-generation.md) - Script-generated daily memory log summaries (#397), plus a deterministic completion-log reconcile pass for `work_queue`/`workflow_runs` (see [Completion Log Reconcile](daily-log-generation.md#completion-log-reconcile-nova-mind561), #561)

### 🔧 Advanced Topics
> **Note:** The docs below (Librarian Agent Deployment, Access Control Implementation, Performance Tuning) are referenced here as planned topics but have not been written yet — no corresponding files exist in `memory/docs/`. Treat these as a roadmap note, not working links.
- Librarian Agent Deployment - Specialized memory management agent (not yet written)
- Access Control Implementation - Multi-agent security patterns (not yet written)
- Performance Tuning - Optimization and scaling (not yet written)

### 🛠 Integration
> **Note:** API Reference and Agent Communication Protocols below are also not yet written; only `integration-overview.md` currently exists.
- [OpenClaw Integration](integration-overview.md) - Hooks, plugins, and tools
- API Reference - REST endpoints and client libraries (not yet written; nova-mind is DB-driven, not a REST API)
- Agent Communication Protocols - Inter-agent messaging (not yet written; see `psyche/ARCHITECTURE-agent-chat.md` and `GLOBAL/COMMUNICATION` for current `agent_chat`/`send_agent_message()` documentation)

## Quick Reference

### Common Database Queries

```sql
-- Find an entity and their facts
SELECT e.name, ef.key, ef.value 
FROM entities e 
LEFT JOIN entity_facts ef ON e.id = ef.entity_id 
WHERE e.name ILIKE 'druid';

-- Recent events timeline
SELECT event_date, title FROM events 
WHERE event_date > NOW() - INTERVAL '7 days' 
ORDER BY event_date DESC;

-- Active projects  
SELECT name, status, goal FROM projects 
WHERE status = 'active';

-- Available agents for delegation
SELECT name, role, skills FROM agents 
WHERE status = 'active';
```

### Memory Extraction Commands

There is no standalone CLI script to manually process a single message — inbound extraction runs via the `memory-extract` plugin (`memory/plugins/memory-extract/` → `memory/scripts/extract_memories.py`), while outbound assistant replies (`message_sent`, `#748`) are recorded directly in `channel_transcripts` without invoking `extract_memories.py`.

```bash
# Check extraction/catchup status
tail -f ~/.openclaw/logs/memory-catchup.log
```

### Search Operations

Agent-facing recall (`memory_search`, `memory_get`, `intent`, `memory_flush_save`) and CLI inspection (`openclaw memory status|search|index`) are provided by the **`nova-mind-memory`** memory-slot plugin (`memory/plugins/nova-mind-memory/`, `#430`). Automatic per-turn prompt injection runs through the **`turn-context`** plugin (`memory/plugins/turn-context/` → `proactive-recall.py`).

```bash
# SQL full-text search (direct DB query)
psql -c "
SELECT content FROM memory_embeddings 
WHERE to_tsvector(content) @@ plainto_tsquery('brooklyn pizza');"
```

## System Requirements

| Component | Minimum | Recommended |
|-----------|---------|-------------|
| **RAM** | 2GB | 8GB+ (for embeddings) |
| **Storage** | 10GB | 100GB+ (growing database) |
| **PostgreSQL** | v13+ | v16+ (with pgvector) |
| **CPU** | 2 cores | 4+ cores (parallel processing) |

## Key Features

### 🧠 Intelligent Memory Extraction
- Processes natural language conversations automatically
- Extracts 4 top-level categories: `facts`, `entities`, `events`, `vocabulary` (preferences, opinions, decisions, moods, and routines are all stored as `facts` rows, disambiguated via the `category` field — see `extract_memories.py`'s current extraction template)
- 20-message rolling context window for reference resolution
- Real-time deduplication prevents data corruption

### 🔍 Semantic Search
- Vector embeddings for natural language queries
- Cross-table search across all memory types
- Temporal decay weighting for relevance
- Hybrid search combining semantic and keyword matching

### 👥 Multi-Agent Architecture
- Inter-agent messaging via PostgreSQL NOTIFY/LISTEN
- Task routing and pipeline coordination
- Access control through table comments and row locking
- Agent registry for capability discovery

### 📈 Performance & Scalability
- Optimized indexes for fast queries
- Batch processing for API efficiency  
- Connection pooling support
- Horizontal scaling patterns

## Common Use Cases

### Personal AI Assistant
```bash
# Set up memory extraction for daily conversations
./scripts/memory-catchup.sh  # Process recent chat history
crontab -e  # Schedule automatic extraction
```

### Team Collaboration
```sql
-- Track team members and their expertise
INSERT INTO entities (name, type) VALUES ('alice', 'person');
INSERT INTO entity_facts (entity_id, key, value) 
SELECT id, 'expertise', 'machine learning' 
FROM entities WHERE name = 'alice';
```

### Project Management
```sql
-- Link projects to repositories
UPDATE projects 
SET repo_url = 'https://github.com/team/project', 
    locked = TRUE,
    git_config = '{"branch_strategy": "gitflow", "pr_required": true}'
WHERE name = 'nova-memory';
```

### Research and Learning
Research/library ingestion belongs to the Library domain (served by `Focus[Library]` / `focus-library` as the host peer role; legacy subagent-only `protect_library_*` write-guard triggers were removed in `nova-mind#810`) via the `library_works` table and `media_queue` — there is no `ingest-media.sh` or `search-memories.sh` CLI in this repo. See `memory/docs/library-schema.md`.

## Troubleshooting

### Memory Extraction Issues
1. **Verify the plugin is enabled:** `openclaw plugins list` (and `openclaw memory status` for the memory slot)
2. **Verify cron job for catchup:** `crontab -l | grep memory-catchup`  
3. **Review logs:** `tail -50 ~/.openclaw/logs/memory-catchup.log`
4. **Test database:** `psql -c "SELECT COUNT(*) FROM entities;"`
5. **Check for silently-failed extractions:** failed hook invocations (nonzero exit, timeout, spawn error, or JSON-parse failure — nova-mind#497) are captured as dead-letter rows in `extraction_failures` and can be replayed — see the "Failure Handling" section in [memory-extraction-pipeline.md](memory-extraction-pipeline.md#1a-failure-handling-extraction_failures-dead-letter-table--replay-485).

### Performance Problems
1. **Check indexes:** `ANALYZE; EXPLAIN ANALYZE SELECT ...`
2. **Monitor connections:** `SELECT * FROM pg_stat_activity;`
3. **Update statistics:** `VACUUM ANALYZE;`
4. **Review slow queries:** `SELECT * FROM pg_stat_statements ORDER BY mean_time DESC;`

### Integration Failures
1. **Verify OpenClaw hooks:** `openclaw hooks list`
2. **Test agent communication:** Insert test message in `agent_chat` table
3. **Check database environment variables:** `env | grep '^PG'` (there is no `NOVA_MEMORY*` env var convention — connection config comes from `~/.openclaw/postgres.json` / `PG*` vars, see [database-config.md](database-config.md))
4. **Review plugin logs:** `tail -f ~/.openclaw/logs/plugin-*.log`

## Development Workflow

### Making Schema Changes
```bash
# 1. Edit the declarative schema file — the ROOT database/schema.sql is
#    authoritative (memory/schema/schema.sql, if present, is reference-only —
#    see the "Adding New Extraction Categories" note below).
vim ~/.openclaw/workspace/nova-mind/database/schema.sql

# 2. Preview the plan against your local database (optional)
pgschema plan --host localhost --db nova_memory --user nova \
  --schema public --file database/schema.sql \
  --plan-db nova_memory

# 3. Apply via the installer (plans, reorders via plan_reorder.py, strips/gates non-owned or superuser steps, applies, and reconciles grants)
./agent-install.sh

# 4. Update documentation
vim memory/docs/database-schema-guide.md

# 5. Commit changes
git add database/schema.sql memory/docs/
git commit -m "feat: add new table for feature X"
```

> **Note:** If the change requires a data migration (e.g., column rename + backfill), add a script to `database/pre-migrations/` (repo root — not the historical root `pre-migrations/` directory) or `memory/database/renames.json`. See [database-schema-guide.md](database-schema-guide.md) for details.

### Adding New Extraction Categories
```bash
# 1. Update the extraction prompt (LLM instructions + JSON template)
vim scripts/extract_memories.py

# 2. Add database table if needed
vim ../database/schema.sql   # root schema.sql is authoritative; memory/schema/schema.sql is reference-only

# 3. Test end-to-end by sending a real message through a channel with the
#    memory-extract plugin enabled, then check entity_facts/events for the result

# 4. Update documentation
vim docs/memory-extraction-pipeline.md
```

## Support and Contributing

### Getting Help
- **Issues:** Report bugs and feature requests on GitHub
- **Discussions:** Join the nova-memory community discussions
- **Documentation:** Submit documentation improvements via PR

### Contributing Guidelines
1. **Fork** the repository
2. **Create** a feature branch: `git checkout -b feature/amazing-feature`
3. **Test** your changes thoroughly
4. **Document** new features and changes
5. **Submit** a pull request with clear description

### Code Standards
- **Shell scripts:** Use `shellcheck` for linting
- **SQL:** Follow PostgreSQL conventions, use lowercase with underscores
- **Documentation:** Use clear headings, code examples, and practical use cases
- **Commit messages:** Follow conventional commits format

## Roadmap

### Near Term (Next 3 months)
- [ ] **Performance monitoring dashboard** - Real-time metrics and alerts
- [ ] **Advanced deduplication** - ML-based duplicate detection  
- [ ] **Multi-modal embeddings** - Support for images and audio
- [ ] **Federated search** - Query across multiple nova-memory instances

### Medium Term (Next 6 months)
- [ ] **Graph relationships** - Visualize entity connections
- [ ] **Temporal queries** - "What did I know about X on date Y?"
- [ ] **Confidence learning** - Adaptive confidence scoring
- [ ] **API authentication** - Secure multi-user access

### Long Term (Next year)
- [ ] **Distributed architecture** - Multi-node deployment
- [ ] **Real-time streaming** - Live memory updates
- [ ] **Advanced analytics** - Pattern detection and insights
- [ ] **Integration ecosystem** - Plugins for popular tools

---

## Quick Navigation

- 📚 **[Core Guides](#documentation-sections)** - Essential reading for all users
- 🔧 **[Setup Instructions](deployment-setup-guide.md)** - Get up and running quickly  
- 🧠 **[Memory Pipeline](memory-extraction-pipeline.md)** - Understand automatic learning
- 🔍 **[Search System](semantic-search-guide.md)** - Master intelligent queries
- 📊 **[Database Schema](database-schema-guide.md)** - Learn the data model

**Built with ❤️ by the NOVA-Openclaw team**

*Last updated: February 27, 2026*