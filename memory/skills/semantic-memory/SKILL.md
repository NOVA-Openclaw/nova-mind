---
name: semantic-memory
description: Implement semantic search over agent memory using vector embeddings. Use when building AI memory systems, enabling meaning-based recall, or setting up proactive context retrieval. Covers PostgreSQL pgvector, Ollama embeddings, and memory search patterns.
---

# Semantic Memory System

## Overview

Enable meaning-based search across agent memory using vector embeddings. Query by concept, not just keywords.

## Quick Start

Search memory via the `nova-mind-memory` OpenClaw memory-slot CLI (or `memory_search`/`memory_get` tools in-session):
```bash
openclaw memory status
openclaw memory search "user's question here"
# Per-turn recall helper used by turn-context:
echo '{"content": "user'\''s question here"}' | python3 ~/.openclaw/scripts/proactive-recall.py
```

## Architecture

```
┌─────────────────┐     ┌─────────────────────────────┐     ┌─────────────────┐
│ Source Content  │────▶│ Embed (Ollama)              │────▶│ memory_embeddings│
│ (markdown, DB)  │     │ snowflake-arctic-embed2     │     │ (pgvector)      │
└─────────────────┘     └─────────────────────────────┘     └─────────────────┘
                                                                    │
┌─────────────────┐     ┌──────────────────┐                        │
│ Search Results  │◀────│ Cosine Similarity│◀───────────────────────┘
└─────────────────┘     └──────────────────┘
```

## Database Schema

```sql
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE memory_embeddings (
    id SERIAL PRIMARY KEY,
    source_type VARCHAR(50) NOT NULL,  -- 'daily_log', 'lesson', 'entity', etc.
    source_id TEXT,                     -- Reference to source record
    content TEXT NOT NULL,              -- The text that was embedded
    embedding vector(1024),             -- Ollama snowflake-arctic-embed2
    embedding_model TEXT,               -- 'snowflake-arctic-embed2' provenance (migration 090)
    created_at TIMESTAMPTZ DEFAULT now(),
    updated_at TIMESTAMPTZ DEFAULT now()
);

-- Declarative vector & full-text indexes (database/schema.sql + migration 096):
CREATE INDEX idx_memory_embeddings_vector ON memory_embeddings USING ivfflat (embedding vector_cosine_ops);
CREATE INDEX idx_memory_embeddings_content_fts ON memory_embeddings USING gin (to_tsvector('english', content));
-- Note: if bulk embeddings are loaded after creating idx_memory_embeddings_vector on an empty table,
-- run REINDEX INDEX CONCURRENTLY idx_memory_embeddings_vector; (guarded by nova-mind-memory TC-430-137 canary).
```

## Embedding Content

```python
import os
import json
import urllib.request
from psycopg2 import connect

# Database name is dynamic: ${USER//-/_}_memory (e.g., nova_memory, newhart_memory, graybeard_memory, victoria_memory)
# Uses PG* environment variables set by ~/.openclaw/lib/pg_env.py or pg-env.sh
def get_db_name() -> str:
    return os.environ.get("PGDATABASE", f"{os.environ.get('USER', 'nova').replace('-', '_')}_memory")

def get_embedding(text: str) -> list:
    """Get a 1024-dim embedding from the local Ollama snowflake-arctic-embed2 model."""
    url = "http://localhost:11434/api/embeddings"
    payload = json.dumps({"model": "snowflake-arctic-embed2", "prompt": text}).encode()
    req = urllib.request.Request(url, data=payload, headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=30) as resp:
        result = json.loads(resp.read())
    embedding = result["embedding"]
    if len(embedding) != 1024:
        raise ValueError(f"Expected 1024 dimensions, got {len(embedding)}")
    return embedding

def embed_and_store(content: str, source_type: str, source_id: str):
    # Generate embedding
    embedding = get_embedding(content)

    # Store in PostgreSQL (reads PGHOST, PGUSER, PGDATABASE, PGPASSWORD from environment)
    conn = connect(dbname=get_db_name())
    cur = conn.cursor()
    cur.execute("""
        INSERT INTO memory_embeddings (source_type, source_id, content, embedding, embedding_model)
        VALUES (%s, %s, %s, %s, 'snowflake-arctic-embed2')
    """, (source_type, source_id, content, embedding))
    conn.commit()
```

## Semantic Search

```python
def search_memory(query: str, limit: int = 5) -> list:
    # Embed the query
    query_embedding = get_embedding(query)

    # Find similar content (reads PG* env vars set by pg_env.py / pg-env.sh)
    conn = connect(dbname=get_db_name())
    cur = conn.cursor()
    cur.execute("""
        SELECT source_type, source_id, content,
               1 - (embedding <=> %s::vector) as similarity
        FROM memory_embeddings
        ORDER BY embedding <=> %s::vector
        LIMIT %s
    """, (query_embedding, query_embedding, limit))

    return cur.fetchall()
```

## What to Embed

Good candidates for embedding:
- Daily logs and notes
- Lessons learned
- Entity facts and relationships
- Project context
- Conversation summaries
- SOPs and procedures

## Integration Pattern

For proactive recall before answering questions:
1. Embed the user's question
2. Search memory_embeddings for relevant context
3. Include top results in agent context
4. Answer with enriched knowledge
