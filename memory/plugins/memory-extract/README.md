# memory-extract

OpenClaw Plugin SDK extension (`id: "memory-extract"`, version `1.0.0-748`) that captures bilateral conversation transcripts into PostgreSQL (`channel_sessions` + `channel_transcripts`) and runs asynchronous LLM memory extraction on **inbound** messages via `extract_memories.py`.

Migrated from a legacy internal hook in `nova-mind#726` and extended with outbound `message_sent` assistant capture in `nova-mind#748` / `nova-mind#860`.

## Hook Subscriptions & Data Flow

| Hook | Direction | Behavior |
| --- | --- | --- |
| `message_received` | Inbound (`role='user'`) | Resolves the target `<agent>_memory` database, upserts `channel_sessions` (re-asserting `chat_type` on conflict) and `channel_transcripts`, increments `channel_sessions.message_count` **only** when a new transcript row is inserted (D10), and spawns `~/.openclaw/scripts/extract_memories.py` over `stdin` to extract structured `facts`, `entities`, `events`, and `vocabulary`. |
| `message_sent` | Outbound (`role='assistant'`, `#748`) | Persists delivered assistant replies (`success !== false`, non-empty content) as `role='assistant'` rows in `channel_transcripts` on the same `channel_sessions` row, increments `channel_sessions.message_count` post-dedupe only on new rows (D10), and **never** invokes `extract_memories.py` ("the agent's own statements are not testimony"). |
| `gateway_start` / `gateway_stop` | Lifecycle | Emits startup/shutdown observability lines (`#716`), starts/stops periodic summary & stall timers, and registers/deregisters `SIGTERM`/`SIGINT`/`beforeExit` handlers through a process-global registry (`__nmeLifecycleHandlers`, D9) so module reloads never leak listeners. |

## Failure Handling & Dead-Letter Invariants (`extraction_failures`)

- **Inbound extraction failures (`#485`, `#497`):** Capped 16 KB `stdout`/`stderr` pipe tails and a hot-reloadable timeout (`extraction_timeout_ms` in `~/.openclaw/scripts/memory-extraction-config.json`, default `90000` ms, `SIGTERM` → 5s `SIGKILL`) guard every `extract_memories.py` child. Nonzero exit (`nonzero_exit`), timeout (`timeout`), spawn error (`spawn_error`), or exit code 2 (`json_parse_failure`) inserts a dead-letter row in `extraction_failures` with `status = 'pending'` for replay via `extraction-replay.sh` or `nova-mind-memory` Maintenance Pass 1.
- **Outbound send failures (`#748`, D7 / migration `098`):** When `message_sent` fires with `success: false`, **no** `channel_transcripts` assistant row is inserted (so `proactive-gate-check.py` never treats an undelivered reply as answered) and `message_count` is not incremented. Instead, the plugin records an observability trace in `extraction_failures` with `failure_reason = 'outbound_send_failed'` and `status = 'unreplayable'` so replay jobs never feed failed outbound assistant text into the inbound memory extractor.
- **Separate counters:** Outbound activity is tracked in `getOutboundCounters()` (`sent`, `stored`, `deduped`, `sendFailed`, `failed`, `skipped`), keeping `getSessionCounters()` / `getSummaryCounters()` strictly inbound-scoped for `#716` log consumers.

## Configuration & Installation

`agent-install.sh` (`_install_memory_extract_plugin`) builds TypeScript in source, deploys clean `dist/` + runtime dependencies to `~/.openclaw/extensions/memory-extract`, enables `hooks.allowConversationAccess: true`, appends `"memory-extract"` to `plugins.allow` when present, wires `extraction.apiKey` to an `op_openrouter` exec `SecretRef` when configured, and always validates and commits the staged registration via `_commit_staged_config` (staging a mode-`0600` backup, enforcing `chmod 600` via `_enforce_openclaw_config_mode` on both update and rollback, and deleting the backup immediately on `openclaw config validate` pass — D8 `nova-mind#860`, `nova-mind#869`) even on fresh staging hosts without `op_openrouter`.

See `memory/INSTALLATION.md` ("Exec Secret Provider Requirements") and `memory/docs/memory-extraction-pipeline.md` for `memory-extraction-config.json` and SecretRef setup.

## Known Capture Limitations (Tracked)

- **`nova-mind#847`:** Webchat/dashboard replies fire no `message_sent` hook yet.
- **`nova-mind#848`:** `agent_chat` messages sent via `agent_chat_send` bypass host channel delivery and fire no `message_sent`.
- **Thread context:** `PluginHookMessageContext` on `message_sent` carries no `threadId` or group flag; outbound rows attach to the channel-level `channel_sessions` row (defaulting `chat_type = 'direct'` if created outbound-first, self-healed on the next inbound message).
