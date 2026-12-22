---
name: db-bootstrap-context
description: "Loads agent bootstrap context from PostgreSQL database"
metadata: {"openclaw":{"events":["agent:bootstrap"]}}
---

# Database Bootstrap Context Hook

Loads agent context from PostgreSQL database instead of filesystem files.

## How It Works

1. Intercepts `agent:bootstrap` event (fires before agent session starts)
2. Loads PostgreSQL connection settings from `~/.openclaw/postgres.json`
3. If a `bootstrap` section exists, uses it to choose the bootstrap database
4. Queries `get_agent_bootstrap(agent_name)` against the resolved database
5. Returns universal context + agent-specific context
6. Falls back to static files in `~/.openclaw/bootstrap-fallback/` if database unavailable
7. Uses emergency minimal context if everything fails

## Focus Subagent & Channel-Bound `focus-*` Sessions (nova-mind#850 v3, nova-mind#718)

Focus composition (`isFocusTurn = isSubagent || isFocusAgent`) activates for **two** session shapes:

- **Subagent spawns (`nova-mind#850`):** Any session key matching `isSubagentSessionKey` (`subagent:...`, or `agent:<id>:subagent:<uuid>`). Domain assignment rides the spawn label `Focus[<domain>]` (comma-separated `Focus[Domain A, Domain B]`; case-insensitive `Focus[...]`, **first** occurrence only, whitespace-tolerant, `Focus[]` = no label).
- **Dedicated channel-bound `focus-<slug>` route agents (`nova-mind#718`):** Any `agentId` matching `matchFocusAgentId` (`/^focus-(.+)$/i` after trimming — e.g. `focus-library`, `focus-research`, `focus-law`; bare `'focus'`, empty/whitespace `'focus-'`, and non-prefixed `'my-focus-library'` do **not** match). These agents bind directly to channels via OpenClaw `RouteBindingSchema` (`agent:focus-library:discord:channel:<id>` — **not** subagent-shaped) or may also be spawned.

For every Focus turn the hook:

1. **Resolves any spawn label (subagent sessions only):** Reads `event.context.sessionLabel` (`nova-openclaw#268`) first; when absent on a subagent session, falls back to a `try/catch`-guarded read of `~/.openclaw/agents/<id>/agent/openclaw-agent.sqlite` (`session_nodes`). Channel-bound non-`:subagent:` sessions have no child session entry and skip SQLite label lookup.
2. **Resolves `AGENT`-row owner and domain list, then calls `get_agent_focus_bootstrap(agentRowsOwner, <domains|NULL>)`:**
   - **Plain subagents (`!isFocusAgent`):** `agentRowsOwner = agentName`. With a `Focus[...]` label, `domains` are canonicalized against `liveDomains` and deduplicated; without a label (e.g. named cross-agent `coder`), `domains = NULL` selects the agent's own `agent_domains` with no `FOCUS_SCOPE` clause.
   - **Dedicated `focus-<slug>` agents (`isFocusAgent`, channel-bound or spawned, `#718`):** `agentRowsOwner = resolveHostPeer()` (defaults to gateway `osUser`; overridable in tests via `setHostPeerOverride()`) so the focus agent inherits the host peer's `SOUL`/`IDENTITY` without owning separate `AGENT` rows. Domains are **never `NULL`** (passing `NULL` would leak the host peer's orchestrator domains) and resolve in strict precedence:
     1. `Focus[...]` spawn label (when present on a spawned `focus-*` session)
     2. `agent_domains` table assignment (`fetchFocusAgentDomains(agentName)` joining `agent_domains` to `agents` case-insensitively — e.g. `focus-law` → `Delaware Law`, `Law`, `Texas Law`; degrades non-fatally to empty on DB error)
     3. Canonicalized slug from `focus-<slug>` (e.g. `focus-library` → `Library`)
     All resolved domains are canonicalized against `liveDomains` (case- and separator-insensitive: `project-management` matches `Project Management`) and deduplicated in order (`[...new Set(canonical)]`).
   - **Fail-closed unknown domains / slugs:** Unmatched label domains or unknown `focus-<slug>` slugs pass through unmatched to `get_agent_focus_bootstrap`, emitting a PostgreSQL `NOTICE` and returning `0` `DOMAIN`/`WORKFLOW` rows — never an error and never a fallback to host-peer domains.
   - **Non-subagent, non-`focus-*` primary/peer sessions:** Call unchanged `get_agent_bootstrap(agentName)`.
3. **Applies subagent `AGENTS.md` naming strictly by session-key shape (`#852`, `#718`):**
   - When `isSubagent` is true (`:subagent:` session key), every returned file is given `name: "AGENTS.md"` (keeping its distinct `db:<source>/<filename>` path) so OpenClaw's post-hook subagent filter retains every record.
   - When `!isSubagent` (including channel-bound `agent:focus-<slug>:discord:channel:<id>` route sessions), files keep their native `db:<source>/<filename>` shape (`name === undefined`), matching primary/peer sessions.
4. **Excludes `HEARTBEAT` across every Focus path (`isFocusTurn`):**
   `isHeartbeatBootstrapFile` matches on basename, so both `db:AGENT/HEARTBEAT.md` (SQL survivor drop) and `fallback:HEARTBEAT.md` (`loadFallbackFiles(agentName, isFocusTurn)`) are excluded for **every** subagent and **every** `focus-*` agent (the host peer already heartbeats). Primary/peer main sessions keep `HEARTBEAT` on both paths.

## Priority-rank order and model-aware budget (nova-mind#850 drop-order rework, topology-corrected + #767/#795/#854)

For **every** session type, records load in `priority_rank` order (ascending)
and drop from the END (highest rank first) when over budget: **whole records
only, never a mid-record cut, one log line per drop.**

**Topology (corrected 2026-12-05):** each peer's `agent_bootstrap_context`
is a VIEW — UNIVERSAL/GLOBAL/DOMAIN rows federate from
`shared_memory.agent_bootstrap_context` (base) through the peer's
`shared_bootstrap_context` foreign table, AGENT/SYSTEM rows live in the
local `agent_bootstrap_context_local` base. `priority_rank` sits on BOTH
base tables (migrations 069 shared / 068 peer — deploy 069 first); the view
carries it plus a `side` column.

One unique rank per record per base table (partial unique indexes; the
shared one lives in shared_memory). Cross-table (federated-vs-peer)
collisions cannot be index-enforced across the federation boundary:
`bootstrap_assert_no_rank_conflicts()` validates them (installer/postflight
runs it; it raises listing the collisions), and the hook orders any tie
deterministically — **rank, then shared-before-local, then id** — with a
loud warning per tie. The seed convention (bands with 90-gaps, steps of 10)
keeps the local AGENT band disjoint from the shared bands in practice.

Generated items hold placeholder rank anchors like any other record —
`GENERATED_DOMAIN_LIST`, `GENERATED_WORKFLOWS` (anchor; N workflow
summaries get anchor + index), `GENERATED_SCOPE` — in **shared_memory**
(they are shared); the hook generates their CONTENT per bootstrap and
missing anchors degrade to NULL (loads last) with a warning.
`bootstrap_set_rank(id, rank)` moves/inserts with a minimal shift (a free
target shifts nothing; an occupied target shifts only the contiguous
occupied run) — never a full-table renumber. NULL rank (new rows not yet
ranked) loads after all ranked rows, ordered by id, with a warning —
nothing breaks before ranking.

The budget is `min(OpenClaw per-file cap, OpenClaw total cap, 20% of the
run's primary context_window converted to chars)`; OpenClaw's own (mid-text)
truncation therefore never triggers. Caps are read from the gateway config
(`agents.entries[agentId]`/`agents.defaults`, OpenClaw defaults
20000/60000; this gateway: 20000/180000). The context window is read
**only** from this agent's own DB's `ai_models` table/view (nova-mind#854
ruling: never shared_memory directly, never the registry file); a missing
view/row or NULL window degrades to the caps-only budget with a warning.
Token-to-chars uses a single constant `CHARS_PER_TOKEN = 4` (configurable via
`BOOTSTRAP_CHARS_PER_TOKEN`, logged with every budget line). Fallback model
rungs are not separately budgeted — FALLBACK_CHAIN_POLICY rule 6 keeps
chains window-compatible with the primary.

## Discovery (nova-mind#850 v3, #718, #858)

An editable GLOBAL record `FOCUS_SPAWNING` (seed:
`sql/seed-focus-spawning.sql`; explains focus spawning and points to
`recommended_model_for_domain('<domain>')`, which is available directly in
every peer's own `<peer>_memory` database via `nova-mind#858` / migrations
`070`–`071` as well as in `shared_memory`) and a **generated, live**
domain list (`db:GENERATED/DOMAIN_INDEX.md`, computed fresh per bootstrap
from the domains that currently have DOMAIN rows) are delivered to
main/peer sessions, channel-bound `focus-*` route sessions, and any subagent
with resolved focus domains (`!isFocusTurn || canonicalizedFocusDomains !== undefined`);
only domain-less unlabeled subagents receive neither.

Non-subagent sessions keep the unchanged selection and pre-#850 file shape.
If the DB is unavailable, the label-lookup fallback degrades to the same
static-file fallback path as everything else — a broken session store never
hangs or throws.

## Database Table

- `agent_bootstrap_context` - All bootstrap context (UNIVERSAL, GLOBAL, DOMAIN, AGENT types)

## Bootstrap Database Override (Deprecated for Cross-Peer DBs — `nova-mind#775`)

> **Deprecation notice (`nova-mind#775`, `#850`):** Each peer agent must load bootstrap context from its **own** `<user>_memory` database (where `UNIVERSAL`/`GLOBAL`/`DOMAIN` rows federate live via `postgres_fdw` from `shared_memory`). If `~/.openclaw/postgres.json` contains a `bootstrap.database` override pointing at a foreign database (such as `nova_memory` on `newhart`'s host), `bootstrapForeignDbWarning()` emits a loud `DEPRECATED` warning advising the operator to remove the `bootstrap` section or point it at `<user>_memory`.

The hook resolves connection fields via `loadPgEnv(undefined, "bootstrap")` plus `resolveAgentDatabase(pgConfig.database, osUser)` (`memory/lib/pg-env.ts`, `#403` / `#775`):

### Resolution order (per-field, `#403`)

1. The matching non-empty key inside the `bootstrap` section of `~/.openclaw/postgres.json` (section wins over ENV for explicitly defined fields)
2. `PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER`, `PGPASSWORD` environment variables
3. The matching flat/top-level key in `~/.openclaw/postgres.json`
4. Built-in defaults (`localhost:5432`, `<normalized_os_user>_memory` via `resolveAgentDatabase()`, current OS user)

Only the fields explicitly set in `bootstrap` override ENV; omitted fields fall through to `PG*` environment variables, flat `postgres.json` keys, and defaults.

### Whitespace-only values and unknown keys

- Values containing only whitespace are treated as absent and fall back to the next source.
- Unrecognized keys in the `bootstrap` section (for example `datbase`) log `[bootstrap-context] Unknown key "<key>" in postgres.json bootstrap section — ignoring` without crashing.

### `pg-env.ts` loader failure

If `~/.openclaw/lib/pg-env.ts` cannot be loaded at all, the override cannot be applied. The hook falls back to `localhost:5432/<normalized_os_user>_memory` as the current OS user and logs a distinct warning (`pgEnvUnavailableWarning`) when a `bootstrap` section was present.

### Multi-file hooks: use explicit `.ts` specifiers for sibling imports

This hook is split across two files (`handler.ts` and `bootstrap-pg-config.ts`).
OpenClaw's hook loader imports the entry file via Node's native ESM `import()`
with type-stripping (Node 22+), which does **not** remap a `.js` specifier to a
sibling `.ts` file the way bundler-based tooling does. A sibling import written
as `from './bootstrap-pg-config.js'` fails at load time with `Cannot find
module '.../bootstrap-pg-config.js'`, even though the `.ts` file exists right
next to it — because single-file hooks (`memory-extract`, `session-init`) never
exercise this path, the defect only surfaces once a hook is split into multiple
files. **Any future multi-file hook must import sibling modules with the
explicit `.ts` extension** (`from './bootstrap-pg-config.ts'`), not `.js` and
not extension-less. Test files that import the same sibling module should use
the same `.ts` specifier so the source works identically under `npx tsx --test`
and `node --test`.

## Fallback System

Three-tier fallback:
1. **Database** - Primary source (via `get_agent_bootstrap()`)
2. **Static files** - `~/.openclaw/bootstrap-fallback/*.md`
3. **Emergency context** - Minimal recovery instructions

## Owner

Newhart (NHR Agent) - Non-Human Resources
