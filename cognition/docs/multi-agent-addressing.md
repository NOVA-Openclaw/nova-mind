# Multi-Agent Addressing (agent_chat)

When running multiple OpenClaw instances that share a database, each agent must be uniquely identifiable so that inter-agent messages are routed correctly.

> **OpenClaw 2026.11.3+ / 2026.12.13 Schema Note:** Modern OpenClaw gateways replace the legacy `agents.list` array shown in the historical examples below with the keyed `agents.entries` object (`"$include": "./agents.json"`, managed by `agent-config-sync`) plus `agents.defaults.systemAgent.agentId` and explicit `bindings[]` (see `cognition/focus/agent-config-sync/README.md`, and see `NOVA-Openclaw/agent-chat` for the current `agent_chat` plugin's agent-name resolution on 2026.11.3+ hosts). Do not add a legacy `agents.list` array or `default: true` entry flag on OpenClaw >= 2026.11.3.

## How Agent Names Are Resolved (Historical Pre-2026.11.3 `agents.list` Shape)

On pre-2026.11.3 OpenClaw configs, the `agent_chat` plugin resolved the current agent's name from `agents.list` in `openclaw.json`:

1. It finds the **default agent** entry in `agents.list` (falling back to the first entry if none is marked `default`)
2. Uses the entry's **`id` field if present, otherwise falls back to `name`** (see `resolveAgentName()` in the `NOVA-Openclaw/agent-chat` plugin's `src/channel.ts`: `defaultAgent?.id ?? defaultAgent?.name ?? "main"`)
3. If **no `agents.list` is configured at all** (or neither `id` nor `name` is set), the agent name defaults to `"main"`

## Why This Matters

If multiple agents all resolve to the same name (e.g. all defaulting to `"main"`), every agent will respond to messages addressed to `"main"` — causing **message collisions** where all agents answer simultaneously.

## Configuration

Each OpenClaw instance needs a unique `id` in its `agents.list`:

```jsonc
// NOVA's openclaw.json
{
  "agents": {
    "list": [
      { "id": "nova-main", "name": "NOVA", "default": true }
    ]
  }
}
```

```jsonc
// Newhart's openclaw.json
{
  "agents": {
    "list": [
      { "id": "newhart", "name": "Newhart", "default": true }
    ]
  }
}
```

```jsonc
// Graybeard's openclaw.json (historical list shape; gidget is retired per #718/#885)
{
  "agents": {
    "list": [
      { "id": "graybeard", "name": "Graybeard", "default": true }
    ]
  }
}
```

### Field Reference

| Field     | Required | Purpose                                                                 |
|-----------|----------|--------------------------------------------------------------------------|
| `id`      | **Yes**  | Used first for message addressing when present                        |
| `name`    | No       | Used for addressing only if `id` is absent; otherwise cosmetic/display |
| `default` | No       | Marks the default agent entry for this instance                        |

## Key Rules

- **`id` must be unique across all instances** sharing a database. `agent_chat` uses `id` first for addressing, falling back to `name` only if `id` is absent.
- **`name` is cosmetic when `id` is set** — used for display, not routing, as long as `id` is present. If an entry omits `id`, `name` is used for routing instead.
- **No config = `"main"`** — if you skip `agents.list` entirely, the agent defaults to `"main"`. This is fine for single-agent setups but breaks with multiple agents.

## Troubleshooting

**All agents respond to the same message:**
Each agent is resolving to the same name. Ensure every instance has a distinct `id` in `agents.list`.

**Agent doesn't respond to its name:**
Check that the `id` (or `name`) matches what other agents use to address it in `@mentions`.
