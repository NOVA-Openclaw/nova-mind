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
import { join } from "node:path";
import { homedir, userInfo } from "node:os";
// D5 (nova-mind#860, TC-430-051/052): ESM top-level import — the previous
// in-function `require("node:child_process")` crashed every live Pass 1
// cycle with `require is not defined` (the package is "type": "module").
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import type { AgentToolResult, PluginApi } from "./plugin-types.js";
import { jsonToolResult } from "./tool-result.js";
import { buildMemoryCapability } from "./capability.js";
import { createMemoryGetTool, createMemorySearchTool } from "./tools.js";
import { AgentDbRegistry } from "./agent-db.js";
import {
  createIntent,
  listIntents,
  cancelIntent,
  fireIntents,
  importMemoryCoreIntents,
  INTENT_PARAMETERS,
  type IntentTurnContext,
} from "./intents.js";
import {
  resolveAgentIdFromSessionKey,
  resolveDbAgentId,
  resolveHostPeerDbAgent,
} from "./agent-db.js";
import {
  runMaintenanceCycle,
  getMaintenanceState,
  loadMaintenanceState,
  persistMaintenanceState,
  buildMaintenanceCronJob,
  reconcileMaintenanceCron,
  resolveDefaultMaintenanceCron,
  MAINTENANCE_EVENT_TEXT,
  MAINTENANCE_DECLARATION_KEY,
} from "./maintenance.js";
import { runSweepPass } from "./sweep.js";
import { parseReflectionReview } from "./passes.js";
import { runIntentSweepPass } from "./intent-sweep.js";
import { createMemoryFlushSaveTool, FLUSH_SAVE_TOOL_NAME } from "./flush.js";
import { registerMemoryCli, type CliCommandNode } from "./cli.js";
export { runIntentSweepPass } from "./intent-sweep.js";
export {
  createMemoryFlushSaveTool,
  persistFlushNote,
  buildFlushToolsPlan,
  FLUSH_SAVE_TOOL_NAME,
  FLUSH_PROMPT,
  FLUSH_SYSTEM_PROMPT,
  FLUSH_NOTES_MAX_CHARS,
  FLUSH_SAVE_TOOL_PARAMETERS,
  type FlushPersistResult,
} from "./flush.js";
import { runDedupePass, runPromotePass, runReflectPass } from "./passes.js";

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

  // #869 (Leak 2A fix, TC-869-009): the lifecycle disposal hook.
  // OpenClaw loads plugins on CLI passes (cli-metadata + the pre-action
  // scope load) that never reach service.start()/stop(); every load that
  // did eager DB work left orphaned pg.Pool sockets behind. Registration
  // itself now opens nothing — pools appear only on lazy first use — and
  // onDispose closes whatever a load did open (the host contract is
  // plugin-instance.types.ts:24's onDispose via plugin-api.types.ts:263;
  // optional + guarded so older hosts and test fakes may omit it).
  api.lifecycle?.onDispose?.(() => registry.closeAll());

  // ── C11: the `openclaw memory status|search|index` CLI.  The command
  //    path routes to the memory slot owner (command-catalog.ts:661-679),
  //    so with the deployed config (memory-core unloaded) our
  //    registration is the one the host serves.  ──
  api.registerCli(
    (ctx) => {
      registerMemoryCli({
        program: ctx.program as unknown as CliCommandNode,
        config,
        registry,
        // D13a (nova-mind#860, TC-430-017/018): NO log override — CLI
        // output (including --json) writes to process.stdout so `| jq`
        // works; api.logger.info goes to stderr under a "[plugins]"
        // prefix. Errors still surface through the thrown Error path the
        // host renders (reason codes sanitized in cli.ts).
      });
    },
    {
      // Declared commands metadata: the REAL registrar drops a CLI
      // registration without it (command-descriptor-utils.ts:90-93).
      // Matches the manifest's cliCommands entry ("memory").
      commands: ["memory"],
    }
  );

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

  // ── The intent tool (C7, Judge ruling D): memory-core's schema and
  //    semantics, persisted in the per-agent DB. ──
  api.registerTool((ctx) => createIntentTool({ registry, ctx: ctx as Record<string, unknown> }), {
    names: ["intent"],
  });
  // ── The flush-save tool (C10): the tools-arm plan's ONLY persistence
  //    surface.  The host projects it during a flush run
  //    (agent-tools.memory-flush.ts projectMemoryFlushTools filters by
  //    ownerPluginId) and hands the factory ctx its memoryFlush.flushId
  //    (tool-types.ts:138). ──
  api.registerTool(
    (ctx) => createMemoryFlushSaveTool({ registry, ctx: ctx as Record<string, unknown> }),
    { names: [FLUSH_SAVE_TOOL_NAME] }
  );

  // ── Firing (approved Q3): before_prompt_build mirrors memory-core's
  //    hook (index.ts:375-412) — eligibility gate, scope/keyword match,
  //    cooldown/maxFires/expiry gating, exact injection format. ──
  api.on("before_prompt_build", async (event, ctx) => {
    const hookCtx = (ctx ?? {}) as Record<string, unknown>;
    const turn: IntentTurnContext = {
      agentId: typeof hookCtx.agentId === "string" ? hookCtx.agentId : undefined,
      sessionKey: typeof hookCtx.sessionKey === "string" ? hookCtx.sessionKey : undefined,
      sessionId: typeof hookCtx.sessionId === "string" ? hookCtx.sessionId : undefined,
      trigger: typeof hookCtx.trigger === "string" ? hookCtx.trigger : undefined,
      messageProvider: typeof hookCtx.messageProvider === "string" ? hookCtx.messageProvider : undefined,
      channelId: typeof hookCtx.channelId === "string" ? hookCtx.channelId : undefined,
      chatId: typeof hookCtx.chatId === "string" ? hookCtx.chatId : undefined,
      conversationId: typeof hookCtx.conversationId === "string" ? hookCtx.conversationId : undefined,
      accountId: typeof hookCtx.accountId === "string" ? hookCtx.accountId : undefined,
      senderId: typeof hookCtx.senderId === "string" ? hookCtx.senderId : undefined,
    };
    const promptText = String((event as { prompt?: unknown })?.prompt ?? "");
    try {
      const injected = await fireIntents({ registry, ctx: turn, promptText });
      return injected ? { prependContext: injected } : undefined;
    } catch (err) {
      api.logger.warn?.(
        `nova-mind-memory: intent firing failed: ${String((err as Error).message).slice(0, 160)}`
      );
      return undefined;
    }
  });

  // ── Maintenance scheduler (C8a): the plugin's own registerService,
  //    following memory-core's pattern (dreaming.ts:550-570 —
  //    apiVersion 2, ctx.scheduler.scope(), reconcile by declaration
  //    key at start and periodically: dreaming.ts:455-468). ──
  // D2 (2026.12.13 SDK, service-scheduler.types.ts): the scope handle
  // exposes ASYNC stop(): Promise<void> — cancel() lives on schedule()
  // handles, NOT on the scope. signal is a real AbortSignal (structural:
  // { aborted } suffices for our reads).
  let schedulerHandle: { stop: () => Promise<void>; signal: { aborted: boolean } } | undefined;
  api.registerService({
    apiVersion: 2,
    id: "nova-mind-memory-maintenance",
    reload: { configPrefixes: ["plugins.entries.nova-mind-memory"] },
    async start(ctx) {
      // ── #869 (Leak 2A fix): background bootstrap, durable-state hydration
      // and the idempotent intent import moved OUT of bare register(api)
      // INTO service.start() — the bundled memory-core pattern
      // (extensions/memory-core/index.ts:251-308).  OpenClaw invokes
      // register(api) on CLI passes (cli-metadata, the subcommand
      // registrar, and the pre-action scope memory-scope load) that never
      // start the service; registration-time DB work minted pg.Pool
      // sockets whose service.stop() never ran in CLI mode, holding
      // `openclaw memory status|search|index` exits for the full
      // idleTimeoutMillis (30s). Fire-and-forget, BEFORE the getCron gate:
      // the gateway runs start() even without cron support
      // (TC-869-009 step 4), and connection failures land in registry
      // statuses, never in the boot path (TC-430-080/086).
      for (const agentId of Object.keys(config.agentDatabases)) {
        void registry.openForAgent(agentId).catch(() => {
          /* status machine already recorded the failure */
        });
      }
      for (const agentId of Object.keys(config.agentDatabases)) {
        void loadMaintenanceState({ registry, agentId }).catch(() => {
          /* state defaults hold */
        });
      }
      for (const agentId of Object.keys(config.agentDatabases)) {
        void importMemoryCoreIntents({
          registry,
          agentId,
          logger: { warn: (m) => api.logger.warn(m) },
        }).catch(() => {
          /* status already recorded by the importer */
        });
      }
      if (!ctx.getCron) return;
      const scheduler = ctx.scheduler.scope();
      schedulerHandle = scheduler;
      // #882 D4: an operator-pinned dreaming.frequency ALWAYS wins
      // verbatim (including an explicit "0 3 * * *" pin).  Only when it
      // is unset/blank does the DEFAULT schedule stagger per host peer
      // — resolveHostPeerDbAgent identifies the gateway's owning peer
      // (registerService ctx carries no agentId), and
      // resolveDefaultMaintenanceCron maps it deterministically into
      // 03:15-03:55 UTC so the four gateways stop stampeding 03:00:00
      // cold-cache.  Reconcile stays idempotent: the staggered expr is
      // stable per peer, so restarts converge to the same job.
      const explicitFrequency =
        typeof config.dreaming.frequency === "string" && config.dreaming.frequency.trim()
          ? config.dreaming.frequency.trim()
          : undefined;
      const desired = buildMaintenanceCronJob(
        explicitFrequency ?? resolveDefaultMaintenanceCron(resolveHostPeerDbAgent(config))
      );
      const reconcile = async (reason: string) => {
        try {
          await reconcileMaintenanceCron({ cron: ctx.getCron(), desired });
        } catch (err) {
          api.logger.warn(
            `nova-mind-memory: maintenance cron reconcile (${reason}) failed: ${String((err as Error).message).slice(0, 120)}`
          );
        }
      };
      // Startup reconcile, then periodic (the dreaming.ts:455 pattern).
      await reconcile("startup");
      scheduler.schedule({
        id: "nova-mind-memory-cron-reconcile",
        delayMs: 60_000,
        everyMs: 60 * 60 * 1000,
        async run() {
          await reconcile("runtime");
        },
      });
    },
    stop() {
      // D2 fix loop (nova-mind#860, TC-430-124/125): the real 12.13
      // scheduler scope exposes async stop() — the previous cancel() call
      // threw `schedulerHandle?.cancel is not a function` on every
      // hot-reload/shutdown, degrading the service and hanging the
      // gateway's systemd stop for the full 90s TimeoutStopSec.  The
      // legacy cancel?.() survives ONLY as a fallback for pre-12.13
      // mocks that never exposed stop.
      return (async () => {
        // R4-1 (nova-mind#860): teardown ALWAYS runs — even if the SDK
        // stop() (or a legacy cancel) rejects, the handle is cleared and
        // every pooled DB connection is released (D2's guarantee holds on
        // the failure path too, not just the happy one).
        try {
          const handle = schedulerHandle as
            | { stop?: () => Promise<void> | void; cancel?: () => void }
            | undefined;
          if (handle) {
            if (typeof handle.stop === "function") {
              await handle.stop();
            } else {
              await Promise.resolve(handle.cancel?.());
            }
          }
        } finally {
          schedulerHandle = undefined;
          // D2 second half: release every pooled DB connection so plugin
          // retirement never leaves owned resources behind (no
          // `Plugin nova-mind-memory is retiring; resources remain`).
          await registry.closeAll();
        }
      })();
    },
  });

  // The cron payload wakes an isolated agent turn with our event token.
  // The turn is CLAIMED via before_agent_reply (the dreaming.ts:607-653
  // mechanism: trigger must be cron/heartbeat, the token is matched in
  // cleanedBody, and { handled: true } means the host never dispatches
  // the model — zero LLM tokens, no delivered output.  memory-core does
  // exactly this for its dreaming sweeps; anything less would burn a
  // nightly model call on a junk prompt.
  api.on("before_agent_reply", async (event, ctx) => {
    if (ctx.trigger !== "heartbeat" && ctx.trigger !== "cron") {
      return undefined;
    }
    const cleanedBody = String((event as { cleanedBody?: unknown })?.cleanedBody ?? "");
    if (!cleanedBody.includes(MAINTENANCE_EVENT_TEXT)) {
      return undefined;
    }
    // #876: maintenance cycles key on the DB-OWNING agent — a subagent
    // or focus-* turn claiming the cron maintenance event must sweep the
    // host peer's database, not a <subagent>_memory that 3D000-fails.
    const agentId = registry.resolveTurnDbAgentId({
      agentId: ctx.agentId,
      sessionKey: ctx.sessionKey,
    });
    if (!getMaintenanceState(registry).enabled) {
      // Parity with dreaming.ts:629-631: a disabled job still CLAIMS the
      // cron turn so no model call happens on a disabled schedule.
      return { handled: true, reason: "nova-mind-memory: maintenance disabled" };
    }
    try {
      const result = await runMaintenanceCycle({
        registry,
        agentId,
        deps: {
          passes: {
            // Pass 1's real body (C8b): the missed-message sweep in both
            // directions + dead-letter parity.  The extractor is the
            // same script extraction-replay.sh invoked; env-resolved the
            // same way memory-extract resolves it.
            sweep: () =>
              runSweepPass({
                registry,
                agentId,
                runExtractor: (body, env) => runExtractorViaStdin(body, env),
                logger: { warn: (m) => api.logger.warn(m) },
              }),
            // Pass 2 (C9a): dedupe/consolidate — merge ONLY value-equivalent
            // duplicates through merge_facts(); contradicting facts persist.
            dedupe: () => runDedupePass({ registry, agentId }),
            // Pass 3 (C9a + F3, I)ruid ruling 2026-12-05): the keyword
            // co-occurrence detector produces CANDIDATES; a reasoning
            // model reviews each before it is accepted.  The review runs
            // through api.runtime.llm.complete (Lesson 341: result.text;
            // verified on BOTH the 11.10 and 12.2 SDKs —
            // src/plugins/runtime/types-core.ts `llm.complete`).  NOTE
            // (c8b claim): the maintenance turn is still CLAIMED
            // handled:true — the host dispatches NO agent turn; this
            // bounded, capped, purpose-tagged completion is the plugin's
            // OWN internal call, outside the c8b dispatch-level claim.
            // Zero candidates => zero review calls.
            reflect: () =>
              runReflectPass({
                registry,
                agentId,
                cycleId: `cycle-${Date.now()}`,
                reviewCapPerCycle: config.reflection.reviewCapPerCycle,
                deps: {
                  reviewModel: config.reflection.reviewModel,
                  review: api.runtime?.llm
                    ? async (candidate) => {
                        const result = await api.runtime.llm.complete({
                          ...(config.reflection.reviewModel
                            ? { model: config.reflection.reviewModel }
                            : {}),
                          agentId,
                          systemPrompt:
                            "You review candidate recurring-theme reflections for a memory system. " +
                            "A keyword co-occurrence detector produced this candidate and CAN " +
                            "false-positive. Decide whether the supporting facts really show a " +
                            "recurring pattern. Reply with STRICT JSON only, no prose, no code " +
                            "fence: {\"verdict\": \"confirm\"|\"reject\", \"pattern\": <one-sentence " +
                            "statement of the real pattern>, \"rationale\": <why>}.",
                          messages: [
                            {
                              role: "user",
                              content: JSON.stringify({
                                candidateTheme: candidate.theme,
                                keywords: candidate.keywords,
                                recurrenceCount: candidate.recurrenceCount,
                                supportingFacts: candidate.supportingFacts,
                              }),
                            },
                          ],
                          purpose: "nova-mind-memory pass-3 reflection review",
                        });
                        return parseReflectionReview(result.text);
                      }
                    : undefined,
                },
              }),
            // Pass 4 (C9b): promotion — metadata-only adjustments on
            // EXISTING facts + lessons creation; NEVER new entity_facts
            // and NEVER a value mutation (TC-430-106/107).
            // promoteLessons defaults false in config (pass-4 lesson
            // creation is opt-in; metadata promotion always runs).
            promote: () =>
              runPromotePass({
                registry,
                agentId,
                promoteLessons: config.maintenance.promoteLessons,
              }),
          },
        },
      });
      api.logger.info(
        `nova-mind-memory: maintenance cycle agent=${agentId} ran=${result.ran} ` +
          `passes=${result.passes.map((p) => p.pass).join(">")}`
      );
    } catch (err) {
      api.logger.warn(
        `nova-mind-memory: maintenance cycle failed: ${String((err as Error).message).slice(0, 160)}`
      );
    }
    // Handled either way: the maintenance turn must never reach the model.
    // Persist the cycle outcome so /dreaming status survives restarts.
    try {
      await persistMaintenanceState({ registry, agentId });
    } catch {
      /* best-effort; the next cycle re-attempts */
    }
    return { handled: true, reason: "nova-mind-memory: maintenance cycle complete" };
  });

  // ── /dreaming status|on|off (memory-core's command surface:
  //    index.ts:419-431 + dreaming-command.ts:50-100): reports and
  //    controls THIS plugin's maintenance.  C8 fix loop item 2: the
  //    handler logic existed but the api.registerCommand() call was
  //    never made — now wired. ──
  api.registerCommand({
    name: "dreaming",
    description: "Report or toggle nova-mind-memory's maintenance sweep.",
    acceptsArgs: true,
    exposeSenderIsOwner: true,
    // C12a-beta: the supported owner-identification route for a
    // NON-bundled plugin — command-registry-state.ts:20-25 exposes
    // ctx.senderIsOwner only when requiredScopes is declared
    // (trustedOwnerStatusExposure is bundled-only,
    // command-registration.ts:442-443).  operator.write: the host gates
    // non-owner operators out (plugin-command-execution.ts:186-201)
    // and the owner passes with senderIsOwner=true (:253-254); our
    // handler then still refuses toggles from senderIsOwner !== true.
    requiredScopes: ["operator.write"],
    handler: async (ctx) => {
      const state = getMaintenanceState(registry);
      const args = (ctx.args ?? "").trim();
      const first = args.split(/\s+/)[0]?.toLowerCase() ?? "";
      // D12 fix loop (nova-mind#860, TC-430-057/058) + #876: the
      // persistence agentId must follow the session's REAL agent — the
      // hardcoded "main" probed an unprovisioned agent on every
      // peer/staging host (nova-staging), dropping the toggle entirely.
      // Resolution order: the turn-aware #876 resolver (a subagent or
      // focus-* turn resolves to the host peer's database), then — only
      // when it identifies nothing, the same agentless-operator case D12
      // fixed — the first configured agentDatabases key, then the OS user
      // (the <user>_memory convention), else main.
      const persistenceAgentId =
        resolveDbAgentId({
          agentId: ctx.agentId,
          // F-1 (Step 6 QA): forward the session key — the command ctx
          // carries it at runtime (the host types it loosely), and the
          // resolver needs it both to DERIVE the agent when ctx.agentId
          // is absent and to detect subagent/focus turns.
          sessionKey: (ctx as { sessionKey?: unknown }).sessionKey,
          config,
        }) ??
        Object.keys(config.agentDatabases)[0] ??
        userInfo().username ??
        "main";
      const renderStatusLine = () =>
        `nova-mind-memory maintenance: ${state.enabled ? "enabled" : "disabled"}, ` +
        `last cycle ${state.lastCycleAt ? new Date(state.lastCycleAt).toISOString() : "never"}, ` +
        `declaration ${MAINTENANCE_DECLARATION_KEY}`;
      if (!first || first === "help" || first === "status") {
        return { text: renderStatusLine() };
      }
      if (first === "on" || first === "off") {
        // Owner gating mirrors dreaming-command.ts:63-68.
        if (ctx.senderIsOwner !== true) {
          return { text: "/dreaming on|off requires owner status." };
        }
        state.enabled = first === "on";
        // D12: statusLine is computed AFTER the toggle — the previous
        // pre-toggle snapshot printed the stale state ("Maintenance
        // disabled. ... maintenance: enabled").
        const statusLine = renderStatusLine();
        // Persist the toggle so the flag survives gateway restarts
        // (review item 2).  Best-effort.
        try {
          await persistMaintenanceState({ registry, agentId: persistenceAgentId });
        } catch {
          /* commands never throw */
        }
        return {
          text: `Maintenance ${state.enabled ? "enabled" : "disabled"}. ${statusLine}`,
        };
      }
      return { text: `Usage: /dreaming status|on|off. ${renderStatusLine()}` };
    },
  });
}

/* WHY the three eager registration-time loops are GONE (they moved into
 * registerService.start above — the #869 Leak 2A fix): they used to run
 * on every register(api) call, including the CLI metadata and pre-action
 * scope loads, opening pools that nothing ever closed in CLI mode. */

/**
 * The intent tool: memory-core's create/list/cancel actions, executed
 * against the per-agent nova_intents store.  Identity comes from the
 * host-provided factory ctx, never from caller-supplied params.
 *
 * #869: exported for direct unit driving (TEST-CASES-ISSUE-869.md
 * TC-869-005 names "the exported factory") — driving it through a full
 * register() capture binds the tool to register's INTERNAL registry whose
 * default pool factory a hermetic test cannot inject.
 */
export function createIntentTool(params: {
  registry: AgentDbRegistry;
  ctx: Record<string, unknown>;
}): {
  name: string;
  label: string;
  description: string;
  parameters: unknown;
  // #869 (CP-3): the host contract pins execute to the AgentToolResult
  // envelope — no raw payload returns on any of the 7 branches.
  execute: (id: string, raw: unknown) => Promise<AgentToolResult<unknown>>;
} {
  const ctx = params.ctx ?? {};
  // #876: the SESSION agent id rides the turn context (lineage: who created
  // the intent — coder, focus-library — recorded in scope/source fields);
  // the DB-OWNING id routes the registry calls below, so unmapped
  // subagent and focus-* turns persist intents in the host peer's
  // database instead of 3D000-failing on <subagent>_memory.
  const sessionAgentId =
    (typeof ctx.agentId === "string" && ctx.agentId.trim() ? ctx.agentId : undefined) ??
    resolveAgentIdFromSessionKey(typeof ctx.sessionKey === "string" ? ctx.sessionKey : undefined) ??
    "main";
  const dbAgentId = params.registry.resolveTurnDbAgentId({
    agentId: ctx.agentId,
    sessionKey: ctx.sessionKey,
  });
  const turn: IntentTurnContext = {
    agentId: sessionAgentId,
    sessionKey: typeof ctx.sessionKey === "string" ? ctx.sessionKey : undefined,
    channelId: typeof ctx.channelId === "string" ? ctx.channelId : undefined,
    chatId: typeof ctx.chatId === "string" ? ctx.chatId : undefined,
    conversationId: typeof ctx.conversationId === "string" ? ctx.conversationId : undefined,
    accountId: typeof ctx.accountId === "string" ? ctx.accountId : undefined,
    senderId: typeof ctx.senderId === "string" ? ctx.senderId : undefined,
  };
  return {
    name: "intent",
    label: "Standing Intent",
    description:
      "Create, list, or explicitly cancel event-conditioned standing intents. " +
      "A created intent is armed; the system injects the reminder automatically " +
      "when it triggers. Do not deliver it early or cancel it unless the user " +
      "asks. Use scheduled tasks for time-based reminders.",
    parameters: INTENT_PARAMETERS,
    async execute(_toolCallId, raw) {
      const input = (raw ?? {}) as Record<string, unknown>;
      const action = String(input.action ?? "");
      try {
        if (action === "create") {
          // Wrapped per #869: createIntent resolves a NovaIntent or an
          // { error } record — both are details payloads, never raw returns.
          return jsonToolResult(
            await createIntent({ registry: params.registry, agentId: dbAgentId, input, ctx: turn })
          );
        }
        if (action === "list") {
          const status = typeof input.status === "string" ? input.status : undefined;
          return jsonToolResult({
            intents: await listIntents({ registry: params.registry, agentId: dbAgentId, status }),
          });
        }
        if (action === "cancel") {
          const cancelled = await cancelIntent({
            registry: params.registry,
            agentId: dbAgentId,
            id: String(input.id ?? ""),
          });
          return cancelled
            ? jsonToolResult(cancelled)
            : jsonToolResult({ error: "intent not found or already terminal" });
        }
        return jsonToolResult({
          error: `intent: unknown action '${action}' (create, list, cancel)`,
        });
      } catch (err) {
        // Tools degrade, never crash the turn.  Wrapped per #869 so the
        // degraded { error } payload still satisfies activity recording
        // and the Code Mode unwrap.
        return jsonToolResult({ error: String((err as Error).message) });
      }
    },
  };
}

/**
 * Resolve the extraction command EXACTLY the way the live memory-extract
 * handler resolves it (C12b-2 item 6: "production path resolved the way
 * live config would, never executed").  Mirrored from
 * memory/plugins/memory-extract/src/extraction.ts:
 * - script: EXTRACTION_SCRIPT_PATH_OVERRIDE || ~/.openclaw/scripts/
 *   extract_memories.py                       (extraction.ts:791-792)
 * - python:  EXTRACTION_PYTHON_CMD_OVERRIDE   (extraction.ts:337)
 *            -> memory-extraction-config.json "python_cmd"
 *               (EXTRACTION_CONFIG_PATH_OVERRIDE-aware, extraction.ts:313)
 *            -> ~/.local/share/$USER/venv/bin/python3 if present
 *               (extraction.ts:347-355)
 *            -> "python3"                        (extraction.ts:357)
 * Injectables keep the resolver PURE for tests — the resolver never
 * spawns anything; execution happens only in runExtractorViaStdin
 * (exported for the D5 ESM regression test: the function must spawn
 * through the real ESM child_process import path).
 */
export function resolveExtractorCommand(
  io: {
    env?: NodeJS.ProcessEnv;
    home?: string;
    existsSync?: (p: string) => boolean;
    readFileSync?: (p: string) => string;
  } = {}
): { script: string; python: string } {
  const env = io.env ?? process.env;
  const home = io.home ?? homedir();
  const exists = io.existsSync ?? ((p: string) => existsSync(p));
  const script =
    env.EXTRACTION_SCRIPT_PATH_OVERRIDE ||
    join(home, ".openclaw", "scripts", "extract_memories.py");
  let python = env.EXTRACTION_PYTHON_CMD_OVERRIDE || "";
  if (!python) {
    // Config file: same path + override key as memory-extract
    // (extraction.ts:313-315), same validate semantics (string, non-empty).
    const configPath =
      env.EXTRACTION_CONFIG_PATH_OVERRIDE ||
      join(home, ".openclaw", "scripts", "memory-extraction-config.json");
    try {
      const raw = (io.readFileSync ?? readFileSync)(configPath);
      const parsed = JSON.parse(typeof raw === "string" ? raw : String(raw));
      const configCmd = parsed?.python_cmd;
      if (typeof configCmd === "string" && configCmd.trim().length > 0) {
        python = configCmd;
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT" && code !== "EACCES") {
        // Same silent-fallback semantics as memory-extract's loadConfigValue.
      }
    }
  }
  if (!python) {
    const userName = env.USER || "";
    const venvPython = join(
      home,
      ".local",
      "share",
      userName,
      "venv",
      "bin",
      "python3"
    );
    if (exists(venvPython)) python = venvPython;
  }
  if (!python) python = "python3";
  return { script, python };
}

/**
 * Run the extraction script with body on stdin + env (extraction-replay
 * parity; never shell args).  The script + interpreter resolve exactly
 * like memory-extract's handler — resolveExtractorCommand, above.
 */
export async function runExtractorViaStdin(
  body: string,
  env: Record<string, string>
): Promise<number> {
  const { script, python } = resolveExtractorCommand();
  return new Promise((resolve) => {
    const child = spawn(python, [script], {
      stdio: ["pipe", "ignore", "ignore"],
      env: { ...process.env, ...env },
    });
    child.on("error", () => resolve(1));
    child.on("close", (code) => resolve(code ?? 1));
    child.stdin.write(body);
    child.stdin.end();
  });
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
  resolveDbAgentId,
  resolveHostPeerDbAgent,
  isSubagentTurnSessionKey,
  isFocusAgentId,
  decideIvfflatCanary,
  perturbVectorLiteral,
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
  runSweepPass,
  readMissedWindow,
  insertMissingTranscripts,
  replayFailedExtractions,
  resolveSessionStorePath,
  SWEEP_WINDOW_DAYS,
  MAX_EXTRACTION_RETRIES,
  DEDUPE_TIMESTAMP_WINDOW_MS,
} from "./sweep.js";
export {
  runDedupePass,
  runPromotePass,
  runReflectPass,
  parseReflectionReview,
  extractThemes,
  normalizeFactValue,
  isValueEquivalent,
  lessonTextForTheme,
  PROMOTION_MIN_RECURRENCE,
  PROMOTION_CONFIDENCE_STEP,
  REFLECT_DEDUPE_WINDOW_HOURS,
  type ThemeCluster,
  type DedupeCandidate,
} from "./passes.js";
export {
  getMemoryRecord,
  parseMemoryPath,
  type MemoryGetResult,
} from "./get.js";
export {
  runMaintenanceCycle,
  getMaintenanceState,
  loadMaintenanceState,
  persistMaintenanceState,
  buildMaintenanceCronJob,
  reconcileMaintenanceCron,
  resolveDefaultMaintenanceCron,
  DEFAULT_MAINTENANCE_CRON,
  MAINTENANCE_DECLARATION_KEY,
  MAINTENANCE_CRON_NAME,
  MAINTENANCE_LOCK_KEY,
  MAINTENANCE_EVENT_TEXT,
  PASS_ORDER,
  type PassName,
  type MaintenanceCycleResult,
  type MaintenanceLockClient,
} from "./maintenance.js";
export {
  createIntent,
  listIntents,
  cancelIntent,
  fireIntents,
  importMemoryCoreIntents,
  isEligibleIntentTurn,
  encodeChannelScope,
  encodeSenderScope,
  resolveMemoryCoreStorePath,
  INTENT_PARAMETERS,
  type NovaIntent,
  type IntentTurnContext,
} from "./intents.js";
export {
  renderMemoryRecord,
  renderSessionRecord,
  sliceRenderedLines,
  MEMORY_HEADER_LINES,
  SESSION_HEADER_LINES,
  DEFAULT_GET_LINES,
} from "./record-render.js";

// #869: the host-contract envelope helper + type, re-exported for tests and
// downstream consumers (every registered tool's execute resolves through it).
export { jsonToolResult } from "./tool-result.js";
export type { AgentToolResult } from "./plugin-types.js";
