# Database Bootstrap Context System

Automatic agent context loading from PostgreSQL database with file fallbacks.

> *Before the first word,*
> *the database speaks: here, begin—*
> *mem'ry precedes thought*
>
> — **Erato**

## Overview

OpenClaw agents normally load context from workspace files. This system replaces that with **database-backed context** that can be updated without touching the filesystem, with per-agent customization based on domains and roles.

## Context Types

All context is stored in a single table: `agent_bootstrap_context`.

### UNIVERSAL

Context injected into **every agent** regardless of identity or domain.

- Core infrastructure principles
- Workspace paths, database access, communication patterns

There should be very little here — only truly universal operating principles.

### GLOBAL

Context injected into **every agent**. System-wide rules and architecture.

- Coordination rules (check before starting, use SE workflow, document handoffs)
- System context (shared resources, communication patterns)

### DOMAIN

Context injected into agents **based on their domain assignments** (via `agent_domains` table). Any agent assigned to a domain receives that domain's context.

- **Software Engineering** — coding practices, testing requirements, development standards, issue-driven development, programming best practices
- **Technical Writing** — documentation standards, style guides
- **Version Control** — git operations, repo templates, schema sync
- **Information Security** — security principles, audit procedures
- **Systems Administration** — sysadmin context, infrastructure principles
- **OpenClaw Development** — OpenClaw-specific config and development practices
- **Library** — library workflow, database reference
- etc.

**Key principle:** If knowledge applies to a _domain_ rather than a specific agent, it belongs in a DOMAIN record. Multiple agents can share a domain. When a new agent is assigned to a domain, they automatically inherit all domain knowledge.

### WORKFLOW

Workflow context is **dynamically generated** by the `get_agent_bootstrap()` function from the `workflows` and `workflow_steps` tables. Agents receive full workflow definitions for any workflow they participate in, matched by domain overlap.

**⚠️ Never store workflow summaries as static entries.** They will go stale. The function builds current workflow content on every call.

### AGENT

Context injected into a **specific named agent only**. This is the only context type matched by agent name.

**AGENT records should contain identity context only:**
- Who the agent is (name, role, personality, vibe)
- What the agent's scope is (what they do and don't do)
- How the agent communicates (tone, style)
- Key tools specific to this agent (not domain tools)

**AGENT records should NOT contain:**
- Domain knowledge (use DOMAIN records)
- Workflow definitions (generated dynamically)
- Coding practices, documentation standards, etc. (these are domain knowledge)
- Static workflow summaries or snapshots (will go stale)

If you're adding context and thinking "any agent working in X domain would need this" — it's a DOMAIN record, not an AGENT record.

## Architecture

```
Agent Spawn Request
        ↓
agent:bootstrap event fires
        ↓
db-bootstrap-context hook intercepts
        ↓
get_agent_bootstrap(agent_name)
        ↓
┌─────────────────────────────────────────┐
│ 1. UNIVERSAL records (all agents)       │
│ 2. GLOBAL records (all agents)          │
│ 3. DOMAIN records (by agent_domains)    │
│ 4. WORKFLOW records (by domain overlap) │  ← dynamically generated
│ 5. AGENT records (by agent name)        │
└─────────────────────────────────────────┘
        ↓
    ┌─── Database available? ───┐
    │                           │
   YES                         NO
    │                           │
    ↓                           ↓
Return DB context      Try fallback files
    │                  (~/.openclaw/bootstrap-fallback/)
    │                           │
    │                  ┌── Found? ──┐
    │                  │            │
    │                 YES          NO
    │                  │            │
    │                  ↓            ↓
    │           Return files   Emergency context
    └──────────┬────────────────────┘
               ↓
    Inject into event.context.bootstrapFiles
               ↓
    Agent starts with loaded context
```

## Domain Assignment

Agents receive DOMAIN context based on their entries in the `agent_domains` table:

```sql
-- See which domains an agent is assigned to
SELECT domain_topic FROM agent_domains ad
JOIN agents a ON a.id = ad.agent_id
WHERE a.name = 'nova';

-- See which agents are in a domain
SELECT a.name FROM agents a
JOIN agent_domains ad ON a.id = ad.agent_id
WHERE ad.domain_topic = 'Software Engineering';
```

## Focus Subagents & Channel-Bound Focus Agents (nova-mind#850 v3, nova-mind#718)

> *Old walls fall at dawn—*
> *from one well, a narrowed gaze*
> *meets each chosen craft*
>
> — **Focus[Creative Writing]**

A **focus** runs in two complementary session shapes, both served by the sibling SQL function `get_agent_focus_bootstrap(agent, domains)` (migration `cognition/migrations/067_focus_bootstrap.sql`):

1. **Spawned Focus subagent (`nova-mind#850`, `:subagent:` session key):** A same-agent (or named) subagent spawn whose domain assignment rides the spawn label `Focus[<domain>]` (comma-separated for several; first occurrence only, case-insensitive, canonicalized against the live domain list). Every subagent session — labeled or not — runs `get_agent_focus_bootstrap(agentName, <domains|NULL>)` using that session agent's own `AGENT` rows, and every returned file is named `AGENTS.md` so OpenClaw's subagent session filter preserves all `db:` records (`nova-mind#852`).
2. **Channel-bound Focus route agent (`nova-mind#718`, `^focus-<slug>` agent ID):** A dedicated route-bound agent (`focus-library`, `focus-research`, `focus-law`, etc., matched case-insensitively by `matchFocusAgentId()`; bare `'focus'`, empty/whitespace `'focus-'`, and non-prefixed `'my-focus-library'` do **not** match) bound directly to a channel via OpenClaw `RouteBindingSchema` (`agent:focus-<slug>:discord:channel:<id>`, **not** a `:subagent:` spawn — or spawned directly as `focus-<slug>`):
   - **Host-peer `AGENT` rows:** Because a dedicated `focus-*` agent owns no `AGENT` bootstrap rows of its own, `get_agent_focus_bootstrap` receives the **host peer** (`resolveHostPeer()`, defaulting to the gateway OS user `osUser`; overridable in tests via `setHostPeerOverride()`) so the focus agent runs the host peer's `SOUL`/`IDENTITY` paired with domain-scoped records.
   - **Strict non-`NULL` domain precedence:** `Focus[...]` spawn label > `agent_domains` table assignment (`fetchFocusAgentDomains()`, e.g. `focus-law` → `Delaware Law`, `Law`, `Texas Law`; degrades non-fatally on query failure) > canonicalized slug (e.g. `focus-library` → `Library`). Domains are canonicalized against `liveDomains`, deduplicated in order, and **never** `NULL` (preventing host-peer orchestrator domain leakage).
   - **Fail-closed unknown slugs:** If an unmatched slug resolves to no known domain, `get_agent_focus_bootstrap` emits a PostgreSQL `NOTICE` and returns `0` `DOMAIN`/`WORKFLOW` rows without leaking host-peer domains.
   - **Native filenames on channel sessions:** Non-`:subagent:` channel-bound `focus-*` sessions preserve native `db:<source>/<filename>` filenames (`name === undefined`); the `AGENTS.md` rename applies strictly when `isSubagentSessionKey` is true.

Across **both** Focus shapes (`isFocusTurn = isSubagent || isFocusAgent`):
- `UNIVERSAL` + `GLOBAL` (identical to the primary selection)
- `AGENT` rows **minus `HEARTBEAT`** — no DB or static-file fallback path (`loadFallbackFiles(agentName, isFocusTurn)`) ever delivers `HEARTBEAT` to a subagent or `focus-*` agent
- the resolved focus domains' `DOMAIN`/`WORKFLOW` rows only (or, for an unlabeled non-`focus-*` subagent, the agent's own domain selection with `NULL` domains and no scope clause)
- the `FOCUS_SCOPE` clause whenever focus domains are present
- discovery records (`FOCUS_SPAWNING` + `db:GENERATED/DOMAIN_INDEX.md`) delivered to main/peer sessions, channel-bound `focus-*` sessions, and any subagent with resolved focus domains (omitted only for unlabeled non-focus subagents)

**Topology:** `agent_bootstrap_context` in each peer DB is a VIEW —
UNIVERSAL/GLOBAL/DOMAIN federate from `shared_memory.agent_bootstrap_context`
(base) via the `shared_bootstrap_context` foreign table; AGENT/SYSTEM live in
the local `agent_bootstrap_context_local` base. `priority_rank` sits on BOTH
base tables (migration 069 = shared side, run first; 068 = peer side: local
column, foreign-table refresh, view with a `side` column, helpers).

Both functions also return `priority_rank`, the row `id`, and `side`.
`get_agent_bootstrap()` keeps the same row SET for non-subagent sessions
(SNAP asserts set equality).
The hook orders ALL records by `priority_rank` (drop-order rework, migrations
068+069: one unique rank per record per base table, seeded in tier bands with
gaps; generated items hold shared placeholder ranks; NULL ranks load last by
id with a warning; ties order shared-before-local then id, warned loudly, and
`bootstrap_assert_no_rank_conflicts()` validates cross-table collisions) and applies
the model-aware budget for every session: whole-record drops from the END of
the rank order, one log line per drop, capped by the OpenClaw limits and 20%
of the primary model's context window × CHARS_PER_TOKEN=4, read from the
agent's own DB's `ai_models`; missing/NULL window → caps-only budget +
warning. See the hook's `HOOK.md` for the full v3 rules (delivery mechanics,
discovery records, label resolution order, rank contract).

## Database Schema

### View / Base Table: `agent_bootstrap_context` (`agent_bootstrap_context_local` + `shared_bootstrap_context`)

| Column | Type | Description |
|--------|------|-------------|
| `id` | serial | Primary key |
| `context_type` | text | `UNIVERSAL`, `GLOBAL`, `DOMAIN`, `AGENT`, `SYSTEM` |
| `file_key` | text | Identifier (becomes `{file_key}.md` in output; `SYSTEM_PROMPT` for `SYSTEM`) |
| `content` | text | The actual context content |
| `description` | text | Human-readable description |
| `updated_at` | timestamptz | Last modification time |
| `updated_by` | text | Role that last modified this entry |
| `agent_name` | text | Agent name (`AGENT`/`SYSTEM` types; `NULL` for `UNIVERSAL`/`GLOBAL`/`DOMAIN`) |
| `domain_names` | text[] | Domain name array (`DOMAIN` type; `NULL` for `UNIVERSAL`/`GLOBAL`) |
| `priority_rank` | integer | Ascending load-priority rank (Focus v3 `#850`, migrations `068`/`069` & pre-migration `010`) |

### Function: `get_agent_bootstrap(agent_name text)`

Returns all context for an agent:

```sql
SELECT source, filename, content FROM get_agent_bootstrap('nova');
```

Sources returned (UPPERCASE — these strings feed `db:${source}/${filename}` path emission in the hook handler, e.g. `db:UNIVERSAL/CORE.md`, `db:DOMAIN:Project Leadership/ORCHESTRATION.md`):
- `UNIVERSAL` — UNIVERSAL records
- `GLOBAL` — GLOBAL records
- `DOMAIN:<name(s)>` — DOMAIN records matched by agent_domains; `<name(s)>` is a comma-joined list when a record is shared across multiple domains
- `WORKFLOW:<name>` — dynamically generated from workflows + workflow_steps
- `AGENT` — AGENT records matched by name

The synthetic `db:<SOURCE>/<filename>` identifiers produced from these labels are preserved verbatim by the gateway's bootstrap-files sanitizer (see `nova-openclaw/src/agents/bootstrap-files.ts`, `SYNTHETIC_PATH_PREFIX`) — they are not resolved against the workspace root.

### Supporting tables

- `agent_domains` — Maps agents to domains (used for DOMAIN and WORKFLOW context resolution)
- `workflows` / `workflow_steps` — Source for dynamic WORKFLOW context generation

## Fallback System

Three-tier fallback:
1. **Database** — Primary source via `get_agent_bootstrap()`
2. **Static files** — `~/.openclaw/bootstrap-fallback/*.md` (synced by `cognition/focus/bootstrap-context/install.sh::sync_fallback_files`)
3. **Emergency context** — Minimal recovery instructions

**Immutable / unwritable fallback targets (`#881`):** If an existing target file such as `~/.openclaw/bootstrap-fallback/AGENTS.md` is `chattr +i` immutable or unwritable (e.g. `root:root 0444`), `sync_fallback_files` skips it silently when checksum-identical and, when content differs, emits an actionable warning naming `target`, `source`, and the exact `sudo chattr -i` / `sudo install -o root -g root -m 0444` / `sudo chattr +i` remediation while continuing to copy writable sibling files. It reports honest `copied`, `unchanged`, and `not updated (immutable/unwritable)` counts instead of swallowing `cp` errors. `agent-install.sh::sync_directory` applies the same writeability-first + `lsattr -d` attribute-field-1 check (tracking `SYNC_IMMUTABLE` / `immutable-skipped`) across directory syncs including `fallback/AGENTS.md`.

## Hook

The `db-bootstrap-context` hook intercepts `agent:bootstrap` events and replaces the default filesystem-based context loading with database queries.

**Hook directory:** `~/.openclaw/hooks/db-bootstrap-context/`

Required files:
- `HOOK.md` — metadata with `metadata: {"openclaw":{"events":["agent:bootstrap"]}}`
- `handler.ts` — hook handler
- `package.json` — must include `"type": "module"` for ESM imports

The hook uses `loadPgEnv()` from `~/.openclaw/lib/pg-env.ts` to load database credentials from `~/.openclaw/postgres.json`.

## File Structure

```
bootstrap-context/
├── README.md                    # This file
├── install.sh                   # Installation script
├── schema/
│   └── bootstrap-context.sql    # Database table definition
├── sql/
│   └── migrate-initial-context.sql  # Import existing files
├── hook/
│   ├── handler.ts               # OpenClaw hook
│   ├── HOOK.md                  # Hook metadata
│   └── package.json             # ESM module config
├── fallback/
│   ├── UNIVERSAL_SEED.md        # Fallback files
│   ├── AGENTS.md
│   ├── SOUL.md
│   └── ...
└── docs/
    └── MANAGEMENT.md
```

## Ownership & Write Protection (`nova-mind#595`, `#850`)

**Newhart (NHR Agent)** is the consulting domain owner for cross-agent bootstrap architecture:

- **Federated rows (`UNIVERSAL`, `GLOBAL`, shared `DOMAIN`):** Canonical in `shared_memory.agent_bootstrap_context`; writing to them through a peer's `agent_bootstrap_context` view is rejected by `INSTEAD OF` triggers directing edits to `shared_memory` (`database/BOOTSTRAP-FDW-REPLICATION.md`).
- **Local rows (`AGENT`, `SYSTEM`):** Stored in each peer's `agent_bootstrap_context_local`. At the trigger level (`protect_bootstrap_context_writes_v2()`, clarified in `nova-mind#595`), hard write protection applies only to peer `AGENT` `SOUL` records (`nova`, `graybeard`, `newhart`, `victoria`); peer agents may manage their own and their subagents' non-`SOUL` bootstrap records, consulting Newhart on structural designs.

## License

MIT License — Part of [nova-mind](https://github.com/NOVA-Openclaw/nova-mind)
