import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { R2Bucket } from "@cloudflare/workers-types";
import { afterEach, describe, expect, it, vi } from "vitest";
import { app } from "../src/index";
import { SNXWBOX_TABLES, assertSnxwboxIsolation, verifyResetToken } from "../src/snxwbox";
import type { Env } from "../src/types";
import { call, createTestContext, seedIdentity } from "./harness";

const RESET = "/api/internal/snxwbox/reset";
const TOKEN = "test-reset-token-not-a-real-secret";
const PRODUCTION_D1 = "6a39fdb8-03f0-413e-8cc0-99b7d4c4a929";
const PAGE_SIZE = 2;

class FakeBucket {
  readonly keys: Set<string>;
  readonly prefixes: Array<string | undefined> = [];

  constructor(keys: string[]) {
    this.keys = new Set(keys);
  }

  async list(options?: { prefix?: string }) {
    this.prefixes.push(options?.prefix);
    const matching = [...this.keys].filter((key) => key.startsWith(options?.prefix ?? ""));
    return {
      objects: matching.slice(0, PAGE_SIZE).map((key) => ({ key })),
      truncated: matching.length > PAGE_SIZE,
    };
  }

  async delete(keys: string | string[]) {
    for (const key of [keys].flat()) this.keys.delete(key);
  }
}

function stagingContext(keys: string[] = []) {
  const context = createTestContext();
  const bucket = new FakeBucket(keys);
  Object.assign(context.env, {
    SNXWBOX_ENV: "staging",
    APP_ENV: "staging",
    SANDBOX_MODE: "true",
    SANDBOX_CALLBACK_URL: "https://snxwbox-api.snxwboard.app/v1/sandbox/callback",
    CORS_ALLOWED_ORIGINS: "https://snxwbox.snxwboard.app",
    SNXWBOX_RESET_TOKEN: TOKEN,
    SNXWBOX_BUCKET: bucket as unknown as R2Bucket,
  } satisfies Partial<Env>);
  return { ...context, bucket };
}

const reset = (env: Env, token?: string) =>
  call(app, env, RESET, {
    method: "POST",
    headers: token === undefined ? {} : { "x-snxwbox-reset-token": token },
  });

afterEach(() => {
  vi.restoreAllMocks();
});

describe("staging reset", () => {
  it("does not exist outside staging, even with a valid token", async () => {
    const { db, env, bucket } = stagingContext(["snxwboard/a"]);
    await seedIdentity(db, "@owner", "owner");
    for (const mode of [undefined, "production", "STAGING"]) {
      env.SNXWBOX_ENV = mode;
      expect((await reset(env, TOKEN)).status).toBe(404);
    }
    expect(db.query("SELECT id FROM identities")).toHaveLength(1);
    expect(bucket.keys.size).toBe(1);
  });

  it("is unavailable without a secret or with an unsafe setting", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const unsafe: Partial<Env>[] = [
      { SNXWBOX_RESET_TOKEN: undefined },
      { SNXWBOX_RESET_TOKEN: " " },
      { SNXWBOX_BUCKET: undefined },
      { APP_ENV: "production" },
      { SANDBOX_MODE: "false" },
      { SANDBOX_CALLBACK_URL: "https://api.snxwboard.app/v1/sandbox/callback" },
      { CORS_ALLOWED_ORIGINS: "https://snxwbox.snxwboard.app,https://snxwboard.app" },
    ];
    for (const change of unsafe) {
      const { env } = stagingContext();
      Object.assign(env, change);
      expect((await reset(env, TOKEN)).status).toBe(503);
    }
  });

  it("refuses a live payment key on every route except health", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { env } = stagingContext();
    Object.assign(env, { PAYMENT_KEY: ["rzp", "live", "x"].join("_") });
    expect(() => assertSnxwboxIsolation(env)).toThrow("PAYMENT_KEY holds a live payment key");
    expect((await call(app, env, "/v1/cards")).status).toBe(503);
    expect((await call(app, env, "/health")).status).toBe(200);
  });

  it("rejects a missing or wrong token and changes nothing", async () => {
    const { db, env, bucket } = stagingContext(["snxwboard/a"]);
    await seedIdentity(db, "@kept", "owner");
    for (const token of [undefined, "", "wrong", `${TOKEN}x`, TOKEN.slice(1)]) {
      expect((await reset(env, token)).status).toBe(401);
    }
    expect(db.query("SELECT id FROM identities")).toHaveLength(1);
    expect(bucket.keys.size).toBe(1);
    expect(await verifyResetToken(TOKEN, TOKEN)).toBe(true);
  });

  it("clears every table and seeds the same synthetic data each time", async () => {
    const { db, env } = stagingContext();
    await seedIdentity(db, "@stale", "owner", undefined, "person@example.com");
    const tables = db
      .query<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .map((row) => row.name);
    expect([...SNXWBOX_TABLES].sort()).toEqual(tables.sort());

    const expected = {
      enterprise_companies: 2,
      companies: 2,
      task_people: 3,
      company_tasks: 6,
      company_task_updates: 1,
      identities: 4,
      projects: 2,
      cards: 6,
      card_dependencies: 1,
      notes: 2,
      standards: 2,
      templates: 2,
      work_logs: 2,
      ops_events: 3,
      ops_digests: 1,
      repo_ship_status: 2,
    };
    for (let run = 0; run < 2; run += 1) {
      const response = await reset(env, TOKEN);
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(text).not.toContain(TOKEN);
      expect(JSON.parse(text)).toMatchObject({ ok: true, seeded: expected });
      for (const table of SNXWBOX_TABLES) {
        const count = db.one<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)?.n;
        expect(count, table).toBe((expected as Record<string, number>)[table] ?? 0);
      }
      db.db.exec(
        "INSERT INTO messages (id, from_handle, to_handle, body, created_at, updated_at) VALUES ('m', '@a', '@b', 'x', '', '')",
      );
    }

    const people = db.query<{ handle: string; email: string }>("SELECT handle, email FROM identities");
    expect(people.map((row) => row.handle).sort()).toEqual([
      "@snxwbox-builder",
      "@snxwbox-observer",
      "@snxwbox-owner",
      "@snxwbox-reviewer",
    ]);
    expect(people.every((row) => row.email.endsWith("@snxwbox.invalid"))).toBe(true);
    const titles = db.query<{ title: string }>("SELECT title FROM cards UNION ALL SELECT title FROM notes");
    expect(titles.every((row) => row.title.startsWith("[SNXWBOX] "))).toBe(true);
    expect(db.query("SELECT DISTINCT status FROM cards")).toHaveLength(6);
  });

  it("deletes R2 objects only under its own prefix", async () => {
    const mine = Array.from({ length: 5 }, (_, i) => `snxwboard/file-${i}`);
    const others = ["dailyflower-in/photo", "snxwboard-other/file", "snxwboard"];
    const { env, bucket } = stagingContext([...mine, ...others]);
    expect(await (await reset(env, TOKEN)).json()).toMatchObject({ r2_deleted: 5 });
    expect([...bucket.keys]).toEqual(others);
    expect(new Set(bucket.prefixes)).toEqual(new Set(["snxwboard/"]));
  });
});

describe("staging responses", () => {
  it("blocks crawlers on every response in staging only", async () => {
    const { env } = stagingContext();
    const robots = await call(app, env, "/robots.txt");
    expect(await robots.text()).toBe("User-agent: *\nDisallow: /\n");
    for (const path of ["/robots.txt", "/health", "/v1/cards", "/missing"]) {
      const response = await call(app, env, path);
      expect(response.headers.get("x-robots-tag")).toBe("noindex, nofollow, noarchive");
      expect(response.headers.get("x-snxwbox-env")).toBe("staging");
    }
    const production = createTestContext().env;
    expect((await call(app, production, "/robots.txt")).status).toBe(404);
    const health = await call(app, production, "/health");
    expect(health.headers.get("x-robots-tag")).toBeNull();
    expect(health.headers.get("x-snxwbox-env")).toBeNull();
  });
});

describe("staging config", () => {
  it("binds staging resources and nothing from production", () => {
    const path = fileURLToPath(new URL("../wrangler.jsonc", import.meta.url));
    const config = JSON.parse(readFileSync(path, "utf8"));
    const staging = config.env.snxwbox;
    const text = JSON.stringify(staging);
    expect(config.d1_databases[0].database_id).toBe(PRODUCTION_D1);
    expect(text).not.toContain(PRODUCTION_D1);
    expect(text).not.toContain('"api.snxwboard.app"');
    expect(staging.d1_databases).toHaveLength(1);
    expect(staging.workers_dev).toBe(false);
    expect(staging.define).toEqual(config.define);
    expect(staging.durable_objects).toEqual(config.durable_objects);
    expect(staging.triggers.crons).toEqual([]);
    expect(config.vars.SNXWBOX_ENV).toBeUndefined();
  });
});
