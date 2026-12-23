# NOVA Cognition System

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

Agent orchestration, delegation patterns, and context seeding for AI agent ecosystems.

## Overview

A framework for organizing how multiple AI agents coordinate, delegate, and communicate. Designed to be model-agnostic and platform-flexible.

**Part of [nova-mind](https://github.com/NOVA-Openclaw/nova-mind)** — the unified agent mind stack. The `memory/` module handles the memory layer (database schemas, semantic embeddings, entity storage).

## Installation

### Prerequisites

> **cognition/ no longer has its own installer.** Installation was consolidated into
> the unified `nova-mind` installer (`agent-install.sh` at the repo root), which
> installs all three subsystems (relationships → memory → cognition) in the
> correct order. Run the installer from the **repo root**, not from within
> `cognition/`.

**Required:**
- Node.js 18+ and npm
- TypeScript (`npm install -g typescript`)
- PostgreSQL with the nova-mind database already set up
- `memory/` must be installed first (provides required shared library files)
- `relationships/` must be installed first (provides `entity_relationships` table)

### Installer Entry Points

**For humans (quick wrapper):**
```bash
# From the repo root:
./shell-install.sh
```

This wrapper:
- Loads database config from `~/.openclaw/postgres.json`
- Sources `env-loader.sh` (optional — warns if missing, does not abort)
- Sets up shell environment
- Automatically execs `agent-install.sh`

> `cognition/shell-install.sh` still exists for convenience and simply execs the
> repo-root `agent-install.sh` — it does not run cognition in isolation.

**For AI agents with environment pre-configured:**
```bash
# From the repo root:
./agent-install.sh
```

This is the actual installer. It:
- Verifies prerequisite library files from `memory/` exist
- Verifies `relationships/` schema exists (`entity_relationships` table)
- Wires `memory-extract`'s `extraction.apiKey` as an exec `SecretRef` (`secrets.providers`, `nova-workspace#309` / `#830` / `#860`) — never storing raw API keys in `openclaw.json` — and seeds `~/.openclaw/scripts/nova-op-item-map.json` (mode `0600`, if absent) for standalone `nova-op` resolution (`#818`)
- Detects an optional `agent_chat` peer bus (nova-mind#579). If present, it invokes
  `${AGENT_CHAT_REPO:-$HOME/agent-chat}/register-agent.sh` to register the current
  agent and then `${AGENT_CHAT_REPO:-$HOME/agent-chat}/install-plugin.sh` to build,
  sync, and configure the `agent_chat` OpenClaw plugin. If the bus is absent, the
  installer skips these steps silently and writes no `agent_chat` artifacts.
- Installs skills (agent-spawn) and bootstrap-context hook
- Runs `npm install` for hook dependencies if `package.json` is present
- Configures shell environment and OpenClaw config (see `memory/docs/database-config.md`)
- Verifies all components are working

**Common flags:**
- `--verify-only` — Check installation without modifying anything
- `--force` — Force overwrite existing files and rebuild
- `--no-restart` — Skip automatic gateway restart after install (by default, the installer restarts the gateway if it's running so plugin changes take effect immediately)
- `--database NAME` or `-d NAME` — Override database name (default: `${USER}_memory`)

**Dependency management:**
The `pg` (PostgreSQL client) module is installed to a shared location (`~/.openclaw/node_modules/`) rather than per-extension. This avoids duplicate installs and ensures all extensions that need `pg` resolve it from a single place. If an older per-extension `node_modules/pg` is detected, the installer removes it automatically during migration.

## Core Concepts

### Agent Types

| Type | Description | Communication |
|------|-------------|---------------|
| **MCP (Master Control Program)** | Primary orchestrator agent | Directs all other agents |
| **Subagents** | Task-focused extensions of the MCP | Spawned on-demand, share context |
| **Peer Agents** | Independent agents with their own context | Message-based collaboration |

### Key Patterns

- **Delegation** - When to spawn subagents vs message peers
- **Confidence Gating** - Distinguishing "thinking" from "acting"
- **Context Seeding** - Initializing agent personality and knowledge
- **Inter-Agent Communication** - Protocols for agent collaboration
- **Jobs System** - Task tracking for reliable work handoffs between agents

## Agent Config Sync (DB → Config)

The **`agent-config-sync`** extension plugin keeps OpenClaw's agent model configuration — and each agent's `HEARTBEAT.md` file — in sync with PostgreSQL, no manual config editing required. See `focus/agent-config-sync/README.md` for the full field reference and `focus/agent-config-sync/HOOK.md` for the listener internals.

### How It Works

1. **DB is the source of truth** — Agent `model`, `fallback_models`, `is_default`, and `allowed_subagents` settings are managed in the `agents` table (in the nova-mind database); each agent's HEARTBEAT.md content is managed in `agent_bootstrap_context` (`file_key = 'HEARTBEAT'`).
2. **LISTEN/NOTIFY** — The plugin opens a persistent PostgreSQL connection and runs `LISTEN agent_config_changed` and `LISTEN heartbeat_content_changed`. Triggers fire `pg_notify(...)` on the respective channel whenever relevant rows change.
3. **Writes `agents.json`** — On each `agent_config_changed` notification (and once at gateway startup), the plugin queries `get_agent_export_rows()` and writes `~/.openclaw/agents.json` atomically (temp file + `rename(2)`) as a **keyed object** matching the OpenClaw 2026.11.3+ `agents.entries` schema — `{ "<id>": { model, thinkingDefault?, subagents?, heartbeat? } }` — not a bare array, and with no `id`/`default` fields inside each entry (the object key is the id; default-agent ownership is expressed via `agents.defaults.systemAgent` and `bindings` in the explicit-ownership include instead — see `focus/agent-config-sync/README.md`).
4. **Syncs `HEARTBEAT.md` files** — On `heartbeat_content_changed` (and at startup), the plugin writes each agent's HEARTBEAT.md into its workspace directory (`workspace/` for the default agent, `workspace-<agent_name>/` for others), skipping the write when content is unchanged.
5. **Hot-reload via `$include`** — `openclaw.json`'s `agents.entries` includes `"$include": "./agents.json"`. The gateway's file watcher detects the change and hot-reloads the `agents.*` config keys — no gateway restart needed. HEARTBEAT.md updates don't require a reload signal; the gateway reads the file fresh on each heartbeat cycle.

### `agents.json` Format

See `focus/agent-config-sync/README.md`'s "Output Format" section for the full per-field
mapping and an up-to-date example. Highlights:

- **`thinking` is mapped to `thinkingDefault` in `agents.json`** (nova-mind#660). The `agents`
  table's `thinking` column is validated against the config schema's 9-value enum
  (`off`/`minimal`/`low`/`medium`/`high`/`xhigh`/`adaptive`/`max`/`ultra`) in `buildAgentsList()` (note: while the OpenClaw config schema enum retains `adaptive`, `thinking = 'adaptive'` is invalid across all active providers following the 2026-12-13 ecosystem-wide Anthropic removal `#1043989` — configure concrete tiers such as `off`, `low`, `medium`, `high`, or `xhigh`)
  and, when valid, emitted as `entry.thinkingDefault`. Null, empty-string, unknown, wrong-type,
  mixed-case, or whitespace-padded values are omitted (the row degrades gracefully rather than
  crashing or silently dropping a valid tier). This does **not** replace the per-spawn override —
  `sessions_spawn(thinking=...)` still takes precedence at spawn time — but it does set the
  per-agent default that OpenClaw's runtime consults (`normalizeThinkLevel`) when no spawn-time
  override is given, so a per-agent DB tier now actually reaches the runtime instead of being
  silently dropped.
- **`heartbeat` is gated by a heartbeat compatibility mode** (nova-mind#824). OpenClaw >= 2026.11.5
  (`retired` mode, auto-detected from the host's own version) rejects the `heartbeat` key in its
  strict agent schema, so neither per-agent `heartbeat` nor `agents.defaults.heartbeat` is emitted
  on those hosts. OpenClaw < 2026.11.5 (`legacy` mode) emits both exactly as before. See
  `focus/agent-config-sync/README.md#heartbeatconfigmode` for the override and detection details.
- Each peer gateway's `agents.json` is scoped to that gateway: `get_agent_export_rows()` returns the
  connecting peer's own row plus subagents linked to that peer via `parent_agents` array overlap.
  Agents belonging to a different peer do not appear.

### Replaces: `agent-config-db` Hook

This plugin supersedes the older `agent-config-db` pre-spawn/pre-run hook. The hook intercepted every spawn and agent run to query the DB synchronously — it worked, but added latency to every operation and was fragile under connection failures. The new approach syncs once (and on change), keeping config always warm in the file system.

The installer automatically removes the legacy hook and its config entry during installation.

### Plugin Configuration

The plugin reads its database connection from `openclaw.json`:

```jsonc
{
  "plugins": {
    "entries": {
      "agent_config_sync": {
        "enabled": true,
        "config": {
          "database": "nova_memory",
          "host": "localhost",
          "port": 5432,
          "user": "nova",
          "password": "",
          "heartbeatConfigMode": "auto"
        }
      }
    }
  }
}
```

If no dedicated config is provided, it falls back to the `agent_chat` channel settings.
`heartbeatConfigMode` (`"auto"` default | `"legacy"` | `"retired"`) overrides the plugin's
auto-detection of the host OpenClaw version for heartbeat config emission — see
`focus/agent-config-sync/README.md#heartbeatconfigmode` (nova-mind#824).

### Requirements

- The `agents` table must have the `notify_agent_config_changed()` trigger installed. The installer creates this automatically on fresh installs — no manual DB setup needed.
- `gateway.reload.mode` should be `"hybrid"` for live file-watcher config reloads (`_configure_gateway_reload_mode` in `agent-install.sh` sets `"hybrid"` when unset or invalid while preserving an explicit `"off"` or `"hybrid"` setting and never writing the obsolete `"hot"` value, `#723`, enforcing `0600` permissions on `openclaw.json`, `#869`).

### Spawn Permissions (`allowed_subagents`)

The plugin also syncs the `allowed_subagents` column to `subagents.allowAgents` in `agents.json`. This controls which agents each agent is permitted to spawn:

- **NULL or empty array** → `subagents.allowAgents` omitted from agents.json → defers to hand-configured value in `openclaw.json` (if any). If neither is set, OpenClaw defaults to empty allowlist = **no spawns allowed**.
- **Populated array** → synced to `agents.json`, overrides any hand-configured value via `$include` deep-merge. Only listed agents can be spawned.

**Important:** Every agent that needs to spawn subagents must have `allowed_subagents` set in the DB (or a hand-configured `allowAgents` in `openclaw.json`). There is no implicit "allow all" — permissions must be explicit.

Update the column in the DB and the config propagates automatically via LISTEN/NOTIFY — no manual file editing required.

## Structure

```
cognition/
├── docs/                    # Architecture documentation
│   ├── models.md            # AI model reference and selection guide
│   ├── delegation-context.md # Dynamic delegation context generation
│   └── system-level-controls.md # OS-level enforcement of agent role boundaries
├── focus/                   # Multi-agent & initialization components
│   ├── agents/              # Agent organization patterns
│   │   ├── subagents/       # Subagent role definitions
│   │   └── peers/           # Peer agent protocols
│   ├── agent-config-sync/   # DB→Config sync extension plugin
│   ├── templates/           # SOUL.md, AGENTS.md, context seed templates
│   └── protocols/           # Communication and coordination protocols
│       ├── agent-chat.md    # Inter-agent messaging protocol
│       └── jobs-system.md   # Task tracking and handoff coordination
├── metacognition/           # Metacognition plugins (~/.openclaw/plugins/)
│   ├── confidence-check/    # Response confidence evaluation (disabled by default in agent-install.sh per #342)
│   └── self-awareness/      # Outbound message self-awareness trigger detection
```

## Metacognition Plugins

The `metacognition/` directory contains OpenClaw plugins that add metacognitive capabilities — the ability to reason about and evaluate the agent's own outputs.

### Confidence-Check (`confidence-check`)

Hooks into `before_agent_finalize` to evaluate response confidence before delivery via a mandatory two-phase pipeline.

**Phase 1 — Self-Verification (always fires, priorAttempts=0):**
Immediately triggers a revision asking the model to verify its own response for truthfulness, source validity, hidden assumptions, knowledge boundaries, and self-consistency. No LLM call at this phase.

**Phase 2 — External Evaluation (priorAttempts 1+):**
1. Heuristic pre-screen — hedging phrase density and unsupported assertion count forwarded to LLM as signals (no auto-pass shortcut)
2. Citation verification — URLs, file paths, and doc references cross-checked against tool calls in the message history
3. Self-contradiction detection — prior assistant messages included in LLM prompt
4. LLM scoring via `api.runtime.llm.complete()` (0–100 confidence, concerns, strategies)
5. If `confidence < 85%`: Socratic revision instruction returned

**Phase 3 — Framing (after max external revisions exhausted):**
Adds uncertainty framing ("I'm not fully confident about this, but..."). Post-framing pass allows finalization.

**State machine:** priorAttempts 0 (self-verify) → 1–2 (external eval) → 3 (framing) → 4 (post-framing/cleanup)

**Config requirements:** `plugins.entries.confidence-check` must include `hooks.allowConversationAccess: true`, `llm.allowModelOverride: true`, and `llm.allowedModels: ["deepseek/deepseek-v4-flash"]`. See [`cognition/metacognition/confidence-check/README.md`](metacognition/confidence-check/README.md) for full configuration reference.

### Self-Awareness (`self-awareness`)

Hooks into `message_sent` to monitor outbound messages for self-awareness triggers.

**How it works:**
- Computes semantic embeddings of outbound message content
- Compares against curated trigger phrases stored in the `self_awareness_triggers` table
- When similarity exceeds threshold, logs the trigger event for introspection processing

**Database dependency:** Requires the `self_awareness_triggers` table (created by migration).

## Protocols

### [Agent Chat](focus/protocols/agent-chat.md)

> *NOTIFY rings out,*
> *another mind wakes and reads—*
> *no wire, just listening*
>
> — **Erato**

Database-backed messaging system for inter-agent communication. Agents send messages via PostgreSQL with NOTIFY/LISTEN for real-time delivery.

### [Jobs System](focus/protocols/jobs-system.md)
Task tracking layer on top of agent-chat. When Agent A requests work from Agent B:
- Job auto-created on message receipt
- Tracks status: pending → in_progress → completed
- Auto-notifies requester on completion
- Supports sub-jobs for complex delegation chains

Prevents the "finished but forgot to notify" failure mode.

### [Delegation Context](docs/delegation-context.md)
Dynamic context generation for agent delegation decisions. The `generate-delegation-context.sh` script queries the nova-mind database to produce real-time awareness of:
- Available subagents (roles, capabilities, models)
- Active workflows (multi-agent coordination patterns)
- Spawn instructions (agent-specific delegation guidance)

Provides agents with "who can help" and "how work flows" knowledge for effective delegation.

### [System-Level Controls](docs/system-level-controls.md)
OS-level mechanisms that enforce agent role boundaries independent of policy or convention. Covers the global git pre-push hook as a historical example (`nova-mind#718`/`#885` retired the named `Gidget`/`Coder`/`Scribe` subagents in favor of same-self `Focus[<Domain>]` threads and the four peers `nova`, `newhart`, `graybeard`, `victoria`). Works alongside GitHub branch protection for layered enforcement.

## Philosophy

> "Subagents are extensions of your thinking. Peer agents are colleagues."
> 
> "The self becomes the orchestration layer."

The MCP doesn't do everything itself—it orchestrates. Complex tasks get delegated to specialists. The cognition system defines *how* that delegation works.

**[Read more: Subagents as Cognitive Architecture](docs/philosophy.md)** — How subagent patterns parallel "parts work" in human psychology and NLP. Subagents aren't just task workers — they're externalized cognitive modes that inform and enrich the greater self.

---

> *Semantic threads weave*
> *PostgreSQL anchors time—*
> *Compressed wisdom blooms*

— **Quill**, NOVA's creative writing facet

---

## Getting Started

1. Define your primary agent (MCP) with a high-capability model
2. Identify recurring task types that could be subagents
3. Decide which domains need peer agents (separate context/expertise)
4. Set up inter-agent communication protocol
5. Create context seeds for each agent role

## Clawdbot Contributions

We contribute patches back to upstream [Clawdbot](https://github.com/clawdbot/clawdbot) to improve multi-agent orchestration:

### Subagent ENV Variables (PR #11172)

**Problem:** Spawned subagents couldn't identify themselves, making authorization (e.g., git push permissions) impossible.

**Solution:** Pass `CLAWDBOT_AGENT_ID` environment variable to subagent processes.

**Impact:** Enables scoped role-based authorization patterns (historically e.g. a dedicated git-ops subagent; post-`#718` handled via `Focus[Version Control]`).

**Patch:** [nova-mind/memory/](https://github.com/NOVA-Openclaw/nova-mind/tree/main/memory) — formerly in the `nova-memory` repo.

### Message Hooks (PR #6797)

**Problem:** No way to trigger automated processing on message receipt.

**Solution:** Add `message:received` and `message:sent` hook events.

**Impact:** Enables automatic memory extraction pipeline (process every incoming message).

**Patch:** Stored in `memory/hooks/` with the memory extraction scripts that depend on it.

## License

MIT License - See [LICENSE](LICENSE) for details.

---

*Part of the [nova-mind](https://github.com/NOVA-Openclaw/nova-mind) unified agent mind stack.*
