/**
 * Minimal ambient declaration for node:sqlite (Node 22.5+ built-in).
 *
 * WHY a local declaration: the plugin ecosystem's lockfile pins
 * @types/node 20.x (the vitest peer-resolution house convention from
 * C2), and node:sqlite types ship in @types/node 22+.  The runtime
 * module exists in Node 24 (verified); only the typing is needed, and
 * only for the read-only standing-intent import's two members.
 * Upgrading @types/node would ripple through the locked peer resolution
 * for a typing we can declare in six lines.
 */
declare module "node:sqlite" {
  export interface DatabaseSyncStatement {
    all(...params: unknown[]): unknown[];
    /** Row-at-a-time iteration (Node 22.5+).  #882's per-session
     * backward scan steps this so an early `break` at the window cutoff
     * never materializes the session's older rows at all. */
    iterate(...params: unknown[]): IterableIterator<Record<string, unknown>>;
  }
  export interface DatabaseSyncOptions {
    readOnly?: boolean;
    /** Busy timeout in ms (Node's option name; verified accepted on 24.x). */
    timeout?: number;
  }
  export class DatabaseSync {
    constructor(path: string, options?: DatabaseSyncOptions);
    prepare(sql: string): DatabaseSyncStatement;
    close(): void;
  }
}

declare module "node:zlib" {
  /** Ambient merge (NOT an @types/node bump): the lockfile pins
   * @types/node 20.x, which predates Node 22.15+/24's built-in zstd
   * members.  Only the member #882 actually calls is declared — the
   * decompress cap that bounds v47 `event_zstd` payloads at 4 MiB
   * (a 211-byte blob can otherwise expand to 6 MiB+).  If the lockfile
   * ever moves to @types/node >= 22.15, delete this block. */
  export function zstdDecompressSync(
    data: Buffer,
    options?: { maxOutputLength?: number }
  ): Buffer;
}
