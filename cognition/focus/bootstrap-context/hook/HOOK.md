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

## Focus Subagent Sessions (nova-mind#850, v3 final rules)

A **focus** is a same-agent subagent spawn whose domain assignment rides the
spawn label: `Focus[<domain>]` for one or more domains, comma-separated
(`Focus[Domain A, Domain B]`). Parsing rules (v3): case-insensitive
`Focus[...]`, **first** occurrence only (the rest of the label is free
text), whitespace-tolerant, `Focus[]` = no label. Labeled domains are
canonicalized against the live domain list (case- and separator-insensitive:
`project-management` matches `Project Management`). For any subagent session
(session key shaped `agent:<id>:subagent:<uuid>`) the hook:

1. Resolves the label from `event.context.sessionLabel` (the nova-openclaw#268
   fork patch) first; when absent (older gateways), falls back to a
   try/catch-guarded read of the child session entry's own stored label from
   its per-agent session store (`~/.openclaw/agents/<id>/agent/
   openclaw-agent.sqlite`, table `session_nodes`) — internals, best-effort.
   `context.sessionLabel` wins on disagreement.
2. Picks the query — same-agent detection is **dropped** (v3): a subagent
   session with a Focus label is a focus OF THE AGENT THE SESSION RUNS AS.
   - ANY subagent, labeled or not → `get_agent_focus_bootstrap(agent,
     <domains|NULL>)`: the agent's AGENT rows **minus HEARTBEAT** (no path
     ever gives a subagent HEARTBEAT — the parent already heartbeats; the
     hook drops any survivor defensively), the labeled domains'
     DOMAIN/WORKFLOW rows **only** (or the agent's own domain selection
     when no label is present — this covers named cross-agent subagents
     too), plus the `FOCUS_SCOPE` clause in focus mode.
   - Non-subagent sessions → unchanged `get_agent_bootstrap(agent)` (same
     row SET; see the tier note below for ordering).
   - Unknown domain in the label → no DOMAIN/WORKFLOW rows for it, one
     warning line (a PG NOTICE surfaced by the hook), never an error and
     never a fallback to the agent's own domains.
3. Names **every** returned file `AGENTS.md` (each keeps its distinct
   `db:<source>/<filename>` path). OpenClaw's post-hook session filter keeps
   only AGENTS.md-named files for subagent sessions — before #852 the
   hook's nameless `db:` records were silently dropped for **every** subagent
   session (full query cost paid, zero context delivered). The path-keyed
   dedupe keeps all same-named files distinct.
4. **HEARTBEAT exclusion is identity-keyed and covers every source**:
   `isHeartbeatBootstrapFile` matches on the file's basename, so
   `db:AGENT/HEARTBEAT.md` (SQL survivor drop) and `fallback:HEARTBEAT.md`
   (fallback mode: `loadFallbackFiles` skips it for subagent sessions, one
   loud log line) are both excluded for any subagent — focus or named.
   Main sessions keep HEARTBEAT on both paths. No path ever gives a
   subagent HEARTBEAT.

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

## Discovery (nova-mind#850 v3)

An editable GLOBAL record `FOCUS_SPAWNING` (seed:
`sql/seed-focus-spawning.sql`, for NOVA's review; explains focus spawning
and points to `recommended_model_for_domain`) and a **generated, live**
domain list (`db:GENERATED/DOMAIN_INDEX.md`, computed fresh per bootstrap
from the domains that currently have DOMAIN rows) are delivered to
main/peer sessions AND labeled focus threads; unlabeled subagents receive
neither.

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
