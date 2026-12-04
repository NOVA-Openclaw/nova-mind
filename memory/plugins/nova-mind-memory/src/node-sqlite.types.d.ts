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
