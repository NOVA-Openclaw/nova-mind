# Memory Installation Guide

This document describes the installation process and recent changes to the nova-mind memory subsystem.

## Prerequisites

Before installing the nova-mind memory subsystem, ensure you have the following:

### Required

- **PostgreSQL** (version 12 or higher)
  - Install: `sudo apt install postgresql postgresql-contrib` (Ubuntu/Debian)
  - Install: `brew install postgresql` (macOS)

- **pgschema** - Declarative schema management tool (replaces manual migrations)
  - **Required for schema apply** — installer will fail with a clear error if missing
  - Install via Go:
    ```bash
    go install github.com/pgplex/pgschema@latest
    ```
  - Verify: `pgschema --version` (or `~/go/bin/pgschema --version`)
  - [pgschema on GitHub](https://github.com/pgplex/pgschema)

- **jq** - JSON processor for config parsing and patching
  - Install: `sudo apt install jq`
  - Required for config file parsing and automatic OpenClaw config patching

- **Ollama with snowflake-arctic-embed2 model** - Local embedding model for semantic recall
  - **Required for semantic recall** - generates embeddings using `snowflake-arctic-embed2` (1024 dimensions)
  - Install Ollama from: [https://ollama.com/](https://ollama.com/)
  - Pull the model: `ollama pull snowflake-arctic-embed2`
  - Ensure Ollama service is running: `ollama serve`

### Recommended

- **An OpenRouter API key for memory extraction** (nova-workspace#309) — used by the
  `memory-extract` plugin's `extraction.apiKey` config (OpenRouter, not Anthropic directly;
  see `memory/plugins/memory-extract/openclaw.plugin.json`'s `configSchema`). `agent-install.sh`
  wires this as a SecretRef pointing at an `exec`-type secret provider (see
  [Exec Secret Provider Requirements](#exec-secret-provider-requirements-passenv--jsononly--trusteddirs-nova-mind830)
  below) — it is **not** set as a plain environment variable and the installer never prompts
  for or writes a raw key into `openclaw.json`.
- **Script-level secrets** (`OPENROUTER_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, etc., used
  by standalone scripts like `memory-catchup.sh`/`extraction-replay.sh`, not the plugin; Anthropic removed ecosystem-wide per `#1043989`) are
  resolved via `nova-op`, looked up by item ID in the per-agent item map
  (`~/.openclaw/scripts/nova-op-item-map.json`, seeded from
  `memory/scripts/nova-op-item-map.example.json`; see `memory/lib/env-loader.sh` /
  `memory/lib/env_loader.py`). An already-set environment variable still wins without calling
  `nova-op`. There is no `.env`/`secrets.env`/`~/.bashrc` plaintext fallback — resolution
  failure is loud and non-zero-exit.

- **pgvector extension** - For semantic search performance
  - Install: `sudo apt install postgresql-16-pgvector` (Ubuntu/Debian)
  - Install: `brew install pgvector` (macOS)

## Quick Install

```bash
cd ~/.openclaw/workspace/nova-mind
./shell-install.sh    # Interactive: prompts for DB details and API keys, then calls agent-install.sh
```

The installer is **idempotent** — safe to run multiple times. Use `./agent-install.sh` directly if the environment is already configured (e.g., CI or agent-driven installs).

## Recent Changes

### 2026-12-18: `nova-mind-memory` Memory-Slot Plugin, Outbound Transcript Capture & 2026.12.13 Staging Hardening (#430, #748, #860, #841)

Wires the `nova-mind-memory` OpenClaw memory-slot plugin (`kind: "memory"`), bilateral `memory-extract` `message_sent` transcript capture, standalone Focus-v3 pre-migration `010`, and OpenClaw v2026.12.13 config hardening into `agent-install.sh`:

- **`_install_nova_mind_memory_plugin` (`agent-install.sh`, `#430` H1 + `#860` S2):** Builds TypeScript in `memory/plugins/nova-mind-memory`, deploys a clean `dist/` plus runtime-only npm dependencies to `~/.openclaw/extensions/nova-mind-memory`, and runs plugin migrations `090_memory_embeddings_model.sql` through `098_extraction_failures_outbound_send_failed.sql` via **autocommit** `psql -U "$DB_USER" -d "$DB_NAME" -v ON_ERROR_STOP=1 -f` (never `-1`/`--single-transaction`, because `090` commits per 5,000-row batch and `096` builds GIN indexes `CONCURRENTLY`).
- **Canary/rollback-safe `openclaw.json` wiring (`_nova_mind_memory_config_edit`):** Seeds `enabled: true`, `hooks.allowConversationAccess: true` (D3), `config.dreaming.enabled: false` (keeping `memory-core`'s dreaming sidecar unloaded), and `config.agentDatabases[<agent>] = { "database": "<DB_NAME>" }` (D13b); appends `"nova-mind-memory"` to `plugins.allow` only when `plugins.allow` already exists as an array; validates via `OPENCLAW_CONFIG_PATH="$cfg" openclaw config validate`; and resolves `plugins.slots.memory` with precedence `NOVA_MIND_MEMORY_SLOT` env override → preserve existing non-empty slot → `"nova-mind-memory"` on fresh configs. Instant rollback: set `plugins.slots.memory` back to `"memory-core"`.
- **`_commit_staged_config` for `memory-extract` (`#860` D8):** Fixes a fresh-install bug where missing `op_openrouter` or an already-configured `extraction.apiKey` skipped committing the staged `memory-extract` entry. Every staged config edit now backs up (`0600`), moves atomically, validates with `OPENCLAW_CONFIG_PATH="$cfg" openclaw config validate`, restores on failure, and deletes the backup immediately on pass (`UNIVERSAL/CONFIG_SAFETY`).
- **Outbound `message_sent` capture & retry-safe counts (`#748`, `#860` D7/D10):** `memory-extract` (`1.0.0-748`) records delivered assistant replies as `role='assistant'` rows in `channel_transcripts` (never fed to `extract_memories.py`), increments `channel_sessions.message_count` post-dedupe only when a new transcript row is inserted, and logs failed outbound sends in `extraction_failures` with `failure_reason='outbound_send_failed'` and `status='unreplayable'` (migration `098`).
- **Pre-migration `010-ensure-bootstrap-priority-rank.sql` (`#860` D13b):** Idempotently adds `priority_rank` on local regular (`relkind = 'r'`) bootstrap tables in standalone non-FDW staging databases before `pgschema` builds Focus-v3 unique indexes (no-ops on fresh DBs and FDW foreign tables; refuses `shared_memory`).
- **Retired `agents.defaults.heartbeat` writes removed (`#841` / `#860` D1):** `agent-install.sh` no longer writes `.agents.defaults.heartbeat` (retired in OpenClaw 2026.11.5 `#824`, fatal boot error on 2026.12.13) and warns if an existing `openclaw.json` still carries the stale key.

### 2026-09-15: First-Install / Separate-Superuser Fix Cluster (#624, #659, #661–#664)

Fixes a cluster of failures affecting a fresh `agent-install.sh` run where the executing DB role is **not** a real PostgreSQL superuser — the common case for a standalone agent install that skips `shell-install.sh`'s interactive superuser prompt (`PG_SUPERUSER` falls back to `DB_USER`, per `lib/pg-env.sh`). Also restores a hand-authored function (`append_run_note()`) that a prior mechanical schema-dump commit had silently clobbered, and adds a durable guard against a repeat.

**What Changed:**
- **`database/schema.sql`** — `append_run_note(integer, text)` restored (#624; was silently removed by commit 6b8599e with no revert trail). 53 `ALTER DEFAULT PRIVILEGES FOR ROLE nova` statements stripped at dump time (#659 phase 1) — those required the executing role to be a superuser or a member of role `nova`, which a fresh non-`nova` install never is; plain `GRANT`/`REVOKE` statements are untouched.
- **`database/.schema-manifest.toml` + `database/check_schema_manifest.py`** (new files, #624) — enumerate hand-authored schema objects (currently `append_run_note`) that the automated schema-dump sync must never silently remove. `cognition/scripts/pg-notify-listener.py`'s `sync_schema_to_github()` refuses and reverts an entire dump if a manifest object is missing by name; it does **not** check `SECURITY DEFINER`/`search_path` at sync time. `check_schema_manifest.py` is a second-line static CI check (no DB connection) wired into CI that additionally asserts those `[function_security]` properties against the already-committed `schema.sql`, catching the case where `schema.sql` changed via a non-listener path and closing the commit-to-CI gap.
- **`agent-install.sh`** early prerequisites check (#661) — warns (non-fatal) if the resolved `PG_SUPERUSER` role is not an actual PostgreSQL superuser, *before* any DB/role work begins, instead of only surfacing as a DDL failure many stages later.
- **`database/pre-migrations/005-backfill-d100-roll-log-announced-at.sql`, `006-lowercase-irc-username-values.sql`** (#662) — guarded with `to_regclass('public.<table>') IS NOT NULL` so they no-op cleanly on a genuinely fresh DB instead of failing with `relation does not exist` (pre-migrations run *before* the base schema apply, so their target tables don't exist yet on first install).
- **`agent-install.sh`** pre-migration step (#663) — each pre-migration file is now copied to a `mktemp`'d `/tmp` path before being handed to the superuser process, mirroring the schema step's existing pattern; needed because pre-migration files live under the agent's `0750` home directory, which a distinct superuser unix user cannot traverse.
- **`agent-install.sh`** pgschema plan/reorder/apply cycle (#664) — intermediate JSON files now live in a dedicated `mktemp -d` scratch directory (mode 777, tracked in a new `TMPDIRS` cleanup array) instead of directly in `/tmp`, whose sticky bit blocked the agent user from renaming a file over one owned by the superuser role. The plan-output file is also no longer pre-created by the agent user, since `pgschema plan` writes it running as the superuser.

**Historical follow-up (#667 → resolved by #612):** At the time of that batch, headless installs hit an unguarded `systemctl --user daemon-reload` inside `_install_pg_notify_listener()`. `_install_pg_notify_listener` and `pg-notify-listener.py` were subsequently removed from `nova-mind` and relocated to `nova-workspace` in `nova-mind#612`.

See `CHANGELOG.md`'s `first-install-separate-superuser-624-664` batch entry for full detail and `database/schema-reference.md`'s "Schema Sync Safeguards" section for the manifest/veto mechanism.

### 2026-08-17: Dependency-Aware Schema Plan Reordering (#597, #447, #392)

Fresh installs could fail deterministically when `pgschema`'s own plan ordering placed a `GRANT`, `COMMENT`, or view-referencing-a-column statement before the statement that creates the object/column it depends on — aborting the entire implicit transaction group (52 statements lost in the #597 case). `agent-install.sh` now runs the `pgschema plan` output through a new dependency-aware reorderer before calling `pgschema apply`.

**What Changed:**
- **`database/plan_reorder.py`** (new file) — parses each planned SQL statement with `pglast`, builds an object-level dependency graph (tables, columns, types, functions, views — including alias-resolved view→column edges and materialized views — plus `COMMENT`/`GRANT`/`ALTER OWNER`/`SECURITY LABEL` reassigned to follow the `CREATE` they target), and emits a topologically-sorted plan. `null`/absent/empty `groups` (pgschema's no-op-plan shape) pass through unchanged for installer idempotency. CLI exit codes: `0` ok, `2` malformed plan, `3` unparseable statement, `4` dependency cycle.
- `agent-install.sh` — new stage between `pgschema plan` and `pgschema apply`; a reorder failure aborts the install with a clear stage message and the installer's own exit code is now nonzero on any unrecovered schema-apply-stage failure (previously it warned and exited 0)
- `REQUIRED_PACKAGES` now pins `pglast==6.16` in the installer venv; `pkg_import_name()` strips PEP 440 version specifiers before mapping a package name to its importable module (fixes a false-negative "missing after install" report)
- **CI:** new `schema-apply` regression job (`.github/workflows/ci.yml`) applies `database/schema.sql` from scratch against disposable Postgres containers on every `feature/*` push and PR to `main`, using `.github/scripts/provision-schema-roles.sh` to provision the roles the schema's `GRANT` statements target

**Known limitations** (non-blocking, tracked in nova-mind#600): CTE column dependencies, `ADD COLUMN ... DEFAULT <expr>` references, cross-table index predicates, `DROP TYPE` identity, and function-overload disambiguation are not yet modeled by the dependency extractor.

See `CHANGELOG.md`'s `plan-dependency-ordering-597` entry (repo root) for the full fix-loop history and `ARCHITECTURE.md`'s Declarative Schema section for the architectural rationale.

### 2026-08-11: agent_chat Extraction to Dedicated Repo (#579)

`agent-install.sh` no longer owns the `agent_chat` schema, migrations, plugin,
OpenClaw config injection, or `.pgpass` provisioning for the bus. Those moved to
the dedicated `NOVA-Openclaw/agent-chat` repository. `agent-install.sh` now
performs **optional peer detection**:

- **Present bus:** if `postgres.json` contains an `agent_chat` section and the
  configured database is reachable, the installer invokes
  `${AGENT_CHAT_REPO:-$HOME/agent-chat}/register-agent.sh` followed by
  `install-plugin.sh`.
- **Missing checkout:** if the bus is configured/reachable but the peer repo
  checkout cannot be found, the installer warns and continues.
- **Unreachable bus:** if the bus is configured but the DB is unreachable, the
  installer warns and continues.
- **Absent bus:** if no bus is detected, the installer skips with one
  informational line and writes no `agent_chat` artifacts.

The earlier production-mutation guard (#569) and base-schema application step
(#548) no longer exist in nova-mind because the bus DDL now lives entirely in
`NOVA-Openclaw/agent-chat`. See `memory/docs/database-config.md#optional-agent_chat-bus-peer-integration-nova-mind579`
for detection details and the `agent-chat` repo for the canonical schema,
migrations, and plugin.

### 2026-08-08: Completion Log Reconcile + Cron-Env PGUSER Fix (#561, #562, #564)

Added `memory/scripts/completion-log-reconcile.py`, a deterministic, LLM-free companion to `generate-daily-log.py` that appends completion-side daily-log lines for closed `work_queue` rows and completed `workflow_runs` rows, run from cron every 5 minutes. Full docs: `memory/docs/daily-log-generation.md#completion-log-reconcile-nova-mind561`.

**What Changed:**
- `memory/scripts/completion-log-reconcile.py` — new script (`--database`, `--dry-run` flags); two-phase idempotent append with crash recovery; shares an advisory `flock` with `generate-daily-log.py`
- `memory/scripts/generate-daily-log.py` — surgical companion change to take the same shared `flock` around its read/write/rename critical section
- `memory/migrations/087_completion_log_watermark.sql` — adds `completion_logged_at timestamptz` to `work_queue` and `workflow_runs`, seeded for already-closed rows at deploy time
- `agent-install.sh` — installs the script plus a default-on `*/5 * * * *` cron entry; `--no-cron` and `--verify-only` now cover this script as well as `generate-daily-log.py`
- `database/schema.sql`, `database/schema-reference.md` — updated with the new `completion_logged_at` column on both tables
- `tests/test_completion_log_reconcile.py` (64 tests) — new test coverage, including `TestConnectUserResolution` and `TestFlockMutualExclusion`
- **Fix (#564):** both scripts' `connect()` now resolves PGUSER via `getpass.getuser()` instead of `os.environ.get("USER", str(os.getuid()))` — the old fallback resolved to a literal numeric UID string under Debian cron (which does not set `USER`), causing every cron invocation of `completion-log-reconcile.py` to fail with `fe_sendauth: no password supplied`

### 2026-07-05: Script-Generated Daily Memory Log (#397)

Added `memory/scripts/generate-daily-log.py`, which generates/updates the current day's `memory/YYYY-MM-DD.md` from live database state (agent_chat activity, workflow_runs, lessons, events, tasks) inside a delimited generated block, preserving agent-written narrative outside the markers byte-for-byte. Full docs: `memory/docs/daily-log-generation.md`.

**What Changed:**
- `memory/scripts/generate-daily-log.py` — new script (`--date`, `--dry-run` flags; exit 0/1/2)
- `agent-install.sh` — installs the script plus two default-on cron entries (nightly `5 0 * * *`, intraday `0 6,12,18 * * *`); `--no-cron` opts out; `--verify-only` reports cron status (installed/missing/drifted) without modifying the crontab; drift is detected and warned on, never auto-corrected
- `tests/test_generate_daily_log.py` (32 tests), `tests/install/test_generate_daily_log_cron.bats`, `pytest.ini` — new test coverage

### 2026-05-12: Turn-Context Plugin Replaces Old Hooks (#182)

The old `semantic-recall` and `agent-turn-context` hooks have been removed and consolidated into a single **turn-context plugin** at `memory/plugins/turn-context/`. The plugin uses the OpenClaw Plugin SDK and registers `before_prompt_build` and `message_received` hooks.

**What Changed:**
- `memory/hooks/semantic-recall/` — deleted
- `memory/hooks/agent-turn-context/` — deleted
- `memory/plugins/turn-context/` — new Plugin SDK plugin handling entity resolution, semantic recall, and turn reminders in parallel
- `memory/scripts/enable-hooks.sh` — now only enables `memory-extract` and `session-init`
- `agent-install.sh` — installs the turn-context plugin, removes old hook references from config
- `verify-installation.sh` — updated to only check for `memory-extract` and `session-init` hooks

### 2026-02-28: Step 1.5 — Declarative Renames via `renames.json` (#107, #106)

`agent-install.sh` now has a **Step 1.5** that applies declarative column/table renames before `pgschema plan/apply`.

**What Changed:**
- New file `memory/database/renames.json` declares renames as structured JSON (table, `column.from`, `column.to`, optional `drop`, `pr` for traceability)
- Installer reads this file and runs `ALTER TABLE … RENAME COLUMN` for each entry, skipping if the source column no longer exists (already renamed)
- Drops listed in `renames.json` are whitelisted in the pgschema hazard-count filter so they don't block the apply

**Why:** `pgschema` cannot distinguish a column rename from a drop + add. The `renames.json` mechanism bridges this gap without requiring manual pre-migration SQL files for straightforward renames.

**First use:** `agent_chat` column renames from #106 (`mentions → recipients`, `created_at → "timestamp"`, `channel` drop).

**Impact:** Re-running the installer on a database with old column names will now automatically apply the renames before schema diffing. No manual `ALTER TABLE` needed.

### 2026-02-27: shell-install.sh Reliability Improvements (#134)

`shell-install.sh` was restructured to improve reliability during the database reachability check:

**What Changed:**
- `lib/pg-env.sh` is now sourced at the **top of the script** (before any config checks), so `load_pg_env()` is available throughout
- Removed redundant manual `jq` parsing of `postgres.json` fields — `load_pg_env()` handles all env loading
- Reachability check now uses plain `psql` (which picks up `PGPASSWORD` from the env exported by `load_pg_env()`)
- Added **empty password warning** for TCP hosts: if `PGHOST` is not a Unix socket path and `PGPASSWORD` is unset, the installer prints a warning pointing to `postgres.json`
- Added **non-interactive detection**: if stdin is not a TTY and the config is incomplete, the script exits with a clear error rather than hanging

**Impact:**
- Password-protected databases now work correctly during install without requiring manual env var export
- Automated/agent installs that call `shell-install.sh` will fail fast instead of hanging on `read`
- No change to the prompts or config file format

### 2026-02-11: Automatic Hook Configuration

The installer now **automatically enables hooks** in the OpenClaw config:

**What Changed:**
- Added `scripts/enable-hooks.sh` - Safe JSON patching using jq
- `install.sh` now calls `enable-hooks.sh` after copying hook files
- Hooks are enabled in `~/.openclaw/openclaw.json` automatically
- Creates backup before modifying config
- Handles both new and existing hooks sections

**Before:**
```bash
./agent-install.sh
openclaw hooks enable memory-extract
openclaw hooks enable semantic-recall
openclaw hooks enable session-init
openclaw hooks enable agent-turn-context
# (old semantic-recall and agent-turn-context hooks — now replaced by turn-context plugin)
openclaw gateway restart
```

**After (current):**
```bash
./agent-install.sh  # Automatically installs turn-context plugin, enables memory-extract + session-init
openclaw gateway restart
```

**After:**
```bash
./agent-install.sh  # Automatically enables hooks and prompts to restart gateway
openclaw gateway restart
```

**Benefits:**
- ✅ No manual configuration needed
- ✅ Idempotent (safe to run multiple times)
- ✅ Preserves existing hook configurations
- ✅ Creates backups before modifying config
- ✅ Works with or without existing hooks section

**Implementation:**
The `enable-hooks.sh` script uses jq to safely patch the OpenClaw JSON config:
- Creates hooks section if it doesn't exist
- Enables hooks.enabled and hooks.internal.enabled
- Adds all four nova-mind memory hooks with enabled: true
- Preserves any existing hooks in the config
- Creates timestamped backup of original config

### 2026-02-10: Multi-User Support and Portability

### 1. Dynamic Database Naming (enables multi-user setups)

**All scripts now use OS username for database naming:**

**Before:**
```bash
DB_NAME="nova_memory"
DB_USER="${PGUSER:-nova}"
```

**After:**
```bash
# Use current OS user for both DB user and name
DB_USER="${PGUSER:-$(whoami)}"
DB_NAME="${DB_USER//-/_}_memory"  # Replace hyphens with underscores
```

**Why:** PostgreSQL doesn't allow hyphens in identifiers, so usernames like `nova-staging` become `nova_staging_memory`.

**Examples:**
- User `nova` → database `nova_memory`
- User `nova-staging` → database `nova_staging_memory`
- User `argus` → database `argus_memory`

**Files Updated:**
- `install.sh` - Dynamic DB_NAME generation
- `verify-installation.sh` - Uses dynamic database name
- All scripts in `scripts/` directory (both `.sh` and `.py` files)

**Benefits:**
- Multiple users can run nova-mind memory on the same PostgreSQL instance
- Each user has isolated memory storage
- No hardcoded username assumptions
- Works in staging/development environments

### 2. Hooks Now Use Relative Paths

All hooks have been updated to reference scripts using relative paths instead of hardcoded `~/.openclaw/workspace/scripts/`:

**Before:**
```typescript
const RECALL_SCRIPT = path.join(os.homedir(), ".openclaw/scripts/proactive-recall.py");
```

**After:**
```typescript
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SCRIPTS_DIR = path.join(__dirname, "..", "..", "scripts");
const RECALL_SCRIPT = path.join(SCRIPTS_DIR, "proactive-recall.py");
```

This allows the repo to be installed anywhere, not just at `~/.openclaw/workspace/`.

**Files Updated:**
- `memory/plugins/memory-extract` - plugin that replaces the legacy hook; calls `extract_memories.py` directly
- `hooks/session-init/handler.ts` - now uses relative path for `generate-session-context.sh`
- `hooks/semantic-recall/handler.ts` - now uses relative path for `proactive-recall.py`

### 3. Comprehensive Installer Script

Created `install.sh` - a fully idempotent installer that:

#### Prerequisites Check
- ✅ Verifies PostgreSQL installed and running
- ✅ Checks for `psql` command
- ⚠️ Warns if `ANTHROPIC_API_KEY` not set
- ✅ Checks for pgvector extension availability

#### Database Setup (Idempotent)
- Creates database named `{username}_memory` (e.g., `nova_memory`, `argus_memory`)
- Automatically replaces hyphens with underscores (e.g., `nova-staging` → `nova_staging_memory`)
- Applies schema declaratively via `pgschema` (plan → hazard-check → apply)
- Reports what was created vs what already existed
- Counts total tables in database

#### Hooks Installation
- **Copies** (not symlinks) hooks to workspace hooks directory
- **Copies** scripts directory to workspace (so hooks can find them via relative paths)
- OpenClaw wasn't following symlinks reliably
- Detects workspace from `OPENCLAW_WORKSPACE` env or default
- Installs: `memory-extract`, `session-init` hooks, plus the `turn-context` Plugin SDK plugin (replaces the old `semantic-recall`/`agent-turn-context` hooks, #182)

#### Scripts Setup
- Makes all `.sh` and `.py` files executable
- Verifies Python dependencies (psycopg2, anthropic, openai)
- Reports missing dependencies with install command
- Installs `generate-daily-log.py` plus two cron entries (nightly + intraday) by default — opt out with `--no-cron`. See [Daily Log Generation](docs/daily-log-generation.md).
- Installs `completion-log-reconcile.py` (nova-mind#561/#562) plus a default-on `*/5 * * * *` cron entry — also covered by `--no-cron` and `--verify-only`. See [Completion Log Reconcile](docs/daily-log-generation.md#completion-log-reconcile-nova-mind561).
- Deploys `memory/scripts/extraction-replay.sh` (nova-mind#485) to `~/.openclaw/scripts/` via the generic scripts-copy step above — no dedicated cron entry is installed for it (unlike `generate-daily-log.py`/`completion-log-reconcile.py`); add one manually if scheduled replay is desired. See [Memory Extraction Pipeline](docs/memory-extraction-pipeline.md#1a-failure-handling-extraction_failures-dead-letter-table--replay-485).

#### Verification
- Tests database connection
- Runs a simple query to verify schema
- Lists installed hooks
- Provides next steps

## What the Installer Does

### Output Example

```
═══════════════════════════════════════════
  nova-mind installer
═══════════════════════════════════════════

Checking prerequisites...
  ✅ PostgreSQL installed (16.11)
  ✅ psql command available
  ✅ PostgreSQL service running
  ⚠️  ANTHROPIC_API_KEY not set (extraction will fail)
  ✅ pgvector extension available

Database setup...
  ✅ Database 'nova_memory' exists  (or 'argus_memory', 'nova_staging_memory', etc.)
  ✅ Database connection verified
  ✅ Schema applied successfully
      Skipped 315 existing objects
      Total tables in database: 55

Hooks installation...
  ✅ memory-extract installed
  ✅ session-init installed
  ✅ turn-context plugin installed

Scripts setup...
  ✅ Made 13 scripts executable
  ✅ Python3 available
  ⚠️  Missing Python dependencies: anthropic openai
      Install: pip3 install anthropic openai

Verification...
  ✅ Database connection OK
  ✅ Test query OK (found 55 tables)
  ✅ Installed hooks:
      • memory-extract
      • session-init
  ✅ Installed plugins:
      • turn-context

═══════════════════════════════════════════
  Installation complete!
═══════════════════════════════════════════
```

## Environment Variables

The installer and hooks use these environment variables:

### Required for Operation
- The memory-extract plugin's OpenRouter API key, resolved via a `secrets.providers` exec
  SecretRef (see [Exec Secret Provider Requirements](#exec-secret-provider-requirements-passenv--jsononly--trusteddirs-nova-mind830)
  below) — not a plain `ANTHROPIC_API_KEY` environment variable.
- **Embeddings**: Uses local Ollama with `snowflake-arctic-embed2` model (no API key required)

### Optional Configuration
- `OPENCLAW_WORKSPACE` - Override default workspace path
- `PGUSER` - PostgreSQL user (default: current OS user)
- `PGHOST` - Database host (default: localhost)
- `PGDATABASE` - Database name (default: `${USER//-/_}_memory`, e.g., `nova_memory`)
- `PGPASSWORD` - Database password (optional); set in `~/.openclaw/postgres.json` for persistence

### Hook-Specific Settings
- `SEMANTIC_RECALL_TOKEN_BUDGET` - Max tokens for recall (default: 1000)
- `SEMANTIC_RECALL_HIGH_CONFIDENCE` - Confidence threshold (default: 0.7)

## Exec Secret Provider Requirements (passEnv / jsonOnly / trustedDirs, nova-mind#830)

`agent-install.sh` wires the `memory-extract` plugin's `extraction.apiKey` as a SecretRef that
points at a `secrets.providers` entry of `"source": "exec"` in `~/.openclaw/openclaw.json`
(see the installer's own printed instructions when no matching provider exists). The gateway
runs that provider's `command` in a **sanitized environment** — it does **not** inherit the
gateway process's own env (including `HOME`) unless the provider config explicitly says so, and
it expects the command's stdout to be **JSON** unless told otherwise. Both expectations broke a
staging install (`SECRET_SURFACE_UNAVAILABLE`, see QA validation for nova-workspace#309 step 8)
because the documented example omitted them. An exec provider config needs:

- **`passEnv`** — an explicit array of environment variable names to forward from the gateway
  process into the spawned command. At minimum this must include `"HOME"` if the command (e.g.
  the `op` CLI) reads anything under `$HOME` (config, session cache); it must also include
  whatever variable carries the 1Password Service Account token for a non-interactive `op`
  invocation (e.g. `"OP_SERVICE_ACCOUNT_TOKEN"`). Without `passEnv`, the command runs with
  **no** `HOME` and no token — it fails every time, not intermittently.
- **`jsonOnly`** — set to `false` when the `command` prints a bare value (e.g. `op item get ...
  --reveal`, which prints the raw secret string with a trailing newline, not a JSON document).
  The gateway's default assumes JSON-formatted provider output; leaving `jsonOnly` unset (or
  `true`) against a bare-string command produces a parse failure, not a clear error about the
  provider itself.
- **`trustedDirs`** — an array of directories the provider's `command` must live in. This is a
  security gate: it prevents a `secrets.providers` entry from pointing at an arbitrary or
  untrusted executable path. Set it to the directory that actually contains `command` (e.g. the
  install directory of the `op` binary or of `nova-op` itself).
- **Owner/mode of `command`** — the executable referenced by `command` should follow the same
  ownership and permission discipline as `nova-op` itself: owned by the agent's own unix user,
  not group- or world-writable, so a different local user cannot swap in a different binary at
  that path and have the gateway execute it with the token `passEnv`'d to it.

### Worked example (placeholder IDs — replace before use, never commit real item/vault IDs)

```json
{
  "secrets": {
    "providers": {
      "op_openrouter": {
        "source": "exec",
        "command": "/home/nova/.local/bin/op",
        "args": [
          "item", "get", "REPLACE_WITH_ITEM_ID",
          "--vault", "REPLACE_WITH_VAULT_ID",
          "--fields", "label=credential",
          "--reveal"
        ],
        "passEnv": ["OP_SERVICE_ACCOUNT_TOKEN", "HOME"],
        "jsonOnly": false,
        "timeoutMs": 15000,
        "trustedDirs": ["/home/nova/.local/bin"]
      }
    }
  }
}
```

With this provider configured, re-run `agent-install.sh` to wire the `extraction.apiKey`
SecretRef automatically. See `memory/scripts/nova-op-item-map.example.json` for the parallel
item-map format used by scripts that call `nova-op` directly rather than through a gateway
exec secret provider.

### Semantic Recall Context Budget Architecture

### Turn-Context Plugin: Semantic Recall Context Budget Architecture

The `turn-context` plugin's recall module (replacing the old `semantic-recall` hook) uses a two-tier injection strategy to stay within context window limits:

1. **Query:** All relevant `source_type`s are queried with vector similarity search, then scored as `vector_similarity × priority_weight` from `memory_type_priorities`.
2. **Threshold gating:** Results above `SEMANTIC_RECALL_HIGH_CONFIDENCE` (default 0.7) get full content injected. Results below the threshold get a summary (just the source_type and a snippet).
3. **Token budget:** Total injected content is limited to `SEMANTIC_RECALL_TOKEN_BUDGET` (default ~1000 tokens). Results are included in priority order until the budget is exhausted.
4. **Priority weighting:** Higher-priority source_types (e.g., workflows at 1.50, lessons at 1.30) surface before lower-priority ones (e.g., daily_logs at 0.90). See `memory_type_priorities` table.

This architecture ensures that high-value context (lessons, critical facts) is always injected in full, while lower-value or voluminous data (chat logs, routine agent messages) consumes minimal context budget.

## Post-Installation

After running `shell-install.sh` or `agent-install.sh`, **the hooks are automatically enabled**. Just restart the gateway:

```bash
openclaw gateway restart
```

Verify plugins, memory slot health, and hooks:

```bash
openclaw plugins list
openclaw memory status
openclaw hooks list
```

If manual enablement is needed:

```bash
openclaw plugins enable memory-extract
openclaw plugins enable nova-mind-memory
openclaw hooks enable session-init
```

> **Note:** The old `semantic-recall` and `agent-turn-context` hooks have been replaced by the `turn-context` plugin, which is installed automatically by `agent-install.sh`. See [#182](https://github.com/NOVA-Openclaw/nova-mind/issues/182).

## Schema Management

Nova-memory uses **declarative schema management** via [`pgschema`](https://github.com/pgplex/pgschema) (pgplex/pgschema). The installer does not run `psql -f schema.sql` directly; instead, it:

1. **Ensures extensions** — attempts `CREATE EXTENSION IF NOT EXISTS` for each extension defined in `database/schema.sql`
2. **Runs pre-migrations** — executes all `*.sql` files in **`database/pre-migrations/`** (repo root — read via `$SCRIPT_DIR/database/pre-migrations` in `agent-install.sh`) in filename order for any data transformations that must happen before the schema diff. Note: `memory/pre-migrations/` also exists but is empty (just `.gitkeep`) and is not read by the installer — do not confuse it with `database/pre-migrations/`. When `PG_SUPERUSER != DB_USER`, each pre-migration file is first copied to a `mktemp`'d `/tmp` path before being handed to the superuser process (nova-mind#663) — the agent's home directory (`0750`) is not traversable by a distinct superuser unix user. Schema-mutating pre-migrations that reference tables the base schema hasn't created yet must guard themselves with a `to_regclass('public.<table>') IS NOT NULL` existence check so they no-op cleanly on a genuinely fresh DB rather than failing with `relation does not exist` (nova-mind#662 — pre-migrations run *before* the base schema apply, so on first install their target tables may not exist yet).
3. **Plans changes** — runs `pgschema plan` to diff `database/schema.sql` against the live database, using `--plan-db` pointing at the target DB for accurate extension type resolution (e.g., `vector` from pgvector). The plan/reorder/apply cycle's intermediate JSON files live in a dedicated `mktemp -d` scratch directory (nova-mind#664) rather than directly in `/tmp`, whose sticky bit blocks the agent user from renaming a file over one owned by a separate superuser role; the plan-output file itself is not pre-created by the agent user, since `pgschema plan` writes it running as the superuser.
4. **Reorders the plan** (nova-mind#597) — runs the plan JSON through `database/plan_reorder.py`, which parses each statement with `pglast` and topologically sorts them by dependency so a `GRANT`/`COMMENT`/view statement never lands before the object it depends on. A reorder failure (malformed plan, unparseable SQL, or a true dependency cycle) aborts the install before apply is attempted.
5. **Hazard check** — blocks destructive operations (DROP TABLE, DROP COLUMN) automatically; the plan is rejected if any are found
6. **Applies changes** — calls `pgschema apply` with the approved (reordered) plan

### Key properties

| Property | Details |
|---|---|
| **No SUPERUSER required for most fresh installs (as of nova-mind#659)** | The installer works with a regular, non-superuser database user for the great majority of DDL — `schema.sql` no longer contains the `ALTER DEFAULT PRIVILEGES FOR ROLE nova` statements that used to require the executing role to be a superuser or a member of role `nova` (those were stripped at dump time in #659 phase 1). A superuser may still be needed for extension installation on hosts where the extension isn't already present. `agent-install.sh` runs an early, non-fatal check (nova-mind#661) that warns if the resolved `PG_SUPERUSER` role is not a real PostgreSQL superuser, so a genuine requirement surfaces immediately rather than as a DDL failure many stages later. |
| **`pgschema` itself does not manage privileges** | `pgschema plan`/`pgschema apply` diff and apply structural DDL only — they silently ignore any `GRANT`/`REVOKE` lines present in `schema.sql`. However, `schema.sql` *does* contain hand-maintained `GRANT`/`REVOKE` statements (column- and table-level privileges), and the installer applies those separately: after a successful `pgschema apply`, a post-apply grant-reconciliation step (issue #452) extracts `GRANT`/`REVOKE` lines from the staged schema file and applies them via the superuser connection. So privileges declared in `schema.sql` **are** enforced on install — just not by `pgschema`. |
| **No ownership management** | No `ALTER TABLE ... OWNER TO` — avoids permission conflicts in multi-user setups |
| **Idempotent** | Re-running on an up-to-date DB is a no-op (`pgschema plan` reports no changes) |
| **Schema file format** | Generated by `pgschema dump`, not `pg_dump` — pure DDL with no `\connect`, `SET ROLE`, or privilege directives |
| **Anti-clobber manifest (nova-mind#624)** | `database/.schema-manifest.toml` lists hand-authored schema objects (currently `append_run_note(integer, text)`) that the automated `pgschema dump` → GitHub sync path (`nova-workspace/scripts/pg-notify-listener.py`, relocated from `cognition/scripts/` in `nova-mind#612`) plus CI `database/check_schema_manifest.py` must never silently remove. See `database/schema-reference.md`'s "Schema Sync Safeguards" section. |
| **Post-schema plugin migrations (`#430`, `#860`)** | After `pgschema apply` and grant reconciliation, `_install_nova_mind_memory_plugin` runs `memory/plugins/nova-mind-memory/database/migrations/090..098.sql` in autocommit `psql -f` mode. |

### Updating the schema

```bash
# 1. Edit the ROOT database/schema.sql to reflect desired state
#    (memory/schema/schema.sql is reference-only, not authoritative)

# 2. Preview the plan (optional)
pgschema plan --host localhost --db nova_memory --user nova \
  --schema public --file database/schema.sql \
  --plan-db nova_memory

# 3. Apply via the installer
./agent-install.sh
```

### Step 1.5: Declarative column/table renames via `renames.json`

Before `pgschema plan/apply`, the installer runs **Step 1.5** which reads `memory/database/renames.json` and applies any declared renames idempotently. This allows schema-breaking renames (e.g., renaming a column that `pgschema` would otherwise treat as a drop + add) to be performed safely in-place.

**File location:** `memory/database/renames.json`

**Format:**
```json
{
  "renames": [
    { "table": "my_table", "column": { "from": "old_name", "to": "new_name" }, "pr": "#123" },
    { "table": "my_table", "drop": "obsolete_col", "pr": "#123", "reason": "No longer needed" }
  ]
}
```

**Behavior:**
- For each `column` rename: checks `information_schema.columns` for the `from` column. If present, runs `ALTER TABLE … RENAME COLUMN`. If absent (already renamed), skips with an info message.
- For each `drop` entry: the column path is added to the pgschema hazard-count whitelist, so `pgschema plan` does not block the apply for this intentional drop.
- Idempotent: safe to run the installer multiple times.

**When to add a new rename:** When a schema change requires renaming or dropping a column that `pgschema` would refuse to apply automatically (because it can't distinguish rename from drop+add), declare it in `renames.json` so the installer can handle it.

### Pre-migrations (for data transformations)

If a schema change requires a data migration to run first (e.g., rename a column and backfill), place a `.sql` file in **`database/pre-migrations/`** (repo root):

```
database/pre-migrations/
└── 001_rename_foo_to_bar.sql   # Runs before pgschema plan
```

Files are executed in filename order. After the pre-migration completes, `pgschema plan` will see the updated DB state.

> **Do not confuse this with the root-level `pre-migrations/` directory** (see its own
> `pre-migrations/README.md`) — that holds a separate, unrelated set of one-off manual data
> migration scripts (SE Run #27 portfolio schema cleanup) that `agent-install.sh` does
> **not** execute. Only `database/pre-migrations/` is read by the installer.

### Ignoring objects

The `.pgschemaignore` file (TOML format) lists objects that `pgschema` should ignore — useful for temporary tables or objects managed outside this repo:

```toml
# .pgschemaignore
[tables]
patterns = ["temp_*"]
```

## Manual Installation (Old Method)

The old `install-hooks.sh` script used symlinks, which caused issues with OpenClaw. 
The new `install.sh` copies hooks instead, which is more reliable.

If you previously used symlinks (old method installed to `~/.openclaw/workspace/hooks/`), remove them first:

```bash
# Clean up old hooks
rm -rf ~/.openclaw/workspace/hooks/memory-extract
rm -rf ~/.openclaw/workspace/hooks/semantic-recall
rm -rf ~/.openclaw/workspace/hooks/session-init
rm -rf ~/.openclaw/hooks/memory-extract
rm -rf ~/.openclaw/hooks/semantic-recall
rm -rf ~/.openclaw/hooks/session-init
rm -rf ~/.openclaw/hooks/agent-turn-context
# The turn-context plugin replaces semantic-recall and agent-turn-context - see #182
```

Then run the new installer:

```bash
./agent-install.sh
```

## Troubleshooting

### PostgreSQL Not Running
```bash
# Ubuntu/Debian
sudo systemctl start postgresql

# macOS
brew services start postgresql
```

### Missing pgvector Extension
```bash
# Ubuntu/Debian (PostgreSQL 16)
sudo apt install postgresql-16-pgvector

# macOS
brew install pgvector
```

### Python Dependencies
```bash
# Managed automatically in ~/.local/share/$USER/venv by agent-install.sh:
pip3 install psycopg2-binary requests json_repair pglast==6.16
```

### Database Connection Issues

Check PostgreSQL is accepting connections:
```bash
psql -c '\conninfo'
```

### Plugin or Hook Not Working

Check plugin, memory-slot, and hook status:
```bash
openclaw plugins list
openclaw memory status
openclaw hooks list
```

Check gateway logs for `[memory-extract]` and `[nova-mind-memory]` diagnostics.

### Ghost Embeddings (Stale Semantic Recall Results)

**Symptoms:** The agent mentions facts or events that seem outdated, contradictory, or reference entities that no longer exist. Semantic recall returns results that don't match current database state.

**Cause:** Deleted or archived source records (entity_facts, lessons, events) leave orphaned vector entries in `memory_embeddings`. The vector is still valid — it surfaces in similarity searches — but the data it references is gone or replaced.

**Detection:**
```sql
-- Find orphaned entity_fact embeddings
SELECT me.id, me.source_type, me.source_id
FROM memory_embeddings me
LEFT JOIN entity_facts ef ON me.source_type = 'entity_fact' AND me.source_id = ef.id
WHERE me.source_type = 'entity_fact' AND ef.id IS NULL;

-- Check total orphans across all source types
SELECT me.source_type, COUNT(*) as orphan_count
FROM memory_embeddings me
LEFT JOIN entity_facts ef ON me.source_type = 'entity_fact' AND me.source_id = ef.id
LEFT JOIN lessons l ON me.source_type = 'lesson' AND me.source_id = l.id
LEFT JOIN events e ON me.source_type = 'event' AND me.source_id = e.id
WHERE (me.source_type = 'entity_fact' AND ef.id IS NULL)
   OR (me.source_type = 'lesson' AND l.id IS NULL)
   OR (me.source_type = 'event' AND e.id IS NULL)
GROUP BY me.source_type;
```

**Fix:** Delete orphaned embedding rows:
```sql
DELETE FROM memory_embeddings me
USING memory_embeddings me2
LEFT JOIN entity_facts ef ON me2.source_type = 'entity_fact' AND me2.source_id = ef.id
WHERE me.id = me2.id
  AND me2.source_type = 'entity_fact' AND ef.id IS NULL;
```

**Prevention:** The `memory-maintenance.py` script handles some cleanup but does not yet detect ghost embeddings automatically. Adding a cascading trigger that deletes embeddings when source records are deleted would prevent this entirely.

## Performance Optimization

### Vector & Full-Text Indexes (`idx_memory_embeddings_vector` + GIN FTS + Empty-Table Canary)

`database/schema.sql` and migrations `095`/`096` declare both `ivfflat` cosine indexes (`idx_memory_embeddings_vector`, `idx_nova_flush_notes_vector`) and GIN full-text expression indexes (`idx_memory_embeddings_content_fts`, `idx_nova_flush_notes_content_fts`) used by `nova-mind-memory`'s KNN-split hybrid search (`SET ivfflat.probes = 10`).

#### Empty-Built IVFFlat Centroid Caveat & Automatic Canary (`TC-430-137`)

An `ivfflat` index created on an **empty** table before bulk embeddings are loaded can draw degenerate k-means centroids and return 0 rows on index scans even after data is inserted:

- **Automatic detection:** `nova-mind-memory` runs a one-time read-only probe per process per database at pool open (`NMM_IVFFLAT_CANARY=off` to opt out). If rows exist and sequential scan returns hits while `enable_seqscan=off` returns zero, `health()` reports `degraded` naming the exact remediation.
- **Remediation after initial bulk embedding load:**
  ```sql
  REINDEX INDEX CONCURRENTLY idx_memory_embeddings_vector;
  ```

#### When to Enable the Index

After you have accumulated **> 1000 embeddings**, you can add the index for better performance:

```sql
-- Connect to your database
psql -U $(whoami) -d $(whoami | tr '-' '_')_memory

-- Add the index
CREATE INDEX idx_memory_embeddings_vector ON memory_embeddings 
  USING ivfflat (embedding vector_cosine_ops) WITH (lists='100');

-- Optional: Add index for archive table if you use it
CREATE INDEX memory_embeddings_archive_embedding_idx ON memory_embeddings_archive 
  USING ivfflat (embedding vector_cosine_ops) WITH (lists='100');
```

#### Check Your Embedding Count

```sql
-- Check how many embeddings you have
SELECT COUNT(*) FROM memory_embeddings;

-- If > 1000, you can safely add the index
```

#### Performance Impact

- **Without index (< 1000 rows):** Queries are fast enough (< 100ms)
- **With index (> 1000 rows):** Significant speedup for semantic search
- **With index (< 100 rows):** Queries break, return wrong results ❌

## Architecture

### Source Repository
```
nova-mind/memory/
├── verify-installation.sh  # Verification script
├── schema/
│   └── schema.sql          # Historical memory reference (root database/schema.sql is authoritative)
├── hooks/                  # OpenClaw hooks (source)
│   └── session-init/       # Initializes session context
├── plugins/                # OpenClaw Plugin SDK plugins
│   ├── nova-mind-memory/   # Memory-slot plugin (kind: "memory", migrations 090-098, #430/#860)
│   ├── memory-extract/     # Inbound extraction + outbound message_sent transcript capture (#726/#748)
│   └── turn-context/       # Consolidates old semantic-recall + agent-turn-context (#182)
└── scripts/                # Shell and Python scripts (source)
    ├── extract_memories.py # Inbound LLM extraction entry point spawned by memory-extract plugin
    ├── extraction-replay.sh # Dead-letter replay for pending extraction_failures rows (#485)
    ├── proactive-recall.py # Semantic recall helper spawned by turn-context
    └── ...                 # Daily-log, reconcile, and maintenance utility scripts
```

> **Note:** The authoritative schema for the unified nova-mind system lives at `nova-mind/database/schema.sql` (paired with `nova-mind/database/.pgschemaignore` and `database/pre-migrations/`).

### After Installation (`~/.openclaw/`)
```
~/.openclaw/extensions/
├── nova-mind-memory/   # Memory-slot plugin (dist/ + runtime deps; plugins.slots.memory)
├── memory-extract/     # Bilateral transcript capture + inbound extraction plugin
└── agent_config_sync/  # Cognition DB→agents.json sync plugin

~/.openclaw/plugins/
├── turn-context/       # Per-turn entity resolution, semantic recall, domain hints, reminders
└── self-awareness/     # Outbound trigger detection (confidence-check disabled per #342)

~/.openclaw/hooks/
├── session-init/       # → Uses scripts/generate-session-context.sh
└── db-bootstrap-context/ # → Cognition agent:bootstrap DB loader
```

All hooks now use **absolute paths** via `os.homedir()/.openclaw/` to locate scripts (#174), replacing the previous `../../scripts/` relative path scheme. This resolves issues when hooks are installed to `~/.openclaw/hooks/` where relative paths from legacy locations break.

The turn-context plugin uses dynamic imports from `~/.openclaw/lib/` for the entity-resolver and pg-pool modules.

### Hook Script Path Resolution

Each hook resolves its script path using `join(os.homedir(), '.openclaw', 'scripts', '<script-name>')`:

| Hook / Plugin | Script / Backend | Path Resolution |
|---------------|------------------|----------------|
| `nova-mind-memory` plugin | PostgreSQL `pg.Pool` + Pass-1 `extract_memories.py` replay | `~/.openclaw/postgres.json` + `~/.openclaw/scripts/extract_memories.py` |
| `memory-extract` plugin | `extract_memories.py` (inbound only) | `os.homedir() + /.openclaw/scripts/extract_memories.py` |
| `session-init` hook | `generate-session-context.sh` | `os.homedir() + /.openclaw/scripts/generate-session-context.sh` |
| `turn-context` plugin | `proactive-recall.py` + `entity-resolver` | `~/.openclaw/scripts/proactive-recall.py` + `~/.openclaw/lib/` |

## Portability

The system is designed to be portable:
- No hardcoded user-specific paths (uses `os.homedir()` at runtime)
- All hooks resolve scripts via `os.homedir()/.openclaw/scripts/`
- Hooks no longer rely on `__dirname`-relative paths that break after installation
- Database connection via environment variables with `~/.openclaw/lib/` loaders

You can clone nova-mind anywhere and install it:

```bash
git clone https://github.com/NOVA-Openclaw/nova-mind.git /opt/nova-mind
cd /opt/nova-mind
./agent-install.sh
```

## Credits

- Original nova-memory system by Nova. Consolidated into nova-mind 2026-02.
- Installation improvements and relative path refactor: 2026-02-10
