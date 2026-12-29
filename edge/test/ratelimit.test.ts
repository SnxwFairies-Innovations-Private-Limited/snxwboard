import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../src/index";
import {
  MAX_TRACKED_KEYS,
  clearRateLimits,
  rateLimitPerMinute,
  takeRateLimit,
  trackedRateLimitKeys,
} from "../src/ratelimit";
import type { Env } from "../src/types";
import { call, createTestContext, seedIdentity } from "./harness";

function envWith(limit?: string): Env {
  return { RATE_LIMIT_PER_MIN: limit } as Env;
}

beforeEach(() => {
  clearRateLimits();
});

afterEach(() => {
  clearRateLimits();
  vi.restoreAllMocks();
});

describe("rate limit window", () => {
  it("defaults to 120 and falls back to it on invalid values", () => {
    for (const raw of [undefined, "", "abc", "-1", "1.5"]) {
      expect(rateLimitPerMinute(envWith(raw))).toBe(120);
    }
    expect(rateLimitPerMinute(envWith("7"))).toBe(7);
  });

  it("frees capacity as old requests leave the window", () => {
    const env = envWith("2");
    expect(takeRateLimit(env, "@a", "general", 1, 1_000)).toBeNull();
    expect(takeRateLimit(env, "@a", "general", 1, 31_000)).toBeNull();
    expect(takeRateLimit(env, "@a", "general", 1, 41_000)).toBe(20);
    expect(takeRateLimit(env, "@a", "general", 1, 61_000)).toBeNull();
    expect(takeRateLimit(env, "@a", "general", 1, 61_001)).toBe(30);
  });

  it("never tracks more than the cap and evicts the least recently active handle", () => {
    const env = envWith("1");
    const now = 1_000;
    for (let i = 0; i < MAX_TRACKED_KEYS; i += 1) {
      expect(takeRateLimit(env, `@h${i}`, "general", 1, now)).toBeNull();
    }
    expect(trackedRateLimitKeys()).toBe(MAX_TRACKED_KEYS);
    expect(takeRateLimit(env, "@h0", "general", 1, now)).toBe(60);

    for (let i = 0; i < 50; i += 1) {
      expect(takeRateLimit(env, `@extra${i}`, "general", 1, now)).toBeNull();
      expect(trackedRateLimitKeys()).toBe(MAX_TRACKED_KEYS);
    }
    expect(takeRateLimit(env, "@h0", "general", 1, now)).toBe(60);
    expect(takeRateLimit(env, "@h51", "general", 1, now)).toBe(60);
    expect(takeRateLimit(env, "@h1", "general", 1, now)).toBeNull();
    expect(trackedRateLimitKeys()).toBe(MAX_TRACKED_KEYS);
  });

  it("turns off at 0", () => {
    const env = envWith("0");
    for (let i = 0; i < 200; i += 1) expect(takeRateLimit(env, "@a", "clip")).toBeNull();
  });
});

describe("rate limit over HTTP", () => {
  it("limits one handle across addresses and leaves another alone", async () => {
    const { db, env } = createTestContext();
    env.RATE_LIMIT_PER_MIN = "3";
    const a = await seedIdentity(db, "@a", "builder");
    const b = await seedIdentity(db, "@b", "builder");
    for (let i = 0; i < 3; i += 1) {
      const ok = await call(app, env, "/v1/cards", {
        token: a.token,
        headers: { "cf-connecting-ip": `203.0.113.${i}` },
      });
      expect(ok.status).toBe(200);
    }
    const limited = await call(app, env, "/v1/cards", {
      token: a.token,
      headers: { "cf-connecting-ip": "198.51.100.9" },
    });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await limited.json()).toEqual({
      error: { code: "rate_limited", message: "Too many requests" },
    });
    expect((await call(app, env, "/mcp", { method: "POST", token: a.token, body: {} })).status).toBe(429);
    expect((await call(app, env, "/v1/cards", { token: b.token })).status).toBe(200);
  });

  it("is active at 120 when nothing is configured", async () => {
    const { db, env } = createTestContext();
    delete env.RATE_LIMIT_PER_MIN;
    const a = await seedIdentity(db, "@a", "builder");
    expect(takeRateLimit(env, "@a", "general", 119)).toBeNull();
    expect((await call(app, env, "/v1/cards", { token: a.token })).status).toBe(200);
    expect((await call(app, env, "/v1/cards", { token: a.token })).status).toBe(429);
  });

  it("caps clips at 20 across REST and MCP while other routes keep working", async () => {
    const { db, env } = createTestContext();
    delete env.RATE_LIMIT_PER_MIN;
    const a = await seedIdentity(db, "@a", "builder");
    const b = await seedIdentity(db, "@b", "builder");
    const clip = (token: string) =>
      call(app, env, "/v1/notes/clip", { method: "POST", token, body: { url: "https://localhost/a" } });
    for (let i = 0; i < 20; i += 1) expect((await clip(a.token)).status).toBe(400);
    const limited = await clip(a.token);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);

    const viaMcp = await call(app, env, "/mcp", {
      method: "POST",
      token: a.token,
      body: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "clip_url", arguments: { url: "https://localhost/a" } },
      },
    });
    expect(viaMcp.status).toBe(429);
    expect(Number(viaMcp.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await viaMcp.json()).toMatchObject({ error: { data: { reason: "rate_limited" } } });

    expect((await call(app, env, "/v1/cards", { token: a.token })).status).toBe(200);
    expect((await clip(b.token)).status).toBe(400);
  });

  it("counts every call in an MCP batch once", async () => {
    const { db, env } = createTestContext();
    env.RATE_LIMIT_PER_MIN = "5";
    const a = await seedIdentity(db, "@a", "builder");
    const batch = (size: number) =>
      call(app, env, "/mcp", {
        method: "POST",
        token: a.token,
        body: Array.from({ length: size }, (_, id) => ({ jsonrpc: "2.0", id, method: "ping" })),
      });
    expect((await batch(4)).status).toBe(200);
    const limited = await batch(2);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  it("enforces a shared workspace-wide request limit across many handles", async () => {
    const { db, env } = createTestContext();
    env.RATE_LIMIT_PER_MIN = "100";
    const identities = [];
    for (let i = 0; i < 4; i += 1) {
      identities.push(await seedIdentity(db, `@ws${i}`, "builder"));
    }
    for (let i = 0; i < 240; i += 1) {
      const res = await call(app, env, "/v1/cards", { token: identities[i % 3]!.token });
      expect(res.status, `request ${i + 1}`).toBe(200);
    }
    const limited = await call(app, env, "/v1/cards", { token: identities[3]!.token });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await limited.json()).toEqual({
      error: { code: "rate_limited", message: "Too many requests" },
    });
  });

  it("does not limit health checks or spend a handle's budget on bad tokens", async () => {
    const { db, env } = createTestContext();
    env.RATE_LIMIT_PER_MIN = "1";
    const a = await seedIdentity(db, "@a", "builder");
    for (let i = 0; i < 5; i += 1) {
      expect((await call(app, env, "/health")).status).toBe(200);
      expect((await call(app, env, "/v1/cards", { token: "not-a-real-token" })).status).toBe(401);
    }
    expect((await call(app, env, "/v1/cards", { token: a.token })).status).toBe(200);
  });

  it("stops charging the shared workspace bucket once a noisy handle hits its per-handle limit", async () => {
    const { db, env } = createTestContext();
    env.RATE_LIMIT_PER_MIN = "100";
    const noisy = await seedIdentity(db, "@noisy", "builder");
    const owner = await seedIdentity(db, "@owner", "owner");
    for (let i = 0; i < 250; i += 1) {
      const res = await call(app, env, "/v1/cards", { token: noisy.token });
      expect(res.status, `request ${i + 1}`).toBe(i < 100 ? 200 : 429);
    }
    expect((await call(app, env, "/v1/cards", { token: owner.token })).status).toBe(200);
  });

  it("exempts owner device revocation from an exhausted shared workspace bucket", async () => {
    const { db, env } = createTestContext();
    env.RATE_LIMIT_PER_MIN = "100";
    const owner = await seedIdentity(db, "@owner", "owner");
    const handles = [];
    for (let i = 0; i < 4; i += 1) {
      handles.push(await seedIdentity(db, `@h${i}`, "builder"));
    }
    for (let i = 0; i < 240; i += 1) {
      expect((await call(app, env, "/v1/cards", { token: handles[i % 3]!.token })).status).toBe(200);
    }
    expect((await call(app, env, "/v1/cards", { token: handles[3]!.token })).status).toBe(429);
    const ownerRow = db.one<{ id: string }>("SELECT id FROM identities WHERE handle = '@owner'")!;
    const now = new Date().toISOString();
    db.db
      .prepare(
        `INSERT INTO devices
           (id, workspace_id, owner_identity_id, device_name, machine_id, os, arch, handle,
            token_hash, ops_secret_salt, connected_agents, last_seen_at, created_at, updated_at, revoked_at)
         VALUES ('dev_rl', 'workspace', ?, 'Rate Laptop', 'machine-rl', '', '', '@rl-laptop',
                 ?, 'salt', '[]', NULL, ?, ?, NULL)`,
      )
      .run(ownerRow.id, "a".repeat(64), now, now);
    const revoke = await call(app, env, "/v1/devices/dev_rl/revoke", {
      method: "POST",
      token: owner.token,
    });
    expect(revoke.status).toBe(200);
  });
});
