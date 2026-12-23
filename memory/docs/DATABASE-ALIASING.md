# Database Aliasing & Multi-Agent Database Routing

> **Current Ecosystem Topology (`nova-mind#850`, `#718`, `#876`, `#810`):**
> - **Dedicated per-peer databases:** In the current multi-peer production topology, each peer agent (`nova`, `newhart`, `graybeard`, `victoria`) owns its own dedicated PostgreSQL database (`nova_memory`, `newhart_memory`, `graybeard_memory`, `victoria_memory`) on port `5432` — peer databases are **no longer** aliased onto `nova_memory` (contrast the historical pgbouncer table below). Shared `UNIVERSAL`/`GLOBAL`/`DOMAIN` bootstrap context rows, `ai_models`, and `recommended_model_for_domain()` recommendations federate live from `shared_memory` via `postgres_fdw` (see [`../../database/BOOTSTRAP-FDW-REPLICATION.md`](../../database/BOOTSTRAP-FDW-REPLICATION.md)), and inter-agent messaging uses the dedicated `agent_chat` database (`#320`/`#579`).
> - **Host-peer routing for subagents & channel-bound `focus-*` agents (`nova-mind#876`):** Spawned subagents (`:subagent:` session keys — same-agent `Focus[<domain>]` threads and legacy named keys) and dedicated channel-bound `focus-<slug>` route agents (`focus-library`, `focus-research`, `focus-law`, `nova-mind#718`) do **not** own separate `<subagent>_memory` / `<focus>_memory` databases and require **no** pgbouncer aliases. Inside `nova-mind-memory`, `AgentDbRegistry.resolveTurnDbAgentId()` / `resolveDbAgentId()` automatically redirects unmapped subagent and `^focus-*` turns to the **host peer's** `<parent>_memory` pool (resolved via `resolveHostPeerDbAgent()`: explicit override → `osUser` in `agentDatabases` → `databaseDefaults.user` → single-entry `agentDatabases` → `osUser`) while keeping `sessionAgentId` for `resolveReadScope` audience isolation (`TC-430-025`) and intent/flush lineage (`nova_flush_notes.agent_id`). An explicit `agentDatabases.<id>` override in `openclaw.json` still wins if a subagent or focus agent is ever given its own database (`TC-876-005`).
> - **Same-brain Focus write access (`nova-mind#810`):** Because Focus threads and `focus-*` route agents execute as the host peer role (`nova`), legacy subagent-only `protect_library_*` and `protect_research_*` write-guard triggers were removed in pre-migration `011` (`database/pre-migrations/011-drop-library-research-write-guards.sql`), while peer `SOUL` protection (`protect_bootstrap_context_writes_v2()`) remains enforced.
>
> The pgbouncer configuration sections below are retained as a reference for deployments that route multiple logical `<user>_memory` names to a shared database through pgbouncer on port `6432`.

## Historical pgbouncer Aliasing Pattern

When select local roles share a single `nova_memory` database and connect via pgbouncer on port `6432` using logical `${USER}_memory` database names, pgbouncer maps those logical names to the target PostgreSQL database.

## Architecture

```
┌─────────────────┐     ┌───────────────┐     ┌─────────────────┐
│  Agent/Script   │────▶│   pgbouncer   │────▶│   PostgreSQL    │
│ quill_memory    │     │   port 6432   │     │   nova_memory   │
└─────────────────┘     └───────────────┘     └─────────────────┘
```

## Connection Details

| Parameter | Value |
|-----------|-------|
| Host | 127.0.0.1 |
| Port | 6432 (pgbouncer) |
| Direct PostgreSQL Port | 5432 |

## Database Aliases

Only agents that need persistent database access have aliases configured:

| Database Name | Target | Agent | Rationale |
|---------------|--------|-------|-----------|
| `nova_memory` | nova_memory | NOVA | Primary agent, memory owner |
| `newhart_memory` | nova_memory | Newhart | Historical alias (now dedicated `newhart_memory`) |
| `argus_memory` | nova_memory | Argus *(retired)* | Historical example — now `Focus[Information Security]` on `nova_memory` |
| `quill_memory` | nova_memory | Quill *(retired)* | Historical example — now `Focus[Creative Writing]` on `nova_memory` |
| `nova_staging_memory` | nova_staging_memory | (testing) | Isolated staging environment |

### Why Not All Agents?

Same-agent `Focus[<Domain>]` threads are **ephemeral** (and share their host peer's `<parent>_memory` DB via `#876`):
- Spawn, complete a task, and exit
- Don't connect to the database directly
- Report back to NOVA who handles memory storage
- Stateless between invocations

Only agents that run persistently or need direct database access for their function should have aliases.

## Usage

### From Scripts
```bash
# Using pgbouncer (recommended)
psql -h 127.0.0.1 -p 6432 -d quill_memory -c "SELECT * FROM entities;"

# Direct PostgreSQL (bypasses aliasing)
psql -d nova_memory -c "SELECT * FROM entities;"
```

### From Python
```python
import psycopg2

conn = psycopg2.connect(
    host="127.0.0.1",
    port=6432,
    dbname="quill_memory",  # Aliases to nova_memory
    user="quill"
)
```

### From nova-memory installer
```bash
# Default: uses ${USER}_memory
./agent-install.sh

# Override for shared database
./agent-install.sh --database nova_memory
```

## Configuration

### pgbouncer config
```
/etc/pgbouncer/pgbouncer.ini
```

### Adding a new alias
1. Edit `/etc/pgbouncer/pgbouncer.ini`
2. Add entry in `[databases]` section:
   ```ini
   new_agent_memory = host=127.0.0.1 port=5432 dbname=nova_memory
   ```
3. Add user to `/etc/pgbouncer/userlist.txt`:
   ```
   "new_agent" ""
   ```
4. Restart pgbouncer:
   ```bash
   sudo systemctl restart pgbouncer
   ```

## Troubleshooting

```bash
# Check status
sudo systemctl status pgbouncer

# View logs
sudo journalctl -u pgbouncer -f

# Test alias
psql -h 127.0.0.1 -p 6432 -d <alias_name> -c "SELECT current_database();"
```
