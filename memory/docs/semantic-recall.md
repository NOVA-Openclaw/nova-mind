# Semantic Recall System

Automatic context injection based on semantic similarity search.

## Overview

The semantic recall system searches embedded memories when messages arrive and injects relevant context before the agent processes the message. This enables meaning-based recall ("what did we discuss about X") rather than keyword matching.

> **⚠️ Two Complementary Recall Surfaces (`turn-context` + `nova-mind-memory`):**
> 1. **Automatic per-turn injection (`turn-context` plugin, `#182`):** Runs on `before_prompt_build` and calls `proactive-recall.py` to inject entity context, domain hints, turn reminders, and top semantic recall hits within a ~1,000-token budget. See [`../plugins/turn-context/README.md`](../plugins/turn-context/README.md).
> 2. **Agent tool & memory-slot recall (`nova-mind-memory` plugin, `#430`):** Replaces `memory-core` behind `plugins.slots.memory = "nova-mind-memory"` to serve `memory_search`, `memory_get`, `intent`, `memory_flush_save`, and `openclaw memory status|search|index` directly from PostgreSQL (`memory_embeddings`, `nova_flush_notes`, F1 `visibility='public'` `entity_facts` for conversation audiences, and `channel_transcripts` for `corpus="sessions"`). See [`../plugins/nova-mind-memory/README.md`](../plugins/nova-mind-memory/README.md).

## Architecture

```
┌─────────────────┐     ┌──────────────────┐     ┌─────────────────┐
│ Incoming        │────▶│ Embed Query      │────▶│ Vector Search   │
│ Message         │     │ (Ollama)         │     │ (pgvector)      │
└─────────────────┘     └──────────────────┘     └─────────────────┘
                                                          │
┌─────────────────┐     ┌──────────────────┐              │
│ Agent Context   │◀────│ Format & Inject  │◀─────────────┘
│ (with memories) │     │ (token budget)   │
└─────────────────┘     └──────────────────┘
```

## Components

### proactive-recall.py

Main search script with configurable limits:

```bash
# Basic usage (query is read from stdin, not a positional argument)
echo "search query" | python proactive-recall.py

# With token budget
echo "query" | python proactive-recall.py --max-tokens 500

# Formatted for injection
echo "query" | python proactive-recall.py --inject
```

**Configuration:**
- `--max-tokens` - Maximum tokens to return (default: 1000)
- `--threshold` - Minimum similarity score (default: 0.4)
- `--high-confidence` - Threshold for full vs summary content (default: 0.7)

### Plugin (turn-context/)

OpenClaw plugin that runs `before_prompt_build` (replaces old `semantic-recall` and `agent-turn-context` hooks):
1. Receives the current prompt context
2. Resolves sender to entity (phone/UUID lookup)
3. Runs semantic search
4. Injects entity profile + relevant memories + turn reminders

**Environment Variables:**
- `SEMANTIC_RECALL_TOKEN_BUDGET` - Max injection tokens (default: 1000)
- `SEMANTIC_RECALL_HIGH_CONFIDENCE` - Full content threshold (default: 0.7)

## Features

### 1. Token Budget Control

Prevents context window overconsumption by limiting total injected tokens:

```python
result = recall(message, token_budget=1000)
# Returns: {"memories": [...], "tokens_used": 450, "token_budget": 1000}
```

### 2. Tiered Retrieval

Different detail levels based on match confidence:

| Similarity | Content | Indicator |
|------------|---------|-----------|
| ≥ 0.7 | Full content (300-600 chars) | 🎯 |
| < 0.7 | Summary only (100-200 chars) | 📝 |

### 3. Dynamic Content Limits

Content length scales based on result count:

| Results | Summary | Full |
|---------|---------|------|
| 1-2 | ~200 chars | ~600 chars |
| 5-6 | ~150 chars | ~450 chars |
| 9-10 | ~100 chars | ~300 chars |

This efficiently distributes the token budget — fewer results get more detail.

### 4. Entity Resolution

Integrates with the entity-resolver library for **channel-aware** sender identification:

- **Discord** → resolves by `discordId`
- **Telegram** → resolves by `telegramId`
- **Slack** → resolves by `slackMemberId`
- **Signal** → resolves by `signalUuid` (+ `phone` if E.164 number available)
- **IRC** → resolves by `ircUsername`, a composite `<network>/<nick>` value (e.g. `late.sh/druidian`, always lowercased). Network is derived from the IRC server host (message metadata, falling back to OpenClaw config via `accountId`); nick is parsed from a `nick!user@host` mask if present. Added in #522 — see `memory/plugins/turn-context/src/entity-resolver.ts`.
- **Unknown providers** → falls back to legacy `uuid`/`phone` path

Uses `resolveEntityByIdentifiers()` with **conflict detection** — if identifiers match different entities, entity injection is skipped to avoid incorrect context.

As of nova-mind#543, the injected block also renders pronouns, an optional trust suffix, and a
relationship-stats line when available — see `memory/plugins/turn-context/README.md`'s
[Entity Context Formatting](../plugins/turn-context/README.md#entity-context-formatting) section
for the full rendering rules:

```
👤 **Talking with:** I)ruid (he/him)
📊 Known contact: 214 facts · first seen 2025-02-08 · last message 2026-07-28 03:10 UTC (webchat:session-abc123)
• **Timezone:** America/Chicago
• **Communication Style:** Direct, technical
```

## Database Schema

Requires `memory_embeddings` table with pgvector:

```sql
CREATE TABLE memory_embeddings (
    id SERIAL PRIMARY KEY,
    source_type VARCHAR(50) NOT NULL,
    source_id TEXT,
    content TEXT NOT NULL,
    embedding vector(1024),
    embedding_model TEXT, -- 'snowflake-arctic-embed2' provenance (migration 090)
    created_at TIMESTAMPTZ DEFAULT now()
);

-- Declarative indexes in database/schema.sql:
-- idx_memory_embeddings_vector (ivfflat cosine; guarded by nova-mind-memory TC-430-137 empty-table canary)
-- idx_memory_embeddings_content_fts (GIN to_tsvector('english', content), migration 096)
```

## Integration

To use in an OpenClaw installation:

1. Copy `scripts/proactive-recall.py` to your scripts directory
2. Install the `turn-context` plugin (`memory/plugins/turn-context/`) via the OpenClaw Plugin SDK
3. Ensure pgvector extension and memory_embeddings table exist
4. Ensure Ollama is running with `snowflake-arctic-embed2` model loaded

> **Note:** The old `semantic-recall` hook has been removed. Use the `turn-context` plugin instead (see #182).

## OpenClaw Memory-Slot Unification (`nova-mind-memory`, #430, #869)

As of `nova-mind#430` / `nova-mind#869` (SE `#1509` & `#1668`), OpenClaw's `memory_search` and `memory_get` tools are no longer backed by `memory-core`'s separate SQLite file index. Instead, `agent-install.sh` installs **`nova-mind-memory`** (`memory/plugins/nova-mind-memory/`) as the `plugins.slots.memory` owner (with `dreaming.enabled: false` and `hooks.allowConversationAccess: true`), wrapping every tool return in OpenClaw `2026.12.13`'s `AgentToolResult` `{ content, details }` envelope (Code Mode & Zod activity-recorder safe) and unifying tool-driven recall and session-transcript search onto the per-agent `<agent>_memory` PostgreSQL database:

| Surface | Plugin | Backend Tables & Scope |
|---------|--------|------------------------|
| Automatic per-turn recall | `turn-context` (`before_prompt_build`) | `proactive-recall.py` over `memory_embeddings` (`memory_type_priorities` weighted; group channels restricted to `entity_facts.visibility = 'public'`, `#168`) |
| `memory_search` / `memory_get` (`corpus="memory"`) | `nova-mind-memory` (`plugins.slots.memory`) | Owner-private/operator: KNN-split `ivfflat` + GIN FTS over `memory_embeddings` + `nova_flush_notes`, weighted by per-agent PostgreSQL `memory_type_priorities` (60s TTL cache, merged under `openclaw.json` `memory_type_priorities` overrides, `#869`). Conversation audiences (F1): `entity_facts` with `visibility = 'public'` (plus opt-in `conversation.admitTrustedFacts`), `memory_get` denied on unmarked corpora |
| `memory_search` / `memory_get` (`corpus="sessions"`) | `nova-mind-memory` + `memory-extract` (`#748`) | Bilateral `channel_transcripts` (`role='user'` + `role='assistant'`) joined to `channel_sessions` (agent-wide for owner/operator; own-session only for conversation audiences) |

**Rollback:** Setting `plugins.slots.memory` back to `"memory-core"` in `openclaw.json` restores the legacy SQLite `memory-core` backend without uninstalling `nova-mind-memory` (`TC-430-074/075`). See [`../plugins/nova-mind-memory/README.md`](../plugins/nova-mind-memory/README.md) for full configuration and CLI (`openclaw memory status|search|index`) documentation.

---

*Part of the NOVA Memory project — an agent-agnostic memory system.*
