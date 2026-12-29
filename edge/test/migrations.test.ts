import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const MIGRATIONS_DIR = fileURLToPath(new URL("../migrations", import.meta.url));
const MIGRATION_FILES = readdirSync(MIGRATIONS_DIR)
  .filter((file) => file.endsWith(".sql"))
  .sort();

function migrationSql(file: string): string {
  return readFileSync(join(MIGRATIONS_DIR, file), "utf8");
}

function columns(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name);
}

function assertHardenedSchema(db: DatabaseSync): void {
  expect(columns(db, "identities")).toContain("session_version");
  expect(columns(db, "ops_events")).toContain("resolves");
  expect(columns(db, "workspace_daily_quotas")).toEqual(
    expect.arrayContaining(["write_rows", "write_bytes"]),
  );
  const index = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_ops_events_resolves'")
    .get() as { name?: string } | undefined;
  expect(index?.name).toBe("idx_ops_events_resolves");
}

describe("D1 migrations", () => {
  it("applies 0001 through 0009 on a fresh database", () => {
    const db = new DatabaseSync(":memory:");
    try {
      for (const file of MIGRATION_FILES) db.exec(migrationSql(file));
      expect(MIGRATION_FILES).toContain("0009_ops_resolves_covering_index.sql");
      assertHardenedSchema(db);
    } finally {
      db.close();
    }
  });

  it("upgrades an existing 0001..0008 database forward with 0009 without data loss", () => {
    const db = new DatabaseSync(":memory:");
    try {
      for (const file of MIGRATION_FILES.filter((name) => name < "0009")) {
        db.exec(migrationSql(file));
      }
      const now = new Date().toISOString();
      db.prepare(
        "INSERT INTO identities (id, handle, role, workspace_id, created_at, updated_at) VALUES ('idn_pre', '@pre', 'builder', 'workspace', ?, ?)",
      ).run(now, now);
      const insertEvent = db.prepare(
        `INSERT INTO ops_events (workspace_id, id, type, source, payload, received_at)
         VALUES ('workspace', ?, ?, 'test', ?, ?)`,
      );
      insertEvent.run("evt_pre", "deploy", "{}", now);
      insertEvent.run("evt_fixed_pre", "fixed", JSON.stringify({ resolves: "  evt_broken_pre  " }), now);
      insertEvent.run("evt_bad_json", "fixed", "not-json", now);
      insertEvent.run("evt_non_text_resolves", "fixed", JSON.stringify({ resolves: 42 }), now);
      db.prepare(
        "INSERT INTO workspace_daily_quotas (workspace_id, day, ops_events, ops_bytes, updated_at) VALUES ('workspace', '2026-12-29', 2, 10, ?)",
      ).run(now);

      db.exec(migrationSql("0009_ops_resolves_covering_index.sql"));
      assertHardenedSchema(db);
      const indexSql = db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_ops_events_resolves'")
        .get() as { sql?: string } | undefined;
      expect(indexSql?.sql).toContain("workspace_id, seq, resolves");
      expect(
        db.prepare("SELECT session_version FROM identities WHERE id = 'idn_pre'").get(),
      ).toMatchObject({ session_version: 1 });
      expect(
        db.prepare("SELECT resolves FROM ops_events WHERE id = 'evt_pre'").get(),
      ).toMatchObject({ resolves: null });
      expect(
        db.prepare("SELECT resolves FROM ops_events WHERE id = 'evt_fixed_pre'").get(),
      ).toMatchObject({ resolves: "evt_broken_pre" });
      expect(
        db.prepare("SELECT resolves FROM ops_events WHERE id = 'evt_bad_json'").get(),
      ).toMatchObject({ resolves: null });
      expect(
        db.prepare("SELECT resolves FROM ops_events WHERE id = 'evt_non_text_resolves'").get(),
      ).toMatchObject({ resolves: null });
      expect(
        db
          .prepare(
            "SELECT ops_events, ops_bytes, write_rows, write_bytes FROM workspace_daily_quotas WHERE workspace_id = 'workspace' AND day = '2026-12-29'",
          )
          .get(),
      ).toMatchObject({ ops_events: 2, ops_bytes: 10, write_rows: 0, write_bytes: 0 });

      const plan = db
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT resolves FROM ops_events
            WHERE workspace_id = ? AND resolves IS NOT NULL
            ORDER BY seq DESC LIMIT 500`,
        )
        .all("workspace") as Array<{ detail?: string }>;
      expect(plan.some((row) => (row.detail ?? "").includes("idx_ops_events_resolves"))).toBe(true);
    } finally {
      db.close();
    }
  });
});
