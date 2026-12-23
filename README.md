# nova-mind

NOVA Agent Mind — unified memory, cognition, relationships, psyche, and motivation.

> *Memory, thought, trust, self—*
> *five rivers join, flow as one*
> *mind holds what it meets*
>
> — **Erato**

This repo consolidates the previously separate repos:
- [nova-memory](https://github.com/NOVA-Openclaw/nova-memory) → `memory/`
- [nova-cognition](https://github.com/NOVA-Openclaw/nova-cognition) → `cognition/`
- [nova-relationships](https://github.com/NOVA-Openclaw/nova-relationships) → `relationships/`
- [nova-psyche](https://github.com/NOVA-Openclaw/nova-psyche) → `psyche/` (archived)
- [nova-motivation](https://github.com/NOVA-Openclaw/nova-motivation) → `motivation/` (archived)

## What Is nova-mind?

nova-mind is the complete agent mind stack for NOVA. It provides:

- **Memory** — Persistent PostgreSQL memory with the `nova-mind-memory` OpenClaw `2026.12.13` memory-slot plugin (`AgentToolResult`-wrapped `memory_search`, `memory_get`, `intent`, and `memory_flush_save` tools, host-peer `<parent>_memory` routing for subagents & channel-bound `focus-*` route agents, `<5s` `openclaw memory` CLI, live DB `memory_type_priorities` hybrid ranking, and staggered `03:15–03:55 UTC` off-thread five-pass maintenance scheduler, `#430`/`#869`/`#876`/`#882`), the `memory-extract` plugin (`message_received` inbound extraction + `message_sent` outbound transcript capture), the `turn-context` per-turn recall/entity plugin, and a structured schema for entities, facts, relationships, events, and lessons
- **Cognition** — Agent orchestration, optional inter-agent messaging peer integration (`NOVA-Openclaw/agent-chat`), database bootstrap context seeding (including `Focus[<domain>]` spawns, channel-bound `focus-<slug>` route agents, and peer-DB `recommended_model_for_domain()` recommendations, `#850`/`#718`/`#858`), the `agent-config-sync` system that keeps model configuration in sync with the database, and metacognition plugins (confidence-check, self-awareness)
- **Relationships** — Entity resolution across platforms (Discord, Telegram, Slack, Signal, IRC), session-aware caching, certificate-based agent identity (Web of Trust), and the social graph
- **Psyche** — Agent self-awareness design: core values, agent-chat architecture, entity/user identity models, and identification protocols
- **Motivation** — Drive assignment, goal tracking, reward signals, and proactive mode orchestration for agent initiative

All five subsystems share a single PostgreSQL database (`{username}_memory`) and a unified installer. **Exception (nova-mind#320/#579):** inter-agent messaging (`agent_chat`/`agent_chat_processed`) was moved out of `{username}_memory` into its own dedicated `agent_chat` database, shared across agents, to remove the per-agent replication that previously kept messaging in sync across separate memory databases. As of nova-mind#579, the bus schema, migrations, plugin, and installer live in the dedicated `NOVA-Openclaw/agent-chat` repository; nova-mind detects an optional peer bus and delegates registration/plugin setup to that checkout. Agents resolve the `agent_chat` connection via a nested section of `~/.openclaw/postgres.json` rather than the flat top-level keys used for `{username}_memory`. See `memory/docs/database-config.md` and the `agent-chat` repo for details.

### Memory Maintenance

Memory maintenance is handled by a **unified** script `memory/templates/memory-maintenance.py` (deployed to `~/.openclaw/scripts/memory-maintenance.py` by `agent-install.sh`) that replaces the separate embedding scripts (`embed-full-database.py`, `embed-memories.py`, `embed-research.py`, `embed-library.py`) and the previous memory maintenance logic. It runs as a pipeline of these steps, in order:

1. **Cooldown check** — 4-hour gate prevents redundant runs (`--force` to bypass, `--state-file` override)
2. **Lessons deduplication** — Runs before embedding to avoid wasted embed calls on rows about to be merged: exact duplicates keep the oldest row, near-duplicates (similarity ≥0.80) go to a review report (`--skip-lesson-dedup` to skip)
3. **Embed** — Generates semantic embeddings across all table types (entities, facts, lessons, events, research, library, tasks, blog posts, etc.); memory files are split with a paragraph/section-boundary-aware chunker before embedding (see `memory/README.md#text-chunking`)
4. **Cross-key consolidation** — pgvector cosine similarity ≥0.92
5. **Same-key dedup** — pg_trgm similarity, 3-tier (high/medium/low)
6. **Confidence decay** — Exponential, durability-based rates
7. **Ghost entity cleanup** — Pattern-based, zero-fact orphans, low-fact review
8. **Entity-level dedup** — ≥80% auto-merge via `merge_entities()`, <80% review queue
9. **Re-embed modified facts** — Facts touched by consolidation/dedup above get stale embeddings deleted and regenerated
10. **Clean orphaned embeddings**
11. **Archive & purge** low-confidence facts (archive facts below the confidence floor, then hard-delete archived rows older than 1 year)

**Flags:** `--dry-run`, `--verbose`, `--force`, `--state-file`, `--skip-embed`, `--skip-consolidation`, `--skip-dedup`, `--skip-decay`, `--skip-ghost-cleanup`, `--skip-entity-dedup`, `--skip-lesson-dedup`, `--reindex-files` (force a full re-chunk/re-embed of memory files — see `memory/README.md#text-chunking`)

**Scheduling:** Removed from crontab. Now triggered from the HEARTBEAT idle cascade as priority #2 (after peer agent messages, before pending tasks). A 4-hour cooldown gate prevents redundant runs. A unique index (`uq_memory_embeddings_source`) prevents duplicate embeddings.

**New DB functions:** `merge_entities(survivor_id, absorbed_id)` dynamically discovers FK references, handles entity_facts same-key merging, transfers nicknames, and manages memory_embeddings.

Closes issues: #216 (entity dedup), #202 (cross-key consolidation), #200 (ghost entity cleanup), #203 (confidence decay with archiving).

**Plugin-Managed Gateway Maintenance (`nova-mind-memory`, #430, #882):** Complementing the batch `memory-maintenance.py` pipeline above, the `nova-mind-memory` memory-slot plugin runs its own nightly five-pass scheduler — deterministically staggered per peer across `03:15–03:55 UTC` via `resolveDefaultMaintenanceCron` when `dreaming.frequency` is unset — executing an off-main-thread `node:worker_threads` PK-indexed `sweep` of missed SQLite channel transcripts (`v47` `event_zstd` 4 MiB decode + epoch-ms/ISO-8601 timestamp handling) + dead-letter replay → case-sensitive `dedupe` via `merge_facts()` → keyword candidate + reasoning-model `reflect` review → confirmed-only contradiction-neutral `promote` → standing-`intents` expiry/re-arm inside the gateway with zero on-disk markdown writes. See [`memory/plugins/nova-mind-memory/README.md`](memory/plugins/nova-mind-memory/README.md).

---

## Structure

```
nova-mind/
├── memory/          # Database schema, migrations, semantic recall, library
├── cognition/       # Hooks, workflows, agent coordination, metacognition plugins
│   └── metacognition/  # Confidence-check and self-awareness plugins
├── relationships/   # Entity relationships, social graph
├── psyche/          # Self-awareness design docs (core values, architecture)
├── motivation/      # Motivation system — drive assignment, goal tracking, reward signals
├── database/        # Root-level unified schema (schema.sql, .pgschemaignore)
├── agent-install.sh # Unified installer (for agents with env pre-configured)
├── shell-install.sh # Interactive setup wrapper (for humans or SSH sessions)
└── lib/             # Installer peer-bus helper (agent-chat-peer-detection.sh; shared PG/env loaders live in memory/lib/, #789)
```

## Installation

```bash
# Interactive shell (human or agent in an SSH session)
bash shell-install.sh

# OpenClaw agent working within its own environment (env vars already set)
bash agent-install.sh
```

The installer is **idempotent** — safe to run multiple times. It installs all three subsystems in order (relationships → memory → cognition), applying only what has changed, validating all staged `openclaw.json` edits with `openclaw config validate`, enforcing `0600` permissions across every `openclaw.json` write/restore path, and deleting temporary `.backup-*` copies immediately after validation passes (`#860`, `#869`).

Schema changes execute as `DB_USER` (`#756`) through automatic pre-migrations (`database/pre-migrations/*.sql`, `#860`/`#810`) & declarative renames → peer-shadowed relation detection & scratch `.pgschemaignore` injection (`database/detect_peer_shadowed.py` + `database/inject_peer_shadowed_ignores.py`, `#1231`/`#838`) → `pgschema plan` → dependency-aware reorder (`database/plan_reorder.py`, `#597`/`#864`/`#866`) → destructive & non-owned step stripping (`database/strip_destructive.py`, `#765`/`#838`) → superuser & ownership plan gate (`database/plan_check_superuser.py`, `#743`/`#838`) → `pgschema apply` → post-apply grant reconciliation (`database/filter_shadowed_grants.py` + `database/grant_reconcile_gate.py`, `#452`/`#756`). A failure at any schema-apply stage aborts the install with a nonzero exit code instead of continuing silently. See `ARCHITECTURE.md#installer-architecture` for details.

**Immutable / unwritable targets (`#881`):** During directory and emergency-fallback syncs, `agent-install.sh` (`sync_directory`, `_immutable_or_unwritable_target`, `_report_immutable_target`) and `cognition/focus/bootstrap-context/install.sh` (`sync_fallback_files`) test writeability first and check `lsattr -d` attribute field 1 only (so filenames containing `i`, such as `IDENTITY.md`, never false-positive). Checksum-identical locked files skip quietly; changed immutable/unwritable targets (e.g. `chattr +i` `root:root 0444` `fallback/AGENTS.md` or `~/.openclaw/bootstrap-fallback/AGENTS.md`) emit exact `target`, `source`, and `sudo chattr -i` / `install -o root -g root -m 0444` / `chattr +i` remediation instructions, increment `SYNC_IMMUTABLE` (reported as `immutable-skipped`) / `not updated`, and continue copying writable sibling files instead of aborting or silently swallowing errors.

### Prerequisites

- PostgreSQL 12+ with `pgvector` extension
- Node.js 18+ and npm
- Python 3 with `python3-venv`
- `pgschema` — `go install github.com/pgplex/pgschema@latest`
- `jq`
- Ollama with `snowflake-arctic-embed2` model (local 1024-dim embeddings for `nova-mind-memory` and `turn-context`)
- OpenRouter API key (for inbound memory extraction via `extract_memories.py` / `memory-extract` SecretRef; Anthropic removed ecosystem-wide per `#1043989`)
- Optional `NOVA_MIND_MEMORY_SLOT` env override during install (`nova-mind-memory` default on fresh configs; preserves existing non-empty `plugins.slots.memory` for canary/rollback safety)

### Flags

| Flag | Description |
|------|-------------|
| `--verify-only` | Check installation without modifying anything |
| `--force` | Force overwrite existing files |
| `--no-restart` | Skip automatic gateway restart |
| `--no-cron` | Skip installation of all cron-installed scripts (daily-log generation, D100 roll announcer, comms-check [`hermes-comms-check`, flagged in `#885` as still targeting the dropped `hermes` PG role], completion-log-reconcile) |
| `--regenerate-agents-json` | Backup and regenerate `~/.openclaw/agents.json` from the database |
| `--database NAME` / `-d NAME` | Override database name (default: `${USER}_memory`) |

See subsystem READMEs for detailed documentation:
- [memory/README.md](memory/README.md) — Memory system, schema, hooks, and extraction pipeline
- [cognition/README.md](cognition/README.md) — Agent orchestration, messaging, and configuration sync
- [relationships/README.md](relationships/README.md) — Entity resolution and Web of Trust
- [motivation/README.md](motivation/README.md) — Drive assignment, goal tracking, and proactive mode
