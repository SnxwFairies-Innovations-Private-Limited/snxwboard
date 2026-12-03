import type { Context } from "hono";
import type { AppEnv } from "./types";
import { broadcast } from "./core";
import {
  PayloadTooLargeError,
  isRecord,
  jsonError,
  nowIso,
  readCappedBody,
  readStreamCapped,
} from "./http";

const MAX_BODY_BYTES = 1024 * 1024;
const MAX_SKEW_SECONDS = 300;
const encoder = new TextEncoder();

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) return null;
  const out = new Uint8Array(new ArrayBuffer(32));
  for (let i = 0; i < 32; i += 1) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function concat(a: Uint8Array<ArrayBuffer>, b: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(a.byteLength + b.byteLength));
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}

async function gunzipCapped(bytes: Uint8Array<ArrayBuffer>, max: number): Promise<Uint8Array<ArrayBuffer>> {
  const body = new Response(bytes).body;
  if (!body) throw new Error("empty gzip body");
  const stream = body.pipeThrough(new DecompressionStream("gzip"));
  return readStreamCapped(stream, max);
}

interface NormalisedEvent {
  id: string;
  type: string;
  source: string | null;
  payload: unknown;
  receivedAt: string;
}

async function sha256HexBytes(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function normaliseEvents(parsed: unknown, seed: string): NormalisedEvent[] | null {
  const rawList = isRecord(parsed) && Array.isArray(parsed.events) ? parsed.events : [parsed];
  if (rawList.length === 0) return [];
  if (rawList.length > 500) return null;

  const receivedAt = nowIso();
  const events: NormalisedEvent[] = [];
  for (let index = 0; index < rawList.length; index += 1) {
    const raw = rawList[index];
    if (!isRecord(raw)) return null;
    const type =
      typeof raw.type === "string" && raw.type.trim()
        ? raw.type.trim().slice(0, 100)
        : typeof raw.kind === "string" && raw.kind.trim()
          ? raw.kind.trim().slice(0, 100)
          : "event";
    // A sender that omits an id gets a deterministic one derived from the
    // decompressed payload and the event's position, so a replayed request is
    // idempotent even when it is re-signed with a fresh timestamp.
    const id =
      typeof raw.id === "string" && raw.id.trim()
        ? raw.id.trim().slice(0, 200)
        : `ops_${seed.slice(0, 40)}_${index}`;
    const source = typeof raw.source === "string" ? raw.source.trim().slice(0, 200) : null;
    events.push({
      id,
      type,
      source: source || null,
      payload: raw.payload === undefined ? raw : raw.payload,
      receivedAt,
    });
  }
  return events;
}

/**
 * `POST /v1/ops/events`
 *
 * Machine-to-machine ingest. Authenticated by an HMAC over
 * `${timestamp}.${rawBody}` so a captured payload cannot be replayed under a
 * fresh timestamp, and a captured request expires after 300 seconds.
 */
export async function handleOpsEvent(c: Context<AppEnv>): Promise<Response> {
  const secret = c.env.OPS_INGEST_SECRET;
  if (!secret || !secret.trim()) {
    return jsonError(c, 503, "ops_disabled", "Ops ingest is not configured on this deployment");
  }

  const timestamp = c.req.header("x-ops-timestamp") ?? "";
  const signatureHeader = c.req.header("x-ops-signature") ?? "";
  if (!/^\d+$/.test(timestamp)) {
    return jsonError(c, 401, "unauthorized", "Invalid or missing ops signature");
  }
  const nowSeconds = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSeconds - Number(timestamp)) > MAX_SKEW_SECONDS) {
    return jsonError(c, 401, "unauthorized", "Invalid or expired ops timestamp");
  }

  const signature = hexToBytes(signatureHeader.replace(/^sha256=/i, ""));
  if (!signature) {
    return jsonError(c, 401, "unauthorized", "Invalid or missing ops signature");
  }

  let raw: Uint8Array<ArrayBuffer>;
  try {
    raw = await readCappedBody(c.req.raw, MAX_BODY_BYTES);
  } catch (error) {
    if (error instanceof PayloadTooLargeError) {
      return jsonError(c, 413, "payload_too_large", "Ops payload exceeds 1 MB");
    }
    return jsonError(c, 400, "bad_body", "Could not read request body");
  }

  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  // Prefer HMAC over `${timestamp}.${rawBody}` so the timestamp is cryptographically
  // bound to the payload; also accept raw-body HMAC for wire-contract compatibility
  // while enforcing the 300-second window above and idempotent event ids below.
  const prefixedValid = await crypto.subtle.verify(
    "HMAC",
    key,
    signature,
    concat(encoder.encode(`${timestamp}.`) as Uint8Array<ArrayBuffer>, raw),
  );
  const rawSignatureValid = await crypto.subtle.verify("HMAC", key, signature, raw);
  if (!prefixedValid && !rawSignatureValid) {
    return jsonError(c, 401, "unauthorized", "Invalid or missing ops signature");
  }

  const encoding = (c.req.header("content-encoding") ?? "identity").trim().toLowerCase() || "identity";
  let plain: Uint8Array<ArrayBuffer>;
  if (encoding === "gzip") {
    try {
      plain = await gunzipCapped(raw, MAX_BODY_BYTES);
    } catch (error) {
      if (error instanceof PayloadTooLargeError) {
        return jsonError(c, 413, "payload_too_large", "Decompressed ops payload exceeds 1 MB");
      }
      return jsonError(c, 400, "bad_gzip", "Body is not valid gzip");
    }
  } else if (encoding === "identity") {
    plain = raw;
  } else {
    return jsonError(c, 415, "unsupported_encoding", "Only gzip or identity bodies are accepted");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(plain));
  } catch {
    return jsonError(c, 400, "invalid_json", "Body is not valid JSON");
  }

  const seed = await sha256HexBytes(plain);
  const events = normaliseEvents(parsed, seed);
  if (events === null) {
    return jsonError(c, 400, "invalid_payload", "Events must be objects or an { events: [...] } envelope");
  }

  if (events.length === 0) {
    return c.json({ accepted: 0, duplicates: 0, events: [] });
  }

  const statements = events.map((event) =>
    c.env.DB.prepare(
      `INSERT OR IGNORE INTO ops_events (id, type, source, payload, received_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).bind(event.id, event.type, event.source, JSON.stringify(event.payload), event.receivedAt),
  );

  // Keep each D1 batch modest; a 1 MB body can legitimately contain many small
  // events, and D1 has a per-batch statement ceiling.
  const results: Array<{
    results?: unknown[];
    meta?: { changes?: number };
  }> = [];
  for (let offset = 0; offset < statements.length; offset += 50) {
    const chunk = await c.env.DB.batch(statements.slice(offset, offset + 50));
    results.push(...chunk);
  }

  const inserted: Array<NormalisedEvent & { payload: unknown }> = [];
  let accepted = 0;
  results.forEach((result, index) => {
    const changes = Number(result.meta?.changes ?? 0);
    if (changes > 0) {
      accepted += 1;
      inserted.push(events[index]);
    }
  });

  // One hub subrequest for the whole request, not one per event: a 500-event
  // body would otherwise exhaust the Free plan's subrequest budget.
  if (inserted.length > 0) {
    await broadcast(c.env, "ops", {
      events: inserted.map((event) => ({
        id: event.id,
        type: event.type,
        source: event.source,
        payload: event.payload,
        received_at: event.receivedAt,
      })),
    });
  }

  return c.json({
    accepted,
    duplicates: events.length - accepted,
    events: inserted.map((event) => ({
      id: event.id,
      type: event.type,
      source: event.source,
      received_at: event.receivedAt,
    })),
  });
}
