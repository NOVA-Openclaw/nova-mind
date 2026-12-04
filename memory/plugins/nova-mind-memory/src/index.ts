/**
 * nova-mind-memory — OpenClaw memory-slot plugin (nova-mind#430, SE #1509 C2).
 *
 * Replaces memory-core on the `plugins.slots.memory` slot with a
 * PostgreSQL/pgvector backend against the per-agent <agent>_memory database.
 *
 * C2 scope (skeleton): manifest + config schema, the eight-key
 * registerMemoryCapability payload (defence in depth per Judge ruling C),
 * exact-name tool stubs, and the #408 credential loader.  The DB-backed
 * surfaces land with C3 (per-agent pools/health), C4 (provider + audience),
 * C5 (search), C6 (get), C7 (intent), C8/C9 (maintenance), C10 (flush),
 * C11 (CLI/prompt fidelity).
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
    "[nova-mind-memory] registered (skeleton, C2) " +
      `embeddingModel=${config.embedding.model} ` +
      `typeWeights=${Object.keys(config.memoryTypePriorities).length} ` +
      // Boolean only — never log credentials or DB passwords.
      `dreamingEnabled=${config.dreaming.enabled}`
  );

  // ── The eight-key capability payload (ruling C: every key own-enumerable,
  //    so no field can fall through to a memory-core sidecar value). ──
  api.registerMemoryCapability(
    buildMemoryCapability({
      loggerDebug: (message) => api.logger.debug?.(message),
    })
  );

  // ── Exact-name tool registration.  The factory form (ctx => tool) matches
  //    the host contract used by the lancedb precedent; the skeleton ignores
  //    ctx until C3/C5/C6 need per-agent resolution from it. ──
  api.registerTool(() => createMemorySearchTool(), { names: ["memory_search"] });
  api.registerTool(() => createMemoryGetTool(), { names: ["memory_get"] });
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
