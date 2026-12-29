import type { MiddlewareHandler } from "hono";
import type { AppEnv, Env, Identity } from "./types";
import { jsonError } from "./http";

const WINDOW_MS = 60_000;
const DEFAULT_LIMIT_PER_MIN = 120;
const CLIP_LIMIT_PER_MIN = 20;
const DEVICE_START_LIMIT_PER_MIN = 15;
const DEVICE_POLL_LIMIT_PER_MIN = 90;
const DEVICE_POLL_CODE_LIMIT_PER_MIN = 15;
const DEVICE_POLL_IP_LIMIT_PER_MIN = 30;
const MAX_LIMIT_PER_MIN = 10_000;
export const MAX_TRACKED_KEYS = 5_000;

export const CLIP_PATH = "/v1/notes/clip";
export const RATE_LIMITED_MESSAGE = "Too many requests";

export type RateBucket =
  | "general"
  | "clip"
  | "device_start"
  | "device_poll"
  | "device_poll_code"
  | "device_poll_ip";

const windows = new Map<string, number[]>();

export function clearRateLimits(): void {
  windows.clear();
}

export function trackedRateLimitKeys(): number {
  return windows.size;
}

export function rateLimitPerMinute(env: Env): number {
  const raw = env.RATE_LIMIT_PER_MIN?.trim();
  if (!raw || !/^\d+$/.test(raw)) return DEFAULT_LIMIT_PER_MIN;
  return Math.min(Number(raw), MAX_LIMIT_PER_MIN);
}

function dropExpired(cutoff: number): void {
  for (const [key, hits] of windows) {
    if (hits[hits.length - 1] > cutoff) return;
    windows.delete(key);
  }
}

function track(key: string, hits: number[], cutoff: number): void {
  windows.delete(key);
  if (windows.size >= MAX_TRACKED_KEYS) dropExpired(cutoff);
  while (windows.size >= MAX_TRACKED_KEYS) {
    const oldest = windows.keys().next().value;
    if (oldest === undefined) break;
    windows.delete(oldest);
  }
  windows.set(key, hits);
}

export function takeRateLimit(
  env: Env,
  handle: string,
  bucket: RateBucket,
  cost = 1,
  now = Date.now(),
  workspaceId = "workspace",
): number | null {
  const general = rateLimitPerMinute(env);
  if (general === 0 || cost < 1) return null;
  const limit =
    bucket === "clip"
      ? Math.min(CLIP_LIMIT_PER_MIN, general)
      : bucket === "device_start"
        ? Math.min(DEVICE_START_LIMIT_PER_MIN, general)
        : bucket === "device_poll"
          ? Math.min(DEVICE_POLL_LIMIT_PER_MIN, general)
          : bucket === "device_poll_code"
            ? Math.min(DEVICE_POLL_CODE_LIMIT_PER_MIN, general)
            : bucket === "device_poll_ip"
              ? Math.min(DEVICE_POLL_IP_LIMIT_PER_MIN, general)
              : general;
  const key = `${bucket}:${workspaceId}:${handle.toLowerCase()}`;
  const cutoff = now - WINDOW_MS;
  const hits = (windows.get(key) ?? []).filter((at) => at > cutoff);
  const excess = hits.length + cost - limit;
  if (excess > 0) {
    const freesAt = hits[Math.min(excess, hits.length) - 1] ?? now;
    if (hits.length > 0) track(key, hits, cutoff);
    return Math.max(1, Math.ceil((freesAt + WINDOW_MS - now) / 1000));
  }
  for (let i = 0; i < cost; i += 1) hits.push(now);
  track(key, hits, cutoff);
  return null;
}


export function takeFixedRateLimit(
  key: string,
  limit: number,
  cost = 1,
  now = Date.now(),
): number | null {
  if (limit <= 0 || cost < 1) return null;
  const windowKey = `fixed:${key}`;
  const cutoff = now - WINDOW_MS;
  const hits = (windows.get(windowKey) ?? []).filter((at) => at > cutoff);
  const excess = hits.length + cost - limit;
  if (excess > 0) {
    const freesAt = hits[Math.min(excess, hits.length) - 1] ?? now;
    if (hits.length > 0) track(windowKey, hits, cutoff);
    return Math.max(1, Math.ceil((freesAt + WINDOW_MS - now) / 1000));
  }
  for (let i = 0; i < cost; i += 1) hits.push(now);
  track(windowKey, hits, cutoff);
  return null;
}

export function takeWorkspaceRateLimit(
  env: Env,
  workspaceId: string,
  now = Date.now(),
): number | null {
  const general = rateLimitPerMinute(env);
  if (general === 0) return null;
  return takeFixedRateLimit(`ws:${workspaceId}`, Math.max(general * 2, 240), 1, now);
}

async function isSharedBucketExempt(
  env: Env,
  identity: Identity,
  method: string,
  path: string,
): Promise<boolean> {
  const upper = method.toUpperCase();
  if (upper === "POST" && path === "/v1/devices/self/revoke") {
    return identity.auth_method === "device" && Boolean(identity.device_id);
  }
  const match =
    upper === "DELETE"
      ? /^\/v1\/devices\/([^/]+)$/.exec(path)
      : upper === "POST"
        ? /^\/v1\/devices\/([^/]+)\/revoke$/.exec(path)
        : null;
  const rawId = match?.[1];
  if (!rawId || rawId === "self") return false;
  let id = rawId;
  try {
    id = decodeURIComponent(rawId);
  } catch {
  }
  try {
    const row = await env.DB.prepare(
      "SELECT revoked_at FROM devices WHERE id = ? AND workspace_id = ?",
    )
      .bind(id, identity.workspace_id || "workspace")
      .first<{ revoked_at: string | null }>();
    return Boolean(row && row.revoked_at === null);
  } catch {
    return false;
  }
}

export const rateLimit: MiddlewareHandler<AppEnv> = async (c, next) => {
  const identity = c.get("identity");
  if (!identity) return next();
  const workspaceId = identity.workspace_id || "workspace";
  const perHandle = takeRateLimit(c.env, identity.handle, "general", 1, Date.now(), workspaceId);
  if (perHandle !== null) {
    c.header("retry-after", String(perHandle));
    return jsonError(c, 429, "rate_limited", RATE_LIMITED_MESSAGE);
  }
  if (c.req.method === "POST" && c.req.path === CLIP_PATH) {
    const clip = takeRateLimit(c.env, identity.handle, "clip", 1, Date.now(), workspaceId);
    if (clip !== null) {
      c.header("retry-after", String(clip));
      return jsonError(c, 429, "rate_limited", RATE_LIMITED_MESSAGE);
    }
  }
  if (!(await isSharedBucketExempt(c.env, identity, c.req.method, c.req.path))) {
    const shared = takeWorkspaceRateLimit(c.env, workspaceId);
    if (shared !== null) {
      c.header("retry-after", String(shared));
      return jsonError(c, 429, "rate_limited", RATE_LIMITED_MESSAGE);
    }
  }
  return next();
};
