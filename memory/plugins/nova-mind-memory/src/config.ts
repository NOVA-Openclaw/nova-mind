/**
 * Plugin-config normalization for nova-mind-memory (C2).
 *
 * The manifest's JSON schema rejects wrong-typed values at host load time
 * (TC-430-079's first gate); this module is the plugin's own second gate: it
 * re-validates at register time with actionable error messages, applies the
 * documented defaults, and exposes the derived values the rest of the plugin
 * consumes.  Wrong types throw PluginConfigError — the plugin never boots
 * half-configured.
 *
 * Credential rule (nova-mind#408): only databaseDefaults.password and
 * embedding.apiKey are secret-valued config keys (declared in
 * configContracts.secretInputs); they are held in the normalized config and
 * never logged.
 */

/** The single supported embedding model (AC1: no mixed-model fallback). */
export const SUPPORTED_EMBEDDING_MODEL = "snowflake-arctic-embed2";

/**
 * Documented default weight for a memory type omitted from
 * memory_type_priorities (TC-430-043): omitted types are NOT excluded from
 * search — they rank at neutral weight 1.0.
 */
export const DEFAULT_TYPE_WEIGHT = 1.0;

/** Thrown when the plugin config carries a wrong-typed or invalid value. */
export class PluginConfigError extends Error {
  constructor(message: string) {
    super(`[nova-mind-memory] config invalid: ${message}`);
    this.name = "PluginConfigError";
  }
}

/** Normalized shape consumed by the plugin internals. */
export interface NormalizedPluginConfig {
  /** Per-agent database overrides; omitted agents resolve to <agent>_memory. */
  agentDatabases: Record<string, AgentDatabaseOverride>;
  /** Shared connection defaults (may carry the secret password). */
  databaseDefaults: { host?: string; port?: number; user?: string; password?: string };
  /** Per-type ranking weights; omitted types weigh DEFAULT_TYPE_WEIGHT. */
  memoryTypePriorities: Record<string, number>;
  /** Maintenance settings. Deployed config must set enabled=false (ruling A). */
  dreaming: { enabled: boolean; frequency?: string };
  /**
   * Maintenance pass-4 settings. promoteLessons defaults FALSE: pass 3 is
   * a deterministic keyword-co-occurrence v1, and auto-creating lessons
   * from its themes is exactly the "lessons filed too fast and too
   * many" failure I)ruid ruled against (2026-11-12: merge, weight by
   * count, fewer and better). Fact METADATA promotion (durability,
   * last_confirmed_at — never confidence, never content) stays on.
   */
  maintenance: { promoteLessons: boolean };
  /**
   * Conversation-audience fact visibility (F1, I)ruid ruling
   * 2026-12-05: conversation audiences get PRIVACY-FILTERED facts, not
   * none.  Only entity_facts.visibility='public' is admitted by default.
   * 'trusted' is EXCLUDED in v1 (a shared channel can contain non-trusted
   * people) — this named flag exists because I)ruid may rule differently.
   * 'private' is NEVER admitted to conversations in v1: privacy_scope
   * admission needs a reliable viewer-entity mapping, which a session key
   * does not carry — excluded rather than guessed (fail closed).
   * NULL/unknown visibility is not public (fail closed).  Unmarked
   * corpus sources (memory_embeddings, flush notes) stay EXCLUDED for
   * conversation audiences: unmarked does not mean public.
   */
  conversation: { admitTrustedFacts: boolean };
  /**
   * F3 (I)ruid ruling 2026-12-05): pass 3's keyword detector produces
   * CANDIDATES; a reasoning model reviews each before it is accepted.
   * reviewModel: undefined = the agent's primary model (the runtime
   * llm.complete default).  reviewCapPerCycle bounds the model calls
   * one maintenance cycle may make (default 5); zero candidates means
   * ZERO model calls.
   */
  reflection: { reviewModel?: string; reviewCapPerCycle: number };
  /** Embedding settings; model is pinned to snowflake-arctic-embed2. */
  embedding: { model: string; apiKey?: string };
}

export interface AgentDatabaseOverride {
  database: string;
  host?: string;
  port?: number;
  user?: string;
}

// ── Small typed readers (each failure is actionable, not a raw TypeError) ──

/**
 * Read an optional object-valued key, rejecting non-object values with a
 * pointer to the config path (TC-430-079).
 */
function readOptionalRecord(
  raw: Record<string, unknown>,
  key: string
): Record<string, unknown> {
  const value = raw[key];
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new PluginConfigError(
      `"${key}" must be an object, got ${Array.isArray(value) ? "array" : typeof value} — ` +
        `see memory/plugins/nova-mind-memory/config.example.json for the expected shape`
    );
  }
  return value as Record<string, unknown>;
}

/**
 * Read an optional boolean, rejecting stringified booleans — the classic
 * silent footgun TC-430-079 parametrizes over ("false" staying truthy).
 */
function readOptionalBoolean(
  container: Record<string, unknown>,
  containerKey: string,
  key: string,
  fallback: boolean
): boolean {
  const value = container[key];
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "boolean") {
    throw new PluginConfigError(
      `"${containerKey}.${key}" must be a boolean, got ${typeof value} ` +
        `(a string like "false" would stay truthy and silently re-attach the memory-core sidecar)`
    );
  }
  return value;
}

/**
 * Read an optional finite number in [min, max], with the same actionable
 * rejection for wrong types.
 */
function readOptionalNumber(
  container: Record<string, unknown>,
  containerKey: string,
  key: string,
  min: number
): number | undefined {
  const value = container[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value < min) {
    throw new PluginConfigError(
      `"${containerKey}.${key}" must be a finite number >= ${min}, got ${String(value)}`
    );
  }
  return value;
}

/**
 * Normalize the raw plugin config (api.pluginConfig) into
 * NormalizedPluginConfig.  Throws PluginConfigError on any wrong-typed value;
 * applies defaults otherwise.
 */
export function normalizePluginConfig(raw: unknown): NormalizedPluginConfig {
  const root: Record<string, unknown> =
    typeof raw === "object" && raw !== null && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};

  // ── agentDatabases: per-agent <agent>_memory override map (TC-430-033) ──
  const agentDatabasesRaw = readOptionalRecord(root, "agentDatabases");
  const agentDatabases: Record<string, AgentDatabaseOverride> = {};
  for (const [agentId, entryRaw] of Object.entries(agentDatabasesRaw)) {
    if (typeof entryRaw !== "object" || entryRaw === null || Array.isArray(entryRaw)) {
      throw new PluginConfigError(
        `"agentDatabases.${agentId}" must be an object with at least "database"`
      );
    }
    const entry = entryRaw as Record<string, unknown>;
    if (typeof entry.database !== "string" || entry.database.trim().length === 0) {
      throw new PluginConfigError(
        `"agentDatabases.${agentId}.database" must be a non-empty string ` +
          `(the <agent>_memory database this agent resolves to)`
      );
    }
    agentDatabases[agentId] = {
      database: entry.database,
      host: typeof entry.host === "string" ? entry.host : undefined,
      port: readOptionalNumber(entry, `agentDatabases.${agentId}`, "port", 1),
      user: typeof entry.user === "string" ? entry.user : undefined,
    };
  }

  // ── databaseDefaults: shared connection defaults ──
  const databaseDefaultsRaw = readOptionalRecord(root, "databaseDefaults");
  const databaseDefaults: NormalizedPluginConfig["databaseDefaults"] = {
    host: typeof databaseDefaultsRaw.host === "string" ? databaseDefaultsRaw.host : undefined,
    port: readOptionalNumber(databaseDefaultsRaw, "databaseDefaults", "port", 1),
    user: typeof databaseDefaultsRaw.user === "string" ? databaseDefaultsRaw.user : undefined,
    // Password is accepted as a string and held only in the normalized
    // config; never logged (configContracts.secretInputs declares it).
    password:
      typeof databaseDefaultsRaw.password === "string" ? databaseDefaultsRaw.password : undefined,
  };

  // ── memory_type_priorities: per-type weights (AC1) ──
  const prioritiesRaw = readOptionalRecord(root, "memory_type_priorities");
  const memoryTypePriorities: Record<string, number> = {};
  for (const [type, weightRaw] of Object.entries(prioritiesRaw)) {
    if (typeof weightRaw !== "number" || !Number.isFinite(weightRaw) || weightRaw < 0) {
      throw new PluginConfigError(
        `"memory_type_priorities.${type}" must be a finite number >= 0, got ${String(weightRaw)} — ` +
          `e.g. {"lesson": 3.0, "entity_fact": 1.0, "episodic": 0.5}; ` +
          `omitted types rank at the documented default ${DEFAULT_TYPE_WEIGHT}`
      );
    }
    memoryTypePriorities[type] = weightRaw;
  }

  // ── dreaming: maintenance settings (deployed config MUST disable) ──
  const dreamingRaw = readOptionalRecord(root, "dreaming");
  const dreaming: NormalizedPluginConfig["dreaming"] = {
    // Default false in the plugin's own normalizer; the README documents that
    // the HOST sidecar check reads the raw config key, so deployments must
    // still set plugins.entries.nova-mind-memory.config.dreaming.enabled
    // explicitly (Judge ruling A).
    enabled: readOptionalBoolean(dreamingRaw, "dreaming", "enabled", false),
    frequency: typeof dreamingRaw.frequency === "string" ? dreamingRaw.frequency : undefined,
  };

  // ── embedding: pinned model, optional key ──
  const embeddingRaw = readOptionalRecord(root, "embedding");
  const model =
    embeddingRaw.model === undefined ? SUPPORTED_EMBEDDING_MODEL : embeddingRaw.model;
  if (typeof model !== "string" || model !== SUPPORTED_EMBEDDING_MODEL) {
    throw new PluginConfigError(
      `"embedding.model" must be "${SUPPORTED_EMBEDDING_MODEL}", got ${String(model)} — ` +
        `single model by design (AC1); there is no fallback and no blending`
    );
  }
  const embedding: NormalizedPluginConfig["embedding"] = {
    model,
    apiKey: typeof embeddingRaw.apiKey === "string" ? embeddingRaw.apiKey : undefined,
  };

  // ── maintenance: pass-4 lesson creation is OPT-IN (default false) ──
  const maintenanceRaw = readOptionalRecord(root, "maintenance");
  const maintenance: NormalizedPluginConfig["maintenance"] = {
    promoteLessons: readOptionalBoolean(maintenanceRaw, "maintenance", "promoteLessons", false),
  };

  // ── conversation: trusted-fact admission is OPT-IN (default false) ──
  const conversationRaw = readOptionalRecord(root, "conversation");
  const conversation: NormalizedPluginConfig["conversation"] = {
    admitTrustedFacts: readOptionalBoolean(
      conversationRaw,
      "conversation",
      "admitTrustedFacts",
      false
    ),
  };

  // ── reflection: the reasoning-model review (F3) ──
  const reflectionRaw = readOptionalRecord(root, "reflection");
  const reviewModelRaw = (reflectionRaw as Record<string, unknown> | undefined)?.reviewModel;
  const reflection: NormalizedPluginConfig["reflection"] = {
    reviewModel: typeof reviewModelRaw === "string" && reviewModelRaw.trim() ? reviewModelRaw.trim() : undefined,
    reviewCapPerCycle: Math.max(
      1,
      Number((reflectionRaw as Record<string, unknown> | undefined)?.reviewCapPerCycle ?? 5) || 5
    ),
  };

  return {
    agentDatabases,
    databaseDefaults,
    memoryTypePriorities,
    dreaming,
    maintenance,
    conversation,
    reflection,
    embedding,
  };
}

/**
 * Resolve the database name for one agent (TC-430-033's first-class mapping).
 *
 * Precedence: explicit agentDatabases override → the <agent>_memory
 * convention.  C3 wires this into per-agent pool creation; C2 exposes and
 * tests the resolution rule itself.
 */
export function resolveAgentDatabaseName(
  agentId: string,
  config: Pick<NormalizedPluginConfig, "agentDatabases">
): string {
  // Object.hasOwn, never a bare property read (nova-mind#876, TC-ADV-002):
  // agent ids come from session contexts, and a prototype-chain key like
  // "constructor" or "__proto__" reads as a truthy non-entry under a bare
  // lookup, returning `undefined` as the database name (the driver then
  // fails confusingly).  hasOwn admits only the plugin's OWN entries.
  if (Object.hasOwn(config.agentDatabases, agentId)) {
    return config.agentDatabases[agentId].database;
  }
  return `${agentId.replace(/-/g, "_")}_memory`;
}

/**
 * Resolve the effective ranking weight for one memory type (TC-430-043):
 * configured weight, else the documented default 1.0.  Omitted types are
 * never silently excluded from search.
 */
export function resolveTypeWeight(
  memoryType: string,
  priorities: Record<string, number>
): number {
  const configured = priorities[memoryType];
  if (configured === undefined) return DEFAULT_TYPE_WEIGHT;
  return configured;
}
