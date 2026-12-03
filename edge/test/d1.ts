import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";

const SCHEMA = readFileSync(new URL("../migrations/0001_init.sql", import.meta.url), "utf8");

function normalise(value: unknown): unknown {
  if (value === undefined) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "bigint" ||
    value instanceof Uint8Array
  ) {
    return value;
  }
  return JSON.stringify(value);
}

function meta(changes: number, lastRowId: number) {
  return { duration: 0, changes, last_row_id: lastRowId, rows_read: 0, rows_written: changes };
}

function returnsRows(sql: string): boolean {
  return /^\s*(select|with|pragma)\b/i.test(sql) || /\breturning\b/i.test(sql);
}

/**
 * A D1-compatible adapter over node:sqlite. It executes the real migration and
 * real SQL, including RETURNING and transactional batch(), in both Node and Bun.
 */
export class FakeStatement {
  constructor(
    private readonly db: DatabaseSync,
    private readonly sql: string,
    private readonly params: unknown[] = [],
  ) {}

  bind(...values: unknown[]): FakeStatement {
    return new FakeStatement(this.db, this.sql, values.map(normalise));
  }

  async first<T>(): Promise<T | null> {
    const row = this.db.prepare(this.sql).get(...this.params);
    return (row ?? null) as T | null;
  }

  async all<T>(): Promise<{ results: T[]; success: true; meta: ReturnType<typeof meta> }> {
    const rows = this.db.prepare(this.sql).all(...this.params) as T[];
    return { results: rows, success: true, meta: meta(0, 0) };
  }

  async run(): Promise<{ results: unknown[]; success: true; meta: ReturnType<typeof meta> }> {
    return this.execute();
  }

  /** Used by FakeD1.batch so a returning statement yields its rows, not just meta. */
  execute(): { results: unknown[]; success: true; meta: ReturnType<typeof meta> } {
    const statement = this.db.prepare(this.sql);
    if (returnsRows(this.sql)) {
      return { results: statement.all(...this.params), success: true, meta: meta(0, 0) };
    }
    const result = statement.run(...this.params);
    return {
      results: [],
      success: true,
      meta: meta(Number(result.changes), Number(result.lastInsertRowid)),
    };
  }
}

export class TestD1 {
  readonly db: DatabaseSync;

  constructor(schema = SCHEMA) {
    this.db = new DatabaseSync(":memory:");
    this.db.exec("PRAGMA foreign_keys = ON");
    this.db.exec(schema);
  }

  prepare(sql: string): FakeStatement {
    return new FakeStatement(this.db, sql);
  }

  async batch(
    statements: FakeStatement[],
  ): Promise<Array<{ results: unknown[]; success: true; meta: ReturnType<typeof meta> }>> {
    this.db.exec("BEGIN");
    try {
      const results = statements.map((statement) => statement.execute());
      this.db.exec("COMMIT");
      return results;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  async exec(sql: string): Promise<{ count: number; duration: number }> {
    this.db.exec(sql);
    return { count: 0, duration: 0 };
  }

  close(): void {
    this.db.close();
  }

  /** Test convenience, not part of the D1 surface. */
  query<T>(sql: string, ...params: unknown[]): T[] {
    return this.db.prepare(sql).all(...params.map(normalise)) as T[];
  }

  one<T>(sql: string, ...params: unknown[]): T | undefined {
    return this.db.prepare(sql).get(...params.map(normalise)) as T | undefined;
  }
}
