import type { Context } from "hono";
import type { AppEnv, Env, Identity } from "./types";
import {
  buildCookieHeader,
  constantTimeEqual,
  authenticateRequest,
  identityForId,
  parseCookieValue,
  sha256Hex,
  signCookieValue,
  verifyCookieValue,
} from "./auth";
import { isPrivileged } from "./auth";
import { getOwnerEmails } from "./oauth";
import { takeFixedRateLimit } from "./ratelimit";
import { readCappedBody } from "./http";
import { auditStmt } from "./core";

const SCOPE_VALUES = ["mcp:read", "mcp:write"] as const;
const PENDING_COOKIE = "snxw_mcp_pending";
const PENDING_TTL = 600;
const CODE_TTL = 300;
const ACCESS_TTL = 3600;
const REFRESH_TTL = 30 * 24 * 60 * 60;
const encoder = new TextEncoder();

interface OAuthClient {
  client_id: string;
  client_secret_hash: string | null;
  redirect_uris_json: string;
}

interface OAuthRequest {
  response_type: string;
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  code_challenge_method: string;
  state: string;
  scope: string;
  csrf: string;
  exp: number;
}

function origin(c: Context<AppEnv>): string {
  return new URL(c.req.url).origin;
}

function authServerOrigin(requestOrigin: string): string {
  return requestOrigin === "https://mcp.snxwboard.app" ? "https://api.snxwboard.app" : requestOrigin;
}

function acceptedResources(requestOrigin: string): Set<string> {
  if (requestOrigin === "https://api.snxwboard.app" || requestOrigin === "https://mcp.snxwboard.app") {
    return new Set(["https://api.snxwboard.app/mcp", "https://mcp.snxwboard.app/mcp", "https://mcp.snxwboard.app"]);
  }
  return new Set([`${requestOrigin}/mcp`, requestOrigin]);
}

function resourcesAllowed(requestOrigin: string, params: URLSearchParams): boolean {
  const requested = [...params.getAll("resource"), ...params.getAll("audience")];
  const accepted = acceptedResources(requestOrigin);
  return requested.every((value) => accepted.has(value));
}

function oauthError(_c: Context<AppEnv>, status: number, code: string, message: string): Response {
  return new Response(JSON.stringify({ error: code, error_description: message }), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function secureRandom(bytes = 32): string {
  const value = crypto.getRandomValues(new Uint8Array(bytes));
  let binary = "";
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function parseScopes(raw: string): string[] | null {
  const scopes = [...new Set(raw.trim().split(/\s+/).filter(Boolean))];
  if (scopes.length === 0 || scopes.some((scope) => !SCOPE_VALUES.includes(scope as (typeof SCOPE_VALUES)[number]))) {
    return null;
  }
  return scopes;
}

function configuredRedirects(env: Env): string[] {
  return (env.MCP_OAUTH_ALLOWED_REDIRECT_URIS ?? "").split(",").map((value) => value.trim()).filter(Boolean);
}

function validRedirectSyntax(value: string): URL | null {
  try {
    const url = new URL(value);
    if (url.username || url.password || url.hash) return null;
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    return url;
  } catch {
    return null;
  }
}

function redirectAllowed(env: Env, value: string, allowPatterns: boolean): boolean {
  const url = validRedirectSyntax(value);
  if (!url) return false;
  const configured = configuredRedirects(env);
  if (configured.some((item) => {
    if (value === item || value === item.replace(/\/$/, "")) return true;
    try {
      const configuredUrl = new URL(item);
      return item === configuredUrl.origin && url.origin === configuredUrl.origin;
    } catch {
      return false;
    }
  })) return true;
  if (!allowPatterns) return false;
  if (url.protocol === "http:") return Boolean(url.port) && (url.hostname === "localhost" || url.hostname === "127.0.0.1");
  if (url.protocol !== "https:") return false;
  const domains = ["vertexaisearch.cloud.google.com", "gemini.google.com", "oauth.googleusercontent.com", "oauth-redirect.googleusercontent.com", "business.gemini.google", "claude.ai", "chatgpt.com", "chat.openai.com"];
  return domains.includes(url.hostname);
}

async function lookupClient(env: Env, clientId: string): Promise<OAuthClient | null> {
  if (env.MCP_OAUTH_CLIENT_ID && constantTimeEqual(clientId, env.MCP_OAUTH_CLIENT_ID)) {
    const redirects = configuredRedirects(env);
    return {
      client_id: env.MCP_OAUTH_CLIENT_ID,
      client_secret_hash: env.MCP_OAUTH_CLIENT_SECRET ? await sha256Hex(env.MCP_OAUTH_CLIENT_SECRET) : null,
      redirect_uris_json: JSON.stringify(redirects),
    };
  }
  return env.DB.prepare("SELECT client_id, client_secret_hash, redirect_uris_json FROM mcp_oauth_clients WHERE client_id = ?")
    .bind(clientId).first<OAuthClient>();
}

function requestedRedirectAllowed(client: OAuthClient, redirectUri: string): boolean {
  try {
    const redirects = JSON.parse(client.redirect_uris_json) as unknown;
    return Array.isArray(redirects) && redirects.some((value) => typeof value === "string" && value === redirectUri);
  } catch {
    return false;
  }
}

async function requestParameters(c: Context<AppEnv>): Promise<URLSearchParams> {
  if (c.req.method === "GET") return new URL(c.req.url).searchParams;
  const contentType = c.req.header("content-type")?.toLowerCase() ?? "";
  let raw: Uint8Array<ArrayBuffer>;
  try {
    raw = await readCappedBody(c.req.raw.clone() as unknown as Request, 65_536);
  } catch {
    return new URLSearchParams();
  }
  const text = new TextDecoder().decode(raw);
  if (contentType.includes("application/x-www-form-urlencoded")) return new URLSearchParams(text);
  let body: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(text);
    body = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    body = {};
  }
  const result = new URLSearchParams();
  for (const [key, value] of Object.entries(body)) if (typeof value === "string") result.set(key, value);
  return result;
}

function getBasicCredentials(header: string | undefined): { id: string; secret: string } | null {
  if (!header?.startsWith("Basic ")) return null;
  try {
    const decoded = atob(header.slice(6));
    const split = decoded.indexOf(":");
    if (split < 1) return null;
    return { id: decodeURIComponent(decoded.slice(0, split)), secret: decodeURIComponent(decoded.slice(split + 1)) };
  } catch {
    return null;
  }
}

async function verifyClientCredentials(c: Context<AppEnv>, params: URLSearchParams, client: OAuthClient): Promise<boolean> {
  const basic = getBasicCredentials(c.req.header("authorization"));
  if (!client.client_secret_hash) return !basic && !params.has("client_secret");
  if (basic && (params.has("client_secret") || (params.has("client_id") && params.get("client_id") !== basic.id))) return false;
  const id = basic?.id ?? params.get("client_id") ?? "";
  const secret = basic?.secret ?? params.get("client_secret") ?? "";
  if (!constantTimeEqual(id, client.client_id)) return false;
  return constantTimeEqual(await sha256Hex(secret), client.client_secret_hash);
}

function pendingCookie(value: string, maxAge: number): string {
  return buildCookieHeader(PENDING_COOKIE, value, maxAge, "Lax");
}

async function sealRequest(env: Env, value: OAuthRequest): Promise<string> {
  return signCookieValue(JSON.stringify(value), env.SESSION_SECRET ?? "", "oauth-state");
}

async function openRequest(env: Env, value: string | null): Promise<OAuthRequest | null> {
  if (!value || !env.SESSION_SECRET) return null;
  const text = await verifyCookieValue(value, env.SESSION_SECRET, "oauth-state");
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as OAuthRequest;
    return typeof parsed.exp === "number" && parsed.exp > Math.floor(Date.now() / 1000) ? parsed : null;
  } catch {
    return null;
  }
}

async function authorizeRequest(c: Context<AppEnv>, params: URLSearchParams): Promise<{ request: OAuthRequest; client: OAuthClient } | Response> {
  const responseType = params.get("response_type") ?? "";
  const clientId = params.get("client_id") ?? "";
  const redirectUri = params.get("redirect_uri") ?? "";
  const challenge = params.get("code_challenge") ?? "";
  const challengeMethod = params.get("code_challenge_method") ?? "";
  const state = params.get("state") ?? "";
  const scopes = parseScopes(params.get("scope") ?? "mcp:read mcp:write");
  if (responseType !== "code" || !clientId || clientId.length > 200 || !redirectUri || redirectUri.length > 2048 || challengeMethod !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(challenge) || !state || state.length > 1024 || !scopes) {
    return oauthError(c, 400, "invalid_request", "Authorization request is invalid");
  }
  const client = await lookupClient(c.env, clientId);
  if (!client || !requestedRedirectAllowed(client, redirectUri)) return oauthError(c, 400, "invalid_client", "Client or redirect URI is not registered");
  const request: OAuthRequest = {
    response_type: responseType,
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: challengeMethod,
    state,
    scope: scopes.join(" "),
    csrf: secureRandom(24),
    exp: Math.floor(Date.now() / 1000) + PENDING_TTL,
  };
  return { request, client };
}

function googleOAuthConfigured(env: Env): boolean {
  return Boolean(env.GOOGLE_CLIENT_ID?.trim() && env.GOOGLE_CLIENT_SECRET?.trim());
}

function consentPage(request: OAuthRequest, requireToken = false): Response {
  const tokenField = requireToken
    ? `<label style="display:block;margin:16px 0"><span>Owner API Token</span><input type="password" name="owner_token" required autocomplete="off" placeholder="snxw_..." style="display:block;width:100%;max-width:420px;padding:10px;margin-top:6px;border:1px solid #cbd5e1;border-radius:6px"></label>`
    : "";
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Connect SnxwBoard</title></head><body style="font-family:system-ui,sans-serif;max-width:520px;margin:48px auto;padding:0 20px"><main><h1>Connect to SnxwBoard</h1><p>This client requests access to your SnxwBoard workspace.</p><p><strong>Permissions:</strong> ${request.scope}</p><form method="post" action="/oauth/mcp/authorize"><input type="hidden" name="csrf" value="${request.csrf}">${tokenField}<div style="display:flex;gap:12px;margin-top:20px"><button name="decision" value="approve" style="padding:10px 18px;background:#0f172a;color:#fff;border:0;border-radius:6px;cursor:pointer">Approve</button><button name="decision" value="deny" style="padding:10px 18px;background:#f1f5f9;color:#0f172a;border:1px solid #cbd5e1;border-radius:6px;cursor:pointer">Deny</button></div></form></main></body></html>`;
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

function authorizedIdentity(env: Env, identity: Identity): boolean {
  if (!isPrivileged(identity)) return false;
  const owners = getOwnerEmails(env);
  if (identity.email) return owners.includes(identity.email.toLowerCase());
  return identity.role === "owner";
}

async function createCode(env: Env, request: OAuthRequest, identity: Identity): Promise<string> {
  const code = secureRandom();
  await env.DB.prepare("INSERT INTO mcp_oauth_codes (code_hash, client_id, redirect_uri, code_challenge, subject_identity_id, scope, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind(await sha256Hex(code), request.client_id, request.redirect_uri, request.code_challenge, identity.id, request.scope, Math.floor(Date.now() / 1000) + CODE_TTL).run();
  return code;
}

async function storeConsent(env: Env, request: OAuthRequest): Promise<void> {
  await env.DB.prepare("INSERT INTO mcp_oauth_consents (csrf_hash, expires_at) VALUES (?, ?)")
    .bind(await sha256Hex(request.csrf), request.exp).run();
}

export async function handleMcpAuthorize(c: Context<AppEnv>): Promise<Response> {
  if (!c.env.SESSION_SECRET?.trim()) return oauthError(c, 503, "oauth_not_configured", "Session secret is not configured");
  if (c.req.method === "POST") {
    const params = await requestParameters(c);
    const stored = await openRequest(c.env, parseCookieValue(c.req.header("cookie") ?? null, PENDING_COOKIE));
    let identity = await authenticateRequest(c.req.raw, c.env);
    const ownerToken = params.get("owner_token")?.trim() ?? "";
    if (!identity && ownerToken) {
      identity = await authenticateRequest(
        new Request(c.req.url, { headers: { authorization: `Bearer ${ownerToken}` } }),
        c.env,
      );
    }
    if (!stored || !identity || !authorizedIdentity(c.env, identity) || !constantTimeEqual(params.get("csrf") ?? "", stored.csrf)) {
      return oauthError(c, 403, "access_denied", "Consent could not be verified");
    }
    const consumed = await c.env.DB.prepare("UPDATE mcp_oauth_consents SET consumed_at = ? WHERE csrf_hash = ? AND consumed_at IS NULL AND expires_at > ?")
      .bind(Math.floor(Date.now() / 1000), await sha256Hex(stored.csrf), Math.floor(Date.now() / 1000)).run();
    if (consumed.meta.changes !== 1) return oauthError(c, 403, "access_denied", "Consent was already submitted or expired");
    const location = new URL(stored.redirect_uri);
    if (params.get("decision") !== "approve") {
      await auditStmt(c.env.DB, { actor: identity.handle, action: "auth.mcp_oauth_denied", subject: stored.client_id, detail: { scope: stored.scope }, workspace_id: identity.workspace_id }).run();
      location.searchParams.set("error", "access_denied");
      location.searchParams.set("state", stored.state);
      return new Response(null, { status: 302, headers: { location: location.toString(), "set-cookie": pendingCookie("", 0), "cache-control": "no-store" } });
    }
    const code = await createCode(c.env, stored, identity);
    await auditStmt(c.env.DB, { actor: identity.handle, action: "auth.mcp_oauth_approved", subject: stored.client_id, detail: { scope: stored.scope }, workspace_id: identity.workspace_id }).run();
    location.searchParams.set("code", code);
    location.searchParams.set("state", stored.state);
    return new Response(null, { status: 302, headers: { location: location.toString(), "set-cookie": pendingCookie("", 0), "cache-control": "no-store" } });
  }
  const params = await requestParameters(c);
  if (!resourcesAllowed(origin(c), params)) return oauthError(c, 400, "invalid_target", "Resource is not supported");
  const parsed = await authorizeRequest(c, params);
  if (parsed instanceof Response) return parsed;
  const identity = await authenticateRequest(c.req.raw, c.env);
  const sealed = await sealRequest(c.env, parsed.request);
  if (!identity) {
    await storeConsent(c.env, parsed.request);
    if (!googleOAuthConfigured(c.env)) {
      return new Response(consentPage(parsed.request, true).body, { status: 200, headers: { "content-type": "text/html; charset=utf-8", "set-cookie": pendingCookie(sealed, PENDING_TTL), "cache-control": "no-store" } });
    }
    const login = new URL("/v1/auth/google/start", origin(c));
    login.searchParams.set("next", "/oauth/mcp/authorize/resume");
    return new Response(null, { status: 302, headers: { location: login.toString(), "set-cookie": pendingCookie(sealed, PENDING_TTL), "cache-control": "no-store" } });
  }
  if (!authorizedIdentity(c.env, identity)) return oauthError(c, 403, "access_denied", "This account cannot authorize MCP access");
  await storeConsent(c.env, parsed.request);
  return new Response(consentPage(parsed.request).body, { status: 200, headers: { "content-type": "text/html; charset=utf-8", "set-cookie": pendingCookie(sealed, PENDING_TTL), "cache-control": "no-store" } });
}

export async function handleMcpAuthorizeResume(c: Context<AppEnv>): Promise<Response> {
  const request = await openRequest(c.env, parseCookieValue(c.req.header("cookie") ?? null, PENDING_COOKIE));
  const identity = await authenticateRequest(c.req.raw, c.env);
  if (!request || !identity || !authorizedIdentity(c.env, identity)) return oauthError(c, 403, "access_denied", "Authorization could not be resumed");
  request.csrf = secureRandom(24);
  await storeConsent(c.env, request);
  return new Response(consentPage(request).body, { status: 200, headers: { "content-type": "text/html; charset=utf-8", "set-cookie": pendingCookie(await sealRequest(c.env, request), PENDING_TTL), "cache-control": "no-store" } });
}

export async function handleMcpRegister(c: Context<AppEnv>): Promise<Response> {
  const retry = takeFixedRateLimit(`mcp-register:${c.req.header("cf-connecting-ip") ?? "unknown"}`, 10);
  if (retry !== null) return c.json({ error: "rate_limited" }, 429, { "retry-after": String(retry) });
  let raw: Record<string, unknown> = {};
  try {
    const bytes = await readCappedBody(c.req.raw.clone() as unknown as Request, 65_536);
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) raw = parsed as Record<string, unknown>;
  } catch {
    return oauthError(c, 413, "invalid_client_metadata", "Client metadata is invalid or too large");
  }
  const redirects = raw.redirect_uris;
  if (!Array.isArray(redirects) || redirects.length < 1 || redirects.length > 20 || redirects.some((uri) => typeof uri !== "string" || !redirectAllowed(c.env, uri, true))) {
    return oauthError(c, 400, "invalid_redirect_uri", "Every redirect URI must match the configured OAuth allowlist");
  }
  const unique = [...new Set(redirects as string[])];
  const clientId = `snxw_${secureRandom(18)}`;
  const authMethod = raw.token_endpoint_auth_method === undefined
    ? "none"
    : raw.token_endpoint_auth_method;
  if (authMethod !== "none" && authMethod !== "client_secret_post" && authMethod !== "client_secret_basic") {
    return oauthError(c, 400, "invalid_client_metadata", "Token endpoint authentication method is not supported");
  }
  const clientSecret = authMethod === "none" ? null : secureRandom(32);
  await c.env.DB.prepare("INSERT INTO mcp_oauth_clients (client_id, client_secret_hash, redirect_uris_json, created_at) VALUES (?, ?, ?, ?)")
    .bind(clientId, clientSecret ? await sha256Hex(clientSecret) : null, JSON.stringify(unique), new Date().toISOString()).run();
  return c.json({ client_id: clientId, ...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : {}), client_id_issued_at: Math.floor(Date.now() / 1000), redirect_uris: unique, token_endpoint_auth_method: authMethod, grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }, 201);
}

async function accessToken(env: Env, identity: Identity): Promise<string> {
  const secret = env.SESSION_SECRET?.trim();
  if (!secret) throw new Error("SESSION_SECRET missing");
  const value = { typ: "mcp-access", sub: identity.id, iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + ACCESS_TTL };
  return `snxm_${await signCookieValue(JSON.stringify(value), secret, "mcp-access")}`;
}

async function issueTokens(env: Env, clientId: string, identity: Identity, scope: string, familyId = secureRandom()): Promise<Record<string, unknown>> {
  const refresh = `snxr_${secureRandom()}`;
  await env.DB.prepare("INSERT INTO mcp_oauth_refresh_tokens (token_hash, family_id, client_id, subject_identity_id, scope, expires_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(await sha256Hex(refresh), familyId, clientId, identity.id, scope, Math.floor(Date.now() / 1000) + REFRESH_TTL).run();
  return { access_token: await accessToken(env, identity), token_type: "Bearer", expires_in: ACCESS_TTL, refresh_token: refresh, scope };
}

async function rotateRefreshToken(
  env: Env,
  tokenHash: string,
  familyId: string,
  clientId: string,
  identity: Identity,
  scope: string,
): Promise<{ tokens: Record<string, unknown> | null; consumed: boolean }> {
  const refresh = `snxr_${secureRandom()}`;
  const now = Math.floor(Date.now() / 1000);
  const access = await accessToken(env, identity);
  const results = await env.DB.batch([
    env.DB.prepare("UPDATE mcp_oauth_refresh_tokens SET consumed_at = ? WHERE token_hash = ? AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at > ?")
      .bind(now, tokenHash, now),
    env.DB.prepare("INSERT INTO mcp_oauth_refresh_tokens (token_hash, family_id, client_id, subject_identity_id, scope, expires_at) SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM mcp_oauth_refresh_tokens WHERE token_hash = ? AND consumed_at = ? AND revoked_at IS NULL)")
      .bind(await sha256Hex(refresh), familyId, clientId, identity.id, scope, now + REFRESH_TTL, tokenHash, now),
  ]);
  if (results[0]?.meta.changes !== 1 || results[1]?.meta.changes !== 1) {
    await env.DB.prepare("UPDATE mcp_oauth_refresh_tokens SET revoked_at = ? WHERE family_id = ?")
      .bind(now, familyId).run();
    return { tokens: null, consumed: false };
  }
  return { tokens: { access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL, refresh_token: refresh, scope }, consumed: true };
}

export async function handleMcpToken(c: Context<AppEnv>): Promise<Response> {
  const params = await requestParameters(c);
  if (!resourcesAllowed(origin(c), params)) return oauthError(c, 400, "invalid_target", "Resource is not supported");
  const grantType = params.get("grant_type") ?? "";
  const clientId = params.get("client_id") ?? getBasicCredentials(c.req.header("authorization"))?.id ?? "";
  const client = clientId ? await lookupClient(c.env, clientId) : null;
  if (!client || !(await verifyClientCredentials(c, params, client))) return oauthError(c, 401, "invalid_client", "Client authentication failed");
  if (grantType === "authorization_code") {
    const code = params.get("code") ?? "";
    const redirectUri = params.get("redirect_uri") ?? "";
    const verifier = params.get("code_verifier") ?? "";
    if (!code || !redirectUri || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return oauthError(c, 400, "invalid_grant", "Authorization code request is invalid");
    const row = await c.env.DB.prepare("SELECT * FROM mcp_oauth_codes WHERE code_hash = ?").bind(await sha256Hex(code)).first<{ client_id: string; redirect_uri: string; code_challenge: string; subject_identity_id: string; scope: string; expires_at: number; consumed_at: number | null }>();
    if (!row || row.consumed_at !== null || row.expires_at <= Math.floor(Date.now() / 1000) || row.client_id !== clientId || row.redirect_uri !== redirectUri) return oauthError(c, 400, "invalid_grant", "Authorization code is invalid or expired");
    const digest = await crypto.subtle.digest("SHA-256", encoder.encode(verifier));
    let binary = "";
    for (const byte of new Uint8Array(digest)) binary += String.fromCharCode(byte);
    const challenge = btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
    if (!constantTimeEqual(challenge, row.code_challenge)) return oauthError(c, 400, "invalid_grant", "PKCE verification failed");
    const consumed = await c.env.DB.prepare("UPDATE mcp_oauth_codes SET consumed_at = ? WHERE code_hash = ? AND consumed_at IS NULL AND expires_at > ?")
      .bind(Math.floor(Date.now() / 1000), await sha256Hex(code), Math.floor(Date.now() / 1000)).run();
    if (consumed.meta.changes !== 1) return oauthError(c, 400, "invalid_grant", "Authorization code was already used");
    const identity = await identityForId(c.env.DB, row.subject_identity_id);
    if (!identity) return oauthError(c, 400, "invalid_grant", "Authorized account no longer exists");
    const tokens = await issueTokens(c.env, clientId, identity, row.scope);
    await auditStmt(c.env.DB, { actor: identity.handle, action: "auth.mcp_oauth_token_issued", subject: clientId, detail: { grant_type: grantType, scope: row.scope }, workspace_id: identity.workspace_id }).run();
    return c.json(tokens);
  }
  if (grantType === "refresh_token") {
    const token = params.get("refresh_token") ?? "";
    const hash = await sha256Hex(token);
    const row = await c.env.DB.prepare("SELECT * FROM mcp_oauth_refresh_tokens WHERE token_hash = ?").bind(hash).first<{ family_id: string; client_id: string; subject_identity_id: string; scope: string; expires_at: number; consumed_at: number | null; revoked_at: number | null }>();
    if (!row || row.client_id !== clientId || row.revoked_at !== null || row.expires_at <= Math.floor(Date.now() / 1000)) return oauthError(c, 400, "invalid_grant", "Refresh token is invalid or expired");
    if (row.consumed_at !== null) {
      await c.env.DB.prepare("UPDATE mcp_oauth_refresh_tokens SET revoked_at = ? WHERE family_id = ?").bind(Math.floor(Date.now() / 1000), row.family_id).run();
      return oauthError(c, 400, "invalid_grant", "Refresh token reuse revoked the token family");
    }
    const identity = await identityForId(c.env.DB, row.subject_identity_id);
    if (!identity) return oauthError(c, 400, "invalid_grant", "Authorized account no longer exists");
    const rotated = await rotateRefreshToken(c.env, hash, row.family_id, clientId, identity, row.scope);
    if (!rotated.tokens) return oauthError(c, 400, "invalid_grant", "Refresh token was already used and the token family was revoked");
    await auditStmt(c.env.DB, { actor: identity.handle, action: "auth.mcp_oauth_token_rotated", subject: clientId, detail: { grant_type: grantType, scope: row.scope }, workspace_id: identity.workspace_id }).run();
    return c.json(rotated.tokens);
  }
  return oauthError(c, 400, "unsupported_grant_type", "Grant type is not supported");
}

export function handleProtectedResourceMetadata(c: Context<AppEnv>): Response {
  const base = origin(c);
  return c.json({ resource: `${base}/mcp`, authorization_servers: [authServerOrigin(base)], bearer_methods_supported: ["header"], scopes_supported: SCOPE_VALUES });
}

export function handleAuthorizationServerMetadata(c: Context<AppEnv>): Response {
  const base = authServerOrigin(origin(c));
  return c.json({ issuer: base, authorization_endpoint: `${base}/oauth/mcp/authorize`, token_endpoint: `${base}/oauth/mcp/token`, registration_endpoint: `${base}/oauth/mcp/register`, response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"], code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"], scopes_supported: SCOPE_VALUES });
}
