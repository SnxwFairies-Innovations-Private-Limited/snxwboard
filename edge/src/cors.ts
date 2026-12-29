import type { MiddlewareHandler } from "hono";
import type { AppEnv } from "./types";
import { errorBody } from "./http";

const CORS_ALLOW_METHODS = "GET, POST, PUT, PATCH, DELETE, OPTIONS";
const CORS_ALLOW_HEADERS =
  "Authorization, Content-Type, Last-Event-ID, Accept, Cache-Control, X-Snxw-Csrf";
const CORS_MAX_AGE = "600";

function normalizeOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("*")) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (url.username || url.password) return null;
    if (trimmed !== url.origin) return null;
    return url.origin;
  } catch {
    return null;
  }
}

export function parseAllowedOrigins(raw: string | undefined): Set<string> {
  const allowed = new Set<string>();
  if (!raw) return allowed;
  for (const part of raw.split(",")) {
    const origin = normalizeOrigin(part);
    if (origin) allowed.add(origin);
  }
  return allowed;
}

function matchAllowedOrigin(
  requestOrigin: string | undefined,
  rawAllowlist: string | undefined,
): string | null {
  if (!requestOrigin || !rawAllowlist) return null;
  const normalized = normalizeOrigin(requestOrigin);
  if (!normalized) return null;
  const allowed = parseAllowedOrigins(rawAllowlist);
  return allowed.has(normalized) ? normalized : null;
}

function nextVaryValue(current: string | null): string | null {
  if (!current) return "Origin";
  const values = current.split(",").map((part) => part.trim().toLowerCase());
  if (values.includes("origin")) return null;
  return `${current}, Origin`;
}

export const corsMiddleware: MiddlewareHandler<AppEnv> = async (c, next) => {
  const origin = c.req.header("origin");
  const allowedOrigin = matchAllowedOrigin(origin, c.env.CORS_ALLOWED_ORIGINS);

  if (c.req.method === "OPTIONS") {
    if (!allowedOrigin) {
      return c.json(errorBody("origin_not_allowed", "CORS origin is not allowed"), 403);
    }
    return new Response(null, {
      status: 204,
      headers: {
        "access-control-allow-origin": allowedOrigin,
        "access-control-allow-credentials": "true",
        "access-control-allow-methods": CORS_ALLOW_METHODS,
        "access-control-allow-headers": CORS_ALLOW_HEADERS,
        "access-control-max-age": CORS_MAX_AGE,
        vary: "Origin",
      },
    });
  }

  await next();
  if (c.res.status === 101) return;

  if (allowedOrigin) {
    c.header("access-control-allow-origin", allowedOrigin);
    c.header("access-control-allow-credentials", "true");
    const vary = nextVaryValue(c.res.headers.get("vary"));
    if (vary) {
      c.header("vary", vary);
    }
  }
};
