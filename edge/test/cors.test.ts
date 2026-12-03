import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { app } from "../src/index";
import { corsMiddleware, parseAllowedOrigins } from "../src/cors";
import type { AppEnv } from "../src/types";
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

  it("handles routes returning a Response with immutable headers without mutating or buffering", async () => {
    const { env } = createTestContext();
    env.CORS_ALLOWED_ORIGINS = "https://board.example.com";

    function freezeHeaders(res: Response): Response {
      const immutableError = () => {
        throw new TypeError("Can't modify immutable headers.");
      };
      Object.defineProperty(res.headers, "set", { value: immutableError });
      Object.defineProperty(res.headers, "append", { value: immutableError });
      Object.defineProperty(res.headers, "delete", { value: immutableError });
      return res;
    }

    let pushChunk: ((chunk: string) => void) | undefined;
    const isolated = new Hono<AppEnv>();
    isolated.use("*", corsMiddleware);
    isolated.get("/immutable-json", () =>
      freezeHeaders(
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json", vary: "Accept-Encoding" },
        }),
      ),
    );
    isolated.get("/immutable-stream", () => {
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(":ok\n\n"));
          pushChunk = (chunk: string) => controller.enqueue(encoder.encode(chunk));
        },
      });
      return freezeHeaders(
        new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
      );
    });

    const jsonRes = await call(isolated, env, "/immutable-json", {
      headers: { origin: "https://board.example.com" },
    });
    expect(jsonRes.status).toBe(200);
    expect(jsonRes.headers.get("access-control-allow-origin")).toBe("https://board.example.com");
    expect(jsonRes.headers.get("access-control-allow-credentials")).toBe("true");
    expect(jsonRes.headers.get("vary")).toContain("Accept-Encoding");
    expect(jsonRes.headers.get("vary")).toContain("Origin");
    expect(await jsonRes.json()).toEqual({ ok: true });

    // Streaming response with immutable headers must pass through without buffering.
    const streamRes = await call(isolated, env, "/immutable-stream", {
      headers: { origin: "https://board.example.com" },
    });
    expect(streamRes.status).toBe(200);
    expect(streamRes.headers.get("access-control-allow-origin")).toBe("https://board.example.com");
    expect(streamRes.headers.get("access-control-allow-credentials")).toBe("true");
    expect(streamRes.headers.get("vary")).toContain("Origin");

    const first = await readSse(streamRes, (text) => text.includes(":ok\n\n"));
    pushChunk?.("event: ping\ndata: live\n\n");
    const nextChunk = await first.reader.read();
    expect(new TextDecoder().decode(nextChunk.value)).toContain("data: live");
    await closeSse(first.reader);
  });

  it("streams /v1/inbox/stream with CORS headers for allowlisted origins and emits none for disallowed origins", async () => {
    const { env, db } = createTestContext();
    env.CORS_ALLOWED_ORIGINS = "https://board.example.com";
    const owner = await seedIdentity(db, "@owner", "owner");
    const builder = await seedIdentity(db, "@builder-1", "builder");

    const allowedStream = await call(app, env, "/v1/inbox/stream?handle=@owner", {
      token: owner.token,
      headers: { origin: "https://board.example.com" },
    });
    expect(allowedStream.status).toBe(200);
    expect(allowedStream.headers.get("access-control-allow-origin")).toBe("https://board.example.com");
    expect(allowedStream.headers.get("access-control-allow-credentials")).toBe("true");
    expect(allowedStream.headers.get("vary")).toContain("Origin");

    // Verify stream delivers initial keepalive and subsequent live message without buffering.
    const initial = await readSse(allowedStream, (text) => text.includes(":ok\n\n"));
    const postRes = await call(app, env, "/v1/messages", {
      method: "POST",
      token: builder.token,
      body: {
        from_handle: "@builder-1",
        to_handle: "@owner",
        body: "Live SSE frame over CORS",
      },
    });
    expect(postRes.status).toBe(200);

    const decoder = new TextDecoder();
    let liveText = "";
    const deadline = Date.now() + 2000;
    while (!liveText.includes("Live SSE frame over CORS") && Date.now() < deadline) {
      const chunk = await initial.reader.read();
      if (chunk.done) break;
      liveText += decoder.decode(chunk.value, { stream: true });
    }
    expect(liveText).toContain("event: message");
    expect(liveText).toContain("Live SSE frame over CORS");
    await closeSse(initial.reader);

    const disallowedStream = await call(app, env, "/v1/inbox/stream?handle=@owner", {
      token: owner.token,
      headers: { origin: "https://evil.example.com" },
    });
    expect(disallowedStream.status).toBe(200);
    expect(corsHeaderNames(disallowedStream)).toEqual([]);
    const disallowedRead = await readSse(disallowedStream, (text) => text.includes(":ok\n\n"));
    await closeSse(disallowedRead.reader);
  });
});
