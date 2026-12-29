import type { Context } from "hono";
import type { AppEnv, DeviceAuthRequestRow, DeviceRow, Env, Identity, PresenceRow } from "./types";
import { DEVICE_TOKEN_PREFIX, constantTimeEqual, derivePurposeKey, isPrivileged, sha256Hex } from "./auth";
import { parseAllowedOrigins } from "./cors";
import { hubStub } from "./core";
import { jsonError, newId, nowIso, readJsonObject } from "./http";
import { webAppOrigin } from "./oauth";
import { takeRateLimit } from "./ratelimit";
import { parseMaxDevices } from "./quotas";

const encoder = new TextEncoder();
const USER_CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const USER_CODE_RE = /^SNXW[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{8}$/;
const DEVICE_CODE_TTL_SECONDS = 600;
const DEFAULT_POLL_INTERVAL_SEC = 5;
const DEVICE_SCOPES = ["presence", "ops_events", "inbox_sync", "mcp_read_write", "standards_read"];

function randomHex(bytes: number): string {
  const buf = crypto.getRandomValues(new Uint8Array(bytes));
  return [...buf].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function base64UrlEncodeBytes(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlDecodeBytes(value: string): Uint8Array<ArrayBuffer> {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/");
  const withPadding = padded + "=".repeat((4 - (padded.length % 4)) % 4);
  const binary = atob(withPadding);
  const out = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

export function deviceAuthServerKey(env: Env): string | null {
  const key = env.SESSION_SECRET?.trim();
  return key || null;
}

export async function deriveDeviceOpsSecret(
  env: Env,
  device: Pick<DeviceRow, "id" | "ops_secret_salt">,
): Promise<string | null> {
  const serverKey = deviceAuthServerKey(env);
  if (!serverKey) return null;
  const purposeKey = await derivePurposeKey(serverKey, "device-ops");
  const key = await crypto.subtle.importKey(
    "raw",
    purposeKey,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode(`snxw:device:ops:${device.id}:${device.ops_secret_salt}`),
  );
  return [...new Uint8Array(signature)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function grantCryptoKey(serverKey: string): Promise<CryptoKey> {
  const purposeKey = await derivePurposeKey(serverKey, "device-grant");
  return crypto.subtle.importKey("raw", purposeKey, { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
}

async function encryptGrant(serverKey: string, deviceCodeHash: string, grant: unknown): Promise<string> {
  const key = await grantCryptoKey(serverKey);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: encoder.encode(deviceCodeHash) },
    key,
    encoder.encode(JSON.stringify(grant)),
  );
  return `${base64UrlEncodeBytes(iv)}.${base64UrlEncodeBytes(new Uint8Array(ciphertext))}`;
}

async function decryptGrant(serverKey: string, deviceCodeHash: string, sealed: string): Promise<Record<string, unknown>> {
  const dot = sealed.indexOf(".");
  if (dot <= 0 || dot >= sealed.length - 1) throw new Error("invalid grant envelope");
  const iv = base64UrlDecodeBytes(sealed.slice(0, dot));
  const ciphertext = base64UrlDecodeBytes(sealed.slice(dot + 1));
  const key = await grantCryptoKey(serverKey);
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv, additionalData: encoder.encode(deviceCodeHash) },
    key,
    ciphertext,
  );
  const parsed: unknown = JSON.parse(new TextDecoder().decode(plain));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("invalid grant payload");
  }
  return parsed as Record<string, unknown>;
}

export function normalizeUserCode(raw: string): string | null {
  const normalized = raw.trim().toUpperCase().replace(/[\s-]+/g, "");
  return USER_CODE_RE.test(normalized) ? normalized : null;
}

function formatUserCode(normalized: string): string {
  return `${normalized.slice(0, 4)}-${normalized.slice(4, 8)}-${normalized.slice(8, 12)}`;
}

function generateUserCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  let out = "SNXW";
  for (const byte of bytes) out += USER_CODE_ALPHABET[byte & 31];
  return out;
}

export function isInteractiveBrowserIdentity(request: Request, identity: Identity): boolean {
  if (request.headers.get("authorization") !== null) return false;
  return identity.auth_method === "cookie" || identity.auth_method === "access";
}

function ipv6Groups(raw: string): number[] | null {
  let ip = raw.trim().toLowerCase();
  if (ip.startsWith("[")) {
    const end = ip.indexOf("]");
    if (end > 0) ip = ip.slice(1, end);
  }
  const zone = ip.indexOf("%");
  if (zone >= 0) ip = ip.slice(0, zone);
  if (!ip.includes(":")) return null;
  const halves = ip.split("::");
  let groups: string[];
  if (halves.length === 2) {
    const left = halves[0] ? halves[0].split(":") : [];
    const right = halves[1] ? halves[1].split(":") : [];
    const missing = Math.max(0, 8 - left.length - right.length);
    groups = [...left, ...Array(missing).fill("0"), ...right];
  } else {
    groups = ip.split(":");
  }
  const parsed = groups.map((group) => Number.parseInt(group, 16));
  if (parsed.length < 4 || parsed.some((value) => !Number.isFinite(value) || value < 0 || value > 0xffff)) {
    return null;
  }
  return parsed;
}

function normalizeIp(raw: string): string {
  const groups = ipv6Groups(raw);
  if (!groups) {
    let ip = raw.trim().toLowerCase();
    const zone = ip.indexOf("%");
    if (zone >= 0) ip = ip.slice(0, zone);
    return ip || "unknown";
  }
  return `${groups.slice(0, 4).map((value) => value.toString(16)).join(":")}::/64`;
}

function normalizeIp48(raw: string): string {
  const groups = ipv6Groups(raw);
  if (!groups) return normalizeIp(raw);
  return `${groups.slice(0, 3).map((value) => value.toString(16)).join(":")}::/48`;
}

export function clientIp(request: Request): string {
  const cf = request.headers.get("cf-connecting-ip");
  if (!cf || !cf.trim()) return "unknown";
  return normalizeIp(cf);
}

function clientIp48(request: Request): string {
  const cf = request.headers.get("cf-connecting-ip");
  if (!cf || !cf.trim()) return "unknown";
  return normalizeIp48(cf);
}

function requestApiOrigin(request: Request): string {
  try {
    return new URL(request.url).origin;
  } catch {
    return "https://api.snxwboard.app";
  }
}

function deviceError(
  c: Context<AppEnv>,
  status: 400 | 401 | 403 | 404 | 409 | 410 | 429 | 503,
  code: string,
  message: string,
  extra?: Record<string, unknown>,
): Response {
  return c.json({ error: { code, message, ...(extra ?? {}) } }, status);
}

function csrfOriginAllowed(c: Context<AppEnv>): boolean {
  const origin = c.req.header("origin")?.trim();
  if (!origin) return false;
  if (origin === webAppOrigin(c.env)) return true;
  return parseAllowedOrigins(c.env.CORS_ALLOWED_ORIGINS).has(origin);
}

function requireCsrf(
  c: Context<AppEnv>,
  options: { requireJson: boolean },
): Response | null {
  if (!csrfOriginAllowed(c)) {
    return jsonError(c, 403, "csrf_origin_mismatch", "Request origin is not allowed");
  }
  if (options.requireJson) {
    const contentType = (c.req.header("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
    if (contentType !== "application/json") {
      return jsonError(c, 403, "csrf_header_required", "Content-Type: application/json and X-Snxw-Csrf: 1 are required");
    }
  }
  if (c.req.header("x-snxw-csrf") !== "1") {
    return jsonError(c, 403, "csrf_header_required", "X-Snxw-Csrf: 1 is required");
  }
  return null;
}

function rateLimitResponse(c: Context<AppEnv>, retryAfter: number): Response {
  c.header("retry-after", String(retryAfter));
  return jsonError(c, 429, "rate_limited", "Too many requests");
}

async function cleanupExpired(env: Env, now: string): Promise<void> {
  await env.DB.prepare("DELETE FROM device_auth_requests WHERE expires_at <= ?").bind(now).run();
}

export async function handleDeviceStart(c: Context<AppEnv>): Promise<Response> {
  const serverKey = deviceAuthServerKey(c.env);
  if (!serverKey) {
    return jsonError(c, 503, "device_auth_not_configured", "Device authorization is not configured");
  }
  const limit = takeRateLimit(c.env, `device-start:${clientIp(c.req.raw)}`, "device_start");
  if (limit !== null) return rateLimitResponse(c, limit);

  const parsed = await readJsonObject(c, 32 * 1024);
  if (!parsed.ok) return parsed.response;
  const body = parsed.value;

  const rawMachineId = typeof body.machine_id === "string" ? body.machine_id.trim() : "";
  if (!rawMachineId) {
    return jsonError(c, 400, "invalid_machine_id", "machine_id is required");
  }
  if (rawMachineId.length > 200) {
    return jsonError(c, 400, "invalid_machine_id", "machine_id must be 200 characters or fewer");
  }
  const machineId = rawMachineId;
  const deviceNameRaw = body.device_name === undefined || body.device_name === null ? "" : body.device_name;
  if (typeof deviceNameRaw !== "string") {
    return jsonError(c, 400, "invalid_device_name", "device_name must be a string");
  }
  const deviceNameTrimmed = deviceNameRaw.trim() || "snxw-device";
  if (deviceNameTrimmed.length > 120) {
    return jsonError(c, 400, "invalid_device_name", "device_name must be 120 characters or fewer");
  }
  const osRaw = body.os === undefined || body.os === null ? "" : body.os;
  const archRaw = body.arch === undefined || body.arch === null ? "" : body.arch;
  if (typeof osRaw !== "string" || typeof archRaw !== "string") {
    return jsonError(c, 400, "invalid_platform", "os and arch must be strings");
  }
  const os = osRaw.trim();
  const arch = archRaw.trim();
  if (os.length > 40 || arch.length > 40) {
    return jsonError(c, 400, "invalid_platform", "os and arch must be 40 characters or fewer");
  }

  const now = nowIso();
  const nowMs = Date.parse(now);
  await cleanupExpired(c.env, now);
  const ip = clientIp(c.req.raw);
  const globalPending = await c.env.DB.prepare(
    "SELECT COUNT(*) AS c FROM device_auth_requests WHERE status = 'pending' AND expires_at > ?",
  )
    .bind(now)
    .first<{ c: number }>();
  if (Number(globalPending?.c ?? 0) >= 500) {
    return deviceError(c, 429, "too_many_pending", "Too many pending device authorization requests");
  }
  const ipPending = await c.env.DB.prepare(
    `SELECT COUNT(*) AS c FROM device_auth_requests
      WHERE client_ip = ? AND status = 'pending' AND expires_at > ?`,
  )
    .bind(ip, now)
    .first<{ c: number }>();
  if (Number(ipPending?.c ?? 0) >= 5) {
    return deviceError(c, 429, "too_many_pending", "Too many pending device authorization requests from this network");
  }
  const ip48 = clientIp48(c.req.raw);
  const ip48Pending = await c.env.DB.prepare(
    `SELECT COUNT(*) AS c FROM device_auth_requests
      WHERE client_ip48 = ? AND status = 'pending' AND expires_at > ?`,
  )
    .bind(ip48, now)
    .first<{ c: number }>();
  if (Number(ip48Pending?.c ?? 0) >= 20) {
    return deviceError(c, 429, "too_many_pending", "Too many pending device authorization requests from this network");
  }

  const deviceCode = randomHex(32);
  const deviceCodeHash = await sha256Hex(deviceCode);
  const userCode = generateUserCode();
  const userCodeDisplay = formatUserCode(userCode);
  const userCodeHash = await sha256Hex(userCode);
  const expiresAt = new Date(nowMs + DEVICE_CODE_TTL_SECONDS * 1000).toISOString();

  await c.env.DB.prepare(
    `INSERT INTO device_auth_requests
       (device_code_hash, user_code_hash, user_code_prefix, device_name, machine_id, os, arch,
        status, interval_sec, last_polled_at, workspace_id, approved_by_identity_id, device_id,
        grant_ciphertext, client_ip, client_ip48, created_at, approved_at, consumed_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, NULL, NULL, NULL, NULL, NULL, ?, ?, ?, NULL, NULL, ?)`,
  )
    .bind(
      deviceCodeHash,
      userCodeHash,
      userCodeDisplay.slice(0, 9),
      deviceNameTrimmed,
      machineId,
      os,
      arch,
      DEFAULT_POLL_INTERVAL_SEC,
      ip,
      ip48,
      now,
      expiresAt,
    )
    .run();

  const origin = webAppOrigin(c.env);
  return c.json(
    {
      device_code: deviceCode,
      user_code: userCodeDisplay,
      verification_uri: `${origin}/device`,
      verification_uri_complete: `${origin}/device?code=${encodeURIComponent(userCodeDisplay)}`,
      expires_in: DEVICE_CODE_TTL_SECONDS,
      interval: DEFAULT_POLL_INTERVAL_SEC,
    },
    200,
    { "cache-control": "no-store" },
  );
}

function requireInteractivePrivileged(
  c: Context<AppEnv>,
  options: { json: boolean },
): Response | null {
  const identity = c.get("identity");
  if (!isInteractiveBrowserIdentity(c.req.raw, identity)) {
    return jsonError(c, 403, "interactive_session_required", "This action requires an interactive browser session");
  }
  if (!isPrivileged(identity)) {
    return jsonError(c, 403, "forbidden", "Only owner or admin may manage devices");
  }
  return requireCsrf(c, { requireJson: options.json });
}

export async function handleDeviceInfo(c: Context<AppEnv>): Promise<Response> {
  if (!deviceAuthServerKey(c.env)) {
    return jsonError(c, 503, "device_auth_not_configured", "Device authorization is not configured");
  }
  const identity = c.get("identity");
  if (!isInteractiveBrowserIdentity(c.req.raw, identity) || !isPrivileged(identity)) {
    return jsonError(c, 403, "interactive_session_required", "This action requires an interactive browser session");
  }
  const limit = takeRateLimit(c.env, `device-info:${clientIp(c.req.raw)}`, "device_poll");
  if (limit !== null) return rateLimitResponse(c, limit);

  const rawCode = c.req.query("code") ?? "";
  const normalized = normalizeUserCode(rawCode);
  if (!normalized) return jsonError(c, 404, "not_found", "Device authorization request not found");
  const codeHash = await sha256Hex(normalized);
  const row = await c.env.DB.prepare("SELECT * FROM device_auth_requests WHERE user_code_hash = ?")
    .bind(codeHash)
    .first<DeviceAuthRequestRow>();
  if (!row) return jsonError(c, 404, "not_found", "Device authorization request not found");
  if (Date.parse(row.expires_at) <= Date.now()) {
    return jsonError(c, 410, "expired_token", "Device authorization request has expired");
  }
  if (row.status !== "pending") {
    return jsonError(c, 404, "not_found", "Device authorization request is no longer pending");
  }
  const replacing = await c.env.DB.prepare(
    `SELECT id, device_name, handle, last_seen_at FROM devices
      WHERE workspace_id = ? AND machine_id = ? AND revoked_at IS NULL
      ORDER BY created_at DESC LIMIT 1`,
  )
    .bind(identity.workspace_id, row.machine_id)
    .first<{ id: string; device_name: string; handle: string; last_seen_at: string | null }>();
  return c.json(
    {
      device_name: row.device_name,
      machine_id: row.machine_id,
      os: row.os,
      arch: row.arch,
      expires_at: row.expires_at,
      created_at: row.created_at,
      status: "pending",
      scopes: DEVICE_SCOPES,
      replaces_device: replacing ?? null,
    },
    200,
    { "cache-control": "no-store" },
  );
}

function slugifyDevice(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24) || "device";
}

async function uniqueDeviceHandle(
  env: Env,
  identity: Identity,
  deviceName: string,
  machineId: string,
): Promise<string> {
  const ownerBase =
    identity.handle
      .replace(/^@/, "")
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 20) || "user";
  const deviceSlug = slugifyDevice(deviceName || machineId);
  const base = `@${ownerBase}-${deviceSlug}`.slice(0, 64);
  let candidate = base;
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const takenIdentity = await env.DB.prepare("SELECT 1 AS ok FROM identities WHERE handle = ?")
      .bind(candidate)
      .first<{ ok: number }>();
    const takenDevice = await env.DB.prepare(
      "SELECT 1 AS ok FROM devices WHERE workspace_id = ? AND handle = ? AND revoked_at IS NULL",
    )
      .bind(identity.workspace_id, candidate)
      .first<{ ok: number }>();
    if (!takenIdentity && !takenDevice) return candidate;
    const suffix = `-${crypto.randomUUID().slice(0, 6)}`;
    candidate = `${base.slice(0, 64 - suffix.length)}${suffix}`;
  }
  return `${base.slice(0, 46)}-${crypto.randomUUID().slice(0, 16)}`;
}

export async function closeDeviceStreams(
  env: Env,
  workspaceId: string,
  deviceId: string,
): Promise<{ closed: number; error?: string }> {
  let lastError = "";
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const response = await hubStub(env, workspaceId).fetch(
        `https://workspace-hub/streams?device_id=${encodeURIComponent(deviceId)}`,
        { method: "DELETE" },
      );
      if (!response.ok) throw new Error(`hub status ${response.status}`);
      const body = (await response.json()) as { closed?: unknown };
      return { closed: typeof body.closed === "number" ? body.closed : 0 };
    } catch (error) {
      lastError = error instanceof Error ? error.message : "hub error";
    }
  }
  console.error("failed to close device streams", { deviceId, error: lastError });
  return { closed: 0, error: "hub_unreachable" };
}

export async function handleDeviceApprove(c: Context<AppEnv>): Promise<Response> {
  const serverKey = deviceAuthServerKey(c.env);
  if (!serverKey) {
    return jsonError(c, 503, "device_auth_not_configured", "Device authorization is not configured");
  }
  const denied = requireInteractivePrivileged(c, { json: true });
  if (denied) return denied;
  const limit = takeRateLimit(c.env, `device-approve:${clientIp(c.req.raw)}`, "device_poll");
  if (limit !== null) return rateLimitResponse(c, limit);

  const parsed = await readJsonObject(c, 32 * 1024);
  if (!parsed.ok) return parsed.response;
  const rawCode = typeof parsed.value.code === "string" ? parsed.value.code : "";
  const normalized = normalizeUserCode(rawCode);
  if (!normalized) return jsonError(c, 400, "invalid_code", "code is invalid");
  const identity = c.get("identity");
  const codeHash = await sha256Hex(normalized);

  const pending = await c.env.DB.prepare(
    "SELECT * FROM device_auth_requests WHERE user_code_hash = ? AND status = 'pending' AND expires_at > ?",
  )
    .bind(codeHash, nowIso())
    .first<DeviceAuthRequestRow>();
  if (!pending) {
    const existing = await c.env.DB.prepare(
      "SELECT status, expires_at FROM device_auth_requests WHERE user_code_hash = ?",
    )
      .bind(codeHash)
      .first<{ status: string; expires_at: string }>();
    if (existing && Date.parse(existing.expires_at) <= Date.now()) {
      return jsonError(c, 410, "expired_token", "Device authorization request has expired");
    }
    if (existing) return jsonError(c, 409, "already_handled", "Device authorization request was already handled");
    return jsonError(c, 404, "not_found", "Device authorization request not found");
  }

  const workspaceId = identity.workspace_id;
  const replaced = await c.env.DB.prepare(
    `SELECT * FROM devices
      WHERE workspace_id = ? AND machine_id = ? AND revoked_at IS NULL
      ORDER BY created_at DESC LIMIT 1`,
  )
    .bind(workspaceId, pending.machine_id)
    .first<DeviceRow>();
  const deviceCap = parseMaxDevices(c.env.MAX_DEVICES_PER_WORKSPACE);
  const handle =
    replaced?.handle ?? (await uniqueDeviceHandle(c.env, identity, pending.device_name, pending.machine_id));
  const deviceId = newId("dev");
  const cloudToken = `${DEVICE_TOKEN_PREFIX}${randomHex(32)}`;
  const tokenHash = await sha256Hex(cloudToken);
  const opsSecretSalt = randomHex(16);
  const opsSecret = (await deriveDeviceOpsSecret(c.env, { id: deviceId, ops_secret_salt: opsSecretSalt }))!;
  const grantCiphertext = await encryptGrant(serverKey, pending.device_code_hash, {
    cloud_url: requestApiOrigin(c.req.raw),
    cloud_token: cloudToken,
    ops_secret: opsSecret,
    handle,
    machine_id: pending.machine_id,
    device_id: deviceId,
    workspace_id: workspaceId,
  });
  const now = nowIso();

  const approveRequestStmt =
    deviceCap > 0
      ? c.env.DB.prepare(
          `UPDATE device_auth_requests
              SET status = 'approved', workspace_id = ?, approved_by_identity_id = ?, device_id = ?,
                  grant_ciphertext = ?, approved_at = ?
            WHERE user_code_hash = ? AND status = 'pending' AND expires_at > ?
              AND (
                EXISTS (
                  SELECT 1 FROM devices
                   WHERE workspace_id = ? AND machine_id = ? AND revoked_at IS NULL
                )
                OR (
                  SELECT COUNT(*) FROM devices
                   WHERE workspace_id = ? AND revoked_at IS NULL
                ) < ?
              )`,
        ).bind(
          workspaceId,
          identity.id,
          deviceId,
          grantCiphertext,
          now,
          codeHash,
          now,
          workspaceId,
          pending.machine_id,
          workspaceId,
          deviceCap,
        )
      : c.env.DB.prepare(
          `UPDATE device_auth_requests
              SET status = 'approved', workspace_id = ?, approved_by_identity_id = ?, device_id = ?,
                  grant_ciphertext = ?, approved_at = ?
            WHERE user_code_hash = ? AND status = 'pending' AND expires_at > ?`,
        ).bind(workspaceId, identity.id, deviceId, grantCiphertext, now, codeHash, now);
  const statements = [
    approveRequestStmt,
    c.env.DB.prepare(
      `UPDATE devices
          SET revoked_at = ?, updated_at = ?
        WHERE workspace_id = ? AND machine_id = ? AND revoked_at IS NULL
          AND EXISTS (
            SELECT 1 FROM device_auth_requests
             WHERE user_code_hash = ? AND device_id = ? AND status = 'approved'
          )`,
    ).bind(now, now, workspaceId, pending.machine_id, codeHash, deviceId),
    c.env.DB.prepare(
      `INSERT INTO devices
         (id, workspace_id, owner_identity_id, device_name, machine_id, os, arch, handle,
          token_hash, ops_secret_salt, connected_agents, last_seen_at, created_at, updated_at, revoked_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', NULL, ?, ?, NULL
        WHERE EXISTS (
          SELECT 1 FROM device_auth_requests
           WHERE user_code_hash = ? AND device_id = ? AND status = 'approved'
        )`,
    ).bind(
      deviceId,
      workspaceId,
      identity.id,
      pending.device_name,
      pending.machine_id,
      pending.os,
      pending.arch,
      handle,
      tokenHash,
      opsSecretSalt,
      now,
      now,
      codeHash,
      deviceId,
    ),
    c.env.DB.prepare(
      `INSERT INTO audit_events (workspace_id, id, actor, action, subject, detail, created_at)
       SELECT ?, ?, ?, 'device.approved', ?, ?, ?
        WHERE EXISTS (
          SELECT 1 FROM device_auth_requests
           WHERE user_code_hash = ? AND device_id = ? AND status = 'approved'
        )`,
    ).bind(
      workspaceId,
      newId("aud"),
      identity.handle,
      deviceId,
      JSON.stringify({
        device_name: pending.device_name,
        machine_id: pending.machine_id,
        handle,
        ...(replaced ? { replaced_device_id: replaced.id } : {}),
      }),
      now,
      codeHash,
      deviceId,
    ),
  ];
  if (replaced) {
    statements.push(
      c.env.DB.prepare(
        `INSERT INTO audit_events (workspace_id, id, actor, action, subject, detail, created_at)
         SELECT ?, ?, ?, 'device.replaced', ?, ?, ?
          WHERE EXISTS (
            SELECT 1 FROM device_auth_requests
             WHERE user_code_hash = ? AND device_id = ? AND status = 'approved'
          )`,
      ).bind(
        workspaceId,
        newId("aud"),
        identity.handle,
        deviceId,
        JSON.stringify({
          replaced_device_id: replaced.id,
          replaced_device_name: replaced.device_name,
          machine_id: pending.machine_id,
        }),
        now,
        codeHash,
        deviceId,
      ),
    );
  }
  const results = await c.env.DB.batch(statements);

  if (Number(results[0]?.meta?.changes ?? 0) === 0) {
    const existing = await c.env.DB.prepare(
      "SELECT status, expires_at FROM device_auth_requests WHERE user_code_hash = ?",
    )
      .bind(codeHash)
      .first<{ status: string; expires_at: string }>();
    if (!existing || Date.parse(existing.expires_at) <= Date.now()) {
      return jsonError(c, 410, "expired_token", "Device authorization request has expired");
    }
    if (existing.status === "pending") {
      return jsonError(c, 429, "device_limit_reached", "Active device limit reached for this workspace");
    }
    return jsonError(c, 409, "already_handled", "Device authorization request was already handled");
  }

  let streamsClosed = 0;
  let streamsError: string | undefined;
  if (replaced) {
    const closed = await closeDeviceStreams(c.env, workspaceId, replaced.id);
    streamsClosed = closed.closed;
    streamsError = closed.error;
  }
  return c.json({
    approved: true,
    device: {
      id: deviceId,
      device_name: pending.device_name,
      machine_id: pending.machine_id,
      os: pending.os,
      arch: pending.arch,
      handle,
      workspace_id: workspaceId,
      created_at: now,
    },
    replaces_device: replaced
      ? { id: replaced.id, device_name: replaced.device_name, handle: replaced.handle }
      : null,
    ...(replaced ? { streams_closed: streamsClosed } : {}),
    ...(streamsError ? { streams_error: streamsError } : {}),
  });
}

export async function handleDeviceDeny(c: Context<AppEnv>): Promise<Response> {
  if (!deviceAuthServerKey(c.env)) {
    return jsonError(c, 503, "device_auth_not_configured", "Device authorization is not configured");
  }
  const denied = requireInteractivePrivileged(c, { json: true });
  if (denied) return denied;
  const limit = takeRateLimit(c.env, `device-deny:${clientIp(c.req.raw)}`, "device_poll");
  if (limit !== null) return rateLimitResponse(c, limit);

  const parsed = await readJsonObject(c, 32 * 1024);
  if (!parsed.ok) return parsed.response;
  const rawCode = typeof parsed.value.code === "string" ? parsed.value.code : "";
  const normalized = normalizeUserCode(rawCode);
  if (!normalized) return jsonError(c, 400, "invalid_code", "code is invalid");
  const identity = c.get("identity");
  const codeHash = await sha256Hex(normalized);
  const now = nowIso();

  const results = await c.env.DB.batch([
    c.env.DB.prepare(
      `UPDATE device_auth_requests
          SET status = 'denied', grant_ciphertext = NULL
        WHERE user_code_hash = ? AND status = 'pending' AND expires_at > ?`,
    ).bind(codeHash, now),
    c.env.DB.prepare(
      `INSERT INTO audit_events (workspace_id, id, actor, action, subject, detail, created_at)
       SELECT ?, ?, ?, 'device.denied', ?, '{}', ?
        WHERE changes() > 0`,
    ).bind(identity.workspace_id, newId("aud"), identity.handle, codeHash.slice(0, 16), now),
  ]);
  if (Number(results[0]?.meta?.changes ?? 0) === 0) {
    const existing = await c.env.DB.prepare(
      "SELECT status, expires_at FROM device_auth_requests WHERE user_code_hash = ?",
    )
      .bind(codeHash)
      .first<{ status: string; expires_at: string }>();
    if (existing && Date.parse(existing.expires_at) <= Date.now()) {
      return jsonError(c, 410, "expired_token", "Device authorization request has expired");
    }
    if (existing) return jsonError(c, 409, "already_handled", "Device authorization request was already handled");
    return jsonError(c, 404, "not_found", "Device authorization request not found");
  }
  return c.json({ denied: true });
}

export async function handleDevicePoll(c: Context<AppEnv>): Promise<Response> {
  const serverKey = deviceAuthServerKey(c.env);
  if (!serverKey) {
    return jsonError(c, 503, "device_auth_not_configured", "Device authorization is not configured");
  }
  const ipLimit = takeRateLimit(c.env, `device-poll-ip:${clientIp(c.req.raw)}`, "device_poll_ip");
  if (ipLimit !== null) return rateLimitResponse(c, ipLimit);

  const parsed = await readJsonObject(c, 16 * 1024);
  if (!parsed.ok) return parsed.response;
  const deviceCode = typeof parsed.value.device_code === "string" ? parsed.value.device_code.trim() : "";
  if (!deviceCode) {
    return deviceError(c, 400, "invalid_request", "device_code is required");
  }
  const codeHash = await sha256Hex(deviceCode);
  const codeLimit = takeRateLimit(c.env, `device-poll-code:${codeHash}`, "device_poll_code");
  if (codeLimit !== null) return rateLimitResponse(c, codeLimit);

  const row = await c.env.DB.prepare("SELECT * FROM device_auth_requests WHERE device_code_hash = ?")
    .bind(codeHash)
    .first<DeviceAuthRequestRow>();
  if (!row) return deviceError(c, 400, "expired_token", "Device code expired or invalid");

  const now = nowIso();
  const nowMs = Date.parse(now);
  if (row.status === "expired" || row.status === "consumed") {
    return deviceError(c, 400, "expired_token", "Device code expired or invalid");
  }
  if (Date.parse(row.expires_at) <= nowMs) {
    if (row.status === "pending" || row.status === "approved") {
      await c.env.DB.prepare(
        `UPDATE device_auth_requests
            SET status = 'expired', grant_ciphertext = NULL
          WHERE device_code_hash = ? AND status IN ('pending', 'approved')`,
      )
        .bind(codeHash)
        .run();
    }
    return deviceError(c, 400, "expired_token", "Device code expired or invalid");
  }
  if (row.status === "denied") {
    return deviceError(c, 400, "access_denied", "Device authorization was denied");
  }

  if (row.last_polled_at) {
    const last = Date.parse(row.last_polled_at);
    const minGapMs = Math.max(0, (row.interval_sec - 0.5) * 1000);
    if (Number.isFinite(last) && nowMs - last < minGapMs) {
      const nextInterval = Math.min(row.interval_sec + 5, 60);
      return deviceError(c, 400, "slow_down", "Polling too fast", { interval: nextInterval });
    }
  }

  if (row.status === "pending") {
    await c.env.DB.prepare(
      "UPDATE device_auth_requests SET last_polled_at = ? WHERE device_code_hash = ? AND status = 'pending'",
    )
      .bind(now, codeHash)
      .run();
    return deviceError(c, 400, "authorization_pending", "Waiting for user approval", {
      interval: row.interval_sec,
    });
  }

  if (row.status === "approved") {
    const sealed = row.grant_ciphertext;
    if (!sealed) return deviceError(c, 400, "expired_token", "Device code expired or invalid");
    const consumed = await c.env.DB.prepare(
      `UPDATE device_auth_requests
          SET status = 'consumed', grant_ciphertext = NULL, consumed_at = ?
        WHERE device_code_hash = ? AND status = 'approved' AND expires_at > ?`,
    )
      .bind(now, codeHash, now)
      .run();
    if (Number(consumed.meta?.changes ?? 0) !== 1) {
      return deviceError(c, 400, "expired_token", "Device code expired or invalid");
    }
    let grant: Record<string, unknown>;
    try {
      grant = await decryptGrant(serverKey, codeHash, sealed);
    } catch {
      return jsonError(c, 500, "grant_failed", "Could not decrypt device grant");
    }
    return c.json(grant, 200, { "cache-control": "no-store" });
  }

  return deviceError(c, 400, "expired_token", "Device code expired or invalid");
}

export async function resolveDeviceBearer(env: Env, token: string): Promise<DeviceRow | null> {
  if (!token.startsWith(DEVICE_TOKEN_PREFIX)) return null;
  const hash = await sha256Hex(token);
  const row = await env.DB.prepare(
    `SELECT d.* FROM devices d
       JOIN identities i ON i.id = d.owner_identity_id
      WHERE d.token_hash = ? AND d.revoked_at IS NULL
        AND i.role <> 'observer' AND i.board_view = 'full'`,
  )
    .bind(hash)
    .first<DeviceRow>();
  if (!row) return null;
  if (row.token_hash.length !== 64 || !constantTimeEqual(row.token_hash, hash)) return null;
  return row;
}

function parseConnectedAgents(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === "string") : [];
  } catch {
    return [];
  }
}

export async function recordDeviceHeartbeat(
  env: Env,
  identity: Identity,
  connectedAgents?: string[],
): Promise<void> {
  if (!identity.device_id) return;
  const row = await env.DB.prepare(
    "SELECT last_seen_at, connected_agents FROM devices WHERE id = ? AND workspace_id = ? AND revoked_at IS NULL",
  )
    .bind(identity.device_id, identity.workspace_id)
    .first<{ last_seen_at: string | null; connected_agents: string }>();
  if (!row) return;
  const now = nowIso();
  const lastMs = row.last_seen_at ? Date.parse(row.last_seen_at) : NaN;
  const stale = !row.last_seen_at || !Number.isFinite(lastMs) || Date.now() - lastMs > 60_000;
  const agentsChanged =
    connectedAgents !== undefined &&
    JSON.stringify(connectedAgents) !== JSON.stringify(parseConnectedAgents(row.connected_agents));
  const nextAgents = connectedAgents !== undefined ? JSON.stringify(connectedAgents) : row.connected_agents;
  if (!stale && !agentsChanged) return;
  await env.DB.prepare(
    `UPDATE devices
        SET last_seen_at = CASE WHEN ? = 1 THEN ? ELSE last_seen_at END,
            connected_agents = ?,
            updated_at = ?
      WHERE id = ? AND workspace_id = ? AND revoked_at IS NULL`,
  )
    .bind(stale ? 1 : 0, now, nextAgents, now, identity.device_id, identity.workspace_id)
    .run();
}

export async function handleListDevices(c: Context<AppEnv>): Promise<Response> {
  const identity = c.get("identity");
  if (!isPrivileged(identity)) {
    return jsonError(c, 403, "forbidden", "Only owner or admin may list connected devices");
  }
  const includeRevoked = c.req.query("include_revoked") === "1" || c.req.query("include_revoked") === "true";
  const sql = includeRevoked
    ? "SELECT * FROM devices WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 200"
    : "SELECT * FROM devices WHERE workspace_id = ? AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 200";
  const rows = await c.env.DB.prepare(sql).bind(identity.workspace_id).all<DeviceRow>();

  const presenceByKey = new Map<string, PresenceRow>();
  try {
    const response = await hubStub(c.env, identity.workspace_id).fetch("https://workspace-hub/presence");
    if (response.ok) {
      const body = (await response.json()) as { presence?: PresenceRow[] };
      for (const row of body.presence ?? []) {
        presenceByKey.set(`${row.handle}::${row.machine_id}`, row);
      }
    }
  } catch {
  }

  const devices = (rows.results ?? []).map((row: DeviceRow) => {
    const presence = presenceByKey.get(`${row.handle}::${row.machine_id}`);
    const online = Boolean(presence && presence.status !== "offline" && !presence.stale);
    return {
      id: row.id,
      workspace_id: row.workspace_id,
      device_name: row.device_name,
      machine_id: row.machine_id,
      os: row.os,
      arch: row.arch,
      handle: row.handle,
      connected_agents: parseConnectedAgents(row.connected_agents),
      last_seen_at: row.last_seen_at,
      created_at: row.created_at,
      updated_at: row.updated_at,
      revoked_at: row.revoked_at,
      online,
      presence_status: presence?.status ?? "offline",
      presence_updated_at: presence?.updated_at ?? null,
    };
  });
  return c.json({ devices });
}

export async function handleRevokeDevice(c: Context<AppEnv>): Promise<Response> {
  const identity = c.get("identity");
  if (!isPrivileged(identity)) {
    return jsonError(c, 403, "forbidden", "Only owner or admin may revoke devices");
  }
  if (identity.auth_method === "cookie" || identity.auth_method === "access") {
    const csrf = requireCsrf(c, { requireJson: false });
    if (csrf) return csrf;
  }
  const id = c.req.param("id") ?? "";
  if (!id || id.length > 128) return jsonError(c, 400, "invalid_id", "device id is required");
  const device = await c.env.DB.prepare("SELECT * FROM devices WHERE id = ? AND workspace_id = ?")
    .bind(id, identity.workspace_id)
    .first<DeviceRow>();
  if (!device) return jsonError(c, 404, "not_found", "Device not found");
  const now = nowIso();
  const detail = JSON.stringify({
    device_name: device.device_name,
    machine_id: device.machine_id,
    handle: device.handle,
  });
  const results = await c.env.DB.batch([
    c.env.DB.prepare(
      `UPDATE devices SET revoked_at = ?, updated_at = ?
        WHERE id = ? AND workspace_id = ? AND revoked_at IS NULL`,
    ).bind(now, now, id, identity.workspace_id),
    c.env.DB.prepare(
      `INSERT INTO audit_events (workspace_id, id, actor, action, subject, detail, created_at)
       SELECT ?, ?, ?, 'device.revoked', ?, ?, ?
        WHERE changes() > 0`,
    ).bind(device.workspace_id, newId("aud"), identity.handle, id, detail, now),
  ]);
  const revoked = Number(results[0]?.meta?.changes ?? 0) > 0;
  const closed = await closeDeviceStreams(c.env, device.workspace_id, id);
  return c.json({
    revoked: revoked || device.revoked_at !== null,
    id,
    streams_closed: closed.closed,
    ...(closed.error ? { streams_error: closed.error } : {}),
  });
}

export async function handleSelfRevokeDevice(c: Context<AppEnv>): Promise<Response> {
  const identity = c.get("identity");
  if (identity.auth_method !== "device" || !identity.device_id) {
    return jsonError(c, 403, "device_token_required", "A device bearer token is required");
  }
  const device = await c.env.DB.prepare(
    "SELECT * FROM devices WHERE id = ? AND workspace_id = ? AND revoked_at IS NULL",
  )
    .bind(identity.device_id, identity.workspace_id)
    .first<DeviceRow>();
  if (!device) return jsonError(c, 404, "not_found", "Device not found");
  const now = nowIso();
  const detail = JSON.stringify({
    device_name: device.device_name,
    machine_id: device.machine_id,
    self: true,
  });
  const results = await c.env.DB.batch([
    c.env.DB.prepare(
      `UPDATE devices SET revoked_at = ?, updated_at = ?
        WHERE id = ? AND workspace_id = ? AND revoked_at IS NULL`,
    ).bind(now, now, device.id, identity.workspace_id),
    c.env.DB.prepare(
      `INSERT INTO audit_events (workspace_id, id, actor, action, subject, detail, created_at)
       SELECT ?, ?, ?, 'device.revoked', ?, ?, ?
        WHERE changes() > 0`,
    ).bind(device.workspace_id, newId("aud"), identity.handle, device.id, detail, now),
  ]);
  const revoked = Number(results[0]?.meta?.changes ?? 0) > 0;
  const closed = await closeDeviceStreams(c.env, device.workspace_id, device.id);
  return c.json({
    revoked,
    id: device.id,
    streams_closed: closed.closed,
    ...(closed.error ? { streams_error: closed.error } : {}),
  });
}

