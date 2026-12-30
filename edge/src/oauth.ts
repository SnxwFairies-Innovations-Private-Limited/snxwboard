import type { Context } from "hono";
import type { AppEnv, Env, Identity } from "./types";
import {
  OAUTH_STATE_COOKIE_NAME,
  SESSION_COOKIE_NAME,
  SESSION_TTL_SECONDS,
  buildCookieHeader,
  clearSessionCookieHeader,
  constantTimeEqual,
  identityForEmail,
  identityForWorkspaceEmail,
  parseBearer,
  parseCookieValue,
  sha256Hex,
  signCookieValue,
  verifyCookieValue,
} from "./auth";
import { auditStmt } from "./core";
import { closeIdentityStreams } from "./team";
import { jsonError, newId, nowIso } from "./http";
import { isSnxwboxStaging } from "./snxwbox";

type OAuthProvider = "google" | "github";

interface OAuthStatePayload {
  state: string;
  provider: OAuthProvider;
  next: string;
  exp: number;
}

const STATE_TTL_SECONDS = 600;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function getOwnerEmails(env: Env): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of (env.OWNER_EMAILS ?? "").split(",")) {
    const email = part.trim().toLowerCase();
    if (!EMAIL_RE.test(email) || seen.has(email)) continue;
    seen.add(email);
    out.push(email);
  }
  return out;
}

function base64UrlDecodeText(value: string): string {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/");
  const withPadding = padded + "=".repeat((4 - (padded.length % 4)) % 4);
  const binary = atob(withPadding);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const parsed: unknown = JSON.parse(base64UrlDecodeText(parts[1]));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function webAppOrigin(env: Env): string {
  const configured = env.WEB_APP_URL?.trim().replace(/\/+$/, "");
  if (configured && /^https?:\/\//i.test(configured)) return configured;
  return isSnxwboxStaging(env) ? "https://snxwbox.snxwboard.app" : "https://snxwboard.app";
}

function requestOrigin(c: Context<AppEnv>): string {
  try {
    return new URL(c.req.url).origin;
  } catch {
    return "https://api.snxwboard.app";
  }
}

function callbackUrl(c: Context<AppEnv>, provider: OAuthProvider): string {
  return `${requestOrigin(c)}/v1/auth/${provider}/callback`;
}

function safeNextPath(raw: string | null | undefined): string {
  if (!raw) return "/";
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.includes("\\")) return "/";
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return "/";
  return trimmed.slice(0, 500);
}

function providerCredentials(env: Env, provider: OAuthProvider): { clientId: string; clientSecret: string } | null {
  const clientId =
    provider === "google" ? env.GOOGLE_CLIENT_ID?.trim() : env.GITHUB_CLIENT_ID?.trim();
  const clientSecret =
    provider === "google" ? env.GOOGLE_CLIENT_SECRET?.trim() : env.GITHUB_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) return null;
  return { clientId, clientSecret };
}

function isHostedMultiTenant(env: Env): boolean {
  return env.HOSTED_MULTI_TENANT?.trim().toLowerCase() === "true";
}

function oauthConfigError(env: Env, provider: OAuthProvider): { code: string; message: string } | null {
  if (!isHostedMultiTenant(env) && getOwnerEmails(env).length === 0) {
    return { code: "oauth_not_configured", message: "OWNER_EMAILS is not configured; OAuth sign-in is disabled" };
  }
  if (!env.SESSION_SECRET?.trim()) {
    return { code: "oauth_not_configured", message: "SESSION_SECRET is not configured; OAuth sign-in is disabled" };
  }
  if (!providerCredentials(env, provider)) {
    return {
      code: "oauth_provider_not_configured",
      message: `${provider === "google" ? "Google" : "GitHub"} OAuth credentials are not configured`,
    };
  }
  return null;
}

function redirectWithCookie(location: string, cookies: string[]): Response {
  const headers = new Headers({ location });
  for (const cookie of cookies) headers.append("set-cookie", cookie);
  return new Response(null, { status: 302, headers });
}

function randomState(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function signState(secret: string, payload: OAuthStatePayload): Promise<string> {
  return signCookieValue(JSON.stringify({ ...payload, typ: "oauth-state" }), secret, "oauth-state");
}

async function readState(secret: string, value: string | null): Promise<OAuthStatePayload | null> {
  if (!value) return null;
  const text = await verifyCookieValue(value, secret, "oauth-state");
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as Partial<OAuthStatePayload> & { typ?: unknown };
    if (parsed.typ !== "oauth-state") return null;
    if (
      typeof parsed.state !== "string" ||
      (parsed.provider !== "google" && parsed.provider !== "github") ||
      typeof parsed.exp !== "number" ||
      parsed.exp <= Math.floor(Date.now() / 1000)
    ) {
      return null;
    }
    return {
      state: parsed.state,
      provider: parsed.provider,
      next: safeNextPath(parsed.next),
      exp: parsed.exp,
    };
  } catch {
    return null;
  }
}

function defaultHandle(email: string): string {
  const local = email.split("@")[0] ?? "user";
  const cleaned = local
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-._]+|[-._]+$/g, "")
    .slice(0, 32);
  return `@${cleaned || "user"}`;
}

function workspaceSlugFor(email: string): string {
  const local = (email.split("@")[0] ?? "workspace")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return `${local || "workspace"}-${crypto.randomUUID().slice(0, 8)}`;
}

async function uniqueHandleFor(env: Env, email: string): Promise<string> {
  const base = defaultHandle(email);
  let handle = base;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const taken = await env.DB.prepare("SELECT 1 AS ok FROM identities WHERE handle = ?")
      .bind(handle)
      .first<{ ok: number }>();
    if (!taken) break;
    handle = `${base}-${crypto.randomUUID().slice(0, 6)}`.slice(0, 64);
  }
  return handle;
}

async function ensureOAuthIdentity(env: Env, email: string): Promise<Identity | null> {
  const owners = getOwnerEmails(env);
  const isOwnerList = owners.includes(email);
  const now = nowIso();
  if (isOwnerList) {
    const ownerRole = email === owners[0] ? "owner" : "admin";
    const existingRow = await env.DB.prepare(
      "SELECT id, email_verified_at FROM identities WHERE email = ? AND workspace_id = 'workspace'",
    )
      .bind(email)
      .first<{ id: string; email_verified_at: string | null }>();
    if (existingRow) {
      const firstVerification = existingRow.email_verified_at === null;
      const statements = [
        env.DB.prepare(
          `UPDATE identities SET email_verified_at = NULL
            WHERE email = ? AND workspace_id <> 'workspace' AND email_verified_at IS NOT NULL`,
        ).bind(email),
        env.DB.prepare(
          `UPDATE identities
              SET email_verified_at = ?, role = ?, board_view = 'full', updated_at = ?${firstVerification ? ", token_hash = NULL, session_version = session_version + 1" : ""}
            WHERE id = ? AND workspace_id = 'workspace'`,
        ).bind(now, ownerRole, now, existingRow.id),
      ];
      if (firstVerification) {
        statements.push(
          env.DB.prepare("DELETE FROM identity_sessions WHERE identity_id = ?").bind(existingRow.id),
          env.DB.prepare("DELETE FROM identity_invites WHERE identity_id = ?").bind(existingRow.id),
          env.DB.prepare(
            "UPDATE devices SET revoked_at = ?, updated_at = ? WHERE owner_identity_id = ? AND revoked_at IS NULL",
          ).bind(now, now, existingRow.id),
        );
      }
      await env.DB.batch(statements);
      if (firstVerification) {
        try {
          await closeIdentityStreams(env, "workspace", existingRow.id);
        } catch (error) {
          console.error("failed to close owner streams", error);
        }
      }
      return identityForWorkspaceEmail(env.DB, email, "workspace");
    }
    const handle = await uniqueHandleFor(env, email);
    const identityId = newId("idn");
    try {
      await env.DB.batch([
        env.DB.prepare(
          `UPDATE identities SET email_verified_at = NULL
            WHERE email = ? AND workspace_id <> 'workspace' AND email_verified_at IS NOT NULL`,
        ).bind(email),
        env.DB.prepare(
          `INSERT INTO identities
             (id, handle, email, display_name, role, board_view, workspace_id, email_verified_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'full', 'workspace', ?, ?, ?)`,
        ).bind(identityId, handle, email, email.split("@")[0] ?? null, ownerRole, now, now, now),
      ]);
    } catch {
      const raced = await identityForWorkspaceEmail(env.DB, email, "workspace");
      if (raced) return raced;
      return null;
    }
    return identityForWorkspaceEmail(env.DB, email, "workspace");
  }
  if (!isHostedMultiTenant(env)) return null;
  const existing = await identityForEmail(env.DB, email);
  if (existing) return existing;
  const handle = await uniqueHandleFor(env, email);
  const identityId = newId("idn");
  const workspaceId = newId("ws");
  try {
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO workspaces (id, slug, name, owner_identity_id, sandbox_enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, 0, ?, ?)`,
      ).bind(
        workspaceId,
        workspaceSlugFor(email),
        `${email.split("@")[0] || "My"} workspace`,
        identityId,
        now,
        now,
      ),
      env.DB.prepare(
        `INSERT INTO identities
           (id, handle, email, display_name, role, board_view, workspace_id, email_verified_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'owner', 'full', ?, ?, ?, ?)`,
      ).bind(identityId, handle, email, email.split("@")[0] ?? null, workspaceId, now, now, now),
    ]);
  } catch {
    const raced = await identityForEmail(env.DB, email);
    if (raced) return raced;
    return null;
  }
  return identityForEmail(env.DB, email);
}

async function sessionCookieFor(env: Env, identity: Identity, email: string): Promise<string | null> {
  const secret = env.SESSION_SECRET?.trim();
  if (!secret) return null;
  const payload = {
    typ: "session",
    sub: identity.id,
    email: identity.email ?? email,
    handle: identity.handle,
    sv: identity.session_version,
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS,
  };
  const token = await signCookieValue(JSON.stringify(payload), secret, "session");
  return buildCookieHeader(SESSION_COOKIE_NAME, token, SESSION_TTL_SECONDS, "None");
}

async function exchangeGoogle(
  env: Env,
  code: string,
  redirectUri: string,
): Promise<{ email: string } | { error: string }> {
  const creds = providerCredentials(env, "google");
  if (!creds) return { error: "oauth_provider_not_configured" };
  const body = new URLSearchParams({
    code,
    client_id: creds.clientId,
    client_secret: creds.clientSecret,
    redirect_uri: redirectUri,
    grant_type: "authorization_code",
  });
  let response: Response;
  try {
    response = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: body.toString(),
    });
  } catch {
    return { error: "oauth_exchange_failed" };
  }
  if (!response.ok) return { error: "oauth_exchange_failed" };
  let data: Record<string, unknown>;
  try {
    data = (await response.json()) as Record<string, unknown>;
  } catch {
    return { error: "oauth_exchange_failed" };
  }
  const idToken = typeof data.id_token === "string" ? data.id_token : "";
  const claims = idToken ? decodeJwtPayload(idToken) : null;
  if (!claims) return { error: "oauth_exchange_failed" };
  const iss = typeof claims.iss === "string" ? claims.iss : "";
  if (iss !== "https://accounts.google.com" && iss !== "accounts.google.com") {
    return { error: "oauth_exchange_failed" };
  }
  const aud = claims.aud;
  if (aud !== creds.clientId && !(Array.isArray(aud) && aud.includes(creds.clientId))) {
    return { error: "oauth_exchange_failed" };
  }
  if (typeof claims.exp !== "number" || claims.exp <= Math.floor(Date.now() / 1000)) {
    return { error: "oauth_exchange_failed" };
  }
  if (claims.email_verified !== true) return { error: "email_not_verified" };
  const email = typeof claims.email === "string" ? claims.email.trim().toLowerCase() : "";
  if (!email || !EMAIL_RE.test(email)) return { error: "oauth_exchange_failed" };
  return { email };
}

async function exchangeGithub(
  env: Env,
  code: string,
  redirectUri: string,
): Promise<{ email: string } | { error: string }> {
  const creds = providerCredentials(env, "github");
  if (!creds) return { error: "oauth_provider_not_configured" };
  let tokenResponse: Response;
  try {
    tokenResponse = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        client_id: creds.clientId,
        client_secret: creds.clientSecret,
        code,
        redirect_uri: redirectUri,
      }),
    });
  } catch {
    return { error: "oauth_exchange_failed" };
  }
  if (!tokenResponse.ok) return { error: "oauth_exchange_failed" };
  let tokenData: Record<string, unknown>;
  try {
    tokenData = (await tokenResponse.json()) as Record<string, unknown>;
  } catch {
    return { error: "oauth_exchange_failed" };
  }
  const accessToken = typeof tokenData.access_token === "string" ? tokenData.access_token : "";
  if (!accessToken) return { error: "oauth_exchange_failed" };

  const headers = {
    authorization: `Bearer ${accessToken}`,
    accept: "application/vnd.github+json",
    "user-agent": "snxwboard-edge",
  };
  let emails: unknown;
  try {
    const emailsResponse = await fetch("https://api.github.com/user/emails", { headers });
    if (emailsResponse.ok) emails = await emailsResponse.json();
  } catch {
    emails = null;
  }
  let email = "";
  if (Array.isArray(emails)) {
    const entries = emails.filter(
      (entry): entry is { email: string; primary?: boolean; verified?: boolean } =>
        typeof entry === "object" &&
        entry !== null &&
        typeof (entry as { email?: unknown }).email === "string",
    );
    const verified = entries.filter((entry) => entry.verified === true);
    const chosen = verified.find((entry) => entry.primary) ?? verified[0];
    if (chosen) email = chosen.email.trim().toLowerCase();
  }
  if (!email) return { error: "email_not_verified" };
  if (!EMAIL_RE.test(email)) return { error: "email_unavailable" };
  return { email };
}

function providerStart(provider: OAuthProvider) {
  return async (c: Context<AppEnv>): Promise<Response> => {
    const configError = oauthConfigError(c.env, provider);
    if (configError) return jsonError(c, 503, configError.code, configError.message);
    const creds = providerCredentials(c.env, provider);
    if (!creds) return jsonError(c, 503, "oauth_provider_not_configured", "OAuth is not configured");
    const secret = c.env.SESSION_SECRET?.trim() ?? "";
    const state = randomState();
    const next = safeNextPath(c.req.query("next"));
    const stateCookie = await signState(secret, {
      state,
      provider,
      next,
      exp: Math.floor(Date.now() / 1000) + STATE_TTL_SECONDS,
    });
    const redirectUri = callbackUrl(c, provider);
    const target = new URL(
      provider === "google"
        ? "https://accounts.google.com/o/oauth2/v2/auth"
        : "https://github.com/login/oauth/authorize",
    );
    target.searchParams.set("client_id", creds.clientId);
    target.searchParams.set("redirect_uri", redirectUri);
    target.searchParams.set("state", state);
    if (provider === "google") {
      target.searchParams.set("response_type", "code");
      target.searchParams.set("scope", "openid email profile");
      target.searchParams.set("access_type", "online");
      target.searchParams.set("prompt", "select_account");
    } else {
      target.searchParams.set("scope", "read:user user:email");
    }
    const stateCookieHeader = buildCookieHeader(
      OAUTH_STATE_COOKIE_NAME,
      stateCookie,
      STATE_TTL_SECONDS,
      "Lax",
    );
    return redirectWithCookie(target.toString(), [stateCookieHeader]);
  };
}

function providerCallback(provider: OAuthProvider) {
  return async (c: Context<AppEnv>): Promise<Response> => {
    const configError = oauthConfigError(c.env, provider);
    if (configError) return jsonError(c, 503, configError.code, configError.message);
    const secret = c.env.SESSION_SECRET?.trim() ?? "";
    const stateValue = parseCookieValue(c.req.header("cookie") ?? null, OAUTH_STATE_COOKIE_NAME);
    const stored = await readState(secret, stateValue);
    const queryState = c.req.query("state") ?? "";
    if (!stored || stored.provider !== provider || !constantTimeEqual(stored.state, queryState)) {
      return jsonError(c, 400, "invalid_state", "OAuth state is missing, expired or invalid");
    }
    const code = c.req.query("code") ?? "";
    if (!code) return jsonError(c, 400, "missing_code", "OAuth code is required");
    const redirectUri = callbackUrl(c, provider);
    const exchanged =
      provider === "google"
        ? await exchangeGoogle(c.env, code, redirectUri)
        : await exchangeGithub(c.env, code, redirectUri);
    if ("error" in exchanged) {
      const status = exchanged.error === "email_not_verified" || exchanged.error === "email_unavailable" ? 403 : 502;
      return jsonError(c, status === 403 ? 403 : 502, exchanged.error, "OAuth sign-in could not be completed");
    }
    const email = exchanged.email;
    const allowed = getOwnerEmails(c.env);
    const hosted = isHostedMultiTenant(c.env);
    if (!hosted && !allowed.includes(email)) {
      return jsonError(c, 403, "email_not_allowed", "This email is not allowed to sign in");
    }
    const identity = await ensureOAuthIdentity(c.env, email);
    if (!identity) return jsonError(c, 500, "identity_failed", "Could not resolve account");
    const sessionCookie = await sessionCookieFor(c.env, identity, email);
    if (!sessionCookie) return jsonError(c, 503, "oauth_not_configured", "Session secret is not configured");
    await auditStmt(c.env.DB, {
      actor: identity.handle,
      action: "auth.oauth_login",
      subject: provider,
      detail: { email, workspace_id: identity.workspace_id },
      workspace_id: identity.workspace_id,
    }).run();
    const redirectOrigin = stored.next.startsWith("/oauth/mcp/") ? requestOrigin(c) : webAppOrigin(c.env);
    return redirectWithCookie(`${redirectOrigin}${stored.next}`, [
      sessionCookie,
      buildCookieHeader(OAUTH_STATE_COOKIE_NAME, "", 0, "Lax"),
    ]);
  };
}

export const handleGoogleStart = providerStart("google");
export const handleGoogleCallback = providerCallback("google");
export const handleGithubStart = providerStart("github");
export const handleGithubCallback = providerCallback("github");

export function handleAuthMe(c: Context<AppEnv>): Response {
  const identity = c.get("identity");
  return c.json({
    authenticated: true,
    id: identity.id,
    handle: identity.handle,
    email: identity.email,
    role: identity.role,
    board_view: identity.board_view,
    person: identity.person,
    workspace_id: identity.workspace_id,
    device_id: identity.device_id ?? null,
    device_name: identity.device_name ?? null,
    machine_id: identity.machine_id,
    mcp_url: "https://mcp.snxwboard.app",
    hosted_multi_tenant: isHostedMultiTenant(c.env),
    auth_method: identity.auth_method ?? null,
  });
}

export async function handleAuthLogout(c: Context<AppEnv>): Promise<Response> {
  const token = parseBearer(c.req.header("authorization") ?? null);
  if (token && token.startsWith("snxs_")) {
    await c.env.DB.prepare("DELETE FROM identity_sessions WHERE token_hash = ?")
      .bind(await sha256Hex(token))
      .run();
  }
  return new Response(JSON.stringify({ ok: true, signed_out: true }), {
    status: 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "set-cookie": clearSessionCookieHeader("None"),
    },
  });
}
