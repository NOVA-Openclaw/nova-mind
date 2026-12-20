# Entity Resolver Library Architecture

## Overview

The Entity Resolver library is a core component of the NOVA Relationships ecosystem that provides intelligent entity resolution and session-aware caching for the NOVA memory database. It acts as the bridge between raw identifiers (phone numbers, UUIDs, emails, certificate CNs) and rich entity profiles, enabling the system to maintain context about users across different interaction channels.

### Purpose

- **Identity Resolution**: Converts various identifiers (phone, email, UUID, certificate CN, Discord ID, Telegram ID, Slack member ID, Signal UUID/username, IRC username) into unified entity records
- **Conflict Detection**: Detects when multiple identifiers resolve to different entities, flagging data integrity issues instead of silently picking a winner
- **Profile Management**: Loads entity facts like timezone, communication style, expertise, and preferences
- **Session Awareness**: Maintains per-session entity caches to reduce database load and improve response times
- **Cross-Platform Integration**: Works seamlessly across Discord, Telegram, Slack, Signal, email, web interfaces, and other channels

### Why It Exists

In a multi-channel AI system like NOVA, users can interact through various means (Signal messages, emails, web interfaces, certificates). The Entity Resolver ensures that regardless of how a user connects, the system can:

1. Identify who they are across different identifiers
2. Load their preferences and contextual information
3. Provide consistent, personalized experiences
4. Maintain conversation continuity across sessions

## API Reference

### Core Resolution Functions

#### `resolveEntity(identifiers: EntityIdentifiers): Promise<Entity | null>`

Resolves an entity using one or more identifiers (backward-compatible, returns first match).

**Parameters:**
```typescript
interface EntityIdentifiers {
  phone?: string;          // E.g., "+1234567890"
  uuid?: string;           // Signal UUID or other platform UUID
  certCN?: string;         // Certificate common name for mTLS auth
  email?: string;          // Email address
  discordId?: string;      // Discord user ID
  telegramId?: string;     // Telegram user ID
  slackMemberId?: string;  // Slack member ID
  signalUuid?: string;     // Signal UUID (dedicated field)
  signalUsername?: string;  // Signal username
  deviceId?: string;       // OpenClaw device pairing ID (maps to nova_app_device_id)
  ircUsername?: string;    // Composite <network>/<nick>, e.g. "late.sh/druidian" (#522)
}
```

**Returns:**
```typescript
interface Entity {
  id: number;          // Database entity ID
  name: string;        // Display name
  fullName?: string;   // Full legal name (optional)
  type: string;        // Entity type (person, organization, etc.)
  pronouns?: string;   // entities.pronouns, omitted when NULL (#543)
  trustLevel?: string; // entities.trust_level, free-text, omitted when NULL (#543)
  lastSeen?: string;   // pre-rendered 'YYYY-MM-DD HH24:MI UTC', omitted when NULL (#543)
  createdAt?: string;  // pre-rendered 'YYYY-MM-DD', omitted when NULL (#543)
}
```

**Note (#543):** `pronouns`/`trustLevel`/`lastSeen`/`createdAt` are populated by the shared
`mapDbEntity()` helper in `resolver.ts` from columns fetched in the SAME identifier-resolution
query as `id`/`name`/`full_name`/`type` — there is no separate round trip for them, and they are
omitted from the object entirely (not set to `undefined` explicitly, just absent) when the
underlying column is NULL. Because they ride on the cheap identifier query rather than the
heavier stats query in `getEntityProfile()`, they survive a `getEntityProfile()` timeout in the
`turn-context` consumer (see `resolveEntityContext()` in
`memory/plugins/turn-context/src/entity-resolver.ts`).

**Example:**
```typescript
// Resolve by phone number
const entity = await resolveEntity({ phone: '+1234567890' });

// Resolve by multiple identifiers (OR logic)
const entity = await resolveEntity({
  phone: '+1234567890',
  uuid: 'signal-uuid-here',
  email: 'user@example.com'
});

// Resolve by platform-specific identifier
const discordUser = await resolveEntity({ discordId: '123456789012345' });

// Resolve by IRC identity (composite <network>/<nick>, lowercased)
const ircUser = await resolveEntity({ ircUsername: 'late.sh/druidian' });

if (entity) {
  console.log(`Found: ${entity.name} (ID: ${entity.id})`);
}
```

#### `getEntityProfile(entityId: number, factKeys?: string[]): Promise<EntityProfile>`

Loads entity profile facts for personalization, **plus cheap relationship stats** (nova-mind#543).
As of #543 the return type changed from a bare `EntityFacts` map to `{ facts, stats }` — this is a
breaking signature change for any direct consumer that previously read fields off the returned
object as if it were the facts map itself (e.g. old code reading `profile.timezone` must be
updated to `profile.facts.timezone`).

**Parameters:**
- `entityId`: Database entity ID from resolveEntity()
- `factKeys`: Optional array of specific fact keys to load (affects `facts` only, not `stats`)

**Default fact keys loaded (unchanged, still capped at 20 rows):**
- `timezone`, `current_timezone` - User's timezone information
- `communication_style` - Preferred communication approach
- `expertise` - Areas of knowledge/skill
- `preferences` - User preferences
- `location` - Geographic location
- `occupation` - Job/role information

**Returns:**
```typescript
interface EntityRelationshipStats {
  factCount: number;   // UNFILTERED entity_facts row count for this entity (not just the allowlist)
  lastMessage: {
    timestamp: string; // 'YYYY-MM-DD HH24:MI UTC', rendered server-side
    ref: string;        // `${provider}:${external_chat_id}`, e.g. 'discord:1513392492651872306'
  } | null;              // null when the entity has no channel_transcripts rows
}

interface EntityProfile {
  facts: EntityFacts;               // the existing allowlist facts (unchanged shape)
  stats: EntityRelationshipStats;   // new in #543
}
```

**Example:**
```typescript
// Load default profile facts + stats
const profile = await getEntityProfile(entityId);
console.log(`Timezone: ${profile.facts.timezone}`);
console.log(`Style: ${profile.facts.communication_style}`);
console.log(`Known for ${profile.stats.factCount} facts`);
if (profile.stats.lastMessage) {
  console.log(`Last heard from them: ${profile.stats.lastMessage.timestamp} (${profile.stats.lastMessage.ref})`);
}

// Load specific facts only (stats are always computed regardless of factKeys)
const { facts } = await getEntityProfile(entityId, ['timezone', 'current_timezone']);
```

**Implementation (#543):** a single aggregate SQL query (`fc` subquery for the unfiltered count,
a `LEFT JOIN LATERAL` against `channel_transcripts`/`channel_sessions` ordered by
`timestamp DESC LIMIT 1` for the last message, and a `LEFT JOIN LATERAL` for the allowlist facts,
capped at 20 rows) — designed as one round trip so the whole call stays inside the existing 1s
`Promise.race` timeout budget consumed by the `turn-context` plugin's `resolveEntityContext()`.
On any query error or timeout, resolves to `{ facts: {}, stats: { factCount: 0, lastMessage: null } }`
rather than throwing, matching the library's existing fail-closed error contract.

#### `resolveEntityByIdentifiers(identifiers: EntityIdentifiers): Promise<ResolveResult | null>`

Resolves an entity by identifiers **with conflict detection**. Unlike `resolveEntity()`, this function fetches ALL matching entities and checks whether they agree. Returns `null` if no entity matched.

**Returns:**
```typescript
type ResolveResult =
  | { ok: true; entity: Entity; facts: DbEntityFact[] }
  | { ok: false; conflict: true; entities: Entity[]; message: string };
```

**Example:**
```typescript
const result = await resolveEntityByIdentifiers({
  discordId: '123456789',
  phone: '+1234567890'
});

if (result === null) {
  // No entity matched any identifier
} else if (result.ok) {
  // All identifiers resolved to the same entity
  console.log(result.entity.name, result.facts);
} else {
  // Conflict: identifiers matched different entities
  console.error(result.message);
  // result.entities contains all matched entities
}
```

**When to use:** Prefer `resolveEntityByIdentifiers()` when incorrect entity resolution would be harmful (e.g., injecting the wrong person's context into an agent response). The semantic-recall hook uses this function for safety.

#### `getAllEntityFacts(entityId: number): Promise<EntityFacts>`

Loads all facts for an entity, including custom facts not in the default set.

**Example:**
```typescript
const allFacts = await getAllEntityFacts(entityId);
// Returns all entity_facts records for this entity
```

### Caching Functions

#### `getCachedEntity(sessionId: string, ttlMs?: number): Entity | null`

Retrieves cached entity for a session.

**Parameters:**
- `sessionId`: Unique session identifier
- `ttlMs`: Time-to-live in milliseconds (default: 30 minutes)

**Example:**
```typescript
const entity = getCachedEntity('session-abc123');
if (entity) {
  console.log('Found cached entity:', entity.name);
}
```

#### `setCachedEntity(sessionId: string, entity: Entity): void`

Caches an entity for a session.

**Example:**
```typescript
setCachedEntity('session-abc123', entity);
```

#### `clearCache(sessionId?: string): void`

Clears cache for specific session or all sessions.

**Examples:**
```typescript
clearCache('session-abc123');  // Clear specific session
clearCache();                  // Clear all cached sessions
```

#### `getCacheStats(): { size: number; sessions: string[] }`

Returns cache statistics for monitoring.

**Example:**
```typescript
const stats = getCacheStats();
console.log(`Active sessions: ${stats.size}`);
console.log(`Session IDs: ${stats.sessions.join(', ')}`);
```

### Utility Functions

#### `closeDbPool(): Promise<void>`

Closes database connection pool for cleanup.

**Example:**
```typescript
// In application shutdown
await closeDbPool();
```

## Architecture

### Database Layer

The library connects to the NOVA memory database (PostgreSQL) using connection pooling:

**Tables Used:**
- `entities` - Core entity records (id, name, full_name, type)
- `entity_facts` - Key-value pairs storing entity attributes

**Connection Pool Configuration:**
- **Max connections**: 5 concurrent connections
- **Idle timeout**: 30 seconds
- **Connection timeout**: 5 seconds
- **Database**: Dynamically derived from OS username as `{username}_memory` (hyphens replaced with underscores)
  - Examples: `nova` → `nova_memory`, `nova-staging` → `nova_staging_memory`
  - Override with `PGDATABASE` environment variable
- **Host**: `localhost` (configurable via `PGHOST`)

**Identifier to DB Key Mapping:**

The resolver maps camelCase identifier fields to snake_case `entity_facts.key` values via the `IDENTIFIER_TO_DB_KEY` constant:

| Identifier Field | DB Fact Key |
|-----------------|-------------|
| `discordId` | `discord_id` |
| `telegramId` | `telegram_id` |
| `slackMemberId` | `slack_member_id` |
| `signalUuid` | `signal_uuid` |
| `signalUsername` | `signal_username` |
| `deviceId` | `nova_app_device_id` |
| `ircUsername` | `irc_username` (#522) |

Legacy identifiers (`phone`, `uuid`, `certCN`, `email`) are mapped inline to `phone`, `signal_uuid`, `cert_cn`, and `email`.

**Note on `ircUsername` composition:** this library only stores/matches the
already-composed `<network>/<nick>` string (e.g. `late.sh/druidian`, always
lowercased) — it does not parse IRC hosts or nicks itself. That derivation
(network from server host, nick from a `nick!user@host` mask, lowercasing)
happens upstream in the `turn-context` plugin's
`memory/plugins/turn-context/src/entity-resolver.ts`
(`extractIdentifiers()`'s `"irc"` case, `deriveIrcNetwork()`,
`parseIrcNick()`, `resolveIrcHostFromConfig()`) before the composite value is
ever passed to `resolveEntity()`/`resolveEntityByIdentifiers()`. See
nova-mind#522.

**Query Strategy:**
```sql
-- resolveEntity() query (simplified) — returns first match
-- As of #543, also selects pronouns/trust_level/last_seen/created_at so the returned
-- Entity carries relationship metadata without a second round trip (see mapDbEntity()).
-- last_seen and created_at are rendered server-side with to_char() rather than left as
-- raw timestamp values — see the timezone note below.
SELECT DISTINCT e.id, e.name, e.full_name, e.type,
       e.pronouns, e.trust_level,
       to_char(e.last_seen, 'YYYY-MM-DD HH24:MI "UTC"') AS last_seen,
       to_char(e.created_at, 'YYYY-MM-DD') AS created_at
FROM entities e 
JOIN entity_facts ef ON e.id = ef.entity_id 
WHERE (ef.key = 'phone' AND ef.value = ?)
   OR (ef.key = 'signal_uuid' AND ef.value = ?)
   OR (ef.key = 'discord_id' AND ef.value = ?)
   OR ...  -- all provided identifiers
LIMIT 1

-- resolveEntityByIdentifiers() query — returns ALL matches for conflict detection
-- Same WHERE clause and same #543 pronouns/trust_level/last_seen/created_at columns,
-- but NO LIMIT, groups results by entity, and checks for conflicts
```

**Timezone note on `last_seen` (#543, fixed post-merge):** `entities.last_seen` is a plain
`timestamp` column with no timezone attached. An earlier version of this query applied
`AT TIME ZONE 'UTC'` to it, which Postgres interprets as "this naive value is actually in the
*session's* timezone — convert it to UTC," silently shifting the displayed time under any
non-UTC session (e.g. `America/Chicago`). The fix renders the naive value directly via
`to_char(e.last_seen, 'YYYY-MM-DD HH24:MI "UTC"')` with no `AT TIME ZONE` conversion, matching
how `created_at` (also a naive `timestamp`) is already rendered. See the RS-062 regression test
in `test.ts` (run under `SET timezone='America/Chicago'`).

### Caching Layer

**In-Memory Cache:**
- **Storage**: Map<sessionId, CacheEntry>
- **TTL**: 30 minutes default (configurable per call)
- **Eviction**: Automatic on TTL expiration
- **Thread Safety**: Single-threaded Node.js environment

**Cache Entry Structure:**
```typescript
interface CacheEntry {
  entity: Entity;
  timestamp: number;  // Unix timestamp
}
```

### Session Awareness

The library maintains separate entity caches per session, enabling:

1. **Multi-user support**: Different users in same process don't interfere
2. **Session isolation**: Each conversation/interaction maintains its own context
3. **Memory efficiency**: TTL-based automatic cleanup

**Session ID Patterns:**
- Signal: `signal:group:${groupId}` or `signal:dm:${uuid}`
- Web: `web:session:${sessionId}`
- Email: `email:thread:${threadId}`

### Error Handling

**Philosophy**: Fail gracefully, log errors, never crash the host application.

**Error Patterns:**
- Database connection failures → Return `null` or empty `{}`
- Invalid parameters → Return `null` or empty `{}`
- Query timeouts → Return `null` or empty `{}`
- All errors logged with `[entity-resolver]` prefix

**No Exceptions**: The library never throws exceptions in normal operation.

## Integration Guide

### Hook Integration

```typescript
// In a hook (e.g., signal message handler)
import { resolveEntity, getEntityProfile, getCachedEntity, setCachedEntity } from '../lib/entity-resolver';

export async function handleSignalMessage(message: SignalMessage, context: HookContext) {
  const sessionId = `signal:${message.groupId || `dm:${message.sender.uuid}`}`;
  
  // Try cache first
  let entity = getCachedEntity(sessionId);
  
  if (!entity) {
    // Resolve from database
    entity = await resolveEntity({
      uuid: message.sender.uuid,
      phone: message.sender.phone
    });
    
    if (entity) {
      // Cache for future messages in this session
      setCachedEntity(sessionId, entity);
    }
  }
  
  if (entity) {
    // Load user preferences
    const profile = await getEntityProfile(entity.id);
    
    // Use timezone for time-aware responses
    if (profile.facts.timezone) {
      context.userTimezone = profile.facts.timezone;
    }
    
    // Adapt communication style
    if (profile.facts.communication_style === 'direct') {
      context.responseStyle = 'concise';
    }
  }
  
  // Continue with message processing...
}
```

### Middleware Integration

```typescript
// Express middleware
import { resolveEntity, getCachedEntity, setCachedEntity } from '../lib/entity-resolver';

export async function entityResolverMiddleware(req: Request, res: Response, next: NextFunction) {
  const sessionId = req.session?.id || `web:${req.ip}`;
  
  // Check for client cert authentication
  const certCN = req.get('X-Client-Cert-CN');
  const email = req.user?.email;  // From OAuth/JWT
  
  if (certCN || email) {
    let entity = getCachedEntity(sessionId);
    
    if (!entity && (certCN || email)) {
      entity = await resolveEntity({ certCN, email });
      if (entity) {
        setCachedEntity(sessionId, entity);
      }
    }
    
    if (entity) {
      req.entity = entity;
      req.entityProfile = await getEntityProfile(entity.id);
    }
  }
  
  next();
}
```

### Service Integration

```typescript
// Email processing service
import { resolveEntity, getEntityProfile } from '../lib/entity-resolver';

export class EmailProcessor {
  async processIncomingEmail(email: EmailMessage) {
    // Resolve sender
    const sender = await resolveEntity({
      email: email.from,
      phone: email.customHeaders['X-Phone-Number']  // If available
    });
    
    if (sender) {
      const profile = await getEntityProfile(sender.id);
      
      // Personalize response based on communication style
      const responseStyle = profile.facts.communication_style || 'balanced';
      
      return {
        sender,
        profile,
        responseStyle,
        // ... other processing
      };
    }
    
    return { sender: null, profile: {}, responseStyle: 'formal' };
  }
}
```

### Background Job Integration

```typescript
// Cron job or background task
import { resolveEntity, getAllEntityFacts, clearCache } from '../lib/entity-resolver';

export async function syncEntityData() {
  // Clear expired cache entries (optional - they auto-expire)
  clearCache();
  
  // Process updated entities
  for (const update of pendingUpdates) {
    const entity = await resolveEntity({ uuid: update.uuid });
    if (entity) {
      const facts = await getAllEntityFacts(entity.id);
      await updateExternalSystems(entity, facts);
    }
  }
}
```

## Configuration

### Environment Variables

```bash
# Database connection — loaded from ~/.openclaw/postgres.json by pg-env.ts
# Standard PG* variables override the config file:
PGHOST=localhost                 # Database host
# Database name automatically derived from OS username: {username}_memory
# Examples: nova → nova_memory, nova-staging → nova_staging_memory  
# Hyphens in usernames are replaced with underscores
# Override with PGDATABASE if needed (e.g., PGDATABASE=custom_memory)
PGUSER=nova                      # Database user (defaults to OS username)
PGPASSWORD=secret                # Database password
```

**Note:** Cache TTL (30 minutes) and pool sizing (`max: 5`, 30s idle timeout,
5s connection timeout) are currently hardcoded in
`relationships/lib/entity-resolver/{cache,resolver}.ts`. There are no
`ENTITY_CACHE_TTL_MS`, `DB_POOL_SIZE`, or `DB_IDLE_TIMEOUT_MS` environment
variables read by the library — if you need different values, pass a
`ttlMs` argument to `getCachedEntity()` per-call, or edit the hardcoded
constants in source.

### Database Setup

**Required Tables:** These tables are created by the `memory/` installer, not
by this library — the block below is illustrative of the shape actually
used by the resolver's queries, not a script to run directly or a full
schema reference. It intentionally omits columns the resolver doesn't
touch (confidence, decay, visibility, etc. — see `database/schema.sql` /
`database/schema-reference.md` for the complete schema). Two corrections
from earlier drafts of this doc, verified against the live schema:
`type` has no default value (`NOT NULL`, no `DEFAULT 'person'`), and
`entity_facts` has its own `id SERIAL PRIMARY KEY` — there is no composite
primary key on `(entity_id, key)` (an entity can have multiple facts with
the same key, e.g. re-confirmations).
```sql
-- Entities table (simplified — see database/schema.sql for full column list)
CREATE TABLE entities (
  id SERIAL PRIMARY KEY,
  name VARCHAR(255) NOT NULL,
  full_name VARCHAR(255),
  type VARCHAR(50) NOT NULL
);

-- Entity facts table (simplified — see database/schema.sql for full column list)
CREATE TABLE entity_facts (
  id SERIAL PRIMARY KEY,
  entity_id INTEGER REFERENCES entities(id),
  key VARCHAR(255) NOT NULL,
  value TEXT NOT NULL
);

-- Indexes for performance
CREATE INDEX idx_entity_facts_key_value ON entity_facts(key, value);
CREATE INDEX idx_entity_facts_entity_id ON entity_facts(entity_id);
```

### Connection Pool Tuning

The library loads its connection settings via the shared `pg-env.ts` helper
(`loadPgEnv()`, resolved dynamically from `~/.openclaw/lib/pg-env.ts` at
runtime — see [nova-mind#330](https://github.com/NOVA-Openclaw/nova-mind/issues/330)),
not by reading `process.env` directly in `resolver.ts` itself. `pg-env.ts`'s
own resolution order is **ENV vars → `~/.openclaw/postgres.json` → built-in
defaults** — so `PGHOST`/`PGPORT`/`PGDATABASE`/`PGUSER`/`PGPASSWORD` env vars
take priority over the config file when set, matching the "Standard PG*
variables override the config file" note above. The `POSTGRES_*`-prefixed
variables shown in the old code sample below never existed in this library —
that was a doc error, not a deprecated feature. Pool sizing (`max: 5`,
`idleTimeoutMillis: 30000`, `connectionTimeoutMillis: 5000`) is currently
hardcoded in `getDbPool()`, not configurable via `DB_POOL_SIZE` or
`DB_IDLE_TIMEOUT_MS` env vars — those two variables in the Environment
Variables section above are aspirational/not yet wired up.

```typescript
// Actual pool construction (relationships/lib/entity-resolver/resolver.ts)
dbPool = new Pool({
  host: pgConfig.host || "localhost",
  port: pgConfig.port,
  database: getDatabaseName(), // pgConfig.database, or "<user>_memory"
  user: pgConfig.user || os.userInfo().username,
  password: pgConfig.password,
  max: 5,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000,
});
```

### Cache Configuration

```typescript
// Custom cache TTL per call
const shortLivedEntity = getCachedEntity(sessionId, 5 * 60 * 1000);  // 5 minutes
const longLivedEntity = getCachedEntity(sessionId, 2 * 60 * 60 * 1000);  // 2 hours
```

## Examples

### Complete Signal Bot Integration

```typescript
import {
  resolveEntity,
  getEntityProfile,
  getCachedEntity,
  setCachedEntity,
  clearCache
} from '../lib/entity-resolver';

export class SignalBot {
  async handleMessage(message: SignalMessage) {
    const sessionId = message.groupId 
      ? `signal:group:${message.groupId}`
      : `signal:dm:${message.sender.uuid}`;
    
    // Try to get cached entity
    let entity = getCachedEntity(sessionId);
    
    if (!entity) {
      // Resolve entity from identifiers
      entity = await resolveEntity({
        uuid: message.sender.uuid,
        phone: message.sender.phone
      });
      
      if (entity) {
        // Cache for this session
        setCachedEntity(sessionId, entity);
        console.log(`Resolved entity: ${entity.name} (${entity.id})`);
      } else {
        console.log('Unknown user - treating as anonymous');
        return this.handleAnonymousMessage(message);
      }
    }
    
    // Load user profile for personalization
    const profile = await getEntityProfile(entity.id, [
      'timezone',
      'communication_style',
      'expertise',
      'preferences'
    ]);
    
    // Create response context
    const context = {
      entity,
      profile,
      sessionId,
      timezone: profile.facts.timezone || 'UTC',
      style: profile.facts.communication_style || 'balanced'
    };
    
    // Process message with context
    return this.generateResponse(message, context);
  }
  
  // Cleanup when bot stops
  async shutdown() {
    clearCache();  // Clear all session caches
    await closeDbPool();  // Close database connections
  }
}
```

### Web API with Entity Context

```typescript
import express from 'express';
import { resolveEntity, getEntityProfile, getCachedEntity, setCachedEntity } from '../lib/entity-resolver';

const app = express();

// Middleware to resolve entities
app.use('/api', async (req, res, next) => {
  const sessionId = req.session.id;
  
  // Check for authentication
  const email = req.user?.email;  // From JWT/OAuth
  const certCN = req.get('X-SSL-Client-CN');  // From client cert
  
  if (email || certCN) {
    // Try cache first
    let entity = getCachedEntity(sessionId);
    
    if (!entity) {
      entity = await resolveEntity({ email, certCN });
      if (entity) {
        setCachedEntity(sessionId, entity);
      }
    }
    
    if (entity) {
      req.entity = entity;
      req.entityProfile = await getEntityProfile(entity.id);
    }
  }
  
  next();
});

// API endpoint that uses entity context
app.get('/api/profile', (req, res) => {
  if (!req.entity) {
    return res.status(401).json({ error: 'Entity not resolved' });
  }
  
  res.json({
    entity: req.entity,
    profile: req.entityProfile,
    timezone: req.entityProfile.facts.timezone || 'UTC'
  });
});
```

### Email Processing with Entity Resolution

```typescript
import { resolveEntity, getEntityProfile } from '../lib/entity-resolver';

export class EmailHandler {
  async processIncomingEmail(emailData: {
    from: string;
    subject: string;
    body: string;
    headers: Record<string, string>;
  }) {
    // Try to resolve sender
    const sender = await resolveEntity({
      email: emailData.from,
      // Check for phone in custom headers
      phone: emailData.headers['X-Phone-Number']
    });
    
    if (sender) {
      // Load sender profile
      const profile = await getEntityProfile(sender.id);
      
      console.log(`Email from ${sender.name} (${sender.type})`);
      
      // Adapt response based on communication style
      const responseConfig = {
        formal: profile.facts.communication_style === 'formal',
        timezone: profile.facts.timezone || 'UTC',
        expertise: profile.facts.expertise?.split(',') || []
      };
      
      // Generate personalized response
      return this.generateResponse(emailData, sender, responseConfig);
    } else {
      console.log(`Unknown sender: ${emailData.from}`);
      // Handle as anonymous/new contact
      return this.generateGenericResponse(emailData);
    }
  }
  
  private async generateResponse(
    email: any, 
    sender: Entity, 
    config: any
  ) {
    // Use entity context to personalize response
    const greeting = config.formal 
      ? `Dear ${sender.fullName || sender.name}` 
      : `Hi ${sender.name}`;
    
    // Include timezone-aware scheduling if needed
    const localTime = new Date().toLocaleString('en-US', {
      timeZone: config.timezone
    });
    
    return {
      greeting,
      localTime,
      adaptedContent: this.adaptToStyle(email.body, config)
    };
  }
}
```

### Cron Job for Cache Management

```typescript
import cron from 'node-cron';
import { getCacheStats, clearCache } from '../lib/entity-resolver';

// Run every hour to log cache stats
cron.schedule('0 * * * *', () => {
  const stats = getCacheStats();
  console.log(`Entity cache: ${stats.size} active sessions`);
  
  // Log session IDs for debugging (remove in production)
  if (process.env.NODE_ENV === 'development') {
    console.log('Active sessions:', stats.sessions);
  }
});

// Clear cache daily at 3 AM (optional - entries auto-expire)
cron.schedule('0 3 * * *', () => {
  clearCache();
  console.log('Entity cache cleared');
});
```

### Testing Pattern

```typescript
import { resolveEntity, getEntityProfile, setCachedEntity, getCachedEntity } from '../lib/entity-resolver';

describe('Entity Resolution', () => {
  it('should resolve entity by phone number', async () => {
    const entity = await resolveEntity({ phone: '+1234567890' });
    expect(entity).toBeTruthy();
    expect(entity?.name).toBe('John Doe');
  });
  
  it('should use cache effectively', async () => {
    const sessionId = 'test-session';
    
    // First call - should hit database
    const entity1 = await resolveEntity({ phone: '+1234567890' });
    setCachedEntity(sessionId, entity1!);
    
    // Second call - should use cache
    const entity2 = getCachedEntity(sessionId);
    expect(entity2).toEqual(entity1);
  });
  
  it('should load entity profile', async () => {
    const entity = await resolveEntity({ email: 'john@example.com' });
    const profile = await getEntityProfile(entity!.id);
    
    expect(profile.facts.timezone).toBeDefined();
    expect(profile.facts.communication_style).toBeDefined();
  });
});
```

This comprehensive documentation provides everything needed to understand, integrate, and use the Entity Resolver library effectively within the NOVA Relationships ecosystem.