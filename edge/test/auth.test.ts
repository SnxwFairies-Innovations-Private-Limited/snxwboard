import { afterEach, describe, expect, it } from "vitest";
import { app } from "../src/index";
import { clearJwksCache, constantTimeEqual, sha256Hex } from "../src/auth";
import { call, createTestContext, seedIdentity } from "./harness";
import type { Env } from "../src/types";

const encoder = new TextEncoder();

function base64UrlEncode(input: Uint8Array | string): string {
  const bytes = typeof input === "string" ? encoder.encode(input) : input;
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function generateRsaKeyPair(kid: string): Promise<{
  privateKey: CryptoKey;
  publicJwk: JsonWebKey & { kid: string; alg: string; use: string };
}> {
  const pair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
  return {
    privateKey: pair.privateKey,
    publicJwk: { ...jwk, kid, alg: "RS256", use: "sig" },
  };
}

async function signJwt(
  header: unknown,
  payload: unknown,
  privateKey: CryptoKey,
): Promise<string> {
  const head = base64UrlEncode(JSON.stringify(header));
  const body = base64UrlEncode(JSON.stringify(payload));
  const signingInput = encoder.encode(`${head}.${body}`);
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", privateKey, signingInput);
  return `${head}.${body}.${base64UrlEncode(new Uint8Array(sig))}`;
}

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearJwksCache();
});

describe("auth", () => {
  it("fails closed with 401 on every /v1 and /mcp route without credentials", async () => {
    const { env } = createTestContext();
    const routes: Array<{ method: string; path: string; body?: unknown }> = [
      { method: "POST", path: "/v1/messages", body: { from_handle: "@a", to_handle: "@b", body: "x" } },
      { method: "POST", path: "/v1/messages/msg_1/ack", body: { status: "done" } },
      { method: "POST", path: "/v1/presence", body: { machine_id: "m1", status: "online" } },
      { method: "GET", path: "/v1/presence" },
      { method: "GET", path: "/v1/cards" },
      { method: "POST", path: "/v1/cards", body: { title: "x" } },
      { method: "POST", path: "/v1/cards/card_1/decision", body: { action: "approve" } },
      { method: "GET", path: "/v1/standards" },
      { method: "POST", path: "/v1/standards", body: { title: "x", body: "y" } },
      { method: "GET", path: "/v1/schedules" },
      { method: "POST", path: "/v1/schedules", body: { cron: "* * * * *", to_handle: "@a", body: "x" } },
      { method: "DELETE", path: "/v1/schedules/sch_1" },
      { method: "POST", path: "/v1/identities", body: { handle: "@x", role: "builder" } },
      { method: "PATCH", path: "/v1/identities/@x", body: { role: "observer" } },
      { method: "GET", path: "/v1/inbox/stream?handle=@a" },
      { method: "POST", path: "/v1/ops/events", body: { type: "deploy" } },
      { method: "POST", path: "/mcp", body: { jsonrpc: "2.0", id: 1, method: "ping" } },
      { method: "GET", path: "/mcp" },
      { method: "POST", path: "/mcp/extra", body: {} },
    ];

    for (const route of routes) {
      const response = await call(app, env, route.path, {
        method: route.method,
        body: route.body,
      });
      expect(response.status, `${route.method} ${route.path}`).toBe(401);
    }
  });

  it("rejects a request with no credential", async () => {
    const { env } = createTestContext();
    const response = await call(app, env, "/v1/cards");
    expect(response.status).toBe(401);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe("unauthorized");
  });

  it("rejects a malformed Authorization header", async () => {
    const { env } = createTestContext();
    const response = await call(app, env, "/v1/cards", {
      headers: { authorization: "Basic abc" },
    });
    expect(response.status).toBe(401);
  });

  it("rejects an unknown bearer token", async () => {
    const { env, db } = createTestContext();
    await seedIdentity(db, "@nobody", "observer");
    const response = await call(app, env, "/v1/cards", { token: "definitely-not-a-token" });
    expect(response.status).toBe(401);
  });

  it("accepts a hashed identity token, compares hashes in constant time, and never returns the token or its hash", async () => {
    const { env, db } = createTestContext();
    const agent = await seedIdentity(db, "@agent", "builder");
    const hash = await sha256Hex(agent.token);

    expect(constantTimeEqual(hash, hash)).toBe(true);
    expect(constantTimeEqual(hash, `${hash.slice(0, -1)}${hash.endsWith("0") ? "1" : "0"}`)).toBe(false);
    expect(constantTimeEqual(hash, hash.slice(0, 32))).toBe(false);
    expect(constantTimeEqual("", "")).toBe(true);

    const stored = db.one<{ token_hash: string }>(
      "SELECT token_hash FROM identities WHERE handle = ?",
      "@agent",
    );
    expect(stored?.token_hash).toBe(hash);

    const response = await call(app, env, "/v1/cards", { token: agent.token });
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain(agent.token);
    expect(text).not.toContain(hash);
    const body = JSON.parse(text) as { cards: unknown[] };
    expect(body.cards).toEqual([]);
  });

  it("rejects an unknown short bearer token", async () => {
    const { env } = createTestContext();
    const response = await call(app, env, "/v1/cards", { token: "short" });
    expect(response.status).toBe(401);
  });

  it("rejects an unverifiable Access JWT when Access is not configured", async () => {
    const { env } = createTestContext();
    const response = await call(app, env, "/v1/cards", {
      headers: { "cf-access-jwt-assertion": "header.payload.signature" },
    });
    expect(response.status).toBe(401);
  });

  it("rejects a self-asserted speaker handle", async () => {
    const { env, db } = createTestContext();
    const agent = await seedIdentity(db, "@agent", "builder");
    const response = await call(app, env, "/v1/messages", {
      method: "POST",
      token: agent.token,
      body: { from_handle: "@someone-else", to_handle: "@agent", body: "spoof" },
    });
    expect(response.status).toBe(403);
  });

  it("fetches Access keys with a redirect mode Workers supports and refuses a redirected reply", async () => {
    const { env, db } = createTestContext();
    await seedIdentity(db, "@owner", "owner", undefined, "owner@example.com");
    const key = await generateRsaKeyPair("kid-redirect");
    const configured = { ...env, CF_ACCESS_TEAM_DOMAIN: "team.example.com", CF_ACCESS_AUD: "aud" } as Env;
    const jwt = await signJwt(
      { alg: "RS256", kid: "kid-redirect" },
      {
        iss: "https://team.example.com",
        aud: "aud",
        exp: Math.floor(Date.now() / 1000) + 300,
        email: "owner@example.com",
      },
      key.privateKey,
    );
    let status = 302;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.redirect !== "manual") throw new TypeError("Invalid redirect value");
      return new Response(JSON.stringify({ keys: [key.publicJwk] }), { status });
    }) as typeof fetch;
    const request = () => call(app, configured, "/v1/cards", { headers: { "cf-access-jwt-assertion": jwt } });

    expect((await request()).status).toBe(401);
    status = 200;
    expect((await request()).status).toBe(200);
  });

  it("signs verified staging visitors in as the synthetic owner, and only in staging", async () => {
    const { env, db } = createTestContext();
    await seedIdentity(db, "@snxwbox-owner", "owner");
    await seedIdentity(db, "@member", "observer", undefined, "member@example.com");
    const key = await generateRsaKeyPair("kid-staging");
    const other = await generateRsaKeyPair("kid-staging");
    globalThis.fetch = (async () => Response.json({ keys: [key.publicJwk] })) as unknown as typeof fetch;
    const production = { ...env, CF_ACCESS_TEAM_DOMAIN: "team.example.com", CF_ACCESS_AUD: "aud" } as Env;
    const staging = {
      ...production,
      SNXWBOX_ENV: "staging",
      APP_ENV: "staging",
      SANDBOX_MODE: "true",
      SNXWBOX_BUCKET: {},
      SANDBOX_CALLBACK_URL: "https://snxwbox-api.example.com/callback",
      CORS_ALLOWED_ORIGINS: "https://snxwbox.example.com",
    } as Env;
    const claims = { iss: "https://team.example.com", aud: ["aud"], exp: Math.floor(Date.now() / 1000) + 300 };
    const request = async (target: Env, extra: Record<string, unknown>, signer = key) => {
      const jwt = await signJwt({ alg: "RS256", kid: "kid-staging" }, { ...claims, ...extra }, signer.privateKey);
      return call(app, target, "/v1/inbox/stream?handle=@someone", {
        headers: { "cf-access-jwt-assertion": jwt },
      });
    };

    for (const visitor of [{ common_name: "probe.access" }, { email: "visitor@example.com" }]) {
      const allowed = await request(staging, visitor);
      expect(allowed.status).toBe(200);
      await allowed.body?.cancel();
      expect((await request(production, visitor)).status).toBe(401);
      expect((await request(staging, visitor, other)).status).toBe(401);
      expect((await request(staging, { ...visitor, aud: ["other"] })).status).toBe(401);
    }
    expect((await request(staging, { email: "member@example.com" })).status).toBe(403);
    expect((await call(app, staging, "/v1/cards")).status).toBe(401);
  });

  it("verifies Cloudflare Access JWT signature, iss, aud, exp, nbf and fails closed on misconfiguration or malformed claims", async () => {
    const { env, db } = createTestContext();
    await seedIdentity(db, "@owner", "owner", undefined, "owner@example.com");

    const primary = await generateRsaKeyPair("kid-primary");
    const wrongKey = await generateRsaKeyPair("kid-wrong");
    const rotated = await generateRsaKeyPair("kid-rotated");

    let activeKeys: JsonWebKey[] = [primary.publicJwk];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://team.example.com/cdn-cgi/access/certs") {
        return new Response(JSON.stringify({ keys: activeKeys }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`unexpected fetch to ${url}`);
    }) as typeof fetch;

    const configuredEnv: Env = {
      ...env,
      CF_ACCESS_TEAM_DOMAIN: "https://team.example.com",
      CF_ACCESS_AUD: "aud-tag-example",
    };
    const now = Math.floor(Date.now() / 1000);
    const validClaims = {
      iss: "https://team.example.com",
      aud: ["aud-tag-example"],
      exp: now + 300,
      nbf: now - 10,
      email: "Owner@Example.com",
    };

    const validJwt = await signJwt({ alg: "RS256", kid: "kid-primary" }, validClaims, primary.privateKey);
    const ok = await call(app, configuredEnv, "/v1/cards", {
      headers: { "cf-access-jwt-assertion": validJwt },
    });
    expect(ok.status).toBe(200);

    for (const badEnv of [
      { ...env, CF_ACCESS_TEAM_DOMAIN: "https://team.example.com", CF_ACCESS_AUD: undefined },
      { ...env, CF_ACCESS_TEAM_DOMAIN: undefined, CF_ACCESS_AUD: "aud-tag-example" },
      { ...env, CF_ACCESS_TEAM_DOMAIN: "http://team.example.com", CF_ACCESS_AUD: "aud-tag-example" },
      { ...env, CF_ACCESS_TEAM_DOMAIN: "https://user:pass@team.example.com", CF_ACCESS_AUD: "aud-tag-example" },
    ]) {
      const res = await call(app, badEnv, "/v1/cards", {
        headers: { "cf-access-jwt-assertion": validJwt },
      });
      expect(res.status).toBe(401);
    }

    const badSig = await signJwt({ alg: "RS256", kid: "kid-primary" }, validClaims, wrongKey.privateKey);
    expect(
      (await call(app, configuredEnv, "/v1/cards", { headers: { "cf-access-jwt-assertion": badSig } })).status,
    ).toBe(401);

    const badAlg = await signJwt({ alg: "HS256", kid: "kid-primary" }, validClaims, primary.privateKey);
    expect(
      (await call(app, configuredEnv, "/v1/cards", { headers: { "cf-access-jwt-assertion": badAlg } })).status,
    ).toBe(401);

    const badIss = await signJwt(
      { alg: "RS256", kid: "kid-primary" },
      { ...validClaims, iss: "https://evil.example.com" },
      primary.privateKey,
    );
    expect(
      (await call(app, configuredEnv, "/v1/cards", { headers: { "cf-access-jwt-assertion": badIss } })).status,
    ).toBe(401);

    const badAud = await signJwt(
      { alg: "RS256", kid: "kid-primary" },
      { ...validClaims, aud: ["other-aud"] },
      primary.privateKey,
    );
    expect(
      (await call(app, configuredEnv, "/v1/cards", { headers: { "cf-access-jwt-assertion": badAud } })).status,
    ).toBe(401);

    const expired = await signJwt(
      { alg: "RS256", kid: "kid-primary" },
      { ...validClaims, exp: now - 60 },
      primary.privateKey,
    );
    expect(
      (await call(app, configuredEnv, "/v1/cards", { headers: { "cf-access-jwt-assertion": expired } })).status,
    ).toBe(401);

    const futureNbf = await signJwt(
      { alg: "RS256", kid: "kid-primary" },
      { ...validClaims, nbf: now + 120 },
      primary.privateKey,
    );
    expect(
      (await call(app, configuredEnv, "/v1/cards", { headers: { "cf-access-jwt-assertion": futureNbf } })).status,
    ).toBe(401);

    const stringNbf = await signJwt(
      { alg: "RS256", kid: "kid-primary" },
      { ...validClaims, nbf: String(now + 9999) },
      primary.privateKey,
    );
    expect(
      (await call(app, configuredEnv, "/v1/cards", { headers: { "cf-access-jwt-assertion": stringNbf } })).status,
    ).toBe(401);

    const nullJwt = `${base64UrlEncode("null")}.${base64UrlEncode("null")}.${base64UrlEncode("sig")}`;
    expect(
      (await call(app, configuredEnv, "/v1/cards", { headers: { "cf-access-jwt-assertion": nullJwt } })).status,
    ).toBe(401);

    const numericIss = await signJwt(
      { alg: "RS256", kid: "kid-primary" },
      { ...validClaims, iss: 12345 },
      primary.privateKey,
    );
    expect(
      (await call(app, configuredEnv, "/v1/cards", { headers: { "cf-access-jwt-assertion": numericIss } })).status,
    ).toBe(401);

    const unknownEmail = await signJwt(
      { alg: "RS256", kid: "kid-primary" },
      { ...validClaims, email: "stranger@example.com" },
      primary.privateKey,
    );
    expect(
      (await call(app, configuredEnv, "/v1/cards", { headers: { "cf-access-jwt-assertion": unknownEmail } })).status,
    ).toBe(401);

    activeKeys = [rotated.publicJwk];
    const rotatedJwt = await signJwt({ alg: "RS256", kid: "kid-rotated" }, validClaims, rotated.privateKey);
    const rotatedRes = await call(app, configuredEnv, "/v1/cards", {
      headers: { "cf-access-jwt-assertion": rotatedJwt },
    });
    expect(rotatedRes.status).toBe(200);
  });

  it("matches unverified default-workspace email for Cloudflare Access but never unverified other-workspace email", async () => {
    const { env, db } = createTestContext();
    const key = await generateRsaKeyPair("kid-access-email");
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://team.example.com/cdn-cgi/access/certs") {
        return Response.json({ keys: [key.publicJwk] });
      }
      throw new Error(`unexpected fetch ${url}`);
    }) as typeof fetch;
    const configuredEnv: Env = {
      ...env,
      CF_ACCESS_TEAM_DOMAIN: "https://team.example.com",
      CF_ACCESS_AUD: "aud-access-email",
    };
    const now = new Date().toISOString();
    db.db
      .prepare(
        `INSERT INTO workspaces (id, slug, name, sandbox_enabled, created_at, updated_at)
         VALUES ('ws_attacker', 'attacker', 'Attacker', 0, ?, ?)`,
      )
      .run(now, now);
    db.db
      .prepare(
        `INSERT INTO identities (id, handle, email, role, workspace_id, email_verified_at, created_at, updated_at)
         VALUES ('idn_default_unverified', '@default-unverified', 'default-unverified@example.com', 'owner', 'workspace', NULL, ?, ?)`,
      )
      .run(now, now);
    db.db
      .prepare(
        `INSERT INTO identities (id, handle, email, role, workspace_id, email_verified_at, created_at, updated_at)
         VALUES ('idn_attacker_unverified', '@attacker-unverified', 'attacker-unverified@example.com', 'owner', 'ws_attacker', NULL, ?, ?)`,
      )
      .run(now, now);

    const claims = {
      iss: "https://team.example.com",
      aud: ["aud-access-email"],
      exp: Math.floor(Date.now() / 1000) + 300,
    };
    const defaultJwt = await signJwt(
      { alg: "RS256", kid: "kid-access-email" },
      { ...claims, email: "default-unverified@example.com" },
      key.privateKey,
    );
    const defaultRes = await call(app, configuredEnv, "/v1/cards", {
      headers: { "cf-access-jwt-assertion": defaultJwt },
    });
    expect(defaultRes.status).toBe(200);
    const me = await call(app, configuredEnv, "/v1/auth/me", {
      headers: { "cf-access-jwt-assertion": defaultJwt },
    });
    expect(await me.json()).toMatchObject({
      handle: "@default-unverified",
      workspace_id: "workspace",
      role: "owner",
      auth_method: "access",
    });

    const attackerJwt = await signJwt(
      { alg: "RS256", kid: "kid-access-email" },
      { ...claims, email: "attacker-unverified@example.com" },
      key.privateKey,
    );
    const attackerRes = await call(app, configuredEnv, "/v1/cards", {
      headers: { "cf-access-jwt-assertion": attackerJwt },
    });
    expect(attackerRes.status).toBe(401);
  });

  it("enforces CSRF for browser Access cookie sessions while allowing header-only Access JWT mutations", async () => {
    const { env, db } = createTestContext();
    const owner = await seedIdentity(db, "@owner", "owner", undefined, "owner@example.com");
    const key = await generateRsaKeyPair("kid-access-csrf");
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://team.example.com/cdn-cgi/access/certs") {
        return Response.json({ keys: [key.publicJwk] });
      }
      throw new Error(`unexpected fetch ${url}`);
    }) as typeof fetch;
    const configuredEnv: Env = {
      ...env,
      CF_ACCESS_TEAM_DOMAIN: "https://team.example.com",
      CF_ACCESS_AUD: "aud-access-csrf",
      CORS_ALLOWED_ORIGINS: "https://board.example.com",
    };
    const jwt = await signJwt(
      { alg: "RS256", kid: "kid-access-csrf" },
      {
        iss: "https://team.example.com",
        aud: ["aud-access-csrf"],
        exp: Math.floor(Date.now() / 1000) + 300,
        email: "owner@example.com",
      },
      key.privateKey,
    );
    const baseHeaders = { "cf-access-jwt-assertion": jwt };
    expect(owner.token).toBeTruthy();

    const headerOnly = await call(app, configuredEnv, "/v1/cards", {
      method: "POST",
      headers: baseHeaders,
      body: { title: "Header-only Access mutation" },
    });
    expect(headerOnly.status).toBe(200);

    const cookieNoOrigin = await call(app, configuredEnv, "/v1/cards", {
      method: "POST",
      headers: { ...baseHeaders, cookie: "CF_Authorization=dummy" },
      body: { title: "No origin" },
    });
    expect(cookieNoOrigin.status).toBe(403);
    expect(((await cookieNoOrigin.json()) as { error: { code: string } }).error.code).toBe(
      "csrf_origin_mismatch",
    );

    const cookieEvilOrigin = await call(app, configuredEnv, "/v1/cards", {
      method: "POST",
      headers: { ...baseHeaders, cookie: "CF_Authorization=dummy", origin: "https://evil.example.com" },
      body: { title: "Evil origin" },
    });
    expect(cookieEvilOrigin.status).toBe(403);

    const cookieNoCsrf = await call(app, configuredEnv, "/v1/cards", {
      method: "POST",
      headers: { ...baseHeaders, cookie: "CF_Authorization=dummy", origin: "https://board.example.com" },
      body: { title: "Missing csrf" },
    });
    expect(cookieNoCsrf.status).toBe(403);
    expect(((await cookieNoCsrf.json()) as { error: { code: string } }).error.code).toBe(
      "csrf_header_required",
    );

    const cookieValid = await call(app, configuredEnv, "/v1/cards", {
      method: "POST",
      headers: {
        ...baseHeaders,
        cookie: "CF_Authorization=dummy",
        origin: "https://board.example.com",
        "x-snxw-csrf": "1",
      },
      body: { title: "Valid browser Access mutation" },
    });
    expect(cookieValid.status).toBe(200);
  });
});
