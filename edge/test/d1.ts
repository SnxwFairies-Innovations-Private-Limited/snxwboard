import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const MIGRATIONS_DIR = fileURLToPath(new URL("../migrations", import.meta.url));
const SCHEMA = readdirSync(MIGRATIONS_DIR)
  .filter((file) => file.endsWith(".sql"))
  .sort()
  .map((file) => readFileSync(join(MIGRATIONS_DIR, file), "utf8"))
  .join("\n");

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

  execute(): { results: unknown[]; success: true; meta: ReturnType<typeof meta> } {
    const statement = this.db.prepare(this.sql);
    if (returnsRows(this.sql)) {
      const rows = statement.all(...this.params);
      const readOnly = /^\s*(select|with|pragma)\b/i.test(this.sql);
      const changeRow = readOnly
        ? null
        : (this.db.prepare("SELECT changes() AS c").get() as { c?: number } | undefined);
      const changes = readOnly ? 0 : Number(changeRow?.c ?? rows.length);
      return { results: rows, success: true, meta: meta(changes, 0) };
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

  query<T>(sql: string, ...params: unknown[]): T[] {
    return this.db.prepare(sql).all(...params.map(normalise)) as T[];
  }

  one<T>(sql: string, ...params: unknown[]): T | undefined {
    return this.db.prepare(sql).get(...params.map(normalise)) as T | undefined;
  }
}
