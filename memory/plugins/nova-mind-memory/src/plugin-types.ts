/**
 * Host-contract type stubs for the nova-mind-memory plugin (read-only
 * references).
 *
 * Cited from /home/nova/nova-openclaw-production (v2026.11.10):
 *   * registerMemoryCapability / MemoryPluginCapability
 *       — src/plugins/registry-contribution-types.ts (~325-339)
 *   * providerRuntime / MemoryProviderRuntime / MemoryProviderHandle
 *       — src/plugins/memory-provider-runtime-types.ts:59-89
 *         (health "must be answerable for every authenticated caller,
 *         including host authority with the status purpose")
 *   * recallToolNames / promptBuilder params
 *       — extensions/memory-core/index.ts (registerMemoryCapability payload)
 *   * registerTool(factory, { names })
 *       — extensions/memory-lancedb/index.ts (precedent plugin)
 *   * PluginLogger — src/plugins/logger-types.ts
 *
 * The host shapes are reproduced as minimal local types so this plugin
 * builds without depending on the host source tree, exactly like the
 * memory-extract and turn-context plugins.  When a field matters to a
 * defence-in-depth decision (Judge ruling C), the comment says so inline.
 */

export type PluginLogger = {
  debug?: (message: string) => void;
  info: (message: string) => void;
  warn: (message: string) => void;
  error: (message: string) => void;
};

/** Caller authority + audience handed to providerRuntime.open (Area 3/C4). */
export interface MemoryCallerContext {
  agentId: string;
  /** Host-minted authority (never inferred from ids); read once at open. */
  authority?: import("./audience.js").MemoryCallerAuthority;
  /** Throws when the caller's authority went stale; call around every await. */
  assertCurrent?: () => void;
  signal?: AbortSignal;
}

/** Capabilities declaration enforced by the host BEFORE provider code runs. */
export interface MemoryProviderCapabilities {
  sources: readonly string[];
  pagination: boolean;
  candidates: readonly string[];
  projectFilter: boolean;
}

/**
 * The caller-bound handle returned from providerRuntime.open().
 * C2 ships a shape-conformant skeleton (search/get are honest minimal
 * implementations); C4 replaces their bodies with the DB-backed logic.
 */
export interface MemoryProviderHandle {
  capabilities: MemoryProviderCapabilities;
  search: (request: unknown) => Promise<unknown>;
  get: (request: unknown) => Promise<unknown>;
  health: () => Promise<MemoryHealth>;
  close: () => Promise<void>;
}

export interface MemoryHealth {
  status: "ready" | "degraded" | "unavailable";
  details?: Record<string, unknown>;
}

/** providerRuntime: the neutral surface every host consumer prefers. */
export interface MemoryProviderRuntime {
  open: (params: {
    agentId: string;
    context: MemoryCallerContext;
  }) => Promise<{ provider: MemoryProviderHandle }>;
}

/**
 * promptBuilder params (host: buildMemoryPromptSection signature,
 * extensions/memory-core/src/memory-tool-contract.ts).  availableTools drives
 * the section's presence — the builder must be genuinely parameterized, not
 * a static string (TC-430-129).
 */
export interface MemoryPromptSectionParams {
  availableTools: ReadonlySet<string>;
  citationsMode?: string;
  agentId?: string;
  agentSessionKey?: string;
  sandboxed?: boolean;
  projectKey?: string;
}

/** Tools-arm flush plan shape (completed in C10; C2 returns null = skip). */
export interface MemoryFlushToolsPlan {
  prompt: string;
  systemPrompt?: string;
  persistenceToolNames: readonly string[];
  lookupToolNames?: readonly string[];
}

/**
 * The host's tool-execution return envelope (nova-mind#869, CP-3).
 *
 * WHY this is load-bearing: OpenClaw `2026.12.13` requires EVERY
 * `AgentTool.execute()` registered via `api.registerTool` to resolve to
 * this shape (produced by the host's own `textResult`/`jsonResult`,
 * `src/agents/tools/tool-results.ts`).  The activity recorder Zod-validates
 * `content` as a non-empty array of `{ type: "text", text }` blocks, the
 * Code Mode bridge iterates `content`, and the flush persistence wrapper
 * (`agent-tools.memory-flush.ts`) classifies failures through
 * `details.status` / `details.error` (`tool-result-error.ts:49-82`).
 * A raw object return breaks all three — see `src/tool-result.ts`.
 */
export interface AgentToolResult<TDetails> {
  content: Array<{ type: "text"; text: string }>;
  details: TDetails;
}

/** Minimal agent-tool shape the host expects from registerTool factories. */
export interface AnyAgentTool {
  name: string;
  label?: string;
  description: string;
  parameters: unknown;
  execute: (
    toolCallId: string,
    params: unknown,
    signal?: AbortSignal,
    onUpdate?: unknown
  ) => Promise<AgentToolResult<unknown>>;
}

/** Public-artifact shape (TC-430-004: v1 declares the key, lists nothing). */
export interface MemoryPublicArtifacts {
  listArtifacts: (params: unknown) => Promise<unknown[]>;
}

/**
 * The full capability payload.  Every one of the eight keys below MUST be
 * own-enumerable on the object handed to api.registerMemoryCapability, even
 * when the value is undefined: Judge ruling C — a key PRESENT on the slot
 * owner's registration shadows memory-core's sidecar value; an OMITTED key
 * falls through to it.
 */
export interface MemoryPluginCapability {
  providerRuntime: MemoryProviderRuntime | undefined;
  /** Legacy file-shaped runtime. Explicitly undefined on purpose (see above). */
  runtime: unknown;
  promptBuilder: (params: MemoryPromptSectionParams) => string[];
  /** Sync by host contract: memory-state.ts:410 calls resolve() without await. */
  providerFlushPlanResolver: (params: unknown) => MemoryFlushToolsPlan | null;
  recallToolNames: readonly string[];
  deterministicRecallToolName: string;
  supportsPrivateTranscriptRecall: boolean;
  publicArtifacts: MemoryPublicArtifacts;
}

/** The plugin registration API surface used by this plugin (C2 subset + C7 hook). */
export interface PluginApi {
  logger: PluginLogger;
  pluginConfig?: Record<string, unknown>;
  /**
   * Host lifecycle disposal surface (nova-mind#869, CP-3): the host
   * exposes `api.lifecycle.onDispose` on the plugin API
   * (`src/plugins/plugin-api.types.ts:263` ->
   * `OpenClawPluginLifecycleApi`; `onDispose` at
   * `src/plugins/plugin-instance.types.ts:24`) so a registration
   * instance can release pooled resources when it retires — including
   * the CLI plugin loads that never reach `service.stop()`.  Optional and
   * always guarded (`api.lifecycle?.onDispose?.(...)`) so older hosts and
   * capturing test fakes may omit it.
   */
  lifecycle?: {
    onDispose?: (dispose: () => void | Promise<void>) => () => void;
  };
  /**
   * C11: the CLI registrar.  The host hands a Commander program
   * (OpenClawPluginCliContext, src/plugins/plugin-registration.types.ts:142-155);
   * the `openclaw memory` path routes to the MEMORY SLOT OWNER
   * (src/cli/command-catalog.ts:661-679 — pluginRegistry scope memory),
   * which under the deployed config is this plugin.
   */
  registerCli: (
    registrar: (ctx: {
      program: unknown;
      config: Record<string, unknown>;
      workspaceDir?: string;
      logger: PluginLogger;
    }) => void | Promise<void>,
    /**
     * C12a static-audit fix: the REAL registrar requires explicit
     * commands metadata (src/cli/program/command-descriptor-utils.ts:90-93
     * "cli registration missing explicit commands metadata") or the
     * registration is DROPPED (registry-registrars-operations.ts:126-130).
     */
    opts?: {
      parentPath?: readonly string[];
      commands?: readonly string[];
      descriptors?: readonly {
        name: string;
        description: string;
        hasSubcommands?: boolean;
      }[];
    }
  ) => void;
  registerMemoryCapability: (capability: MemoryPluginCapability) => void;
  /**
   * F3 (I)ruid ruling 2026-12-05): the plugin runtime's LLM completion
   * surface.  Lesson 341: complete() returns result.text (verified on
   * BOTH host SDKs — src/plugins/runtime/types-core.ts `llm.complete`,
   * 11.10 and 12.2 identical).  Used ONLY by the pass-3 reflection
   * review: bounded by reflection.reviewCapPerCycle, zero calls when
   * there are no candidates, purpose-tagged for audit.
   */
  runtime?: {
    llm: {
      complete: (params: {
        model?: string;
        agentId?: string;
        systemPrompt?: string;
        messages: Array<{ role: "system" | "user" | "assistant"; content: string }>;
        purpose?: string;
      }) => Promise<{ text: string }>;
    };
  };
  registerTool: (
    create: (ctx: Record<string, unknown>) => AnyAgentTool | null,
    meta: { names: readonly string[] }
  ) => void;
  /** C7: the before_prompt_build hook (memory-core's intent firing surface). */
  on(
    hook: "before_prompt_build",
    handler: (
      event: { prompt?: unknown } & Record<string, unknown>,
      ctx: Record<string, unknown>
    ) => Promise<{ prependContext?: string } | undefined | void> | undefined | void
  ): void;
  /**
   * C8: the maintenance-turn claim hook (memory-core's dreaming surface,
   * dreaming.ts:607-653): return { handled: true } and the host never
   * dispatches the model — a claimed turn costs zero LLM tokens and
   * delivers nothing.
   */
  on(
    hook: "before_agent_reply",
    handler: (
      event: { cleanedBody?: unknown } & Record<string, unknown>,
      ctx: { trigger?: string; agentId?: string; sessionKey?: string } & Record<string, unknown>
    ) => Promise<{ handled: true; reason?: string } | undefined | void> | undefined | void
  ): void;
  /** C8: the /dreaming command (memory-core's index.ts:419-431 surface). */
  registerCommand(command: {
    name: string;
    description: string;
    acceptsArgs: boolean;
    exposeSenderIsOwner: boolean;
    /**
     * C12a-beta (the /dreaming owner-gating fix): the host exposes
     * ctx.senderIsOwner to a plugin command only when
     * canExposeSenderIsOwner(command) holds — requiredScopes declared OR
     * trustedOwnerStatusExposure (bundled-only) —
     * src/plugins/command-registry-state.ts:20-25.  A NON-bundled plugin
     * must declare requiredScopes; the host then gates invocation on the
     * gateway scope (plugin-command-execution.ts:186-201) and passes
     * senderIsOwner through (:253-254).
     */
    requiredScopes?: string[];
    handler: (ctx: {
      args?: string;
      senderIsOwner?: boolean;
      config?: Record<string, unknown>;
      /** D12 (nova-mind#860): the session's own agent id when the host
       * provides one — persistence must follow the real agent, never a
       * hardcoded "main" (the <agent>_memory resolution). */
      agentId?: string;
    }) => Promise<{ text: string }>;
  }): void;
  /** C8: the maintenance service (dreaming.ts:550-570 shape). */
  registerService(service: {
    apiVersion: 2;
    id: string;
    reload?: { configPrefixes: readonly string[] };
    start: (ctx: {
      getCron?: () => {
        list: (o?: { includeDisabled?: boolean }) => Promise<Array<Record<string, unknown>>>;
        // D4 (2026.12.13 SDK, dreaming-cron.ts:83): the CronService adds
        // jobs via add(...) — create(...) never existed on the real host.
        add: (job: unknown) => Promise<unknown>;
        update: (id: unknown, patch: Record<string, unknown>) => Promise<unknown>;
        remove: (id: unknown) => Promise<unknown>;
      };
      scheduler: {
        // D2 (2026.12.13 SDK, service-scheduler.types.ts
        // PluginServiceSchedulerV1): scope() exposes ASYNC stop();
        // cancel() lives on schedule() handles, not the scope.
        scope: () => { stop: () => Promise<void>; signal: { aborted: boolean }; schedule: (entry: Record<string, unknown>) => void };
        schedule: (entry: Record<string, unknown>) => void;
        signal: { aborted: boolean };
      };
      stateDir?: string;
      config?: Record<string, unknown>;
    }) => Promise<void>;
    stop?: () => void | Promise<void>;
  }): void;
}
