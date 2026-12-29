import type { Context } from "hono";
import type { AppEnv, Env, OpsDigestRow, OpsEventRow } from "./types";
import { DEVICE_TOKEN_PREFIX, isPrivileged, parseBearer } from "./auth";
import { clientIp, deriveDeviceOpsSecret, resolveDeviceBearer, deviceAuthServerKey } from "./device_auth";
import { broadcast } from "./core";
import {
  PayloadTooLargeError,
  isRecord,
  jsonError,
  newId,
  nowIso,
  optionalString,
  parsePositiveInt,
  readCappedBody,
  readStreamCapped,
} from "./http";
import { takeFixedRateLimit } from "./ratelimit";
import { secondsUntilUtcMidnight } from "./quotas";

const MAX_BODY_BYTES = 1024 * 1024;
const MAX_SKEW_SECONDS = 300;
const encoder = new TextEncoder();

export function hexToBytes(hex: string): Uint8Array<ArrayBuffer> | null {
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
  resolves: string | null;
  receivedAt: string;
}

export interface NormalizedOpsView {
  seq: number;
  id: string;
  type: string;
  kind: string;
  severity: string;
  repo: string | null;
  title: string;
  detail: string | null;
  link: string | null;
  resolves: string | null;
  source: string | null;
  received_at: string;
  resolved: boolean;
  payload: unknown;
}

export interface FactoryStageSpec {
  id: "agent" | "landing" | "gate" | "merge" | "postmerge" | "verdict";
  label: string;
  kinds: readonly string[];
  hint: string;
}

export const FACTORY_STAGES: readonly FactoryStageSpec[] = [
  { id: "agent", label: "Agent work", kinds: ["robot"], hint: "runs dispatched or finished" },
  { id: "landing", label: "Landing", kinds: ["pr_opened"], hint: "PRs opened, waiting on checks" },
  { id: "gate", label: "Gate", kinds: ["gate"], hint: "review and policy verdicts" },
  { id: "merge", label: "Merge", kinds: ["merged"], hint: "merged into default branch" },
  { id: "postmerge", label: "CI / batch", kinds: ["ci", "digest"], hint: "CI runs and daily digests" },
  { id: "verdict", label: "Verdict", kinds: ["fixed", "broken"], hint: "landed clean or broke" },
];

async function sha256HexBytes(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function extractResolves(payload: unknown): string | null {
  if (!isRecord(payload)) return null;
  const value = payload.resolves;
  return typeof value === "string" && value.trim() ? value.trim() : null;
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
    const id =
      typeof raw.id === "string" && raw.id.trim()
        ? raw.id.trim().slice(0, 200)
        : `ops_${seed.slice(0, 40)}_${index}`;
    const source = typeof raw.source === "string" ? raw.source.trim().slice(0, 200) : null;
    const payload = raw.payload === undefined ? raw : raw.payload;
    events.push({
      id,
      type,
      source: source || null,
      payload,
      resolves: extractResolves(payload),
      receivedAt,
    });
  }
  return events;
}

export async function verifySignedBody(
  c: Context<AppEnv>,
  secret: string,
  timestampHeader: string,
  signatureHeader: string,
): Promise<{ ok: true; raw: Uint8Array<ArrayBuffer> } | { ok: false; response: Response }> {
  if (!/^\d+$/.test(timestampHeader)) {
    return { ok: false, response: jsonError(c, 401, "unauthorized", "Invalid or missing ops signature") };
  }
  const nowSeconds = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSeconds - Number(timestampHeader)) > MAX_SKEW_SECONDS) {
    return { ok: false, response: jsonError(c, 401, "unauthorized", "Invalid or expired ops timestamp") };
  }
  const signature = hexToBytes(signatureHeader.replace(/^sha256=/i, ""));
  if (!signature) {
    return { ok: false, response: jsonError(c, 401, "unauthorized", "Invalid or missing ops signature") };
  }
  let raw: Uint8Array<ArrayBuffer>;
  try {
    raw = await readCappedBody(c.req.raw, MAX_BODY_BYTES);
  } catch (error) {
    if (error instanceof PayloadTooLargeError) {
      return { ok: false, response: jsonError(c, 413, "payload_too_large", "Ops payload exceeds 1 MB") };
    }
    return { ok: false, response: jsonError(c, 400, "bad_body", "Could not read request body") };
  }
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const prefixedValid = await crypto.subtle.verify(
    "HMAC",
    key,
    signature,
    concat(encoder.encode(`${timestampHeader}.`) as Uint8Array<ArrayBuffer>, raw),
  );
  if (!prefixedValid) {
    return { ok: false, response: jsonError(c, 401, "unauthorized", "Invalid or missing ops signature") };
  }
  return { ok: true, raw };
}

function safeParseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

export function normalizeOpsRow(row: OpsEventRow, resolvedIds: ReadonlySet<string>): NormalizedOpsView {
  const payload = safeParseJson(row.payload);
  const rec = isRecord(payload) ? payload : {};
  const kind =
    typeof rec.kind === "string" && rec.kind.trim()
      ? rec.kind.trim()
      : row.type;
  const severity =
    typeof rec.severity === "string" && rec.severity.trim()
      ? rec.severity.trim().toLowerCase()
      : kind === "broken"
        ? "bad"
        : kind === "needs_you" || kind === "blocked"
          ? "you"
          : kind === "fixed" || kind === "merged"
            ? "ok"
            : "info";
  const repo = typeof rec.repo === "string" && rec.repo.trim() ? rec.repo.trim() : null;
  const title =
    typeof rec.title === "string" && rec.title.trim()
      ? rec.title.trim()
      : typeof rec.summary === "string" && rec.summary.trim()
        ? rec.summary.trim()
        : `${row.type}${repo ? ` · ${repo}` : ""}`;
  const detail =
    typeof rec.detail === "string" && rec.detail.trim()
      ? rec.detail.trim()
      : typeof rec.message === "string" && rec.message.trim()
        ? rec.message.trim()
        : null;
  const link = typeof rec.link === "string" && rec.link.trim() ? rec.link.trim() : null;
  const resolves = typeof rec.resolves === "string" && rec.resolves.trim() ? rec.resolves.trim() : null;
  return {
    seq: row.seq,
    id: row.id,
    type: row.type,
    kind,
    severity,
    repo,
    title,
    detail,
    link,
    resolves,
    source: row.source,
    received_at: row.received_at,
    resolved: resolvedIds.has(row.id),
    payload,
  };
}

export async function listNormalizedOpsEvents(
  env: Env,
  opts: {
    afterSeq?: number;
    limit?: number;
    type?: string;
    repo?: string;
    severity?: string;
    unresolved?: boolean;
    workspaceId?: string;
  } = {},
): Promise<NormalizedOpsView[]> {
  const limit = opts.limit ?? 100;
  const fetchLimit = Math.min(500, Math.max(limit * 2, 100));
  const afterSeq = opts.afterSeq ?? 0;
  const workspaceId = opts.workspaceId?.trim() || "workspace";

  const rows = await env.DB.prepare(
    afterSeq > 0
      ? `SELECT seq, id, type, source, payload, received_at
           FROM ops_events
          WHERE workspace_id = ? AND seq > ?
          ORDER BY seq ASC
          LIMIT ?`
      : `SELECT seq, id, type, source, payload, received_at
           FROM ops_events
          WHERE workspace_id = ?
          ORDER BY seq DESC
          LIMIT ?`,
  )
    .bind(...(afterSeq > 0 ? [workspaceId, afterSeq, fetchLimit] : [workspaceId, fetchLimit]))
    .all<OpsEventRow>();

  const rawRows = rows.results ?? [];
  const resolvedIds = new Set<string>();
  const resolverRows = await env.DB.prepare(
    `SELECT resolves FROM ops_events
      WHERE workspace_id = ? AND resolves IS NOT NULL
      ORDER BY seq DESC LIMIT 500`,
  )
    .bind(workspaceId)
    .all<{ resolves: string | null }>();
  for (const r of resolverRows.results ?? []) {
    if (typeof r.resolves === "string" && r.resolves.trim()) {
      resolvedIds.add(r.resolves.trim());
    }
  }

  let items = rawRows.map((row) => normalizeOpsRow(row, resolvedIds));
  if (opts.type) {
    const wanted = opts.type.toLowerCase();
    items = items.filter((e) => e.type.toLowerCase() === wanted || e.kind.toLowerCase() === wanted);
  }
  if (opts.repo) {
    const wanted = opts.repo.toLowerCase();
    items = items.filter((e) => (e.repo ?? "").toLowerCase().includes(wanted));
  }
  if (opts.severity) {
    const wanted = opts.severity.toLowerCase();
    items = items.filter((e) => e.severity.toLowerCase() === wanted);
  }
  if (opts.unresolved) {
    items = items.filter(
      (e) =>
        !e.resolved &&
        (e.kind === "broken" || e.kind === "blocked" || e.kind === "needs_you" || e.severity === "bad" || e.severity === "you"),
    );
  }
  return items.slice(0, limit);
}

export async function computeFactorySummary(env: Env, windowHours = 24, workspaceId = "workspace") {
  const safeWindow = Math.max(1, Math.min(168, windowHours));
  const cutoffIso = new Date(Date.now() - safeWindow * 3_600_000).toISOString();
  const workspace = workspaceId.trim() || "workspace";

  const recentRows = await env.DB.prepare(
    `SELECT seq, id, type, source, payload, received_at
       FROM ops_events
      WHERE workspace_id = ? AND received_at >= ?
      ORDER BY seq DESC
      LIMIT 500`,
  )
    .bind(workspace, cutoffIso)
    .all<OpsEventRow>();

  const resolvedIds = new Set<string>();
  const all = (recentRows.results ?? []).map((row) => {
    const parsed = safeParseJson(row.payload);
    if (isRecord(parsed) && typeof parsed.resolves === "string" && parsed.resolves.trim()) {
      resolvedIds.add(parsed.resolves.trim());
    }
    return row;
  });
  const events = all.map((row) => normalizeOpsRow(row, resolvedIds));

  const stages = FACTORY_STAGES.map((spec) => {
    const matching = events.filter((e) => spec.kinds.includes(e.kind) || spec.kinds.includes(e.type));
    const last = matching[0] ?? null;
    return {
      id: spec.id,
      label: spec.label,
      hint: spec.hint,
      kinds: spec.kinds,
      count: matching.length,
      last: last
        ? {
            id: last.id,
            kind: last.kind,
            title: last.title,
            repo: last.repo,
            received_at: last.received_at,
          }
        : null,
    };
  });

  const merges = events.filter((e) => e.kind === "merged" || e.type === "merged").length;
  const broken = events.filter((e) => e.kind === "broken" || e.type === "broken").length;
  const fixed = events.filter((e) => e.kind === "fixed" || e.type === "fixed").length;
  const verified = broken + fixed;

  const cardCounts = await env.DB.prepare(
    `SELECT
       SUM(CASE WHEN status = 'review' AND (snoozed_until IS NULL OR snoozed_until <= ?) THEN 1 ELSE 0 END) AS review_count,
       SUM(CASE WHEN status = 'blocked' THEN 1 ELSE 0 END) AS blocked_count
     FROM cards
     WHERE workspace_id = ?`,
  )
    .bind(nowIso(), workspace)
    .first<{ review_count: number | null; blocked_count: number | null }>();

  const unresolvedNeedsYou = events.filter((e) => !e.resolved && (e.kind === "needs_you" || e.severity === "you")).length;
  const unresolvedBlocked = events.filter((e) => !e.resolved && (e.kind === "blocked" || e.kind === "broken")).length;

  const needsYou = unresolvedNeedsYou + Number(cardCounts?.review_count ?? 0);
  const blocked = unresolvedBlocked + Number(cardCounts?.blocked_count ?? 0);

  const byRepo = new Map<string, { repo: string; count: number; last_at: string; last_kind: string; last_title: string }>();
  for (const e of events) {
    if (!e.repo) continue;
    const prev = byRepo.get(e.repo);
    if (!prev) {
      byRepo.set(e.repo, {
        repo: e.repo,
        count: 1,
        last_at: e.received_at,
        last_kind: e.kind,
        last_title: e.title,
      });
    } else {
      prev.count += 1;
    }
  }

  return {
    window_hours: safeWindow,
    stages,
    merges_per_hour: Number((merges / safeWindow).toFixed(2)),
    queue: { needs_you: needsYou, blocked, total: needsYou + blocked },
    break_fix_ratio: verified > 0 ? Number((broken / verified).toFixed(2)) : null,
    repos: [...byRepo.values()].sort((a, b) => b.count - a.count).slice(0, 20),
    considered: events.length,
    has_machine_data: events.length > 0,
  };
}

const DEFAULT_DAILY_EVENTS_CAP = 10_000;
const DEFAULT_DAILY_BYTES_CAP = 10 * 1024 * 1024;

function parseDailyCap(raw: string | undefined, fallback: number): number {
  const trimmed = raw?.trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) return fallback;
  return Number(trimmed);
}

function fixedLimitResponse(c: Context<AppEnv>, retryAfter: number): Response {
  c.header("retry-after", String(retryAfter));
  return jsonError(c, 429, "rate_limited", "Too many ops requests");
}

function quotaExceededResponse(c: Context<AppEnv>): Response {
  c.header("retry-after", String(secondsUntilUtcMidnight()));
  return jsonError(c, 429, "quota_exceeded", "Daily workspace ops quota exceeded");
}

export async function handleOpsEvent(c: Context<AppEnv>): Promise<Response> {
  let secret = "";
  let workspaceId = "workspace";
  let deviceId: string | null = null;
  const authorization = c.req.header("authorization") ?? null;
  const bearer = authorization !== null ? parseBearer(authorization) : null;
  if (bearer && bearer.startsWith(DEVICE_TOKEN_PREFIX)) {
    const device = await resolveDeviceBearer(c.env, bearer);
    if (!device) {
      return jsonError(c, 401, "unauthorized", "Unknown or revoked device token");
    }
    const deviceLimit = takeFixedRateLimit(`ops:device:${device.id}`, 60);
    if (deviceLimit !== null) return fixedLimitResponse(c, deviceLimit);
    const wsLimit = takeFixedRateLimit(`ops:ws:${device.workspace_id || "workspace"}`, 180);
    if (wsLimit !== null) return fixedLimitResponse(c, wsLimit);
    if (!deviceAuthServerKey(c.env)) {
      return jsonError(c, 503, "device_auth_not_configured", "Device authorization is not configured");
    }
    const derived = await deriveDeviceOpsSecret(c.env, device);
    if (!derived) {
      return jsonError(c, 503, "device_auth_not_configured", "Device authorization is not configured");
    }
    secret = derived;
    workspaceId = device.workspace_id || "workspace";
    deviceId = device.id;
  } else {
    const ipLimit = takeFixedRateLimit(`ops:ip:${clientIp(c.req.raw)}`, 60);
    if (ipLimit !== null) return fixedLimitResponse(c, ipLimit);
    const wsLimit = takeFixedRateLimit(`ops:ws:${workspaceId}`, 180);
    if (wsLimit !== null) return fixedLimitResponse(c, wsLimit);
    const configured = c.env.OPS_INGEST_SECRET;
    if (!configured || !configured.trim()) {
      return jsonError(c, 503, "ops_disabled", "Ops ingest is not configured on this deployment");
    }
    secret = configured;
  }

  const verified = await verifySignedBody(
    c,
    secret,
    c.req.header("x-ops-timestamp") ?? "",
    c.req.header("x-ops-signature") ?? "",
  );
  if (!verified.ok) return verified.response;
  const raw = verified.raw;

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
  const wsEventsLimit = takeFixedRateLimit(`ops:ws:${workspaceId}:events`, 500, events.length);
  if (wsEventsLimit !== null) return fixedLimitResponse(c, wsEventsLimit);

  const eventsCap = parseDailyCap(c.env.OPS_DAILY_EVENTS_CAP, DEFAULT_DAILY_EVENTS_CAP);
  const bytesCap = parseDailyCap(c.env.OPS_DAILY_BYTES_CAP, DEFAULT_DAILY_BYTES_CAP);
  if (eventsCap !== 0 || bytesCap !== 0) {
    const maxEvents = eventsCap === 0 ? Number.MAX_SAFE_INTEGER : eventsCap;
    const maxBytes = bytesCap === 0 ? Number.MAX_SAFE_INTEGER : bytesCap;
    if (events.length > maxEvents || plain.byteLength > maxBytes) {
      return quotaExceededResponse(c);
    }
    const day = new Date().toISOString().slice(0, 10);
    const quotaRow = await c.env.DB.prepare(
      `INSERT INTO workspace_daily_quotas (workspace_id, day, ops_events, ops_bytes, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(workspace_id, day) DO UPDATE SET
         ops_events = workspace_daily_quotas.ops_events + excluded.ops_events,
         ops_bytes = workspace_daily_quotas.ops_bytes + excluded.ops_bytes,
         updated_at = excluded.updated_at
       WHERE workspace_daily_quotas.ops_events + excluded.ops_events <= ?
         AND workspace_daily_quotas.ops_bytes + excluded.ops_bytes <= ?
       RETURNING ops_events, ops_bytes`,
    )
      .bind(workspaceId, day, events.length, plain.byteLength, nowIso(), maxEvents, maxBytes)
      .first();
    if (!quotaRow) {
      return quotaExceededResponse(c);
    }
  }

  const statements = events.map((event) =>
    c.env.DB.prepare(
      `INSERT OR IGNORE INTO ops_events (workspace_id, id, type, source, payload, resolves, received_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      workspaceId,
      event.id,
      event.type,
      event.source,
      JSON.stringify(event.payload),
      event.resolves,
      event.receivedAt,
    ),
  );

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

  if (inserted.length > 0) {
    await broadcast(
      c.env,
      "ops",
      {
        events: inserted.map((event) => ({
          id: event.id,
          type: event.type,
          source: event.source,
          payload: event.payload,
          received_at: event.receivedAt,
        })),
      },
      workspaceId,
    );
  }
  if (deviceId) {
    const now = nowIso();
    const cutoff = new Date(Date.now() - 60_000).toISOString();
    await c.env.DB.prepare(
      `UPDATE devices SET last_seen_at = ?, updated_at = ?
        WHERE id = ? AND workspace_id = ? AND revoked_at IS NULL
          AND (last_seen_at IS NULL OR last_seen_at < ?)`,
    )
      .bind(now, now, deviceId, workspaceId, cutoff)
      .run();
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

export async function handleListOpsEvents(c: Context<AppEnv>): Promise<Response> {
  const afterSeq = parsePositiveInt(c.req.query("after_seq"), 0, 0, Number.MAX_SAFE_INTEGER);
  const limit = parsePositiveInt(c.req.query("limit"), 100, 1, 200);
  const type = c.req.query("type") ?? c.req.query("kind");
  const repo = c.req.query("repo");
  const severity = c.req.query("severity");
  const unresolved = c.req.query("unresolved") === "1" || c.req.query("unresolved") === "true";

  const events = await listNormalizedOpsEvents(c.env, {
    afterSeq,
    limit,
    type: type?.trim() || undefined,
    repo: repo?.trim() || undefined,
    severity: severity?.trim() || undefined,
    unresolved,
    workspaceId: c.get("identity").workspace_id,
  });
  return c.json({ events });
}

export async function handleOpsSummary(c: Context<AppEnv>): Promise<Response> {
  const windowHours = parsePositiveInt(c.req.query("window_hours"), 24, 1, 168);
  const summary = await computeFactorySummary(c.env, windowHours, c.get("identity").workspace_id);
  return c.json({ summary });
}

export async function handleListOpsDigests(c: Context<AppEnv>): Promise<Response> {
  const limit = parsePositiveInt(c.req.query("limit"), 30, 1, 100);
  const rows = await c.env.DB.prepare(
    `SELECT * FROM ops_digests WHERE workspace_id = ? ORDER BY date DESC, updated_at DESC LIMIT ?`,
  )
    .bind(c.get("identity").workspace_id, limit)
    .all<OpsDigestRow>();
  const digests = (rows.results ?? []).map((row) => ({
    ...row,
    items: Array.isArray(safeParseJson(row.items_json)) ? safeParseJson(row.items_json) : [],
  }));
  return c.json({ digests });
}

export async function handleUpsertOpsDigest(c: Context<AppEnv>): Promise<Response> {
  const sigHeader = c.req.header("x-ops-signature");
  let parsed: Record<string, unknown> | null = null;
  let actorSource: string | null = null;
  let workspaceId = "workspace";

  if (sigHeader) {
    const ipLimit = takeFixedRateLimit(`ops:digest:ip:${clientIp(c.req.raw)}`, 60);
    if (ipLimit !== null) return fixedLimitResponse(c, ipLimit);
    const secret = c.env.OPS_INGEST_SECRET;
    if (!secret || !secret.trim()) {
      return jsonError(c, 503, "ops_disabled", "Ops ingest is not configured on this deployment");
    }
    const verified = await verifySignedBody(
      c,
      secret,
      c.req.header("x-ops-timestamp") ?? "",
      sigHeader,
    );
    if (!verified.ok) return verified.response;
    try {
      const json = JSON.parse(new TextDecoder().decode(verified.raw));
      if (!isRecord(json)) return jsonError(c, 400, "invalid_json", "Body must be a JSON object");
      parsed = json;
      actorSource = "ops-signed";
    } catch {
      return jsonError(c, 400, "invalid_json", "Body is not valid JSON");
    }
  } else {
    const identity = c.get("identity");
    if (!isPrivileged(identity)) {
      return jsonError(c, 403, "forbidden", "Only owner or admin may post ops digests");
    }
    workspaceId = identity.workspace_id;
    const identityLimit = takeFixedRateLimit(`ops:digest:ws:${workspaceId}`, 60);
    if (identityLimit !== null) return fixedLimitResponse(c, identityLimit);
    try {
      const raw = await readCappedBody(c.req.raw, MAX_BODY_BYTES);
      const json = JSON.parse(new TextDecoder().decode(raw));
      if (!isRecord(json)) return jsonError(c, 400, "invalid_json", "Body must be a JSON object");
      parsed = json;
      actorSource = identity.handle;
    } catch (error) {
      if (error instanceof PayloadTooLargeError) {
        return jsonError(c, 413, "payload_too_large", "Digest payload exceeds 1 MB");
      }
      return jsonError(c, 400, "invalid_json", "Body is not valid JSON");
    }
  }

  const date = optionalString(parsed.date, 32) ?? nowIso().slice(0, 10);
  const title = optionalString(parsed.title, 300);
  const summary = optionalString(parsed.summary, 20_000);
  if (!title || !summary) {
    return jsonError(c, 400, "invalid_digest", "title and summary are required");
  }
  const items = Array.isArray(parsed.items) ? parsed.items.slice(0, 200) : [];
  const source = optionalString(parsed.source, 200) ?? actorSource;
  const id = optionalString(parsed.id, 200) ?? newId("dig");
  const now = nowIso();

  const row = await c.env.DB.prepare(
    `INSERT INTO ops_digests (workspace_id, id, date, title, summary, items_json, source, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(workspace_id, id) DO UPDATE SET
       date = excluded.date,
       title = excluded.title,
       summary = excluded.summary,
       items_json = excluded.items_json,
       source = excluded.source,
       updated_at = excluded.updated_at
     RETURNING *`,
  )
    .bind(workspaceId, id, date, title, summary, JSON.stringify(items), source, now, now)
    .first<OpsDigestRow>();

  if (!row) {
    return jsonError(c, 500, "digest_failed", "Could not save digest");
  }
  const digest = { ...row, items };
  await broadcast(c.env, "ops_digest", { digest }, workspaceId);
  return c.json({ digest });
}
