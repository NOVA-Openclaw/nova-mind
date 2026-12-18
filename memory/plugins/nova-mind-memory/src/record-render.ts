/**
 * Deterministic record rendering for memory_get (C6, approved decision Q2).
 *
 * Every record renders as a text block with a STABLE field order, so line
 * numbers — and therefore the `Source: <path#line>` citation format — are
 * stable across reads: the same record always renders byte-identically.
 *
 * Layout decision: a fixed-size header (so content always begins at a
 * known, stable line) followed by the full content.  memory_search hits
 * address records as single units (startLine/endLine = 1/1), and
 * memory_get windows the rendered block with from/lines; the header-first
 * layout keeps metadata visible in every excerpt while `nextFrom` carries
 * continuation.
 */

/** Rendered-header size for memory (memory_embeddings) records. */
export const MEMORY_HEADER_LINES = 4;
/** Rendered-header size for session (channel_transcripts) records. */
export const SESSION_HEADER_LINES = 4;
/** Default bounded excerpt when `lines` is omitted (memory-core's
 * "defaults to a bounded excerpt" contract; 50 lines covers the header
 * plus a generous content window without dumping whole records). */
export const DEFAULT_GET_LINES = 50;

/**
 * Render one memory_embeddings row deterministically.  Field order is
 * fixed: type, id, created, confidence, then content lines.
 */
export function renderMemoryRecord(row: {
  source_type: unknown;
  source_id: unknown;
  created_at?: unknown;
  confidence?: unknown;
  content: unknown;
}): string[] {
  const header = [
    `[type]: ${String(row.source_type ?? "")}`,
    `[id]: ${String(row.source_id ?? "")}`,
    `[created]: ${String(row.created_at ?? "")}`,
    `[confidence]: ${String(row.confidence ?? "")}`,
  ];
  const contentText = String(row.content ?? "");
  const contentLines = contentText.length > 0 ? contentText.split("\n") : [];
  return [...header, ...contentLines];
}

/**
 * Render one channel_transcripts row (joined with its session key)
 * deterministically: session, timestamp, role, then content lines.
 */
export function renderSessionRecord(row: {
  id?: unknown;
  session_key: unknown;
  timestamp?: unknown;
  role?: unknown;
  content: unknown;
}): string[] {
  const header = [
    `[session]: ${String(row.session_key ?? "")}`,
    `[timestamp]: ${String(row.timestamp ?? "")}`,
    `[role]: ${String(row.role ?? "")}`,
    `[source]: channel_transcripts:${String(row.id ?? "")}`,
  ];
  const contentText = String(row.content ?? "");
  const contentLines = contentText.length > 0 ? contentText.split("\n") : [];
  return [...header, ...contentLines];
}

/**
 * Window a rendered block with from/lines (1-based, both >= 1 per the
 * host contract's MemoryGetSchema).  Mirrors the lancedb sliceLines
 * precedent: truncated + nextFrom carry continuation so the caller can
 * page through the record without re-reading what it has.
 */
export function sliceRenderedLines(
  lines: string[],
  from: number | undefined,
  lineCount: number | undefined
): {
  text: string;
  from: number;
  lines: number;
  truncated: boolean;
  nextFrom?: number;
} {
  const start = Math.max(1, Math.floor(from ?? 1));
  const count = Math.max(1, Math.floor(lineCount ?? DEFAULT_GET_LINES));
  const selected = lines.slice(start - 1, start - 1 + count);
  const end = start - 1 + selected.length;
  const truncated = end < lines.length;
  return {
    text: selected.join("\n"),
    from: start,
    lines: selected.length,
    truncated,
    ...(truncated ? { nextFrom: end + 1 } : {}),
  };
}
