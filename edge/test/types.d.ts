/**
 * Minimal ambient declarations for the Node built-ins only used by the test
 * harness. Keeping them local lets the Worker source typecheck against
 * @cloudflare/workers-types without pulling Node globals (Request, Response,
 * crypto, ...) into scope and colliding with the Workers runtime.
 */

declare module "node:sqlite" {
  export interface StatementResult {
    changes: number | bigint;
    lastInsertRowid: number | bigint;
  }

  export interface Statement {
    get(...params: unknown[]): Record<string, unknown> | undefined;
    all(...params: unknown[]): Array<Record<string, unknown>>;
    run(...params: unknown[]): StatementResult;
  }

  export class DatabaseSync {
    constructor(path: string);
    exec(sql: string): void;
    prepare(sql: string): Statement;
    close(): void;
  }
}

declare module "node:fs" {
  export function readFileSync(path: string | URL, encoding: "utf8"): string;
}
