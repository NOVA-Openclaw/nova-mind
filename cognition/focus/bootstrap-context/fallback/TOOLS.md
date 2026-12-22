# TOOLS.md - Emergency Fallback

⚠️ **Fallback Context Active**

Minimal tool reference. Full tool notes unavailable.

## Database

- **Primary:** nova_memory
- **Access:** `psql -d nova_memory`

## Agent Communication (`agent_chat` database)

```sql
SELECT send_agent_message('sender', 'message', ARRAY['recipient']);
```

## File Locations

- Workspace: ~/.openclaw/workspace
- OpenClaw: ~/.openclaw/
- Logs: ~/.openclaw/gateway.log

## Recovery

```sql
SELECT content FROM agent_bootstrap_context WHERE context_type = 'UNIVERSAL' AND file_key = 'TOOLS';
```
