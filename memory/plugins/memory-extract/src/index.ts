/**
 * Memory Extract — OpenClaw plugin entry point.
 *
 * Migrates the legacy internal `memory-extract` hook into a proper
 * nova-mind plugin (#726).  The plugin:
 *   * captures `api.logger` at registration time (#716)
 *   * subscribes to `message_received` and maps sender fields from the
 *     host-provided event/context (#708)
 *   * subscribes to `message_sent` and stores outbound replies as
 *     role='assistant' channel_transcripts rows (#748) — never fed to
 *     the extractor
 *   * emits the #716 startup/shutdown lifecycle lines from
 *     `gateway_start`/`gateway_stop`
 *
 * The extraction implementation lives in `./extraction.ts` and is shared
 * with the legacy-hook wrapper so #703/#708/#716 behaviour is unchanged.
 */

import {
  handleMessageReceived,
  handleMessageSent,
  setModuleLogger,
  emitShutdown,
  emitStartupInfo,
  createDefaultLogger,
  type PluginLogger,
} from "./extraction.ts";

// ── Host-contract types (read-only references) ─────────────────────────────
//
// Cited from /home/nova/nova-openclaw-production (2026.9.x):
//   * PluginLogger          — src/plugins/logger-types.ts:1-7
//   * message_received      — src/plugins/hook-types.ts:1126-1129
//     event: PluginHookMessageReceivedEvent
//     ctx:   PluginHookMessageContext
//   * gateway_start/stop    — src/plugins/hook-types.ts:1182-1186
//     event shapes          — src/plugins/hook-gateway.types.ts:18-22
//
// The host shapes are reproduced here as minimal stubs so the plugin builds
// without depending on the private fork source tree.

interface PluginMessageReceivedEvent {
  /** Event.from is the sender display name on the plugin contract. */
  from?: string;
  content: string;
  threadId?: string | number;
  messageId?: string;
  senderId?: string;
  sessionKey?: string;
  metadata?: Record<string, unknown>;
}

interface PluginMessageContext {
  channelId?: string;
  accountId?: string;
  conversationId?: string;
  sessionKey?: string;
  messageId?: string;
  senderId?: string;
}

/**
 * Host contract for the `message_sent` observation hook
 * (src/plugins/hook-message.types.ts: PluginHookMessageSentEvent).
 * `to` is the native reply target (channel/DM id) and equals the
 * conversationId the inbound path keys channel_sessions on.
 */
interface PluginMessageSentEvent {
  to: string;
  content: string;
  success: boolean;
  messageId?: string;
  sessionKey?: string;
  runId?: string;
  error?: string;
}

/**
 * Host contract for the message_sent context
 * (src/plugins/hook-message.types.ts: PluginHookMessageContext).  Note the
 * sent context exposes no threadId and no group-ness — see handleMessageSent.
 */
interface PluginMessageSentContext {
  channelId?: string;
  accountId?: string;
  conversationId?: string;
  sessionKey?: string;
  messageId?: string;
}

interface PluginGatewayStartEvent {
  port: number;
}

interface PluginGatewayStopEvent {
  reason?: string;
}

interface PluginApi {
  logger: PluginLogger;
  pluginConfig?: Record<string, unknown>;
  on(
    hook: "message_received",
    handler: (event: PluginMessageReceivedEvent, ctx: PluginMessageContext) => Promise<void> | void
  ): void;
  on(
    hook: "message_sent",
    handler: (
      event: PluginMessageSentEvent,
      ctx: PluginMessageSentContext
    ) => Promise<void> | void
  ): void;
  on(
    hook: "gateway_start",
    handler: (event: PluginGatewayStartEvent) => Promise<void> | void
  ): void;
  on(
    hook: "gateway_stop",
    handler: (event: PluginGatewayStopEvent) => Promise<void> | void
  ): void;
}

/**
 * Convert the plugin `message_sent` event/context into the outbound event
 * shape consumed by the shared core's handleMessageSent (#748).  Kept
 * explicit and exported for the same testability reason as
 * buildLegacyEvent: the mapping table is the contract seam against the
 * host's PluginHookMessageSentEvent/PluginHookMessageContext shapes.
 */
export function buildOutboundEvent(
  event: PluginMessageSentEvent,
  ctx: PluginMessageSentContext
): any {
  const sessionKey = ctx?.sessionKey ?? event.sessionKey ?? "";
  return {
    type: "message",
    action: "sent",
    sessionKey,
    context: {
      content: event.content ?? "",
      to: event.to,
      success: event.success,
      error: event.error,
      // messageId is optional on the event; the context can carry it for
      // message-tool sends whose platform id lands on the ctx.
      messageId: event.messageId ?? ctx?.messageId ?? "",
      channelId: ctx?.channelId,
      conversationId: ctx?.conversationId,
      sessionKey,
    },
  };
}

/**
 * Convert the plugin `message_received` event/context into the legacy
 * event shape expected by the shared extraction core.  This keeps the
 * mapping table explicit and testable.
 */
export function buildLegacyEvent(
  event: PluginMessageReceivedEvent,
  ctx: PluginMessageContext
): any {
  const meta = (event.metadata ?? {}) as Record<string, unknown>;

  return {
    type: "message",
    action: "received",
    sessionKey: ctx.sessionKey ?? event.sessionKey ?? "",
    threadId: event.threadId ?? meta.threadId ?? undefined,
    context: {
      content: event.content,
      metadata: {
        senderName: meta.senderName ?? event.from ?? "unknown",
        senderId: meta.senderId ?? ctx.senderId ?? event.senderId ?? "",
        isGroup: meta.isGroup ?? false,
        senderUsername: meta.senderUsername ?? "",
        senderTag: meta.senderTag ?? "",
        provider: meta.provider ?? ctx.channelId ?? "openclaw",
        channelName: meta.channelName ?? "",
        guildId: meta.guildId ?? "",
        conversationId: ctx.conversationId ?? meta.conversationId ?? "",
        messageId: event.messageId ?? meta.messageId ?? "",
        accountId: ctx.accountId ?? meta.accountId ?? "",
      },
    },
  };
}

function resolveConfigFromApi(pluginConfig: Record<string, unknown> | undefined): {
  summaryIntervalMs?: number;
  stallThresholdMs?: number;
  stallRepeatIntervalMs?: number;
  stallCheckIntervalMs?: number;
  dbUnresolvedRateLimitMs?: number;
  extraction?: { apiKey?: string };
} {
  if (!pluginConfig) return {};
  const pick = (key: string): number | undefined => {
    const value = pluginConfig[key];
    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
      return value;
    }
    return undefined;
  };

  let extraction: { apiKey?: string } | undefined;
  const rawExtraction = pluginConfig.extraction;
  if (
    rawExtraction !== null &&
    typeof rawExtraction === "object" &&
    !Array.isArray(rawExtraction)
  ) {
    const apiKey = (rawExtraction as Record<string, unknown>).apiKey;
    if (typeof apiKey === "string") {
      extraction = { apiKey };
    }
  }

  return {
    summaryIntervalMs: pick("summaryIntervalMs"),
    stallThresholdMs: pick("stallThresholdMs"),
    stallRepeatIntervalMs: pick("stallRepeatIntervalMs"),
    stallCheckIntervalMs: pick("stallCheckIntervalMs"),
    dbUnresolvedRateLimitMs: pick("dbUnresolvedRateLimitMs"),
    extraction,
  };
}

export default function register(api: PluginApi): void {
  // Capture the logger handed to us by the host at registration time.
  // The host contract (plugin-api.types.ts:202) places logger on the
  // registration API, not on hook contexts, so we must store it now.
  const configOverride = resolveConfigFromApi(api.pluginConfig);
  setModuleLogger(api.logger, configOverride);

  // Subscribe to inbound messages.
  api.on("message_received", async (event, ctx) => {
    const legacyEvent = buildLegacyEvent(event, ctx);
    await handleMessageReceived(legacyEvent);
  });

  // Subscribe to outbound deliveries (#748): store role='assistant' rows so
  // channel_transcripts holds both sides of every conversation.  The
  // storage handler never invokes the extractor (own statements are not
  // testimony), so the mapping deliberately carries only delivery facts.
  api.on("message_sent", async (event, ctx) => {
    const outboundEvent = buildOutboundEvent(event, ctx);
    await handleMessageSent(outboundEvent);
  });

  // Startup line: idempotent guard inside emitStartupInfo() ensures it
  // fires exactly once even if both register() and gateway_start run.
  api.on("gateway_start", async () => {
    emitStartupInfo();
  });

  // Shutdown line with session totals.
  api.on("gateway_stop", async () => {
    emitShutdown();
  });
}

// Re-export the shared core so the legacy wrapper and tests can import
// from one canonical location.
export {
  handleMessageReceived,
  handleMessageSent,
  getOutboundCounters,
  resolveMemoryDatabase,
  peerDbCache,
  resetForTests,
  setModuleLogger,
  emitShutdown,
  getSessionCounters,
  getSummaryCounters,
  getLastSuccessfulStoreAt,
  createDefaultLogger,
} from "./extraction.ts";
