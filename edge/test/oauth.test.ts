import { afterEach, describe, expect, it } from "vitest";
import { app } from "../src/index";
import { call, closeSse, createTestContext, readSse, seedIdentity } from "./harness";
import type { Env } from "../src/types";

function base64Url(value: string): string {
  return btoa(value).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function googleIdToken(email: string, aud: string, overrides: Record<string, unknown> = {}): string {
  const header = base64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64Url(
    JSON.stringify({
      iss: "https://accounts.google.com",
      aud,
      email,
      email_verified: true,
      exp: Math.floor(Date.now() / 1000) + 3600,
      ...overrides,
    }),
  );
  return `${header}.${payload}.signature`;
}

function cookiePair(setCookie: string | null, name: string): string | null {
  if (!setCookie) return null;
  for (const part of setCookie.split(/,(?=[^;,]+=)/)) {
    const pair = part.split(";")[0]?.trim() ?? "";
    if (pair.startsWith(`${name}=`)) return pair;
  }
  return null;
}

function oauthEnv(env: Env): Env {
  return {
    ...env,
    OWNER_EMAILS: "Owner@Example.com, teammate@example.com",
    SESSION_SECRET: "test-session-secret-not-real",
    GOOGLE_CLIENT_ID: "google-client-id",
    GOOGLE_CLIENT_SECRET: "google-client-secret",
    GITHUB_CLIENT_ID: "github-client-id",
    GITHUB_CLIENT_SECRET: "github-client-secret",
    WEB_APP_URL: "https://board.example.com",
  };
}

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("OAuth cookie sessions", () => {
  it("fails closed when OWNER_EMAILS or secrets are unset", async () => {
    const { env } = createTestContext();
    for (const path of ["/v1/auth/google/start", "/v1/auth/github/start"]) {
      const res = await call(app, env, path);
      expect(res.status).toBe(503);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe("oauth_not_configured");
    }
    const configured = { ...oauthEnv(env), OWNER_EMAILS: "" };
    expect((await call(app, configured, "/v1/auth/google/start")).status).toBe(503);
  });

  it("completes Google OAuth, issues a 30-day HttpOnly Secure cookie, and authenticates with it", async () => {
    const { env, db } = createTestContext();
    const configured = oauthEnv(env);

    const start = await call(app, configured, "/v1/auth/google/start?next=/documents");
    expect(start.status).toBe(302);
    const location = new URL(start.headers.get("location") ?? "");
    expect(location.origin).toBe("https://accounts.google.com");
    expect(location.searchParams.get("client_id")).toBe("google-client-id");
    expect(location.searchParams.get("redirect_uri")).toMatch(/\/v1\/auth\/google\/callback$/);
    const state = location.searchParams.get("state") ?? "";
    expect(state.length).toBeGreaterThan(16);
    const stateCookie = cookiePair(start.headers.get("set-cookie"), "snxw_oauth_state");
    expect(stateCookie).toBeTruthy();

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://oauth2.googleapis.com/token") {
        expect(String(init?.body)).toContain("code=test-code");
        return Response.json({
          access_token: "google-token",
          id_token: googleIdToken("owner@example.com", "google-client-id"),
        });
      }
      throw new Error(`unexpected fetch ${url}`);
    }) as typeof fetch;

    const callback = await call(
      app,
      configured,
      `/v1/auth/google/callback?code=test-code&state=${encodeURIComponent(state)}`,
      { headers: { cookie: stateCookie! } },
    );
    expect(callback.status).toBe(302);
    expect(callback.headers.get("location")).toBe("https://board.example.com/documents");
    const sessionCookie = cookiePair(callback.headers.get("set-cookie"), "snxw_session");
    expect(sessionCookie).toBeTruthy();
    const rawHeader = callback.headers.get("set-cookie") ?? "";
    expect(rawHeader).toContain("HttpOnly");
    expect(rawHeader).toContain("Secure");
    expect(rawHeader).toContain("SameSite=None");
    expect(rawHeader).toContain("Max-Age=2592000");

    const me = await call(app, configured, "/v1/auth/me", { headers: { cookie: sessionCookie! } });
    expect(me.status).toBe(200);
    const meBody = (await me.json()) as { authenticated: boolean; email: string; role: string; handle: string };
    expect(meBody).toMatchObject({ authenticated: true, email: "owner@example.com", role: "owner" });
    expect(meBody.handle).toBe("@owner");

    const cards = await call(app, configured, "/v1/cards", { headers: { cookie: sessionCookie! } });
    expect(cards.status).toBe(200);

    const stream = await call(app, configured, "/v1/inbox/stream", { headers: { cookie: sessionCookie! } });
    expect(stream.status).toBe(200);
    const sse = await readSse(stream, (text) => text.includes(":ok"));
    await closeSse(sse.reader);

    const ownerStream = await call(app, configured, "/v1/inbox/stream?handle=@laptop", { headers: { cookie: sessionCookie! } });
    expect(ownerStream.status).toBe(200);
    const ownerSse = await readSse(ownerStream, (text) => text.includes(":ok"));
    await closeSse(ownerSse.reader);

    const logout = await call(app, configured, "/v1/auth/logout", {
      method: "POST",
      headers: {
        cookie: sessionCookie!,
        origin: "https://board.example.com",
        "x-snxw-csrf": "1",
      },
    });
    expect(logout.status).toBe(200);
    expect(logout.headers.get("set-cookie")).toContain("Max-Age=0");
    expect(db.query("SELECT action FROM audit_events WHERE action = 'auth.oauth_login'")).toHaveLength(1);
  });

  it("rejects emails outside OWNER_EMAILS and invalid state", async () => {
    const { env, db } = createTestContext();
    const configured = oauthEnv(env);
    const start = await call(app, configured, "/v1/auth/google/start");
    const state = new URL(start.headers.get("location") ?? "").searchParams.get("state") ?? "";
    const stateCookie = cookiePair(start.headers.get("set-cookie"), "snxw_oauth_state")!;

    const badState = await call(app, configured, "/v1/auth/google/callback?code=x&state=wrong", {
      headers: { cookie: stateCookie },
    });
    expect(badState.status).toBe(400);

    globalThis.fetch = (async () =>
      Response.json({
        access_token: "google-token",
        id_token: googleIdToken("stranger@example.com", "google-client-id"),
      })) as typeof fetch;
    const denied = await call(
      app,
      configured,
      `/v1/auth/google/callback?code=test-code&state=${encodeURIComponent(state)}`,
      { headers: { cookie: stateCookie } },
    );
    expect(denied.status).toBe(403);
    expect(denied.headers.get("set-cookie") ?? "").not.toContain("snxw_session=");
    expect(db.query("SELECT * FROM identities")).toHaveLength(0);
  });

  it("completes GitHub OAuth using a verified primary email", async () => {
    const { env } = createTestContext();
    const configured = oauthEnv(env);
    const start = await call(app, configured, "/v1/auth/github/start");
    expect(start.status).toBe(302);
    const location = new URL(start.headers.get("location") ?? "");
    expect(location.origin).toBe("https://github.com");
    const state = location.searchParams.get("state") ?? "";
    const stateCookie = cookiePair(start.headers.get("set-cookie"), "snxw_oauth_state")!;

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://github.com/login/oauth/access_token") {
        return Response.json({ access_token: "gh-token" });
      }
      if (url === "https://api.github.com/user/emails") {
        return Response.json([
          { email: "other@example.com", primary: false, verified: true },
          { email: "teammate@example.com", primary: true, verified: true },
        ]);
      }
      throw new Error(`unexpected fetch ${url}`);
    }) as typeof fetch;

    const callback = await call(
      app,
      configured,
      `/v1/auth/github/callback?code=gh-code&state=${encodeURIComponent(state)}`,
      { headers: { cookie: stateCookie } },
    );
    expect(callback.status).toBe(302);
    const sessionCookie = cookiePair(callback.headers.get("set-cookie"), "snxw_session")!;
    const me = await call(app, configured, "/v1/auth/me", { headers: { cookie: sessionCookie } });
    expect(me.status).toBe(200);
    const body = (await me.json()) as { email: string; handle: string; role: string };
    expect(body.email).toBe("teammate@example.com");
    expect(body.handle).toBe("@teammate");
    expect(body.role).toBe("admin");
  });

  it("rejects Google tokens unless email_verified is exactly true", async () => {
    const { env, db } = createTestContext();
    const configured = oauthEnv(env);
    const overridesCases: Record<string, unknown>[] = [
      { email_verified: undefined },
      { email_verified: "false" },
      { email_verified: false },
    ];
    for (const overrides of overridesCases) {
      const start = await call(app, configured, "/v1/auth/google/start");
      const state = new URL(start.headers.get("location") ?? "").searchParams.get("state") ?? "";
      const stateCookie = cookiePair(start.headers.get("set-cookie"), "snxw_oauth_state")!;

      globalThis.fetch = (async () =>
        Response.json({
          access_token: "google-token",
          id_token: googleIdToken("owner@example.com", "google-client-id", overrides),
        })) as typeof fetch;
      const callback = await call(
        app,
        configured,
        `/v1/auth/google/callback?code=test-code&state=${encodeURIComponent(state)}`,
        { headers: { cookie: stateCookie } },
      );
      expect(callback.status).toBe(403);
      const body = (await callback.json()) as { error: { code: string } };
      expect(body.error.code).toBe("email_not_verified");
      expect(callback.headers.get("set-cookie") ?? "").not.toContain("snxw_session=");
    }
    expect(db.query("SELECT * FROM identities")).toHaveLength(0);
  });

  it("rejects GitHub sign-in without a verified email and never falls back to /user", async () => {
    const { env, db } = createTestContext();
    const configured = oauthEnv(env);
    const emailCases: unknown[] = [
      [{ email: "owner@example.com", primary: true, verified: false }],
      [{ email: "owner@example.com", primary: true }],
      [],
    ];
    for (const emails of emailCases) {
      const start = await call(app, configured, "/v1/auth/github/start");
      const state = new URL(start.headers.get("location") ?? "").searchParams.get("state") ?? "";
      const stateCookie = cookiePair(start.headers.get("set-cookie"), "snxw_oauth_state")!;
      const fetched: string[] = [];

      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        fetched.push(url);
        if (url === "https://github.com/login/oauth/access_token") {
          return Response.json({ access_token: "gh-token" });
        }
        if (url === "https://api.github.com/user/emails") {
          return Response.json(emails);
        }
        throw new Error(`unexpected fetch ${url}`);
      }) as typeof fetch;

      const callback = await call(
        app,
        configured,
        `/v1/auth/github/callback?code=gh-code&state=${encodeURIComponent(state)}`,
        { headers: { cookie: stateCookie } },
      );
      expect(callback.status).toBe(403);
      const body = (await callback.json()) as { error: { code: string } };
      expect(body.error.code).toBe("email_not_verified");
      expect(callback.headers.get("set-cookie") ?? "").not.toContain("snxw_session=");
      expect(fetched).not.toContain("https://api.github.com/user");
    }
    expect(db.query("SELECT * FROM identities")).toHaveLength(0);
  });

  it("rejects a mismatched OAuth state before exchanging the code", async () => {
    const { env } = createTestContext();
    const configured = oauthEnv(env);
    const start = await call(app, configured, "/v1/auth/google/start");
    const state = new URL(start.headers.get("location") ?? "").searchParams.get("state") ?? "";
    const stateCookie = cookiePair(start.headers.get("set-cookie"), "snxw_oauth_state")!;
    let fetched = false;
    globalThis.fetch = (async () => {
      fetched = true;
      throw new Error("fetch should not run");
    }) as typeof fetch;

    const callback = await call(
      app,
      configured,
      `/v1/auth/google/callback?code=test-code&state=${encodeURIComponent(`${state}mismatch`)}`,
      { headers: { cookie: stateCookie } },
    );
    expect(callback.status).toBe(400);
    const body = (await callback.json()) as { error: { code: string } };
    expect(body.error.code).toBe("invalid_state");
    expect(fetched).toBe(false);
  });

  it("keeps bearer token auth working for agents and denies builder stream access to another handle", async () => {
    const { env, db } = createTestContext();
    const owner = await seedIdentity(db, "@owner", "owner");
    const builder = await seedIdentity(db, "@builder", "builder");
    expect((await call(app, env, "/mcp", { method: "POST", token: owner.token, body: { jsonrpc: "2.0", id: 1, method: "ping" } })).status).toBe(200);
    const own = await call(app, env, "/v1/inbox/stream", { token: builder.token });
    expect(own.status).toBe(200);
    const ownRead = await readSse(own, (text) => text.includes(":ok"));
    await closeSse(ownRead.reader);
    const other = await call(app, env, "/v1/inbox/stream?handle=@owner", { token: builder.token });
    expect(other.status).toBe(403);
  });
});
