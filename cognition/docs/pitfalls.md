# Common Pitfalls

Mistakes to avoid when setting up and operating the cognition system. Learned the hard way.

## Configuration Errors

### ❌ Adding Unknown Keys to Config

**Problem:** Clawdbot's config parser is strict. Unknown keys make the entire config invalid.

```json
// DON'T DO THIS
{
  "channels": {
    "signal": {
      "enabled": true,
      "_notes": { "description": "..." }  // ← BREAKS CONFIG
    }
  }
}
```

**Symptom:** `openclaw gateway status` shows "Invalid config" and subagent spawning fails silently.

**Fix:** Only use documented config keys. If you need notes, keep them in a separate file or database.

**How to detect:**
```bash
openclaw gateway status
# Look for "Invalid config" or "Unrecognized key" errors
```

---

### ❌ Forgetting to Add Cross-Agent Subagents to `allowAgents`

**Problem:** Defining a cross-agent subagent under `agents.entries` (or legacy pre-2026.11.3 `agents.list`) isn't enough — it must also appear in the spawning peer's `subagents.allowAgents` (synced automatically from `agents.allowed_subagents` in PostgreSQL by `agent-config-sync`). *(Note: same-agent `Focus[<domain>]` spawns omit `agentId` and run as the calling peer itself.)*

```json
{
  "agents": {
    "entries": {
      "focus-research": { "model": "google/gemini-3.8-flash" },
      "nova": {
        "model": "google/gemini-4-carbon",
        "subagents": {
          "allowAgents": []  // ← focus-research missing for cross-agent agentId="focus-research" spawns!
        }
      }
    }
  }
}
```

**Symptom:** `sessions_spawn(agentId="focus-research", ...)` returns "forbidden" or "agentId not allowed".

**Fix:** Update `agents.allowed_subagents` in PostgreSQL (which `agent-config-sync` syncs to `agents.entries.<peer>.subagents.allowAgents` in `~/.openclaw/agents.json`), or prefer a same-agent `Focus[Research]` thread omitting `agentId` with `label="Focus[Research]"` and model/thinking from `recommended_model_for_domain('Research')`.

---

### ❌ Working Around Broken Tools

**Problem:** When a tool/agent fails, the temptation is to do the task yourself. This masks the underlying problem.

**Example:** Git-agent won't spawn → manually run git commands → problem never gets fixed.

**Better approach:**
1. Stop and diagnose why the agent failed
2. Fix the root cause (config, permissions, etc.)
3. Verify the agent works
4. Then proceed with the original task

**Why it matters:** Subagents are extensions of your thinking. If they're broken, your thinking is impaired. Fix first.

---

## Access Control Errors

### ❌ Bypassing Permission Denied Without Understanding Why

**Problem:** Getting "permission denied" and immediately working around it (e.g., granting yourself permissions).

**Better approach:**
1. Check if the restriction is intentional: `SELECT table_comment('tablename');`
2. If intentional, delegate to the appropriate agent or ask
3. Don't bypass access controls without understanding them

**Example:** The `agents` table should only be modified by the agent architect, not the MCP directly.

---

### ❌ Modifying Config Without Discussion

**Problem:** Making config changes without discussing with the user first, especially in interactive sessions.

**Protocol for config changes:**
1. Propose the change and explain why
2. Wait for agreement
3. Make the change
4. Verify it works

**Especially critical for:** Anything in `clawdbot.json`, credentials, external service configs.

---

## Agent Architecture Errors

### ❌ Confusing Subagents and Peer Agents

| Subagent | Peer Agent |
|----------|------------|
| Extension of MCP's thinking | Separate entity |
| Spawn with `sessions_spawn` | Message via protocol |
| On-demand or persistent | Always separate process |
| Returns results to MCP | Collaborates as colleague |

**Wrong:** Spawning a peer agent like a subagent
**Wrong:** Messaging a subagent like a peer

---

### ❌ Not Verifying Agent Availability Before Spawning

**Problem:** Assuming an agent exists and is configured.

**Better approach:**
```
# Check available agents first
agents_list

# Then spawn only if it's in the list
sessions_spawn(agentId="agent-id", task="...")
```

---

## Recovery Procedures

### Config Is Invalid

```bash
# 1. Check what's wrong
openclaw gateway status

# 2. Fix the config file (see UNIVERSAL/CONFIG_SAFETY for the validate-before-apply workflow)
nano ~/.openclaw/openclaw.json

# 3. Validate JSON and schema
openclaw config validate

# 4. Restart gateway
openclaw gateway restart
```

### Subagent Spawning Broken

1. Run `openclaw gateway status` - check for config errors
2. Run `agents_list` - verify agents show `configured: true`
3. If empty/false, check config for:
   - Invalid keys
   - Missing `allowAgents` entries
   - Syntax errors

### Can't Reach Peer Agent

1. Check if peer's gateway is running: `systemctl --user status openclaw-gateway` (on peer's user)
2. Check `agent_chat` table for messages
3. Verify peer's polling interval

---

## Golden Rules

1. **Fix tools, don't route around them** - Broken agents = broken thinking
2. **Discuss config changes first** - Especially in interactive sessions
3. **Verify after changes** - Always confirm the fix worked
4. **Understand restrictions** - Permission denied might be intentional
5. **Keep config clean** - Only use documented keys

---

*These lessons came from actual mistakes. Learn from them.*
