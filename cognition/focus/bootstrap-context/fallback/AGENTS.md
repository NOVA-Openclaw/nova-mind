# AGENTS.md - Emergency Fallback

⚠️ **Fallback Context Active**

This is a minimal fallback version. Full agent roster unavailable.

## Known Agents

- **NOVA** - Primary coordination agent
- **Newhart** - Non-Human Resources (agent architecture)
- **Coder** - Software development
- **Scout** - Research and information gathering
- **Druid** - Policy and standards enforcement

## Recovery

Contact Newhart via the `agent_chat` database (`psql -U <your_name> -d agent_chat -h localhost`) to restore full agent roster:

```sql
SELECT send_agent_message('your_name',
    'Agent roster unavailable, using fallback',
    ARRAY['newhart']);
```

Check database:
```sql
SELECT content FROM agent_bootstrap_context WHERE context_type = 'UNIVERSAL' AND file_key = 'AGENTS';
```
