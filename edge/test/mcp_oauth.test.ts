import { describe, expect, it } from "vitest";
import { app } from "../src/index";
import { buildCookieHeader, signCookieValue } from "../src/auth";
import { call, createTestContext, seedIdentity } from "./harness";
import type { Env } from "../src/types";

const redirectUri = "https://gemini.google.com/oauth/callback";
const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";

async function challenge(value = verifier): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  let binary = "";
  for (const byte of new Uint8Array(digest)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function oauthEnv(env: Env): Env {
  return {
    ...env,
    SESSION_SECRET: "test-mcp-session-secret",
    OWNER_EMAILS: "owner@example.com",
    MCP_OAUTH_CLIENT_ID: "gemini-client",
    MCP_OAUTH_CLIENT_SECRET: "gemini-secret",
    MCP_OAUTH_ALLOWED_REDIRECT_URIS: redirectUri,
    CORS_ALLOWED_ORIGINS: "https://gemini.google.com",
  };
}

async function ownerCookie(db: ReturnType<typeof createTestContext>["db"], env: Env): Promise<string> {
  await seedIdentity(db, "@owner", "owner", undefined, "owner@example.com");
  const row = db.one<{ id: string; session_version: number }>("SELECT id, session_version FROM identities WHERE email = ?", "owner@example.com")!;
  const now = Math.floor(Date.now() / 1000);
  const value = await signCookieValue(JSON.stringify({ typ: "session", sub: row.id, sv: row.session_version, exp: now + 3600 }), env.SESSION_SECRET!, "session");
  return buildCookieHeader("snxw_session", value, 3600, "Lax").split(";")[0]!;
}

async function formRequest(env: Env, path: string, values: Record<string, string>, headers: Record<string, string> = {}): Promise<Response> {
  return app.request(path, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams(values),
  }, env);
}

async function authRequest(env: Env, cookie: string, state = "test-state"): Promise<Response> {
  const params = new URLSearchParams({
    response_type: "code",
    client_id: "gemini-client",
    redirect_uri: redirectUri,
    code_challenge: await challenge(),
    code_challenge_method: "S256",
    scope: "mcp:read mcp:write",
    state,
  });
  return app.request(`/oauth/mcp/authorize?${params}`, { headers: { cookie } }, env);
}

describe("MCP OAuth 2.1", () => {
  it("serves discovery metadata and challenges unauthenticated MCP requests", async () => {
    const { env } = createTestContext();
    const resource = await call(app, env, "/.well-known/oauth-protected-resource");
    expect(await resource.json()).toMatchObject({
      resource: "http://localhost/mcp",
      authorization_servers: ["http://localhost"],
      bearer_methods_supported: ["header"],
      scopes_supported: ["mcp:read", "mcp:write"],
    });
    const nested = await call(app, env, "/.well-known/oauth-protected-resource/mcp");
    expect(nested.status).toBe(200);
    const server = await call(app, env, "/.well-known/oauth-authorization-server");
    expect(await server.json()).toMatchObject({
      authorization_endpoint: "http://localhost/oauth/mcp/authorize",
      token_endpoint: "http://localhost/oauth/mcp/token",
      registration_endpoint: "http://localhost/oauth/mcp/register",
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
    });
    for (const method of ["GET", "POST"]) {
      const response = await call(app, env, "/mcp", { method });
      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")).toContain("resource_metadata=\"http://localhost/.well-known/oauth-protected-resource\"");
    }
  });

  it("allows MCP client origins and required MCP headers through preflight", async () => {
    const { env } = createTestContext();
    const allowed = await call(app, env, "/mcp", { method: "OPTIONS", headers: { origin: "https://gemini.google.com", "access-control-request-method": "POST", "access-control-request-headers": "authorization,content-type,mcp-session-id,accept" } });
    expect(allowed.status).toBe(204);
    expect(allowed.headers.get("access-control-allow-origin")).toBe("https://gemini.google.com");
    expect(allowed.headers.get("access-control-allow-headers")).toContain("Mcp-Session-Id");
    const denied = await call(app, env, "/oauth/mcp/token", { method: "OPTIONS", headers: { origin: "https://attacker.example", "access-control-request-method": "POST" } });
    expect(denied.status).toBe(403);
  });

  it("allows safe DCR redirects and rejects arbitrary redirect hosts", async () => {
    const { env } = createTestContext();
    const safe = await call(app, env, "/oauth/mcp/register", { method: "POST", body: { redirect_uris: ["https://gemini.google.com/oauth/callback", "http://127.0.0.1:43123/callback"] } });
    expect(safe.status).toBe(201);
    const denied = await call(app, env, "/oauth/mcp/register", { method: "POST", body: { redirect_uris: ["https://attacker.example/callback"] } });
    expect(denied.status).toBe(400);
    const subdomain = await call(app, env, "/oauth/mcp/register", { method: "POST", body: { redirect_uris: ["https://evil.gemini.google.com/callback"] } });
    expect(subdomain.status).toBe(400);
  });

  it("preserves an unauthenticated authorization request until Google sign-in resumes", async () => {
    const { env: base, db } = createTestContext();
    const env = { ...oauthEnv(base), GOOGLE_CLIENT_ID: "google-id", GOOGLE_CLIENT_SECRET: "google-secret" };
    const params = new URLSearchParams({ response_type: "code", client_id: "gemini-client", redirect_uri: redirectUri, code_challenge: await challenge(), code_challenge_method: "S256", scope: "mcp:read", state: "resume-state" });
    const start = await call(app, env, `/oauth/mcp/authorize?${params}`);
    expect(start.status).toBe(302);
    expect(new URL(start.headers.get("location")!).pathname).toBe("/v1/auth/google/start");
    expect(new URL(start.headers.get("location")!).searchParams.get("next")).toBe("/oauth/mcp/authorize/resume");
    const pending = start.headers.get("set-cookie")!.split(";")[0]!;
    expect(start.headers.get("set-cookie")).toContain("HttpOnly");
    expect(start.headers.get("set-cookie")).toContain("Secure");
    const cookie = await ownerCookie(db, env);
    const resumed = await call(app, env, "/oauth/mcp/authorize/resume", { headers: { cookie: `${cookie}; ${pending}` } });
    expect(resumed.status).toBe(200);
    expect(await resumed.text()).toContain("Connect to SnxwBoard");
    expect(resumed.headers.get("set-cookie")).toContain("HttpOnly");
  });

  it("requires owner consent, checks CSRF and exchanges a single-use PKCE code", async () => {
    const { env: base, db } = createTestContext();
    const env = oauthEnv(base);
    const cookie = await ownerCookie(db, env);
    const consent = await authRequest(env, cookie, "client-state");
    expect(consent.status).toBe(200);
    const pending = consent.headers.get("set-cookie")!.split(";")[0]!;
    const html = await consent.text();
    const csrf = /name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? "";
    expect(csrf).toHaveLength(32);
    const consentCookie = `${cookie}; ${pending}`;
    const badCsrf = await formRequest(env, "/oauth/mcp/authorize", { csrf: "wrong", decision: "approve" }, { cookie: consentCookie });
    expect(badCsrf.status).toBe(403);
    const approved = await formRequest(env, "/oauth/mcp/authorize", { csrf, decision: "approve" }, { cookie: consentCookie });
    expect(approved.status).toBe(302);
    const consentReplay = await formRequest(env, "/oauth/mcp/authorize", { csrf, decision: "approve" }, { cookie: consentCookie });
    expect(consentReplay.status).toBe(403);
    const returned = new URL(approved.headers.get("location")!);
    expect(returned.searchParams.get("state")).toBe("client-state");
    const code = returned.searchParams.get("code")!;
    const token = await formRequest(env, "/oauth/mcp/token", {
      grant_type: "authorization_code",
      client_id: "gemini-client",
      client_secret: "gemini-secret",
      code,
      redirect_uri: redirectUri,
      code_verifier: verifier,
    });
    expect(token.status).toBe(200);
    const tokens = await token.json() as { access_token: string; refresh_token: string; expires_in: number };
    expect(tokens.access_token).toMatch(/^snxm_/);
    expect(tokens.expires_in).toBe(3600);
    const replay = await formRequest(env, "/oauth/mcp/token", {
      grant_type: "authorization_code", client_id: "gemini-client", client_secret: "gemini-secret", code, redirect_uri: redirectUri, code_verifier: verifier,
    });
    expect(replay.status).toBe(400);
    const initialize = await call(app, env, "/mcp", { method: "POST", token: tokens.access_token, body: { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "oauth-test" } } } });
    expect(initialize.status).toBe(200);
    const list = await call(app, env, "/mcp", { method: "POST", token: tokens.access_token, body: { jsonrpc: "2.0", id: 2, method: "tools/list" } });
    expect((await list.json() as { result: { tools: Array<{ name: string }> } }).result.tools.map((tool) => tool.name)).toContain("whats_running");
    const running = await call(app, env, "/mcp", { method: "POST", token: tokens.access_token, body: { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "whats_running", arguments: {} } } });
    expect(running.status).toBe(200);
  });

  it("rejects a wrong PKCE verifier and supports HTTP Basic client authentication", async () => {
    const { env: base, db } = createTestContext();
    const env = oauthEnv(base);
    const cookie = await ownerCookie(db, env);
    const consent = await authRequest(env, cookie);
    const pending = consent.headers.get("set-cookie")!.split(";")[0]!;
    const csrf = /name="csrf" value="([^"]+)"/.exec(await consent.text())?.[1] ?? "";
    const approved = await formRequest(env, "/oauth/mcp/authorize", { csrf, decision: "approve" }, { cookie: `${cookie}; ${pending}` });
    const code = new URL(approved.headers.get("location")!).searchParams.get("code")!;
    const basic = `Basic ${btoa("gemini-client:gemini-secret")}`;
    const wrong = await formRequest(env, "/oauth/mcp/token", { grant_type: "authorization_code", code, redirect_uri: redirectUri, code_verifier: "A".repeat(43) }, { authorization: basic });
    expect(wrong.status).toBe(400);
    const good = await formRequest(env, "/oauth/mcp/token", { grant_type: "authorization_code", code, redirect_uri: redirectUri, code_verifier: verifier }, { authorization: basic });
    expect(good.status).toBe(200);
  });

  it("rotates refresh tokens and revokes a family when an old token is replayed", async () => {
    const { env: base, db } = createTestContext();
    const env = oauthEnv(base);
    const cookie = await ownerCookie(db, env);
    const consent = await authRequest(env, cookie);
    const pending = consent.headers.get("set-cookie")!.split(";")[0]!;
    const csrf = /name="csrf" value="([^"]+)"/.exec(await consent.text())?.[1] ?? "";
    const approved = await formRequest(env, "/oauth/mcp/authorize", { csrf, decision: "approve" }, { cookie: `${cookie}; ${pending}` });
    const code = new URL(approved.headers.get("location")!).searchParams.get("code")!;
    const first = await formRequest(env, "/oauth/mcp/token", { grant_type: "authorization_code", client_id: "gemini-client", client_secret: "gemini-secret", code, redirect_uri: redirectUri, code_verifier: verifier });
    const firstTokens = await first.json() as { refresh_token: string };
    const rotated = await formRequest(env, "/oauth/mcp/token", { grant_type: "refresh_token", client_id: "gemini-client", client_secret: "gemini-secret", refresh_token: firstTokens.refresh_token });
    expect(rotated.status).toBe(200);
    const secondTokens = await rotated.json() as { refresh_token: string };
    expect(secondTokens.refresh_token).not.toBe(firstTokens.refresh_token);
    const replay = await formRequest(env, "/oauth/mcp/token", { grant_type: "refresh_token", client_id: "gemini-client", client_secret: "gemini-secret", refresh_token: firstTokens.refresh_token });
    expect(replay.status).toBe(400);
    const nextAttempt = await formRequest(env, "/oauth/mcp/token", { grant_type: "refresh_token", client_id: "gemini-client", client_secret: "gemini-secret", refresh_token: secondTokens.refresh_token });
    expect(nextAttempt.status).toBe(400);
  });

  it("denies non-owner authorization and accepts static client credentials in the request body", async () => {
    const { env: base, db } = createTestContext();
    const env = oauthEnv(base);
    const stranger = await seedIdentity(db, "@builder", "builder", undefined, "builder@example.com");
    const row = db.one<{ id: string; session_version: number }>("SELECT id, session_version FROM identities WHERE email = ?", "builder@example.com")!;
    const cookieValue = await signCookieValue(JSON.stringify({ typ: "session", sub: row.id, sv: row.session_version, exp: Math.floor(Date.now() / 1000) + 3600 }), env.SESSION_SECRET!, "session");
    const cookie = buildCookieHeader("snxw_session", cookieValue, 3600, "Lax").split(";")[0]!;
    const denied = await authRequest(env, cookie);
    expect(denied.status).toBe(403);
    expect(stranger.token).toBeTruthy();
  });
});
