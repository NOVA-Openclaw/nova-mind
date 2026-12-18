/**
 * Audience and authority resolution for nova-mind-memory reads (C4).
 *
 * Mirrors the host contract exactly (read-only reference,
 * /home/nova/nova-openclaw-production v2026.11.10):
 *   * src/plugins/memory-provider-types.ts — MemoryAudience ("the host
 *     never scopes results for the provider"), MemoryCallerAuthority
 *     ("supplied by the trusted host, never inferred from IDs").
 *   * extensions/memory-lancedb/provider-runtime.ts resolveReadDenial —
 *     the precedent this module follows: operators act for the opened
 *     agent; host operations never read; a session reads only under a
 *     host-minted audience that belongs to the SAME agent.
 *
 * The host does not scope results on the provider's behalf: every guarantee
 * below is enforced HERE, at the provider, before any query is issued.
 */

/** Host-minted memory partition (memory-provider-types.ts). */
export type MemoryAudience =
  | { kind: "owner-private"; agentId: string }
  | { kind: "conversation"; agentId: string; sessionKey: string; sessionId?: string };

/** Authenticated caller authority (memory-provider-types.ts). */
export type MemoryCallerAuthority =
  | { kind: "operator"; scopes?: readonly string[] }
  | { kind: "host"; operation: string }
  | {
      kind: "session";
      sessionKey: string;
      sandboxed: boolean;
      sessionId?: string;
      audience?: MemoryAudience;
      conversationRecall?: unknown;
    };

/**
 * The derived read scope one provider handle is bound to.  Captured ONCE at
 * open() and never re-derived — what must be revalidated after every await
 * is caller CURRENCY (context.assertCurrent), not the immutable derived
 * decision.  The raw authority object is read exactly once (inside
 * resolveReadScope) and never held across an await (TC-430-027's static
 * tripwire asserts that).
 */
export type ReadScope =
  | { kind: "agent-wide" }
  | { kind: "conversation"; sessionKey: string };

/** Result of the authority check: a denial reason, or the granted scope. */
export type ReadScopeResolution =
  | { denial: string; scope?: undefined }
  | { denial?: undefined; scope: ReadScope };

/** Normalize an agent id the way the host's session keys spell it. */
function normalizeAgentId(agentId: string): string {
  return agentId.trim().toLowerCase();
}

/**
 * Resolve whether and how one caller may read the opened agent's memory.
 *
 * Rules (lancedb precedent + the conversation variant nova-mind needs):
 *   * operator          -> agent-wide read for the opened agent.
 *   * host              -> reads denied (host operations surface health,
 *                          never stored content).
 *   * session           -> requires a host-minted audience belonging to the
 *                          SAME agent; a foreign or absent audience denies.
 *     - owner-private   -> agent-wide read (the owner's own memory).
 *     - conversation    -> scoped to that conversation's session key ONLY
 *                          (TC-430-024: conversation X never sees Y).
 *
 * WHY the audience agentId must match the OPENED agent: without this, a
 * session holding an audience for agent B could open a handle for agent A
 * and read A's database under B's grant — the cross-agent leak
 * TC-430-025 exists to prevent.
 */
export function resolveReadScope(
  authority: MemoryCallerAuthority | undefined,
  agentId: string
): ReadScopeResolution {
  if (!authority) {
    return { denial: "caller has no authority" };
  }
  if (authority.kind === "operator") {
    return { scope: { kind: "agent-wide" } };
  }
  if (authority.kind === "host") {
    return { denial: "host operations cannot read stored memories" };
  }
  // session authority: audience is mandatory and must belong to this agent.
  const audience = authority.audience;
  if (!audience) {
    return { denial: "this session has no memory audience" };
  }
  if (normalizeAgentId(audience.agentId) !== normalizeAgentId(agentId)) {
    return { denial: "the memory audience belongs to another agent" };
  }
  if (audience.kind === "owner-private") {
    return { scope: { kind: "agent-wide" } };
  }
  if (audience.kind === "conversation") {
    // Scope by the host-minted conversation session key — never by the
    // caller's own claim about which conversation it is in.
    if (!audience.sessionKey) {
      return { denial: "conversation audience carries no session key" };
    }
    return { scope: { kind: "conversation", sessionKey: audience.sessionKey } };
  }
  return { denial: "unknown audience kind" };
}
