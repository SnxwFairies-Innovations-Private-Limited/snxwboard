import type { Context } from "hono";
import type { AppEnv } from "./types";

const HANDLE_RE = /^@[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function nowIso(): string {
  return new Date().toISOString();
}

export function newId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "")}`;
}

export function normalizeHandle(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const withAt = trimmed.startsWith("@") ? trimmed : `@${trimmed}`;
  return HANDLE_RE.test(withAt) ? withAt : null;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function optionalString(value: unknown, max = 4096): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed;
}

export function errorBody(code: string, message: string, extra?: unknown) {
  return { error: { code, message, ...(extra === undefined ? {} : { detail: extra }) } };
}

export function jsonError(
  c: Context<AppEnv>,
  status: 400 | 401 | 403 | 404 | 405 | 409 | 410 | 413 | 415 | 429 | 500 | 501 | 502 | 503,
  code: string,
  message: string,
): Response {
  return c.json(errorBody(code, message), status);
}

export function utf8Length(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

export class PayloadTooLargeError extends Error {
  constructor() {
    super("payload too large");
    this.name = "PayloadTooLargeError";
  }
}

export async function readStreamCapped(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          void reader.cancel().catch(() => undefined);
        } catch {
        }
        throw new PayloadTooLargeError();
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
    }
  }
  const out = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export async function readCappedBody(
  request: Request,
  maxBytes: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > maxBytes) throw new PayloadTooLargeError();
  if (!request.body) return new Uint8Array(new ArrayBuffer(0));
  return readStreamCapped(request.body, maxBytes);
}

export type JsonRecordResult =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; status: 400 | 413; code: string; message: string };

export async function readCappedJsonRecord(
  request: Request,
  maxBytes = 256 * 1024,
): Promise<JsonRecordResult> {
  let raw: Uint8Array<ArrayBuffer>;
  try {
    raw = await readCappedBody(request, maxBytes);
  } catch (error) {
    if (error instanceof PayloadTooLargeError) {
      return { ok: false, status: 413, code: "payload_too_large", message: "Request body is too large" };
    }
    return { ok: false, status: 400, code: "bad_body", message: "Could not read request body" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return { ok: false, status: 400, code: "invalid_json", message: "Body is not valid JSON" };
  }
  if (!isRecord(parsed)) {
    return { ok: false, status: 400, code: "invalid_json", message: "Body must be a JSON object" };
  }
  return { ok: true, value: parsed };
}

export async function readJsonObject(
  c: Context<AppEnv>,
  maxBytes = 256 * 1024,
): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; response: Response }> {
  const result = await readCappedJsonRecord(c.req.raw, maxBytes);
  if (!result.ok) {
    return { ok: false, response: jsonError(c, result.status, result.code, result.message) };
  }
  return result;
}

export function parsePositiveInt(value: unknown, fallback: number, min = 1, max = 1000): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(n) || n < min || n > max) return fallback;
  return n;
}

export function normalizeTags(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((tag): tag is string => typeof tag === "string")
    .map((tag) => tag.trim().slice(0, 64))
    .filter(Boolean)
    .slice(0, 32);
}

export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}
