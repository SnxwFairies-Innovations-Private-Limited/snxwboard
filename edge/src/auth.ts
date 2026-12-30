import type { MiddlewareHandler } from "hono";
import type { D1Database } from "@cloudflare/workers-types";
import type { AppEnv, BoardView, Env, Identity, Role } from "./types";
import { ROLES } from "./types";
import { errorBody, isRecord } from "./http";
import { SNXWBOX_OWNER_HANDLE, isSnxwboxStaging } from "./snxwbox";

const encoder = new TextEncoder();
const ACCESS_CLOCK_SKEW_SECONDS = 30;
const JWKS_TTL_MS = 60 * 60 * 1000;
const JWKS_REFRESH_COOLDOWN_MS = 60 * 1000;
export const SESSION_TOKEN_PREFIX = "snxs_";
export const DEVICE_TOKEN_PREFIX = "snxd_";
export const SESSION_COOKIE_NAME = "snxw_session";
export const OAUTH_STATE_COOKIE_NAME = "snxw_oauth_state";
export const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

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

export function parseBearer(header: string | null): string | null {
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
  board_view: BoardView;
  person: string | null;
  workspace_id?: string | null;
  session_version?: number;
  token_hash?: string | null;
  device_id?: string | null;
  device_name?: string | null;
  device_handle?: string | null;
  device_machine_id?: string | null;
  device_workspace_id?: string | null;
}

const IDENTITY_COLUMNS = ["id", "handle", "email", "role", "machine_id", "board_view", "person", "workspace_id", "session_version"]
  .map((column) => `i.${column}`)
  .join(", ");

function toIdentity(row: IdentityRow | null, authMethod?: Identity["auth_method"]): Identity | null {
  if (!row) return null;
  if (!ROLES.includes(row.role as Role)) return null;
  return {
    id: row.id,
    handle: row.handle,
    email: row.email,
    role: row.role as Role,
    machine_id: row.machine_id,
    board_view: row.board_view,
    person: row.person,
    workspace_id: row.workspace_id?.trim() || "workspace",
    session_version: Number(row.session_version ?? 1),
    ...(authMethod ? { auth_method: authMethod } : {}),
  };
}

async function identityForToken(db: D1Database, token: string): Promise<Identity | null> {
  const hash = await sha256Hex(token);
  const row = await db
    .prepare(`SELECT ${IDENTITY_COLUMNS}, i.token_hash FROM identities i WHERE i.token_hash = ?`)
    .bind(hash)
    .first<IdentityRow>();
  const storedHash = typeof row?.token_hash === "string" ? row.token_hash : "";
  const matched = constantTimeEqual(storedHash || "0".repeat(64), hash) && storedHash.length === 64;
  if (!matched) return null;
  return toIdentity(row, "bearer");
}

interface DeviceIdentityRow {
  workspace_id: string;
  handle: string;
  machine_id: string;
  device_id: string;
  device_name: string;
  id: string;
  email: string | null;
  role: string;
  board_view: BoardView;
  person: string | null;
}

function toDeviceIdentity(row: DeviceIdentityRow | null): Identity | null {
  if (!row) return null;
  if (!ROLES.includes(row.role as Role)) return null;
  if (row.role === "observer" || row.board_view !== "full") return null;
  return {
    id: row.id,
    handle: row.handle,
    email: row.email,
    role: "builder",
    machine_id: row.machine_id,
    board_view: "full",
    person: row.person,
    workspace_id: row.workspace_id || "workspace",
    session_version: 1,
    device_id: row.device_id,
    device_name: row.device_name,
    auth_method: "device",
  };
}

const DEVICE_IDENTITY_SELECT = `SELECT d.workspace_id, d.handle, d.machine_id, d.id AS device_id, d.device_name,
       i.id, i.email, i.role, i.board_view, i.person
  FROM devices d
  JOIN identities i ON i.id = d.owner_identity_id`;

export async function identityForDeviceId(db: D1Database, deviceId: string): Promise<Identity | null> {
  const row = await db
    .prepare(`${DEVICE_IDENTITY_SELECT} WHERE d.id = ? AND d.revoked_at IS NULL`)
    .bind(deviceId)
    .first<DeviceIdentityRow>();
  return toDeviceIdentity(row);
}

async function identityForDeviceToken(db: D1Database, token: string): Promise<Identity | null> {
  const hash = await sha256Hex(token);
  const row = await db
    .prepare(
      `SELECT d.workspace_id, d.handle, d.machine_id, d.id AS device_id, d.device_name, d.token_hash,
              i.id, i.email, i.role, i.board_view, i.person
         FROM devices d
         JOIN identities i ON i.id = d.owner_identity_id
        WHERE d.token_hash = ? AND d.revoked_at IS NULL`,
    )
    .bind(hash)
    .first<DeviceIdentityRow & { token_hash?: string }>();
  if (!row) return null;
  const storedHash = typeof row.token_hash === "string" ? row.token_hash : "";
  if (storedHash.length !== 64 || !constantTimeEqual(storedHash, hash)) return null;
  return toDeviceIdentity(row);
}

async function identityForSession(db: D1Database, token: string): Promise<Identity | null> {
  const row = await db
    .prepare(
      `SELECT ${IDENTITY_COLUMNS} FROM identity_sessions s JOIN identities i ON i.id = s.identity_id
        WHERE s.token_hash = ? AND s.expires_at > ? AND i.role NOT IN ('owner', 'admin')`,
    )
    .bind(await sha256Hex(token), new Date().toISOString())
    .first<IdentityRow>();
  return toIdentity(row, "session");
}

export async function identityForId(db: D1Database, id: string): Promise<Identity | null> {
  const row = await db
    .prepare(`SELECT ${IDENTITY_COLUMNS} FROM identities i WHERE i.id = ?`)
    .bind(id)
    .first<IdentityRow>();
  return toIdentity(row);
}

export async function identityForEmail(db: D1Database, email: string): Promise<Identity | null> {
  const row = await db
    .prepare(`SELECT ${IDENTITY_COLUMNS} FROM identities i WHERE i.email = ? AND i.email_verified_at IS NOT NULL`)
    .bind(email.toLowerCase())
    .first<IdentityRow>();
  return toIdentity(row);
}

export async function identityForAccessEmail(db: D1Database, email: string): Promise<Identity | null> {
  const normalized = email.toLowerCase();
  const verified = await db
    .prepare(`SELECT ${IDENTITY_COLUMNS} FROM identities i WHERE i.email = ? AND i.email_verified_at IS NOT NULL`)
    .bind(normalized)
    .first<IdentityRow>();
  if (verified) return toIdentity(verified);
  const defaultWorkspace = await db
    .prepare(`SELECT ${IDENTITY_COLUMNS} FROM identities i WHERE i.email = ? AND i.workspace_id = 'workspace'`)
    .bind(normalized)
    .first<IdentityRow>();
  return toIdentity(defaultWorkspace);
}

export async function identityForWorkspaceEmail(
  db: D1Database,
  email: string,
  workspaceId: string,
): Promise<Identity | null> {
  const row = await db
    .prepare(`SELECT ${IDENTITY_COLUMNS} FROM identities i WHERE i.email = ? AND i.workspace_id = ?`)
    .bind(email.toLowerCase(), workspaceId)
    .first<IdentityRow>();
  return toIdentity(row);
}

async function identityForStagingVisitor(env: Env): Promise<Identity | null> {
  const row = await env.DB.prepare(`SELECT ${IDENTITY_COLUMNS} FROM identities i WHERE i.handle = ?`)
    .bind(SNXWBOX_OWNER_HANDLE)
    .first<IdentityRow>();
  return toIdentity(row, "access");
}

export type SigningPurpose = "session" | "ws-ticket" | "oauth-state" | "device-grant" | "device-ops" | "mcp-access";

function base64UrlEncodeBytes(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlEncodeText(value: string): string {
  return base64UrlEncodeBytes(encoder.encode(value));
}

export async function derivePurposeKey(secret: string, purpose: SigningPurpose): Promise<Uint8Array<ArrayBuffer>> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const derived = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode(`snxw:purpose:${purpose}:${secret}`),
  );
  const out = new Uint8Array(new ArrayBuffer(derived.byteLength));
  out.set(new Uint8Array(derived));
  return out;
}

async function hmacSha256WithKey(input: string, keyBytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(input));
  return base64UrlEncodeBytes(new Uint8Array(signature));
}

export async function signCookieValue(
  payload: string,
  secret: string,
  purpose: SigningPurpose,
): Promise<string> {
  const encoded = base64UrlEncodeText(payload);
  const keyBytes = await derivePurposeKey(secret, purpose);
  const signature = await hmacSha256WithKey(encoded, keyBytes);
  return `${encoded}.${signature}`;
}

export async function verifyCookieValue(
  value: string,
  secret: string,
  purpose: SigningPurpose,
): Promise<string | null> {
  const dot = value.lastIndexOf(".");
  if (dot <= 0 || dot >= value.length - 1) return null;
  const encoded = value.slice(0, dot);
  const signature = value.slice(dot + 1);
  if (!BASE64URL_RE.test(encoded) || !BASE64URL_RE.test(signature)) return null;
  const keyBytes = await derivePurposeKey(secret, purpose);
  const expected = await hmacSha256WithKey(encoded, keyBytes);
  if (!constantTimeEqual(signature, expected)) return null;
  try {
    return new TextDecoder().decode(base64UrlToBytes(encoded));
  } catch {
    return null;
  }
}

export function parseCookieValue(header: string | null, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const key = part.slice(0, eq).trim();
    if (key !== name) continue;
    const raw = part.slice(eq + 1).trim();
    if (!raw) return null;
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  return null;
}

export function buildCookieHeader(
  name: string,
  value: string,
  maxAgeSeconds: number,
  sameSite: "Lax" | "None" = "None",
): string {
  const maxAge = maxAgeSeconds <= 0 ? 0 : Math.floor(maxAgeSeconds);
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    "Path=/",
    `Max-Age=${maxAge}`,
    "HttpOnly",
    "Secure",
    `SameSite=${sameSite}`,
  ];
  if (maxAge === 0) parts.push("Expires=Thu, 01 Jan 1970 00:00:00 GMT");
  return parts.join("; ");
}

export function clearSessionCookieHeader(sameSite: "Lax" | "None" = "None"): string {
  return buildCookieHeader(SESSION_COOKIE_NAME, "", 0, sameSite);
}

async function identityForCookie(db: D1Database, token: string, secret: string): Promise<Identity | null> {
  const payloadText = await verifyCookieValue(token, secret, "session");
  if (!payloadText) return null;
  let payload: { typ?: unknown; sub?: unknown; exp?: unknown; sv?: unknown };
  try {
    payload = JSON.parse(payloadText) as { typ?: unknown; sub?: unknown; exp?: unknown; sv?: unknown };
  } catch {
    return null;
  }
  if (payload.typ !== "session") return null;
  if (typeof payload.sub !== "string" || !payload.sub) return null;
  if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp) || payload.exp <= Math.floor(Date.now() / 1000)) {
    return null;
  }
  if (typeof payload.sv !== "number" || !Number.isInteger(payload.sv)) return null;
  const row = await db
    .prepare(`SELECT ${IDENTITY_COLUMNS} FROM identities i WHERE i.id = ?`)
    .bind(payload.sub)
    .first<IdentityRow>();
  if (!row || Number(row.session_version ?? 1) !== payload.sv) return null;
  return toIdentity(row, "cookie");
}

export async function authenticateRequest(request: Request, env: Env): Promise<Identity | null> {
  const authorization = request.headers.get("authorization");
  const bearer = parseBearer(authorization);
  if (authorization !== null && bearer === null) return null;
  if (bearer) {
    if (bearer.startsWith(DEVICE_TOKEN_PREFIX)) return identityForDeviceToken(env.DB, bearer);
    if (bearer.startsWith(SESSION_TOKEN_PREFIX)) return identityForSession(env.DB, bearer);
    if (bearer.startsWith("snxm_")) {
      const secret = env.SESSION_SECRET?.trim();
      if (!secret) return null;
      const text = await verifyCookieValue(bearer.slice(5), secret, "mcp-access");
      if (!text) return null;
      try {
        const payload = JSON.parse(text) as { typ?: unknown; sub?: unknown; exp?: unknown };
        if (payload.typ !== "mcp-access" || typeof payload.sub !== "string" || typeof payload.exp !== "number" || payload.exp <= Math.floor(Date.now() / 1000)) return null;
        const identity = await identityForId(env.DB, payload.sub);
        return identity ? { ...identity, auth_method: "bearer" } : null;
      } catch {
        return null;
      }
    }
    return identityForToken(env.DB, bearer);
  }

  const accessJwt = request.headers.get("cf-access-jwt-assertion");
  if (accessJwt) {
    const verified = await verifyAccessJwt(accessJwt, env);
    if (verified) {
      if (verified.email) {
        const identity = await identityForAccessEmail(env.DB, verified.email);
        if (identity) return { ...identity, auth_method: "access" };
      }
      return isSnxwboxStaging(env) ? identityForStagingVisitor(env) : null;
    }
  }

  const secret = env.SESSION_SECRET?.trim();
  if (secret) {
    const sessionValue = parseCookieValue(request.headers.get("cookie"), SESSION_COOKIE_NAME);
    if (sessionValue) {
      const identity = await identityForCookie(env.DB, sessionValue, secret);
      if (identity) return identity;
    }
  }
  return null;
}

export const requireAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  const identity = await authenticateRequest(c.req.raw, c.env);
  if (!identity) {
    if (c.req.path === "/mcp") {
      const metadata = `${new URL(c.req.url).origin}/.well-known/oauth-protected-resource`;
      c.header("www-authenticate", `Bearer realm="snxwboard", resource_metadata="${metadata}"`);
    }
    return c.json(errorBody("unauthorized", "A valid bearer token or Access JWT is required"), 401);
  }
  c.set("identity", identity);
  await next();
};

const LIMITED_VIEW_PATHS = /^\/v1\/(me|auth|tasks|companies|people|inbox\/(stream|ws|ws-ticket))(\/|$)/;

export const enforceBoardView: MiddlewareHandler<AppEnv> = async (c, next) => {
  const identity = c.get("identity") as Identity | undefined;
  if (identity && identity.board_view !== "full" && !LIMITED_VIEW_PATHS.test(c.req.path)) {
    return c.json(errorBody("not_in_view", "Your board view does not include this"), 403);
  }
  await next();
};

export function isPrivileged(identity: Identity): boolean {
  return identity.role === "owner" || identity.role === "admin";
}

export function canActFor(identity: Identity, handle: string): boolean {
  return isPrivileged(identity) || identity.handle === handle;
}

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

  const response = await fetch(url, { headers: { accept: "application/json" }, redirect: "manual" });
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
  if (!email && !isSnxwboxStaging(env)) return null;

  let keys: JsonWebKey[];
  try {
    keys = await fetchJwks(origin);
    if (header.kid && !keys.some((key) => (key as { kid?: string }).kid === header.kid)) {
      keys = await fetchJwks(origin, true);
    }
  } catch {
    return null;
  }

  const valid = await verifyWithKeys(keys, header.kid, signature, signingInput);
  return valid ? { email } : null;
}
