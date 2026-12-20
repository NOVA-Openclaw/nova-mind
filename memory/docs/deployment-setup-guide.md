# Deployment and Setup Guide

This guide walks through setting up nova-memory from scratch, including database installation, configuration, and integration with OpenClaw.

## Prerequisites

### System Requirements

**Minimum:**
- Ubuntu 20.04+ or similar Linux distribution
- 2GB RAM (4GB recommended)
- 10GB free disk space
- Internet connection for API access

**Recommended for production:**
- 8GB+ RAM for vector embeddings
- SSD storage for database performance
- Separate database server for multi-agent systems

### Required Software

```bash
# Update system packages
sudo apt update && sudo apt upgrade -y

# Install core dependencies
sudo apt install -y \
    postgresql postgresql-contrib \
    postgresql-client \
    curl wget git \
    jq bc \
    python3 python3-pip \
    build-essential \
    golang-go        # Required for pgschema install

# Install Node.js (for OpenClaw)
curl -fsSL https://deb.nodesource.com/setup_18.x | sudo -E bash -
sudo apt install -y nodejs

# Install pgschema (declarative schema management — required by agent-install.sh)
go install github.com/pgplex/pgschema@latest
# Ensure ~/go/bin is in PATH:
export PATH="$PATH:$HOME/go/bin"
```

## Database Setup

### 1. PostgreSQL Installation and Configuration

```bash
# Start and enable PostgreSQL
sudo systemctl start postgresql
sudo systemctl enable postgresql

# Set password for postgres user
sudo -u postgres psql -c "ALTER USER postgres PASSWORD 'secure_password';"

# Create your OS user's database (database name follows the pattern ${USER}_memory)
DB_USER=$(whoami)
DB_NAME="${DB_USER//-/_}_memory"
sudo -u postgres createuser "$DB_USER" --createdb --login
sudo -u postgres createdb "$DB_NAME" --owner="$DB_USER"
```

### 2. Install pgvector Extension

```bash
# Install pgvector for vector embeddings
sudo apt install -y postgresql-16-pgvector

# Or build from source if not available in package manager
git clone --branch v0.5.1 https://github.com/pgvector/pgvector.git
cd pgvector
make
sudo make install
```

### 3. Database Configuration

Edit PostgreSQL configuration for optimal performance:

```bash
sudo nano /etc/postgresql/16/main/postgresql.conf
```

**Key settings:**
```ini
# Memory settings
shared_buffers = 256MB
work_mem = 4MB
maintenance_work_mem = 64MB

# Connection settings  
max_connections = 100
listen_addresses = 'localhost'

# Enable logging for debugging
log_statement = 'all'  # Remove in production
log_line_prefix = '%t [%p]: [%l-1] user=%u,db=%d,app=%a,client=%h '
```

Restart PostgreSQL:
```bash
sudo systemctl restart postgresql
```

### 4. Apply Schema

```bash
# Clone unified nova-mind repository
git clone https://github.com/NOVA-Openclaw/nova-mind.git ~/.openclaw/workspace/nova-mind
cd ~/.openclaw/workspace/nova-mind

# Run the installer (handles schema application, hooks, and config)
./shell-install.sh    # Interactive: prompts for DB details and API keys, then execs agent-install.sh
                      # Exits immediately (non-zero) if config is missing and stdin is not a TTY
# OR
./agent-install.sh    # Non-interactive: reads ~/.openclaw/postgres.json directly (no prompts)
```

### Installer Step Order

The installer runs these steps in order (once the agent role and database exist, every schema stage executes strictly as `DB_USER` per `#756`):

| Step | What happens |
|------|-------------|
| **Role/DB bootstrap & credential check (`#756`)** | Verifies `DB_USER` connectivity; invokes `PG_SUPERUSER` **only** on first install when `$DB_USER` or `$DB_NAME` does not yet exist (to create the role, database, and `vector` extension, or print out-of-band DBA prep SQL). |
| **Pre-migrations (`#662`, `#663`)** | Runs `*.sql` files in `database/pre-migrations/` (repo root, staged via `/tmp`, as `DB_USER` — not the unrelated root-level `pre-migrations/` directory). Schema-mutating pre-migrations guard with `to_regclass(...) IS NOT NULL` so they no-op on a fresh empty DB. |
| **Step 1.5 (`renames.json`)** | Reads `memory/database/renames.json` and applies column/table renames idempotently via `ALTER TABLE … RENAME COLUMN` as `DB_USER`. |
| **Peer-shadowed detection & ignore injection (`#1231`, `#838`)** | `_resolve_peer_shadowed_relations()` (`PGHOST="${PGHOST:-/var/run/postgresql}"`) runs `database/detect_peer_shadowed.py` (matching `schema.sql` `TABLE`s against target `relkind IN ('f','v')` and `schema.sql` `VIEW`s against target `relkind = 'f'` only), copies `.pgschemaignore-peer` or `.pgschemaignore` into a non-sticky `mktemp -d` scratch dir (`#664`), and injects `relkind = 'v'` into `[views]` and `relkind = 'f'` into **both** `[tables]` and `[views]` via `database/inject_peer_shadowed_ignores.py`. |
| **`pgschema plan`** | Diffs `database/schema.sql` against `--plan-db "$DB_NAME"` as `DB_USER`. Static `[functions]` exclusions in `.pgschemaignore*` keep superuser event-trigger functions (`audit_soul_protect_*`, `notify_schema_change`) out of the plan (`#838`). |
| **Plan reorder (`#597`, `#864`, `#866`)** | Runs `database/plan_reorder.py` (`pglast` SQL + `PLpgSQL_expr` topological sort covering CTEs, set operations, `RangeFunction`/`LATERAL`, input-only `RETURNS TABLE`/`OUT` signatures, multi-overload fan-out, same-table `CreateStmt -> AlterTableStmt` hard edges + non-`DROP` `CreateStmt` provider priority, implicit `SERIAL`/`GENERATED ... AS IDENTITY` sequence `defines` via byte-exact PG 16 63-byte `makeObjectName`, Tarjan SCC soft cycle-breaking for `LANGUAGE plpgsql` mutual recursion, and raw-AST self-check parity in `validate_plan_invariants()`) so tables, implicit/explicit sequences, functions, views, columns, types, and `GRANT`/`REVOKE`/`COMMENT`/`ALTER OWNER`/`ALTER SEQUENCE` followers never land before their dependencies (`#597`, `#447`, `#392`, `#864`, `#866`). |
| **Destructive & non-owned strip (`#498`, `#765`, `#838`)** | Runs `database/strip_destructive.py` to strip `DROP` steps, ADP `REVOKE`s, peer-shadowed objects (`--ignore-objects`), and steps targeting existing objects not owned by `DB_USER` (with table-scoped trigger and `procedure` / `view.comment` / `function.comment` resolution). |
| **Superuser & ownership gate (`#743`, `#838`)** | Runs `database/plan_check_superuser.py` on literal/comment-masked SQL: fails closed on true superuser DDL (`CREATE EXTENSION`/`SERVER`/`USER MAPPING`/`EVENT TRIGGER`, `RETURNS event_trigger`, untrusted `LANGUAGE c`/`internal`, non-`sql`/`plpgsql` `SECURITY DEFINER`) or non-owned targets; allows `DB_USER`-owned `sql`/`plpgsql` `SECURITY DEFINER` functions, `CREATE OR REPLACE FUNCTION|PROCEDURE|VIEW` on missing targets, and `CREATE [OR REPLACE] TRIGGER` on `DB_USER`-owned or same-plan relations. |
| **`pgschema apply` & grant reconciliation (`#452`, `#756`, `#1231`)** | Applies the gated plan as `DB_USER`, filters `GRANT`/`REVOKE` statements from `schema.sql` via `database/filter_shadowed_grants.py`, executes remaining grants as `DB_USER`, and verifies privilege/protected-object snapshots via `database/grant_reconcile_gate.py`. |

**Exit-code behavior (`#597`, `#743`, `#838`, `#864`, `#866`):** a failure at any of these stages — role/DB bootstrap, pre-migrations, renames, peer-shadowed detection, plan, reorder, strip, superuser/ownership gate, apply, or post-apply grant reconciliation — aborts the installer with a nonzero exit code.

> **Post-schema plugin migrations (`#430`, `#860`):** After `pgschema apply` and post-apply grant reconciliation, `_install_nova_mind_memory_plugin` executes `memory/plugins/nova-mind-memory/database/migrations/090..098.sql` in autocommit `psql -f` mode. (Historical note: the `#667` headless `systemctl --user daemon-reload` failure was resolved when `_install_pg_notify_listener` was removed from `nova-mind` and relocated to `nova-workspace` in `nova-mind#612`.)

**When you update the schema with renames:** Add an entry to `memory/database/renames.json` so Step 1.5 can apply the rename before pgschema sees the diff. Without this, pgschema would interpret a rename as a drop + add, which would be blocked by the hazard check or lose existing data.

## Environment Configuration

### 1. Environment Variables

Create environment configuration:

Database credentials are managed through `~/.openclaw/postgres.json` (created by `shell-install.sh`):

```json
{
  "host": "localhost",
  "port": 5432,
  "database": "nova_memory",
  "user": "nova",
  "password": "your_password"
}
```

See [Database Configuration](database-config.md) for full details on the config file format and resolution order.

**Updated for the SecretRef migration (nova-workspace#309) and the #818 recall
fix:** API keys are no longer set as plaintext environment variables or stored
directly in `openclaw.json`. `extract_memories.py`'s `OPENROUTER_API_KEY` is
resolved via `nova-op` from the per-agent item map
(`~/.openclaw/scripts/nova-op-item-map.json`, see
`memory/scripts/nova-op-item-map.example.json`), and the `memory-extract`
plugin's `extraction.apiKey` is wired by `agent-install.sh` as a SecretRef
pointing at an `exec`-type `secrets.providers` entry — see
`memory/INSTALLATION.md`'s "Exec Secret Provider Requirements" section
(nova-mind#830) for the required `passEnv`/`jsonOnly`/`trustedDirs` provider
config. An already-set environment variable (e.g. a pre-injected
`OPENROUTER_API_KEY` for testing; Anthropic was removed ecosystem-wide per
`#1043989`) still wins without calling `nova-op`.

`env_loader.py` (`~/.openclaw/lib/env_loader.py`) now resolves secrets
targetedly (`load_openclaw_env(config_path=None, keys=None, timeout_s=15)`):
callers pass `keys=["VAR_NAME", ...]` to load only the variables they need
(a bare `keys=None` call preserves legacy full-map resolution). Already-set,
non-empty environment variables are skipped before touching the item map or
`nova-op` (returning immediately when every requested key is already present),
and resolved values are cached per process by `(resolved_config_path, var)`.
`nova-op` is located on `PATH` first, with a fallback to
`$HOME/.local/bin/nova-op`. Each key gets a per-call subprocess timeout
(`timeout_s`, default 15 seconds). Transient `nova-op` problems (missing
binary, timeout, non-zero exit, empty value) log a warning to stderr, skip the
affected key, and still return any already-present requested keys; map/config
authoring problems (missing/unreadable map, malformed JSON, incomplete entry,
placeholder values) still raise `RuntimeError`. The DB-only Python scripts
`proactive-recall.py`, `dedup_helper.py`, `confidence_helper.py`, and
`memory-maintenance.py` no longer call `load_openclaw_env()` at import time;
only `extract_memories.py` resolves `keys=["OPENROUTER_API_KEY"]` via the
Python loader (Bash scripts sourcing `memory/lib/env-loader.sh` are unchanged).

### 2. Script Permissions

```bash
# Make scripts executable
chmod +x scripts/*.sh scripts/*.py

# Test database connectivity
psql -c "SELECT 1;"
```

> **Note:** There is no standalone `process-input.sh` CLI for testing extraction end-to-end. Inbound extraction runs via the `memory-extract` plugin (`memory/plugins/memory-extract/` → `memory/scripts/extract_memories.py`), triggered by real message traffic through a channel with the plugin enabled.

## OpenClaw Integration

### 1. Install Hooks & Plugins Automatically

```bash
# Run the unified installer from the nova-mind repo root
cd ~/.openclaw/workspace/nova-mind
./agent-install.sh
```

`agent-install.sh` automatically builds, validates (`OPENCLAW_CONFIG_PATH="$cfg" openclaw config validate`), enforces `0600` permissions across every `openclaw.json` write/restore path while deleting temporary `.backup-*` files on validation pass (`#860`, `#869`), and installs:
- `~/.openclaw/extensions/nova-mind-memory` (`plugins.slots.memory`, migrations `090–098`, `#430`)
- `~/.openclaw/extensions/memory-extract` (`message_received` inbound extraction + `message_sent` outbound assistant transcript capture, `#726`/`#748`/`#860`)
- `~/.openclaw/plugins/turn-context` (`before_prompt_build` entity/domain/recall/reminders, `#182`)
- `~/.openclaw/hooks/session-init` and `~/.openclaw/hooks/db-bootstrap-context`

### 2. Verify Active Plugins & Memory Slot

```bash
openclaw plugins list
openclaw memory status
```

### 3. Agent Configuration

Configure NOVA's memory system in `~/.openclaw/workspace/AGENTS.md`:

```markdown
## Database Priority

**ALWAYS check PostgreSQL database FIRST** before searching files or making assumptions.

### Quick Schema Reference
- `entities` - People, AIs, organizations (id, name, type)
- `entity_facts` - Key-value facts about entities  
- `projects` - Active work (name, status, goal, repo_url)
- `events` - Timeline of what happened
- `agents` - Registry of available AI agents
- `sops` - Standard Operating Procedures

### Common Queries
```sql
-- Find entity
SELECT * FROM entities WHERE name ILIKE 'druid';

-- Get facts about someone  
SELECT ef.key, ef.value FROM entity_facts ef
JOIN entities e ON ef.entity_id = e.id
WHERE e.name = 'druid';

-- Active projects
SELECT name, status, goal FROM projects WHERE status = 'active';
```
```

## Automated Processing Setup

### 1. Cron Job Configuration

```bash
# Create log directory
mkdir -p ~/.openclaw/logs

# Add cron job for memory extraction
(crontab -l 2>/dev/null; echo "* * * * * source ~/.bashrc && $HOME/nova-memory/scripts/memory-catchup.sh >> ~/.openclaw/logs/memory-catchup.log 2>&1") | crontab -

# Verify cron job
crontab -l
```

### 2. Log Rotation

```bash
# Create logrotate configuration
sudo tee /etc/logrotate.d/nova-memory << EOF
$HOME/.openclaw/logs/memory-catchup.log {
    daily
    rotate 7
    compress
    delaycompress
    missingok
    notifempty
    create 644 $(whoami) $(whoami)
}
EOF
```

### 3. Systemd Service (Optional)

For production deployments, create a systemd service:

```bash
# Create service file
sudo tee /etc/systemd/system/nova-memory.service << EOF
[Unit]
Description=NOVA Memory Extraction Service
After=postgresql.service

[Service]
Type=simple
User=$(whoami)
Environment=HOME=$HOME
EnvironmentFile=$HOME/.nova-memory-env
ExecStart=$HOME/nova-memory/scripts/memory-catchup.sh
Restart=always
RestartSec=60

[Install]
WantedBy=multi-user.target
EOF

# Enable service
sudo systemctl daemon-reload
sudo systemctl enable nova-memory.service
sudo systemctl start nova-memory.service
```

## Agent Chat Setup

### 1. Install Plugin

```bash
# Clone plugin repository  
git clone https://github.com/NOVA-Openclaw/nova_scripts.git
cp -r nova_scripts/openclaw-plugins/agent-chat-channel ~/.openclaw/workspace/plugins/

# Enable plugin
openclaw plugins enable agent-chat-channel
```

### 2. Configure NOTIFY/LISTEN

> **As of nova-mind#320/#579, `agent_chat` lives in its own dedicated `agent_chat` database, not `nova_memory`, and the bus code/schema/plugin moved to the `NOVA-Openclaw/agent-chat` repository.** Every `psql` command in this section (and the rest of this guide's `agent_chat` references) must target that database explicitly — e.g. `psql -d agent_chat -c ...` — rather than relying on the default connection database used elsewhere in this guide. See `memory/docs/database-config.md#optional-agent_chat-bus-peer-integration-nova-mind579` and the `NOVA-Openclaw/agent-chat` repo.

PostgreSQL configuration for inter-agent messaging:

```sql
-- Verify NOTIFY works (run against the agent_chat database)
NOTIFY agent_chat, 'test message';

-- Check for listening connections
SELECT * FROM pg_stat_activity WHERE state = 'idle in transaction';
```

### 3. Test Inter-Agent Communication

```bash
# Terminal 1: Start listener (against the agent_chat database)
psql -d agent_chat -c "LISTEN agent_chat;"

# Terminal 2: Send message via send_agent_message() (direct INSERT is blocked)
psql -d agent_chat -c "SELECT send_agent_message('nova', 'Hello world', ARRAY['test_agent']);"
```

## Performance Optimization

### 1. Database Tuning

```sql
-- Create essential indexes
CREATE INDEX CONCURRENTLY idx_entities_name ON entities(name);
CREATE INDEX CONCURRENTLY idx_entity_facts_entity_id ON entity_facts(entity_id);
CREATE INDEX CONCURRENTLY idx_events_date ON events(event_date);
-- agent_chat lives in the dedicated agent_chat database (#320); run this one
-- against `-d agent_chat`, not alongside the other indexes above.
CREATE INDEX CONCURRENTLY idx_agent_chat_recipients ON agent_chat USING gin(recipients);

-- Update table statistics
ANALYZE;
```

### 2. Connection Pooling

Install and configure PgBouncer:

```bash
# Install PgBouncer
sudo apt install -y pgbouncer

# Configure
sudo tee /etc/pgbouncer/pgbouncer.ini << EOF
[databases]
nova_memory = host=localhost dbname=nova_memory user=nova

[pgbouncer]
pool_mode = transaction
listen_port = 6432
listen_addr = localhost
auth_type = md5
auth_file = /etc/pgbouncer/userlist.txt
max_client_conn = 100
default_pool_size = 20
EOF

# Create user list
echo '"nova" "nova_password"' | sudo tee /etc/pgbouncer/userlist.txt

# Start PgBouncer
sudo systemctl start pgbouncer
sudo systemctl enable pgbouncer

# Update connection string to use PgBouncer
export PGPORT=6432
```

### 3. Memory Settings

```bash
# Optimize for memory extraction workload
echo 'vm.overcommit_memory = 2' | sudo tee -a /etc/sysctl.conf
echo 'vm.overcommit_ratio = 80' | sudo tee -a /etc/sysctl.conf

# Apply settings
sudo sysctl -p
```

## Monitoring and Health Checks

### 1. Health Check Script

Create monitoring script:

```bash
HEALTH_CHECK_SCRIPT="${OPENCLAW_WORKSPACE:-$HOME/.openclaw/workspace}/nova-memory/scripts/health-check.sh" && cat > "$HEALTH_CHECK_SCRIPT" << 'EOF'
#!/bin/bash

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m' # No Color

echo "=== NOVA Memory System Health Check ==="

# Database connectivity
echo -n "Database connection: "
if psql -c "SELECT 1" >/dev/null 2>&1; then
    echo -e "${GREEN}OK${NC}"
else
    echo -e "${RED}FAILED${NC}"
    exit 1
fi

# Schema integrity
echo -n "Schema integrity: "
# NOTE (#320): agent_chat now lives in its own dedicated `agent_chat` database,
# not in nova_memory. It is intentionally excluded from EXPECTED_TABLES below
# since this health check runs against the default (nova_memory) connection.
# To also check agent_chat, run a separate `psql -d agent_chat -c '\dt agent_chat'`.
EXPECTED_TABLES=("entities" "entity_facts" "projects" "agents" "sops" "lessons")
MISSING_TABLES=()

for table in "${EXPECTED_TABLES[@]}"; do
    if ! psql -c "\dt $table" 2>/dev/null | grep -q "$table"; then
        MISSING_TABLES+=("$table")
    fi
done

if [ ${#MISSING_TABLES[@]} -eq 0 ]; then
    echo -e "${GREEN}OK${NC}"
else
    echo -e "${RED}MISSING TABLES: ${MISSING_TABLES[*]}${NC}"
fi

# API connectivity (extract_memories.py is the current script; there is no extract-memories.sh)
# extract_memories.py reads OPENROUTER_API_KEY (not ANTHROPIC_API_KEY — see memory/README.md's
# Environment Variables section), resolved via nova-op + the per-agent item map if not already
# set in the environment (nova-workspace#309).
echo -n "OpenRouter API key resolvable: "
if [ -n "$OPENROUTER_API_KEY" ] || nova-op item get --help >/dev/null 2>&1 || [ -x "$HOME/.local/bin/nova-op" ]; then
    echo -e "${GREEN}OK (env var set, or nova-op available to resolve from the item map — run a real message through a channel with memory-extract enabled to verify end-to-end)${NC}"
else
    echo -e "${RED}NO API KEY AND NO nova-op${NC}"
fi

# Cron job status  
echo -n "Cron job: "
if crontab -l | grep -q memory-catchup; then
    echo -e "${GREEN}INSTALLED${NC}"
else
    echo -e "${YELLOW}NOT FOUND${NC}"
fi

# Recent extraction activity
echo -n "Recent extractions: "
RECENT_COUNT=$(psql -t -c "SELECT COUNT(*) FROM entities WHERE created_at > NOW() - INTERVAL '1 hour';" 2>/dev/null || echo 0)
if [ "$RECENT_COUNT" -gt 0 ]; then
    echo -e "${GREEN}$RECENT_COUNT in last hour${NC}"
else
    echo -e "${YELLOW}None in last hour${NC}"
fi

# Log file size
if [ -f ~/.openclaw/logs/memory-catchup.log ]; then
    LOG_SIZE=$(du -h ~/.openclaw/logs/memory-catchup.log | cut -f1)
    echo "Log file size: $LOG_SIZE"
fi

echo "=== Health Check Complete ==="
EOF

chmod +x "${OPENCLAW_WORKSPACE:-$HOME/.openclaw/workspace}/nova-memory/scripts/health-check.sh"
```

### 2. Monitoring Dashboard

Simple monitoring with SQL queries:

```sql
-- Create monitoring view
CREATE OR REPLACE VIEW system_stats AS
SELECT 
    'entities' as table_name,
    COUNT(*) as total_records,
    COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '24 hours') as recent_24h,
    COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '1 hour') as recent_1h
FROM entities
UNION ALL
SELECT 'events', COUNT(*), 
       COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '24 hours'),
       COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '1 hour')
FROM events;
-- NOTE (#320): the `agent_chat` UNION branch that used to appear here has been
-- removed -- agent_chat now lives in its own dedicated `agent_chat` database and
-- can no longer be UNIONed into a view running against nova_memory. Query its
-- stats separately, against the agent_chat database:
--   psql -d agent_chat -c "SELECT * FROM v_agent_chat_stats;"

-- Query system health (nova_memory only)
SELECT * FROM system_stats;
```

## Security Configuration

### 1. Database Security

```sql
-- Create read-only user for monitoring (replace nova_memory with your actual DB name)
CREATE USER nova_readonly WITH PASSWORD 'readonly_password';
GRANT CONNECT ON DATABASE nova_memory TO nova_readonly;
GRANT USAGE ON SCHEMA public TO nova_readonly;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO nova_readonly;

-- Revoke dangerous permissions
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
```

### 2. File Permissions

```bash
# Secure OpenClaw config directory (agent-install.sh & enable-hooks.sh enforce 0600 on openclaw.json, #869)
chmod 700 ~/.openclaw/
chmod 600 ~/.openclaw/openclaw.json ~/.openclaw/postgres.json
chmod +x ~/.openclaw/workspace/nova-memory/scripts/*.sh

# Secure log directory
mkdir -p ~/.openclaw/logs
chmod 750 ~/.openclaw/logs
```

### 3. API Key Management

**Updated for the SecretRef migration (nova-workspace#309):** store the key as
a 1Password item (via the UI or `op item create`, whichever your vault's
convention is), then point the per-agent item map
(`~/.openclaw/scripts/nova-op-item-map.json`) at it by item ID:

```json
{
  "OPENROUTER_API_KEY": {
    "vault": "REPLACE_WITH_VAULT_ID",
    "item": "REPLACE_WITH_ITEM_ID",
    "field": "API Key"
  }
}
```

Scripts then resolve it via `nova-op` (`memory/lib/env-loader.sh` /
`memory/lib/env_loader.py`) — there is no direct `op read "op://..."` call to
wire by hand, and no script should export the raw value into its own
environment ahead of time except as a deliberate pre-injection override for
testing.

## Troubleshooting Common Issues

### 1. Database Connection Issues

```bash
# Test basic connectivity
pg_isready -h localhost -p 5432 -U "${PGUSER:-$(whoami)}"

# Check PostgreSQL status
sudo systemctl status postgresql

# View recent logs
sudo tail -f /var/log/postgresql/postgresql-16-main.log
```

### 2. Memory Extraction Not Working

```bash
# Check cron job (memory-catchup ingests JSONL session transcripts on a schedule)
crontab -l | grep memory-catchup

# Verify memory-extract and nova-mind-memory plugins are enabled
openclaw plugins list
openclaw memory status

# Check logs
tail -f ~/.openclaw/logs/memory-catchup.log

# Verify the OpenRouter API key extract_memories.py actually calls is set
echo "$OPENROUTER_API_KEY" | head -c1  # non-empty output means it's set

# Check for dead-lettered extraction failures (nonzero exit, timeout, spawn error, or JSON-parse failure)
psql -c "SELECT id, sender_name, failure_reason, created_at FROM extraction_failures WHERE status = 'pending' ORDER BY created_at DESC LIMIT 10;"

# If extractions are failing with ModuleNotFoundError, or you suspect the wrong
# interpreter was picked on a venv-only host, confirm which python was resolved:
grep 'Resolved extraction interpreter' ~/.openclaw/logs/*.log
```

> **Note:** There is no standalone `process-input.sh` or `extract-memories.sh` CLI — inbound extraction runs via the `memory-extract` plugin (`memory/plugins/memory-extract/` → `memory/scripts/extract_memories.py`) as part of live message handling. Failed invocations (nonzero exit, timeout, spawn error, or JSON-parse failure — nova-mind#497) are captured as dead-letter rows in `extraction_failures` and can be replayed via `memory/scripts/extraction-replay.sh` — see the "Failure Handling" section in [memory-extraction-pipeline.md](memory-extraction-pipeline.md#1a-failure-handling-extraction_failures-dead-letter-table--replay-485).
>
> **Interpreter resolution (nova-mind#554, #555):** Both the hook and `extraction-replay.sh` resolve the Python interpreter used to run `extract_memories.py` via `EXTRACTION_PYTHON_CMD_OVERRIDE` env var → `python_cmd` in `memory-extraction-config.json` → agent venv python (`~/.local/share/<user>/venv/bin/python3`) → bare `python3`. If gateway logs show extractions failing with `ModuleNotFoundError`, or the resolved interpreter is bare `python3` on a host where a venv exists, the resolution chain picked the wrong interpreter — grep for `Resolved extraction interpreter` (as above) to see what was actually selected, then check `python_cmd` in `memory-extraction-config.json` and confirm the venv path exists. See the "Interpreter resolution" note in [memory-extraction-pipeline.md](memory-extraction-pipeline.md#1-memory-extract-hook--extract_memoriespy--real-time-extraction) for full detail.

### 3. Performance Issues

```sql
-- Check slow queries
SELECT query, mean_exec_time, calls
FROM pg_stat_statements 
ORDER BY mean_exec_time DESC 
LIMIT 10;

-- Check table sizes
SELECT schemaname, tablename, 
       pg_size_pretty(pg_total_relation_size(schemaname||'.'||tablename)) as size
FROM pg_tables 
WHERE schemaname = 'public'
ORDER BY pg_total_relation_size(schemaname||'.'||tablename) DESC;
```

### 4. Plugin & Hook Integration Issues

```bash
# Verify plugin and hook status
openclaw plugins list
openclaw memory status
openclaw hooks list
```

## Backup and Recovery

### 1. Database Backup

```bash
# Create backup script
BACKUP_SCRIPT="${OPENCLAW_WORKSPACE:-$HOME/.openclaw/workspace}/nova-memory/scripts/backup.sh" && cat > "$BACKUP_SCRIPT" << 'EOF'
#!/bin/bash

BACKUP_DIR="$HOME/nova-memory-backups"
DATE=$(date +%Y%m%d_%H%M%S)
BACKUP_FILE="$BACKUP_DIR/nova_memory_$DATE.sql"

mkdir -p "$BACKUP_DIR"

# Create backup
pg_dump -f "$BACKUP_FILE"

# Compress
gzip "$BACKUP_FILE"

# Keep only last 7 backups
find "$BACKUP_DIR" -name "*.sql.gz" -mtime +7 -delete

echo "Backup created: $BACKUP_FILE.gz"
EOF

chmod +x "${OPENCLAW_WORKSPACE:-$HOME/.openclaw/workspace}/nova-memory/scripts/backup.sh"

# Schedule daily backups
(crontab -l 2>/dev/null; echo "0 2 * * * ${OPENCLAW_WORKSPACE:-$HOME/.openclaw/workspace}/nova-memory/scripts/backup.sh") | crontab -
```

### 2. Recovery Process

```bash
# Restore from backup
gunzip -c nova_memory_20260208_020000.sql.gz | psql -d "${PGDATABASE:-${USER//-/_}_memory}_restore"

# Verify restoration
psql -d "${PGDATABASE:-${USER//-/_}_memory}_restore" -c "SELECT COUNT(*) FROM entities;"
```

## Production Deployment Checklist

### Pre-Deployment
- [ ] Server meets minimum requirements
- [ ] PostgreSQL installed and configured
- [ ] All dependencies installed
- [ ] Schema applied successfully
- [ ] Environment variables configured
- [ ] API keys stored securely

### Configuration
- [ ] Cron job scheduled for memory extraction
- [ ] Log rotation configured
- [ ] Monitoring scripts installed
- [ ] Backup strategy implemented
- [ ] Security settings applied

### Testing
- [ ] Health check passes
- [ ] Manual extraction works
- [ ] Inter-agent chat functional
- [ ] Performance benchmarks met
- [ ] Backup/restore tested

### Go-Live
- [ ] Services started
- [ ] Monitoring alerts configured
- [ ] Documentation provided to team
- [ ] Runbook created for operations

**Note for Documentation Team:** The deployment architecture combining PostgreSQL, cron jobs, and inter-agent messaging would benefit from **Quill haiku collaboration** to create intuitive explanations of the complex integration points and failure recovery patterns.

## Next Steps

After successful deployment:

1. **Monitor performance** - Watch extraction rates and database growth
2. **Tune configuration** - Adjust batch sizes and API limits based on usage
3. **Set up alerting** - Configure notifications for system failures
4. **Plan scaling** - Design multi-node architecture for growth
5. **Security hardening** - Implement proper authentication and encryption

The nova-memory system is designed to run reliably with minimal maintenance once properly deployed. Regular monitoring and periodic updates will ensure optimal performance as your AI assistant's knowledge grows.