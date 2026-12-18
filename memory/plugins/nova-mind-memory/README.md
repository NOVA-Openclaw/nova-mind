# nova-mind-memory

OpenClaw **memory-slot plugin** (`kind: "memory"`) that replaces memory-core for
NOVA and peer agents with the nova-mind PostgreSQL/pgvector database
(nova-mind#430, SE run #1509).

## Status (implementation complete, in verification — SE #1509 step 5)

All planned chunks are implemented: the eight-key capability payload
(C2), per-agent pools + health + the ivfflat canary (C3, TC-430-137),
provider runtime + audience isolation (C4), the KNN-split hybrid
`memory_search` on ivfflat + GIN (C5, C14), `memory_get` path addressing
(C6), `intent` (C7), the maintenance scheduler's passes (C8/C9), the
flush resolver (C10), CLI + prompt fidelity (C11), the gateway harness +
CI dual-run + production-scale latency gates, all five green (C12/C13),
and the QA step-6 loop-back fixes (D1-D9).  Tool-call-level parity for
`memory_search`/`intent` remains untested pending nova-mind#851 (the
tsx/ESM interop blocker); see the substitution note under TC-430-089/090
in `tests/TEST-CASES-ISSUE-430.md`.

## Deployed config

See `config.example.json`. The three load-bearing settings:

```json
{
  "plugins": {
    "slots": { "memory": "nova-mind-memory" },
    "entries": {
      "nova-mind-memory": {
        "enabled": true,
        "hooks": { "allowConversationAccess": true },
        "config": { "dreaming": { "enabled": false } }
      }
    }
  }
}
```

- The slot flip selects this plugin for `memory_search`/`memory_get` and the
  memory capability.
- `hooks.allowConversationAccess: true` is **required for a non-bundled
  plugin** (D3, nova-mind#860): without it the host silently blocks this
  plugin's `before_prompt_build` and `before_agent_reply` hooks — intent
  firing and the zero-model maintenance claim both die quietly.
- `dreaming.enabled: false` is **required**: with the slot on nova-mind-memory
  this is what keeps memory-core from loading as the dreaming sidecar
  (Judge ruling A; `resolveAuthorizedDreamingSidecar`,
  `src/plugins/loader-shared.ts:136-188`). The plugin then owns maintenance
  itself (Area 7).

**Rollback:** set `plugins.slots.memory` back to `"memory-core"`. Toggling
`dreaming.enabled` back to true is **not** a rollback — it only re-attaches
memory-core as a dreaming sidecar while the tools stay nova-mind's
(TC-430-078).

## Capability contract

`registerMemoryCapability` declares **all eight keys explicitly**, even
where the value is a placeholder, because the host merges the slot owner's
registration field-by-field with any sidecar (`{...contributor, ...owner}`,
`src/plugins/memory-state.ts:81-150`): a key *present* on our payload
shadows the sidecar's value; an *omitted* key falls through to it (Judge
ruling C). Keys: `providerRuntime`, `runtime` (deliberately `undefined` —
the provider-neutral runtime is the active surface), `promptBuilder`,
`providerFlushPlanResolver` (returns `null` = skip until C10),
`recallToolNames: ["memory_search","memory_get"]`,
`deterministicRecallToolName: "memory_search"`,
`supportsPrivateTranscriptRecall: true`, and `publicArtifacts` (empty list
in v1).

Tools are registered under **exactly** `memory_search` and `memory_get` —
the host hardcodes these names in doctor, the tool-surface fallback,
core-tool-facts, and status reactions (unlike the memory-lancedb precedent).

## Record addressing and rendering (approved decision Q2)

`memory_get` resolves the paths `memory_search` returns:

- **`<source_type>:<source_id>`** — memory_embeddings records.  The type
  set is open (production inventory: agent_chat, entity_fact, memory_file,
  research, research_finding, vocabulary, event, lesson, workflow_run,
  entity, ...); a well-formed but absent type/id is a clean `not_found`.
- **`channel_transcripts:<id>`** — session transcript rows.

Every record renders as a **deterministic text block** with a stable field
order — a fixed 4-line header (memory: type/id/created/confidence;
sessions: session/timestamp/role/source), then the full content — so line
numbers and the `Source: <path#line>` citation format are stable across
reads.  `from`/`lines` (1-based, ≥1) window the block; omitted lines
default to a 50-line bounded excerpt; `truncated` + `nextFrom` carry
continuation.  Status semantics: `ok` = excerpt read; `not_found` = every
available corpus missed; `error` = the read failed.  File-like/traversal
paths are rejected before any I/O with zero filesystem access; path
components reach the database only as bind parameters (SQL identifiers
are constants).

## Configuration keys

| Key | Meaning |
| --- | --- |
| `agentDatabases` | Per-agent database override map; omitted agents resolve by convention to `<agent>_memory` (first-class key, auditable without source — TC-430-033). |
| `databaseDefaults` | Shared connection defaults. Credentials normally come from `~/.openclaw/postgres.json`; `password` is a declared secret input. |
| `memory_type_priorities` | Per-type ranking weights multiplied into hybrid relevance. Omitted types rank at the documented default **1.0** — never excluded (TC-430-043). |
| `dreaming` | Maintenance settings. `enabled` must be `false` in the deployed config (see above); `frequency` configures the plugin's own maintenance job (lands with C8). |
| `embedding` | `model` accepts only `snowflake-arctic-embed2` (single model, no fallback — AC1); `apiKey` is a declared secret input. |
| `maintenance` | Pass-4 settings. `promoteLessons` defaults **false**: lesson creation from pass-3 reflection themes is opt-in (I)ruid ruling 2026-11-12 — merge, weight by count, fewer and better). Fact **metadata** promotion (durability, `last_confirmed_at` — never confidence, never content) runs regardless of the flag. |

Wrong-typed values are rejected at load time with actionable errors, both by
the manifest schema (host gate) and the plugin's own normalizer (TC-430-079).

## Credentials

`src/shared/pg-pool.ts` follows the turn-context #408/SE-#375 pattern:
`~/.openclaw/postgres.json` → explicit `{host, port, database, user,
password}` object straight into the `pg.Pool` constructor. The module never
writes `process.env`, and secrets are never logged (TC-430-113/114/118).

## Known capture gaps (by design, tracked)

- **nova-mind#847** — dashboard/webchat replies fire no `message_sent`-equivalent
  host hook; assistant-side capture is impossible there until the host adds
  one.
- **nova-mind#848** — `agent_chat` replies (via the `agent_chat_send` tool)
  bypass the host delivery core and fire no `message_sent`.

Both are cited from issue text, not implied: consumers of
`channel_transcripts` must treat those two surfaces as user-side-only until
the follow-ups land.

## Documented v1 behaviour decisions (open QA questions)

- **Conversation audiences do not read the memory corpus in v1.** A
  conversation-scoped session searches its own conversation's transcripts
  (the C4 probe); the agent-wide `memory_embeddings` corpus (facts,
  lessons) is served to owner-private and operator scopes only, because
  `memory_embeddings` rows carry no conversation lineage yet. When
  extraction lineage links facts to their source conversations (C7/C9
  era), conversation-scoped corpus access needs an explicit ruling.
- **The host-granted `conversationRecall` pass is parsed but admits nothing
  in v1** — the read scope stays exactly the audience-derived one until
  the active-memory lane defines which hits the pass covers. Both points
  are open QA questions on nova-mind#430.

## Test fixtures build from the real schemas (never hand-written DDL)

Live suites never hand-write DDL. Two extraction sources, both consumed
programmatically through `vitest-tests/helpers/real-ddl.ts`:

- **Postgres** — `database/schema.sql`. The file **cannot be applied whole
  to a fresh database**: it stops at the views that reference
  `shared_bootstrap_context`, an FDW object bootstrapped out-of-band
  (nova-mind#834, #608 `.pgschemaignore`). Fixtures extract the exact
  table/type/function statements for the objects they touch (plus the
  indexes on those tables and the FK ALTERs fully inside the set) and
  apply them via `psql -f`, the installer path; plugin migrations resolve
  in `database/migrations`, gateway memory migrations against the repo
  root.
- **SQLite (the host's agent store)** —
  `<host-src>/src/state/openclaw-agent-schema.sql`, resolved through
  `OPENCLAW_HOST_SRC_OVERRIDE` (the TC-430-012 pattern; the 12.2 CI leg
  points it at the mirror's copy). `standing_intents`, `session_nodes`,
  `session_windows`, `conversations` and `transcript_events` fixtures
  extract their canonical statements, including the `standing_intents_fts`
  virtual table and its sync triggers. Note for CI: `node:sqlite` enforces
  `foreign_keys` **by default**, so fixtures insert FK parents
  (`session_nodes` → `session_windows` → `transcript_events`) before the
  children that reference them.

## SE #1509 host harness (C12a) — one command, any clone

The C12a harness boots this plugin through the REAL host loader/plan/merge
against an installed OpenClaw host worktree (the `reapply/v2026.11.10` and
`reapply/v2026.12.2` worktrees under `~/.openclaw/workspace/se-runs/1509/`).
From any fresh clone of this branch:

```
git clone -b feature/issue-430-nova-mind-memory-plugin \
  https://github.com/NOVA-Openclaw/nova-mind.git
cd nova-mind/memory/plugins/nova-mind-memory
./harness/run-host-harness.sh ~/.openclaw/workspace/se-runs/1509/host-1110
./harness/run-host-harness.sh ~/.openclaw/workspace/se-runs/1509/host-122
```

Setup is two installs plus a build (no credentials; offline works after
`npm cache`/the pnpm store is primed — public npm tarballs only):

```
cd <host-worktree> && pnpm install --frozen-lockfile --offline
cd <clone>/memory/plugins/nova-mind-memory
npm ci --no-audit --no-fund && npm run build   # loader prefers dist/
```

Lockfile convention: **package-lock.json is the source of truth** — the
gateway's plugin installer uses npm (`src/infra/install-package-dir.ts`
→ `src/infra/npm-command.ts:7,22` resolves the bundled npm CLI), so the
harness installs with `npm ci`.  pnpm 11 users are supported too:
`pnpm-workspace.yaml` carries the `allowBuilds`/`onlyBuiltDependencies`
approval pnpm ≥11 requires (its `[WARN] the "pnpm" field in
package.json is no longer read` — the pnpm-lock.yaml was removed to
keep ONE lockfile convention).

The script cds into the host worktree (so its node_modules resolves bare
workspace specifiers natively), exports `OPENCLAW_HOST_SRC_OVERRIDE` and
`NMM_PLUGIN_ROOT`, copies the committed `harness/vitest.host.config.ts`
into the worktree root (vite resolves a config from its own directory —
the clone-resident copy resolves against the wrong tree), and runs that
copy with `--maxWorkers=1`, failing fast on any missing piece.
The config is env-driven (`NMM_PLUGIN_ROOT` defaults to the clone's own
plugin root) and FAILS FAST — never hangs — on a missing host or plugin
root; every test/hook is timeout-bounded. Workspace subpath specifiers not
covered by the host tsconfig paths resolve generically from each
`packages/*/package.json` exports map. Safety unchanged: no channels, no
credentials, `activate:false` (no port), mkdtemp state under se-runs.

## CI dual-run (C13a, TC-430-091) — one command, both legs must pass

`ci/run-dual-host.sh <host-11.10-worktree> <host-12.2-worktree>` runs
tsc + the full unit/live glob + the C12a host harness on BOTH pinned legs
under the 2G cgroup cap, writes a dated summary (default
`~/.openclaw/workspace/se-runs/1509/ci-summaries/<stamp>/`, configurable
via `NMM_CI_RESULTS_DIR`), and passes ONLY if both host legs pass
independently — one leg passing never excuses the other.

No GitHub workflow leg exists: the NOVA-Openclaw org has **zero
self-hosted runners** (`gh api /repos/NOVA-Openclaw/nova-mind/actions/runners`
→ `{"total_count":0,"runners":[]}`, read-only census 2026-12-04), so no
runner can see the host worktrees; none was provisioned (C13 ruling).
The script can be wired to a future runner unchanged.

Concurrent harness runs are safe since the passfile-race fix: passfile
names embed the OWNING PID (.pgpass.<pid>.<token>), and the pre-run sweep
deletes only files whose owner PID is DEAD (kill -0) or whose mtime
exceeds the documented 15-minute harness wall bound (the PID-reuse
backstop) — a live concurrent run's passfile is never swept out from
under it.  Cleanup is guaranteed on every exit path (EXIT/INT/TERM/HUP
traps; the vitest invocation is set -e-safe if/then so a nonzero child
exit always reaches cleanup), and SIGKILL-ed runs are reaped by the next
run's liveness sweep (verified: a dead-owner leak was reaped live; a
forced-failure run leaves zero passfiles; two overlapping full-glob runs
on both host legs pass simultaneously).  The all-files sweep once deleted
a colliding run's live passfile mid-run (SASL 'client password must be a
string' in the victim) — the failure that motivated the PID-liveness
design.
