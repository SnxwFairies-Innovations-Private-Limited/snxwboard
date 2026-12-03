import { describe, expect, it } from "vitest";
import { app } from "../src/index";
import { parseAllowedOrigins } from "../src/cors";
import { call, closeSse, createTestContext, readSse, seedIdentity } from "./harness";

function corsHeaderNames(response: Response): string[] {
  const names: string[] = [];
  response.headers.forEach((_value, key) => {
    if (key.toLowerCase().startsWith("access-control-")) {
      names.push(key.toLowerCase());
    }
  });
  return names;
}

describe("cors", () => {
  it("emits strict CORS headers and Vary: Origin for an allowlisted origin", async () => {
    const { env, db } = createTestContext();
    env.CORS_ALLOWED_ORIGINS = "https://board.example.com, http://localhost:5173";
    const owner = await seedIdentity(db, "@owner", "owner");

    const res = await call(app, env, "/v1/cards", {
      token: owner.token,
      headers: { origin: "https://board.example.com" },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("https://board.example.com");
    expect(res.headers.get("access-control-allow-credentials")).toBe("true");
    expect(res.headers.get("vary")).toContain("Origin");

    // Also applies to Durable Object responses (presence + SSE stream) and 401 responses.
    const presenceRes = await call(app, env, "/v1/presence", {
      token: owner.token,
      headers: { origin: "http://localhost:5173" },
    });
    expect(presenceRes.status).toBe(200);
    expect(presenceRes.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
    expect(presenceRes.headers.get("access-control-allow-credentials")).toBe("true");
    expect(presenceRes.headers.get("vary")).toContain("Origin");

    const streamRes = await call(app, env, "/v1/inbox/stream?handle=@owner", {
      token: owner.token,
      headers: { origin: "http://localhost:5173" },
    });
    expect(streamRes.status).toBe(200);
    expect(streamRes.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
    expect(streamRes.headers.get("vary")).toContain("Origin");
    const sse = await readSse(streamRes, (text) => text.includes(":ok\n\n"));
    await closeSse(sse.reader);

    const unauthorized = await call(app, env, "/v1/cards", {
      headers: { origin: "https://board.example.com" },
    });
    expect(unauthorized.status).toBe(401);
    expect(unauthorized.headers.get("access-control-allow-origin")).toBe("https://board.example.com");
    expect(unauthorized.headers.get("vary")).toContain("Origin");
  });

  it("emits no CORS headers at all for origins not on the allowlist", async () => {
    const { env, db } = createTestContext();
    env.CORS_ALLOWED_ORIGINS = "https://board.example.com";
    const owner = await seedIdentity(db, "@owner", "owner");

    const res = await call(app, env, "/v1/cards", {
      token: owner.token,
      headers: { origin: "https://evil.example.com" },
    });
    expect(res.status).toBe(200);
    expect(corsHeaderNames(res)).toEqual([]);

    const health = await call(app, env, "/health", {
      headers: { origin: "https://evil.example.com" },
    });
    expect(health.status).toBe(200);
    expect(corsHeaderNames(health)).toEqual([]);

    // Prefix / subdomain tricks must not match.
    const subdomainTrick = await call(app, env, "/v1/cards", {
      token: owner.token,
      headers: { origin: "https://board.example.com.evil.example" },
    });
    expect(subdomainTrick.status).toBe(200);
    expect(corsHeaderNames(subdomainTrick)).toEqual([]);
  });

  it("handles OPTIONS preflight for allowed origins without auth and rejects disallowed preflight", async () => {
    const { env } = createTestContext();
    env.CORS_ALLOWED_ORIGINS = "https://board.example.com";

    const allowed = await call(app, env, "/v1/cards", {
      method: "OPTIONS",
      headers: {
        origin: "https://board.example.com",
        "access-control-request-method": "POST",
        "access-control-request-headers": "authorization, content-type",
      },
    });
    expect(allowed.status).toBe(204);
    expect(allowed.headers.get("access-control-allow-origin")).toBe("https://board.example.com");
    expect(allowed.headers.get("access-control-allow-credentials")).toBe("true");
    expect(allowed.headers.get("access-control-allow-methods")).toContain("POST");
    expect(allowed.headers.get("access-control-allow-methods")).toContain("DELETE");
    expect(allowed.headers.get("access-control-allow-headers")).toContain("Authorization");
    expect(allowed.headers.get("access-control-allow-headers")).toContain("Last-Event-ID");
    expect(allowed.headers.get("vary")).toContain("Origin");
    expect(allowed.headers.get("x-content-type-options")).toBe("nosniff");

    const disallowed = await call(app, env, "/v1/cards", {
      method: "OPTIONS",
      headers: {
        origin: "https://evil.example.com",
        "access-control-request-method": "POST",
      },
    });
    expect(disallowed.status).toBe(403);
    expect(corsHeaderNames(disallowed)).toEqual([]);
  });

  it("rejects wildcards and malformed entries in CORS_ALLOWED_ORIGINS and fails closed when unset", async () => {
    expect([...parseAllowedOrigins("*")]).toEqual([]);
    expect([...parseAllowedOrigins("https://*.example.com, ftp://example.com, https://ok.example.com/path")]).toEqual([]);
    expect([...parseAllowedOrigins("https://ok.example.com")]).toEqual(["https://ok.example.com"]);

    const { env, db } = createTestContext();
    const owner = await seedIdentity(db, "@owner", "owner");

    // Wildcard in config must never produce Access-Control-Allow-Origin: *
    env.CORS_ALLOWED_ORIGINS = "*";
    const wildcardRes = await call(app, env, "/v1/cards", {
      token: owner.token,
      headers: { origin: "https://any.example.com" },
    });
    expect(wildcardRes.status).toBe(200);
    expect(corsHeaderNames(wildcardRes)).toEqual([]);

    // Unset allowlist emits no CORS headers
    env.CORS_ALLOWED_ORIGINS = undefined;
    const unsetRes = await call(app, env, "/v1/cards", {
      token: owner.token,
      headers: { origin: "https://any.example.com" },
    });
    expect(unsetRes.status).toBe(200);
    expect(corsHeaderNames(unsetRes)).toEqual([]);
  });
});
