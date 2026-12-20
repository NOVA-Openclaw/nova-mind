/**
 * The OpenClaw `AgentToolResult` envelope helper (nova-mind#869).
 *
 * WHY this module exists: on OpenClaw `2026.12.13`, EVERY
 * `AgentTool.execute()` handler registered via `api.registerTool` MUST
 * return an `AgentToolResult<T>` —
 *   `{ content: [{ type: "text", text }], details: payload }`
 * — the shape produced by the host's own `textResult`/`jsonResult`
 * (`src/agents/tools/tool-results.ts`).  Before #869 all four of this
 * plugin's tools returned raw payload objects, which crashed two host
 * consumers live:
 *
 *   1. **Activity recording** (`embedded-agent-subscribe.tool-lifecycle.ts:
 *      91-97`) Zod-validates each tool result as
 *      `z.object({ content: z.array(z.object({ type: z.literal("text"),
 *      text: z.string() })).min(1), details: z.unknown() })` and logged
 *      `tool_recording_failed: ... error=ZodError
 *      issues=details.result.content:invalid_type` for every call.
 *   2. **The Code Mode bridge** iterates `result.content` and crashed with
 *      `TypeError: w.content is not iterable` on the raw objects.
 *   3. **Flush persistence evidence** (`agent-tools.memory-flush.ts:74-86`
 *      via `tool-result-error.ts:49-82`): the host classifies a persistence
 *      tool result as failed ONLY through `result.details.status` /
 *      `result.details.error`.  A raw `{ status: "error", error: "..." }`
 *      return has no `details` member, so `readToolResultDetails(result)`
 *      returned `undefined` and `isToolResultError(result)` returned
 *      `false` — a FAILED flush save was recorded as a persistence
 *      SUCCESS.  Wrapping the payload fixes all three consumers.
 *
 * Contract details mirrored from the host (`jsonResult`):
 *   - `content` is EXACTLY one text block whose `text` is
 *     `JSON.stringify(payload)` (native JSON owns the string).
 *   - `details` IS the payload itself (not a copy, not re-stringified).
 *   - The envelope carries EXACTLY the two keys `content` and `details` —
 *     no extra top-level fields (tests and the Code Mode unwrap rely on
 *     this).
 *
 * JSON round-trip stability: `JSON.parse(content[0].text)` deep-equals
 * `details` for every payload this plugin produces (all fields are
 * JSON-serializable strings/numbers/booleans/arrays; NUL bytes and lone
 * UTF-16 surrogates survive stringify→parse as escapes — TC-869-018).
 */

import type { AgentToolResult } from "./plugin-types.js";

/**
 * Wrap one tool payload in the host's `AgentToolResult` envelope.
 *
 * @param payload  the tool's structured result (becomes `details` verbatim)
 * @returns `{ content: [{ type: "text", text: JSON.stringify(payload) }],
 *            details: payload }` — exactly two keys, host-contract shaped.
 */
export function jsonToolResult<TDetails>(payload: TDetails): AgentToolResult<TDetails> {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    details: payload,
  };
}