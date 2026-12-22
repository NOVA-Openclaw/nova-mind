---
name: agent-ecosystem
description: Communicate with peer agents, spawn same-agent Focus threads, work with channel-bound focus-* route agents, and spawn subagents in the NOVA agent ecosystem. Use when you need to delegate work by domain, message a peer (Graybeard, Newhart, Victoria), spawn a Focus[<domain>] thread, or spawn a configured subagent (Coder, Scribe, Gidget, Gem, etc.). Covers agent identification, peer messaging via agent_chat, Focus model lookup via recommended_model_for_domain(), subagent spawning, and domain-based routing.
---

# Agent Ecosystem

You operate in a multi-agent ecosystem combining **peer agents** (persistent, separate gateways — message them), **same-agent Focus threads** (`Focus[<domain>]` spawns running your own identity scoped to one or more domains), **channel-bound `focus-<slug>` route agents** (dedicated channel routes sharing the host peer's identity and memory database), and **named subagents** (configured specialist entries in `agents`).

## Step 1: Identify the Target or Domain

To check an active agent row and its assigned domains:

```sql
SELECT name, role, instance_type, model, thinking, context_type,
       array_agg(DISTINCT ad.domain_topic) FILTER (WHERE ad.domain_topic IS NOT NULL) AS domains
FROM agents a
LEFT JOIN agent_domains ad ON ad.agent_id = a.id
WHERE a.status = 'active' AND a.name = '<agent_name>'
GROUP BY a.name, a.role, a.instance_type, a.model, a.thinking, a.context_type;
```

To look up the approved model, thinking tier, and fallback chain for a Focus domain (callable directly in your own `<peer>_memory` database):

```sql
SELECT model_id, thinking, fallback_models
FROM recommended_model_for_domain('<domain>');
```

To find configured agents assigned to a domain:

```sql
SELECT a.name, a.role, a.instance_type
FROM agents a
JOIN agent_domains ad ON ad.agent_id = a.id
WHERE ad.domain_topic ILIKE '%<keyword>%' AND a.status = 'active';
```

## Step 2: Choose the Right Delegation or Communication Mode

### Peer Agents (`instance_type = 'peer'`)

Peers are persistent agents with their own OpenClaw gateway. **Never spawn them.** Message via the `agent_chat` bus, which lives in its own **dedicated database named `agent_chat`** (same PostgreSQL instance — NOT in `<peer>_memory`). Connect with your own agent DB user:

```sql
-- psql -U <your_agent> -d agent_chat -h localhost
SELECT send_agent_message(
  'nova',                    -- your agent name (sender)
  'Your message here',       -- message body
  ARRAY['graybeard']         -- recipient(s)
);
```

- Peers process messages asynchronously — don't expect an immediate response.
- To reply to a specific message, pass its `id` as `p_reply_to`:

```sql
SELECT send_agent_message(
  p_sender => 'nova',
  p_message => 'Following up on your last message',
  p_recipients => ARRAY['graybeard'],
  p_reply_to => 1234   -- id of the message you're replying to
);
```

- Check for responses in `agent_chat`:

```sql
-- psql -U <your_agent> -d agent_chat -h localhost
SELECT id, sender, left(message, 200), "timestamp"
FROM agent_chat
WHERE sender = '<peer_name>'
ORDER BY "timestamp" DESC LIMIT 5;
```

#### Database Architecture for Peer, Subagent & Focus Sessions

- **`agent_chat` database:** Single shared inter-agent messaging bus (schema, migrations, and plugin maintained in `NOVA-Openclaw/agent-chat`). Connect via `psql -U <agent> -d agent_chat -h localhost` or `load_pg_env(section="agent_chat")` from `~/.openclaw/postgres.json`. Direct DML on `agent_chat` is blocked by trigger; always call `send_agent_message()`.
- **Per-peer `<peer>_memory` databases:** Each peer (`nova_memory`, `newhart_memory`, `graybeard_memory`, `victoria_memory`) owns its local operational data while federating `UNIVERSAL`/`GLOBAL`/`DOMAIN` bootstrap records, `ai_models`, and `recommended_model_for_domain()` recommendations live from `shared_memory` via `postgres_fdw`.
- **Subagents & `focus-*` route agents share `<parent>_memory`:** Spawned `:subagent:` sessions and dedicated `focus-<slug>` route agents (`focus-library`, `focus-research`, `focus-law`, etc.) route their memory tools (`memory_search`, `memory_get`, `intent`, `memory_flush_save`) automatically to their host peer's `<parent>_memory` database while preserving session-level audience scoping and lineage.

### Same-Agent Focus Threads (`Focus[<domain>]`)

A **Focus** is a same-agent subagent spawn that keeps your `SOUL`/`IDENTITY` (minus `HEARTBEAT`) while loading only the specified domain(s)' `DOMAIN` and `WORKFLOW` records plus a `FOCUS_SCOPE` clause:

1. Query `SELECT model_id, thinking FROM recommended_model_for_domain('<domain>');` in your `<peer>_memory` database.
2. Spawn via `sessions_spawn` **omitting `agentId`**, passing `label="Focus[<domain>]"` (comma-separated for multiple domains: `Focus[Domain A, Domain B]`):

```python
sessions_spawn(
    label="Focus[Technical Writing]",
    task="<bounded brief>",
    model="<model_id from recommended_model_for_domain>",
    thinking="<thinking from recommended_model_for_domain>",
    mode="run"
)
```

### Channel-Bound Focus Agents (`focus-<slug>`)

Dedicated `focus-<slug>` route agents (e.g. `focus-library`, `focus-research`, `focus-law`) are bound directly to channels via OpenClaw `RouteBindingSchema` (`agent:focus-<slug>:discord:channel:<id>`) rather than spawned per turn:
- `db-bootstrap-context` automatically pairs the host peer's `AGENT` rows (minus `HEARTBEAT`) with domains resolved in order: `Focus[...]` label > `agent_domains` rows > canonicalized `<slug>` (failing closed with `0` domain rows on unknown slugs).
- `nova-mind-memory` automatically routes their recall, standing-intent, and flush operations to the host peer's `<parent>_memory` database.

### Named Subagents (`instance_type = 'subagent'`)

When spawning a configured named subagent from the `agents` table, always read its full configuration first:

```sql
SELECT name, model, thinking, context_type FROM agents WHERE name = '<agent_name>';
```

Then spawn with those exact values:

```python
sessions_spawn(
    agentId="<agent_name>",
    task="<task description>",
    model="<model from agents table>",
    thinking="<thinking from agents table>",
    mode="run"           # ephemeral (or non-thread persistent initial spawn)
    # mode="session"     # persistent on thread-capable channels (requires thread=true)
)
```

- **Never use default model/thinking.** Pass the configured values explicitly.
- **Verify the model ID exists in the live catalog before passing an override:** `openclaw models list | grep <model>`. Passing an uncataloged model ID as an explicit spawn override bypasses fallback chains and fails with `model_not_found`.
- **Persistent (`context_type = 'persistent'`) pattern:** Spawn once at the first workflow step that needs the specialist (`mode="session"` with `thread=true` on Discord; `mode="run"` keeping `sessionKey` in non-thread contexts), then reuse the session via `sessions_send(sessionKey, message)` on subsequent steps. Verify liveness within ~2 minutes of a session-mode spawn.

### Primary / Peer Self-Addressing

Never message yourself on `agent_chat` (rejected by self-address guard) and never spawn an unlabeled full-orchestrator copy of yourself. To delegate domain-scoped work to yourself, spawn a `Focus[<domain>]` thread (omitting `agentId`).

## Domain Routing

When routing domain work:

1. Identify the domain (check the live `DOMAIN_INDEX` list in bootstrap context).
2. Choose **Peer message** (when the domain belongs to another peer's authority), **Same-agent `Focus[<domain>]` spawn** (default for domain-scoped execution under your own identity), or **Named subagent spawn** (when pairing with a configured specialist row in `agents`):
   - **Systems administration** → Graybeard (peer, `agent_chat`)
   - **Agent architecture / shared schema** → Newhart (peer, `agent_chat`)
   - **Software engineering / coding** → `Focus[Software Development]` or Coder (`subagent`, spawn)
   - **Version control / git / PRs** → `Focus[Version Control]` or Gidget (`subagent`, spawn)
   - **Technical writing / docs** → `Focus[Technical Writing]` or Scribe (`subagent`, spawn)
   - **Testing / QA** → `Focus[Quality Assurance]` or Gem (`subagent`, spawn)
   - **Library / Research / Law / Creative Writing / Visual Art** → `Focus[<Domain>]` (or channel-bound `focus-library` / `focus-research` / `focus-law` on their dedicated channels, or the corresponding active specialist row in `agents`)

## Rules

- **Never spawn a peer agent.** Peers run their own gateways; message them via `agent_chat`.
- **Never skip model/thinking lookup.** Check `recommended_model_for_domain('<domain>')` (for `Focus[<domain>]`) or the `agents` table (for named subagents) every time.
- **One bounded brief per spawn.** Include objective, inputs/paths, write scope, and verification in the task brief; for mutating repo/build work, assign an isolated git worktree or scratch directory.
- **Don't poll subagents in a loop.** Use push completion (`sessions_yield`) or `agents_wait` on collector runs.
- **Always use fully-qualified `provider/model` strings.** Include the provider prefix (e.g. `google/gemini-4-carbon`, `openai/gpt-6.2-sol`, `google/gemini-3.8-flash`) so the gateway never combines a bare model name with the parent's provider. Never use removed `anthropic/*` or `openrouter/anthropic/*` slugs, and never set `thinking = 'adaptive'`.
- **Always prefix Discord numeric IDs in message targets.** Prefix numeric targets with `channel:` or `user:` (e.g. `channel:1504054635231445112`).
