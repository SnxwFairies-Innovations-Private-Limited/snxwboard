import type { MiddlewareHandler } from "hono";
import type { D1Database } from "@cloudflare/workers-types";
import type { AppEnv, Env, Identity, Role } from "./types";
import { ROLES } from "./types";
import { errorBody, isRecord } from "./http";

const encoder = new TextEncoder();
const ACCESS_CLOCK_SKEW_SECONDS = 30;
const JWKS_TTL_MS = 60 * 60 * 1000;
const JWKS_REFRESH_COOLDOWN_MS = 60 * 1000;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

/** SHA-256 of a bearer token, hex encoded. Tokens themselves are never stored. */
export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Constant-time string comparison over UTF-8 bytes. Iterates over the full
 * length of the expected value without early exit.
 */
export function constantTimeEqual(a: string, b: string): boolean {
  const aBytes = encoder.encode(a);
  const bBytes = encoder.encode(b);
  const len = Math.max(aBytes.byteLength, bBytes.byteLength);
  let diff = aBytes.byteLength ^ bBytes.byteLength;
  for (let i = 0; i < len; i += 1) {
    diff |= (aBytes[i] ?? 0) ^ (bBytes[i] ?? 0);
  }
  return diff === 0;
}

function parseBearer(header: string | null): string | null {
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match) return null;
  const token = match[1].trim();
  return token.length > 0 ? token : null;
}

interface IdentityRow {
  id: string;
  handle: string;
  email: string | null;
  role: string;
  machine_id: string | null;
  token_hash?: string | null;
}

function toIdentity(row: IdentityRow | null): Identity | null {
  if (!row) return null;
  if (!ROLES.includes(row.role as Role)) return null;
  return {
    id: row.id,
    handle: row.handle,
    email: row.email,
    role: row.role as Role,
    machine_id: row.machine_id,
  };
}

async function identityForToken(db: D1Database, token: string): Promise<Identity | null> {
  const hash = await sha256Hex(token);
  const row = await db
    .prepare("SELECT id, handle, email, role, machine_id, token_hash FROM identities WHERE token_hash = ?")
    .bind(hash)
    .first<IdentityRow>();
  const storedHash = typeof row?.token_hash === "string" ? row.token_hash : "";
  // Always run constant-time comparison over equal-length hash candidates; never expose token_hash.
  const matched = constantTimeEqual(storedHash || "0".repeat(64), hash) && storedHash.length === 64;
  if (!matched) return null;
  return toIdentity(row);
}

async function identityForEmail(db: D1Database, email: string): Promise<Identity | null> {
  const row = await db
    .prepare("SELECT id, handle, email, role, machine_id FROM identities WHERE email = ?")
    .bind(email.toLowerCase())
    .first<IdentityRow>();
  return toIdentity(row);
}

/**
 * Authenticates a request by bearer token (machine identities) or by a
 * Cloudflare Access JWT (human web sessions). Returns null for anything that is
 * missing, malformed, expired or unknown. Never returns or logs the credential.
 */
export async function authenticate(request: Request, env: Env): Promise<Identity | null> {
  const authorization = request.headers.get("authorization");
  const bearer = parseBearer(authorization);
  if (authorization !== null && bearer === null) return null;
  if (bearer) return identityForToken(env.DB, bearer);

  const accessJwt = request.headers.get("cf-access-jwt-assertion");
  if (!accessJwt) return null;
  const verified = await verifyAccessJwt(accessJwt, env);
  if (!verified) return null;
  return identityForEmail(env.DB, verified.email);
}

export const requireAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  const identity = await authenticate(c.req.raw, c.env);
  if (!identity) {
    return c.json(errorBody("unauthorized", "A valid bearer token or Access JWT is required"), 401);
  }
  c.set("identity", identity);
  await next();
};

export function isPrivileged(identity: Identity): boolean {
  return identity.role === "owner" || identity.role === "admin";
}

/** A caller may act for its own handle; owner/admin may act for anyone. */
export function canActFor(identity: Identity, handle: string): boolean {
  return isPrivileged(identity) || identity.handle === handle;
}

/* ── Cloudflare Access ───────────────────────────────────────────── */

interface JwtPayload {
  exp?: number;
  nbf?: number;
  iss?: string;
  aud?: string | string[];
  email?: string;
  sub?: string;
}

interface JwtParts {
  header: { alg?: string; kid?: string };
  payload: JwtPayload;
  signingInput: Uint8Array<ArrayBuffer>;
  signature: Uint8Array<ArrayBuffer>;
}

function base64UrlToBytes(value: string): Uint8Array<ArrayBuffer> {
  if (!BASE64URL_RE.test(value)) throw new Error("invalid base64url");
  const padded = value.replace(/-/g, "+").replace(/_/g, "/");
  const withPadding = padded + "=".repeat((4 - (padded.length % 4)) % 4);
  const binary = atob(withPadding);
  const out = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

function decodeJwt(token: string): JwtParts | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const rawHeader: unknown = JSON.parse(new TextDecoder().decode(base64UrlToBytes(parts[0])));
    const rawPayload: unknown = JSON.parse(new TextDecoder().decode(base64UrlToBytes(parts[1])));
    if (!isRecord(rawHeader) || !isRecord(rawPayload)) return null;
    const signature = base64UrlToBytes(parts[2]);
    if (signature.byteLength === 0) return null;
    return {
      header: rawHeader as { alg?: string; kid?: string },
      payload: rawPayload as JwtPayload,
      signingInput: encoder.encode(`${parts[0]}.${parts[1]}`) as Uint8Array<ArrayBuffer>,
      signature,
    };
  } catch {
    return null;
  }
}

function teamOrigin(raw: string): string | null {
  const value = raw.trim().replace(/\/+$/, "");
  if (!value) return null;
  const withScheme = /^https?:\/\//i.test(value) ? value : `https://${value}`;
  try {
    const url = new URL(withScheme);
    // Fail closed on plaintext or embedded credentials: the JWKS response decides
    // which RS256 keys are trusted, so it must be fetched over clean TLS.
    if (url.protocol !== "https:" || url.username || url.password) return null;
    return url.origin;
  } catch {
    return null;
  }
}

interface JwksCache {
  url: string;
  keys: JsonWebKey[];
  expiresAt: number;
  lastForcedRefreshAt: number;
}

let jwksCache: JwksCache | null = null;

export function clearJwksCache(): void {
  jwksCache = null;
}

async function fetchJwks(origin: string, forceRefresh = false): Promise<JsonWebKey[]> {
  const url = `${origin}/cdn-cgi/access/certs`;
  const now = Date.now();
  if (
    jwksCache &&
    jwksCache.url === url &&
    jwksCache.expiresAt > now &&
    (!forceRefresh || now - jwksCache.lastForcedRefreshAt < JWKS_REFRESH_COOLDOWN_MS)
  ) {
    return jwksCache.keys;
  }

  const response = await fetch(url, { headers: { accept: "application/json" }, redirect: "error" });
  if (!response.ok) throw new Error(`jwks fetch failed: ${response.status}`);
  const body = (await response.json()) as { keys?: JsonWebKey[] };
  const keys = Array.isArray(body.keys) ? body.keys : [];
  jwksCache = {
    url,
    keys,
    expiresAt: now + JWKS_TTL_MS,
    lastForcedRefreshAt: forceRefresh ? now : (jwksCache?.lastForcedRefreshAt ?? 0),
  };
  return keys;
}

function isUsableRsaKey(jwk: JsonWebKey): boolean {
  if (jwk.kty !== "RSA") return false;
  if (jwk.use !== undefined && jwk.use !== "sig") return false;
  if (jwk.alg !== undefined && jwk.alg !== "RS256") return false;
  return true;
}

async function verifyWithKeys(
  keys: JsonWebKey[],
  kid: string | undefined,
  signature: Uint8Array<ArrayBuffer>,
  signingInput: Uint8Array<ArrayBuffer>,
): Promise<boolean> {
  const rsaKeys = keys.filter(isUsableRsaKey);
  const candidates = kid ? rsaKeys.filter((key) => (key as { kid?: string }).kid === kid) : rsaKeys;
  for (const jwk of candidates) {
    try {
      const key = await crypto.subtle.importKey(
        "jwk",
        jwk,
        { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
        false,
        ["verify"],
      );
      const valid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, signature, signingInput);
      if (valid) return true;
    } catch {
      // Try the next key; a malformed key is not a reason to accept the JWT.
    }
  }
  return false;
}

async function verifyAccessJwt(
  token: string,
  env: Env,
): Promise<{ email: string } | null> {
  const origin = env.CF_ACCESS_TEAM_DOMAIN ? teamOrigin(env.CF_ACCESS_TEAM_DOMAIN) : null;
  const audience = env.CF_ACCESS_AUD?.trim();
  // Fail closed: without a configured team and audience there is no way to
  // prove the assertion was issued by our Access application.
  if (!origin || !audience) return null;

  const decoded = decodeJwt(token);
  if (!decoded) return null;
  const { header, payload, signingInput, signature } = decoded;
  if (header.alg !== "RS256") return null;
  if (header.kid !== undefined && (typeof header.kid !== "string" || !header.kid)) return null;

  const now = Math.floor(Date.now() / 1000);
  if (
    typeof payload.exp !== "number" ||
    !Number.isFinite(payload.exp) ||
    payload.exp + ACCESS_CLOCK_SKEW_SECONDS < now
  ) {
    return null;
  }
  if (
    payload.nbf !== undefined &&
    (typeof payload.nbf !== "number" ||
      !Number.isFinite(payload.nbf) ||
      payload.nbf - ACCESS_CLOCK_SKEW_SECONDS > now)
  ) {
    return null;
  }

  const issuer = typeof payload.iss === "string" ? payload.iss.replace(/\/+$/, "") : "";
  if (issuer !== origin) return null;

  const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!audiences.includes(audience)) return null;

  const email = typeof payload.email === "string" ? payload.email.trim().toLowerCase() : "";
  if (!email) return null;

  let keys: JsonWebKey[];
  try {
    keys = await fetchJwks(origin);
  } catch {
    return null;
  }

  // If the token carries a kid that is not in the cached key set (key rotation),
  // refresh once (subject to cooldown) before rejecting.
  if (header.kid && !keys.some((key) => (key as { kid?: string }).kid === header.kid)) {
    try {
      keys = await fetchJwks(origin, true);
    } catch {
      return null;
    }
  }

  const valid = await verifyWithKeys(keys, header.kid, signature, signingInput);
  return valid ? { email } : null;
}

/** Exposed for tests: validates the shape a caller must present. */
export { decodeJwt, parseBearer, teamOrigin };
