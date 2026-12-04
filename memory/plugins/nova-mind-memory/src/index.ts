/**
 * nova-mind-memory — OpenClaw memory-slot plugin (nova-mind#430, SE #1509 C2).
 *
 * Replaces memory-core on the `plugins.slots.memory` slot with a
 * PostgreSQL/pgvector backend against the per-agent <agent>_memory database.
 *
 * C2 (skeleton): manifest + config schema, the eight-key
 * registerMemoryCapability payload (defence in depth per Judge ruling C),
 * exact-name tool stubs, and the #408 credential loader.
 * C3: the per-agent database registry — agent → <agent>_memory resolution
 * (subagents share their parent's DB), one pool per agent, identity-probe
 * collision detection with fail-closed semantics, aggregate health, and
 * degrade/reconnect status handling.  Still ahead: C4 (audience), C5
 * (search), C6 (get), C7 (intent), C8/C9 (maintenance), C10 (flush), C11
 * (CLI/prompt fidelity).
 *
 * Deployed config (see config.example.json and README):
 *   plugins.slots.memory = "nova-mind-memory"
 *   plugins.entries.nova-mind-memory.config.dreaming.enabled = false
 * The dreaming opt-out is what keeps memory-core from loading as the
 * dreaming sidecar (Judge ruling A).  Rollback = flip the slot back to
 * "memory-core"; toggling dreaming.enabled alone is NOT a rollback (it only
 * re-attaches memory-core as a sidecar — TC-430-078).
 */

import { normalizePluginConfig, type PluginConfigError } from "./config.js";
import type { PluginApi } from "./plugin-types.js";
import { buildMemoryCapability } from "./capability.js";
import { createMemoryGetTool, createMemorySearchTool } from "./tools.js";
import { AgentDbRegistry } from "./agent-db.js";

export default function register(api: PluginApi): void {
  // Validate config at registration time: a wrong-typed value fails HERE
  // with an actionable message (TC-430-079), never as a TypeError later in
  // a live tool call.  The host's own manifest-schema validation is the
  // earlier gate; this is the plugin's second.
  let config;
  try {
    config = normalizePluginConfig(api.pluginConfig);
  } catch (err) {
    // Log loudly and rethrow: a half-configured memory plugin must not
    // silently boot (the gateway continues without it, which is a safe,
    // visible degradation — not a crash).
    api.logger.error((err as PluginConfigError).message);
    throw err;
  }

  api.logger.info(
    "[nova-mind-memory] registered (C3 per-agent DB layer) " +
      `embeddingModel=${config.embedding.model} ` +
      `typeWeights=${Object.keys(config.memoryTypePriorities).length} ` +
      `dreamingEnabled=${config.dreaming.enabled} ` +
      // Counts only — never credentials, hosts or database names.
      `configuredAgents=${Object.keys(config.agentDatabases).length}`
  );

  // ── Per-agent database registry (C3): resolution, one pool per agent,
  //    identity-probe collision detection (fail-closed), health. ──
  const registry = new AgentDbRegistry({
    config,
    logger: {
      warn: (m) => api.logger.warn(m),
      debug: (m) => api.logger.debug?.(m),
    },
  });

  // Background bootstrap for the explicitly configured agents.  Fire and
  // forget: connection failures land in registry statuses, never in the
  // gateway boot path (TC-430-080/086 — the gateway always finishes
  // booting; other agents/plugins are unaffected).
  for (const agentId of Object.keys(config.agentDatabases)) {
    void registry.openForAgent(agentId).catch(() => {
      /* status machine already recorded the failure */
    });
  }

  // ── The eight-key capability payload (ruling C: every key own-enumerable,
  //    so no field can fall through to a memory-core sidecar value). ──
  api.registerMemoryCapability(
    buildMemoryCapability({
      registry,
      config,
      loggerDebug: (message) => api.logger.debug?.(message),
    })
  );

  // ── Exact-name tool registration.  The factory form (ctx => tool) matches
  //    the host contract: the host builds the tool per session and hands us
  //    the per-turn ctx, whose agentId/sessionKey drive per-agent resolution
  //    (subagents share the parent peer's database). ──
  api.registerTool(
    (ctx) => createMemorySearchTool({ registry, config, ctx: ctx as Record<string, unknown> }),
    { names: ["memory_search"] }
  );
  api.registerTool(
    (ctx) =>
      createMemoryGetTool({ registry, ctx: ctx as Record<string, unknown> }),
    { names: ["memory_get"] }
  );
}

// Re-exports for tests and the C3+ chunks.
export {
  normalizePluginConfig,
  resolveAgentDatabaseName,
  resolveTypeWeight,
  PluginConfigError,
  SUPPORTED_EMBEDDING_MODEL,
  DEFAULT_TYPE_WEIGHT,
} from "./config.js";
export {
  buildMemoryCapability,
  buildProviderRuntime,
  buildPromptSection,
  resolveFlushPlan,
  SKELETON_REASON,
} from "./capability.js";
export { createMemorySearchTool, createMemoryGetTool } from "./tools.js";
export {
  loadPgConfig,
  getPool,
  createPool,
  closePool,
  type PgConnectionConfig,
} from "./shared/pg-pool.js";
export {
  AgentDbRegistry,
  AgentDatabaseFailedClosedError,
  AgentDatabaseUnavailableError,
  resolveAgentIdFromSessionKey,
  type AgentPoolLike,
  type PoolFactory,
  type RegistryHealth,
} from "./agent-db.js";
export {
  resolveReadScope,
  type MemoryAudience,
  type MemoryCallerAuthority,
  type ReadScope,
  type ReadScopeResolution,
} from "./audience.js";
export { PROVIDER_ID } from "./capability.js";
export {
  searchMemory,
  buildHybridSql,
  scoreCandidate,
  calibrateKeywordRank,
  memoryRecordPath,
  vectorLiteral,
  W_VECTOR,
  W_KEYWORD,
  KEYWORD_CALIBRATION,
  DEFAULT_MAX_RESULTS,
  MAX_RESULTS_CAP,
  type SearchHit,
  type SearchOutcome,
  type CorpusOutcome,
} from "./search.js";
export {
  embedQuery,
  loadEmbeddingServiceConfig,
  EmbeddingModelMismatchError,
  EmbeddingUnavailableError,
} from "./embedding.js";
export {
  getMemoryRecord,
  parseMemoryPath,
  type MemoryGetResult,
} from "./get.js";
export {
  renderMemoryRecord,
  renderSessionRecord,
  sliceRenderedLines,
  MEMORY_HEADER_LINES,
  SESSION_HEADER_LINES,
  DEFAULT_GET_LINES,
} from "./record-render.js";
