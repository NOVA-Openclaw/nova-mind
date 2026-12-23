# Agent Delegation as Memory

> **Status correction (current as of this audit):** This document's original
> "Status: Design complete, ready for implementation" footer is stale — parts
> of this design **have** shipped, just not exactly as originally sketched:
> - The delegation extraction prompt lives directly inside
>   `memory/scripts/extract_memories.py` (see the `DELEGATION CONTEXT` section
>   of its extraction prompt) — there is no separate `extract-memories.sh`
>   script (that shell pipeline was removed with the grammar-parser removal,
>   #174; see `SOURCE-AUTHORITY.md`).
> - `memory/scripts/embed-delegation-facts.sh` **does exist** and matches the
>   "Embedding Sync" description below.
> - `scripts/seed-delegation-knowledge.sql` does **not** exist in the repo,
>   despite still being referenced by `memory/scripts/test-delegation-memory.sh`
>   (a pre-existing inconsistency in that script, not this doc — flagged here,
>   not fixed, since it's a code file).
> - The command examples further down (e.g. `./scripts/extract-memories.sh`)
>   describe the original design and do not match the current single-script
>   pipeline. Treat the Architecture/Schema sections as accurate design intent
>   and the specific script names/commands in "Usage Examples" as historical.

## Problem Statement

Agent delegation is CORE to how NOVA operates, but it was previously handled as runtime hints (keyword matching). This is fragile and doesn't learn from experience. 

**New approach:** Agent delegation knowledge lives in the memory system and is surfaced through semantic recall.

## Architecture

```
┌─────────────────────────────────────────────────────────────────┐
│                    DELEGATION MEMORY FLOW                        │
├─────────────────────────────────────────────────────────────────┤
│  1. SEED DATA                                                    │
│     Agent roster → entity_facts (role, skills, purpose)          │
│     Initial delegation patterns from agents table                │
├─────────────────────────────────────────────────────────────────┤
│  2. EXPERIENCE EXTRACTION                                        │
│     Conversations → memory-extract.sh recognizes:                │
│     - "Let me spawn Focus[Software Development] for this"        │
│     - "Focus[Software Development] fixed the bug in the parser"  │
│     - "Focus[Research] found that information about..."          │
│     → Stores as entity_facts attributed to NOVA (or peer agent)  │
├─────────────────────────────────────────────────────────────────┤
│  3. SEMANTIC RECALL                                              │
│     Query: "How do I fix this code?"                             │
│     → Semantic search surfaces: "Focus[Software Development]"    │
│     → Agent sees delegation knowledge as context                 │
├─────────────────────────────────────────────────────────────────┤
│  4. CONTINUOUS LEARNING                                          │
│     Over time, facts accumulate:                                 │
│     - Focus[Software Development] handles Python debugging       │
│     - Focus[Version Control] handles git operations reliably     │
│     - Focus[Research] / focus-research handles research queries  │
└─────────────────────────────────────────────────────────────────┘
```

## Schema Design

### entity_facts Storage

Agent delegation knowledge is stored as `entity_facts` for NOVA (entity_id=1):

```sql
-- Agent relationships
INSERT INTO entity_facts (entity_id, key, value, category, confidence, durability) VALUES
(1, 'delegates_to', 'Focus[Software Development] for coding tasks', 'delegation', 1.0, 'permanent'),
(1, 'delegates_to', 'Focus[Version Control] for git operations', 'delegation', 1.0, 'permanent'),
(1, 'delegates_to', 'Focus[Research] (or focus-research) for research', 'delegation', 1.0, 'permanent');

-- Agent capabilities (learned from experience)
INSERT INTO entity_facts (entity_id, key, value, category, confidence, durability) VALUES
(1, 'agent_capability', 'Focus[Software Development]: Python debugging', 'delegation', 0.9, 'long_term'),
(1, 'agent_capability', 'Focus[Version Control]: reliable for git operations', 'delegation', 0.95, 'long_term'),
(1, 'agent_success', 'Focus[Research] successfully researched X topic on YYYY-MM-DD', 'delegation', 1.0, 'long_term');
```

### memory_embeddings Integration

Delegation facts are embedded for semantic recall:

```sql
INSERT INTO memory_embeddings (source_type, source_id, content, confidence)
SELECT 
    'entity_fact' as source_type,
    'entity_' || entity_id || '_fact_' || id as source_id,
    'NOVA delegates to ' || value as content,
    confidence
FROM entity_facts
WHERE entity_id = 1 AND category = 'delegation';
```

## Implementation Components

### 1. Seed Script (`scripts/seed-delegation-knowledge.sql`)

Populates initial delegation knowledge from the agents table:

- Agent roster with roles
- Basic capabilities from agent descriptions
- Foundational "delegates_to" relationships

### 2. Memory Extractor Enhancement (`memory/scripts/extract_memories.py`)

> As noted in the status correction above, this shipped inside
> `extract_memories.py`'s existing extraction prompt rather than as a
> standalone `extract-memories.sh` script. The block below is the actual
> current prompt text (see the `DELEGATION CONTEXT` section of that file),
> not the original design sketch:

```text
DELEGATION CONTEXT:
NOVA frequently delegates tasks to specialized agents. Extract agent delegation facts with subject="NOVA".
Known agents: NOVA (primary agent; uses same-self Focus[<Domain>] threads and channel-bound focus-library / focus-research / focus-law routes for coding, git-ops, research, QA, docs, art, music, comms, library, law, and infra), Newhart (agent architecture), Graybeard (systems administration), Victoria (peer agent). Attribute NOVA's Focus[<Domain>] work to NOVA — never mint entities or facts for retired subagent names.
```

### 3. Embedding Sync (`scripts/embed-delegation-facts.sh`)

Ensures delegation facts are embedded for semantic search:

- Runs after seed or after fact insertion
- Generates embeddings for category='delegation' facts
- Stores in memory_embeddings table

### 4. Semantic Recall (proactive-recall.py - already exists)

No changes needed! Existing semantic recall will surface delegation knowledge when queries are task-related.

Query: "How do I fix this code?"
→ Embedding matches "NOVA delegates to Focus[Software Development] for coding tasks"
→ Context injected with agent info

## Usage Examples

### Seeding Initial Knowledge

```bash
cd ~/.openclaw/workspace/nova-memory
psql -f scripts/seed-delegation-knowledge.sql  # Uses PG* env vars from ~/.openclaw/lib/pg-env.sh
./scripts/embed-delegation-facts.sh
```

### Extracting Delegation from Conversations

```bash
# Hook automatically runs on message:received
# Or manually:
echo "[USER] Can you fix this bug in the code?
[NOVA] Let me spawn Focus[Software Development] to help with that." | \
SENDER_NAME="I)ruid" ./scripts/extract-memories.sh
```

### Querying Delegation Knowledge

```sql
-- What can NOVA delegate?
SELECT value FROM entity_facts 
WHERE entity_id = 1 AND key = 'delegates_to'
ORDER BY confidence DESC;

-- What has Focus[Software Development] done successfully?
SELECT value FROM entity_facts
WHERE entity_id = 1 
  AND category = 'delegation'
  AND value LIKE '%Focus[Software Development]%'
ORDER BY learned_at DESC
LIMIT 10;
```

### Semantic Search for Delegation

```bash
# Will surface relevant agent info
python3 ~/.openclaw/workspace/nova-memory/scripts/proactive-recall.py "I need help debugging this Python code"
# → Returns: "NOVA delegates to Focus[Software Development] for coding tasks"
```

## Benefits Over Hook Approach

| Hook Approach | Memory Approach |
|---------------|-----------------|
| Keyword matching (fragile) | Semantic matching (robust) |
| Static patterns | Learns from experience |
| No context awareness | Full conversational context |
| Can't improve over time | Accumulates expertise knowledge |
| Runtime-only | Persists across sessions |

## Maintenance

### Regular Tasks

1. **Weekly**: Review delegation facts for outdated info
2. **Monthly**: Re-embed facts if confidence scores change significantly
3. **Continuous**: Memory extractor automatically captures new delegation patterns

### Cleanup Query

```sql
-- Remove low-confidence delegation facts older than 90 days
DELETE FROM entity_facts
WHERE category = 'delegation'
  AND confidence < 0.5
  AND learned_at < NOW() - INTERVAL '90 days';
```

## Migration from Hooks

The existing `agent-delegation-hints` hook can be:

1. **Kept temporarily** for immediate runtime hints while memory builds
2. **Gradually deprecated** as memory accumulates delegation knowledge
3. **Removed** once semantic recall reliably surfaces agent info

No breaking changes — both systems can coexist during transition.

---

**Status:** Partially implemented — see the status correction note at the
top of this document. The extraction prompt update and embedding sync script
exist; the standalone seed script does not.
