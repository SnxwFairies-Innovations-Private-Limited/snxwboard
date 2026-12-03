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

    // Stored record holds only the SHA-256 hash, never the plaintext token.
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

    // Valid RS256 JWT authenticates and maps email case-insensitively.
    const validJwt = await signJwt({ alg: "RS256", kid: "kid-primary" }, validClaims, primary.privateKey);
    const ok = await call(app, configuredEnv, "/v1/cards", {
      headers: { "cf-access-jwt-assertion": validJwt },
    });
    expect(ok.status).toBe(200);

    // Fails closed when partially configured or plaintext HTTP or URL with credentials.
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

    // Wrong signature (signed by another key with matching kid).
    const badSig = await signJwt({ alg: "RS256", kid: "kid-primary" }, validClaims, wrongKey.privateKey);
    expect(
      (await call(app, configuredEnv, "/v1/cards", { headers: { "cf-access-jwt-assertion": badSig } })).status,
    ).toBe(401);

    // Wrong alg.
    const badAlg = await signJwt({ alg: "HS256", kid: "kid-primary" }, validClaims, primary.privateKey);
    expect(
      (await call(app, configuredEnv, "/v1/cards", { headers: { "cf-access-jwt-assertion": badAlg } })).status,
    ).toBe(401);

    // Wrong iss.
    const badIss = await signJwt(
      { alg: "RS256", kid: "kid-primary" },
      { ...validClaims, iss: "https://evil.example.com" },
      primary.privateKey,
    );
    expect(
      (await call(app, configuredEnv, "/v1/cards", { headers: { "cf-access-jwt-assertion": badIss } })).status,
    ).toBe(401);

    // Wrong aud.
    const badAud = await signJwt(
      { alg: "RS256", kid: "kid-primary" },
      { ...validClaims, aud: ["other-aud"] },
      primary.privateKey,
    );
    expect(
      (await call(app, configuredEnv, "/v1/cards", { headers: { "cf-access-jwt-assertion": badAud } })).status,
    ).toBe(401);

    // Expired exp (beyond clock skew).
    const expired = await signJwt(
      { alg: "RS256", kid: "kid-primary" },
      { ...validClaims, exp: now - 60 },
      primary.privateKey,
    );
    expect(
      (await call(app, configuredEnv, "/v1/cards", { headers: { "cf-access-jwt-assertion": expired } })).status,
    ).toBe(401);

    // Future nbf (beyond clock skew).
    const futureNbf = await signJwt(
      { alg: "RS256", kid: "kid-primary" },
      { ...validClaims, nbf: now + 120 },
      primary.privateKey,
    );
    expect(
      (await call(app, configuredEnv, "/v1/cards", { headers: { "cf-access-jwt-assertion": futureNbf } })).status,
    ).toBe(401);

    // Non-number nbf must fail closed (401), never bypass nbf check.
    const stringNbf = await signJwt(
      { alg: "RS256", kid: "kid-primary" },
      { ...validClaims, nbf: String(now + 9999) },
      primary.privateKey,
    );
    expect(
      (await call(app, configuredEnv, "/v1/cards", { headers: { "cf-access-jwt-assertion": stringNbf } })).status,
    ).toBe(401);

    // Malformed JSON null header/payload and non-string iss must return 401, NOT 500.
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

    // Valid JWT for an email not registered in identities returns 401.
    const unknownEmail = await signJwt(
      { alg: "RS256", kid: "kid-primary" },
      { ...validClaims, email: "stranger@example.com" },
      primary.privateKey,
    );
    expect(
      (await call(app, configuredEnv, "/v1/cards", { headers: { "cf-access-jwt-assertion": unknownEmail } })).status,
    ).toBe(401);

    // Key rotation: when JWKS rotates to a new kid, verification refreshes and succeeds.
    activeKeys = [rotated.publicJwk];
    const rotatedJwt = await signJwt({ alg: "RS256", kid: "kid-rotated" }, validClaims, rotated.privateKey);
    const rotatedRes = await call(app, configuredEnv, "/v1/cards", {
      headers: { "cf-access-jwt-assertion": rotatedJwt },
    });
    expect(rotatedRes.status).toBe(200);
  });
});
