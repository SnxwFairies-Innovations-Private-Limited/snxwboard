import type { D1Database } from "@cloudflare/workers-types";
import type { Context } from "hono";
import type {
  AppEnv,
  CardRow,
  CardStatus,
  Env,
  Identity,
  SandboxRunRow,
  SandboxRunStatus,
  SandboxTier,
} from "./types";
import { isPrivileged } from "./auth";
import {
  broadcast,
  getOpenBlockersForCard,
  getWipCapState,
} from "./core";
import {
  PayloadTooLargeError,
  isRecord,
  jsonError,
  newId,
  nowIso,
  optionalString,
  parsePositiveInt,
  readCappedBody,
  readJsonObject,
} from "./http";
import { hexToBytes } from "./ops";
import { isSafePublicHttpsUrl, truncateUtf8 } from "./clip";

const MAX_CALLBACK_BYTES = 256 * 1024;
const MAX_DIFF_BYTES = 32 * 1024;
const MAX_SKEW_SECONDS = 300;
const encoder = new TextEncoder();

export interface SandboxTierSpec {
  vcpu: number;
  memory_mib: number;
  disk_mb: number;
  default_max_duration_sec: number;
}

export const SANDBOX_TIERS: Record<SandboxTier, SandboxTierSpec> = {
  lite: { vcpu: 1, memory_mib: 2048, disk_mb: 8000, default_max_duration_sec: 600 },
  standard: { vcpu: 4, memory_mib: 8192, disk_mb: 20000, default_max_duration_sec: 900 },
  heavy: { vcpu: 8, memory_mib: 24576, disk_mb: 40000, default_max_duration_sec: 1200 },
};

const ALLOWED_AGENTS = new Set(["opencode", "claude", "codex", "custom"]);
const TERMINAL_STATUSES = new Set<SandboxRunStatus>(["completed", "failed", "stopped", "timed_out"]);

export class SandboxError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409 | 429 | 501 | 502,
    readonly code: string,
    message: string,
    readonly detail?: unknown,
  ) {
    super(message);
    this.name = "SandboxError";
  }
}

export async function signSandboxBody(
  secret: string,
  timestamp: string,
  body: string,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(`${timestamp}.${body}`));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function verifySandboxSignature(
  secret: string,
  timestamp: string | undefined,
  signatureHeader: string | undefined,
  rawBody: Uint8Array<ArrayBuffer>,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<boolean> {
  if (!secret || !timestamp || !signatureHeader) return false;
  if (!/^\d{1,12}$/.test(timestamp)) return false;
  const parsedTs = Number(timestamp);
  if (!Number.isFinite(parsedTs) || Math.abs(nowSec - parsedTs) > MAX_SKEW_SECONDS) return false;
  const match = /^sha256=([0-9a-fA-F]{64})$/.exec(signatureHeader.trim());
  if (!match) return false;
  const provided = hexToBytes(match[1]);
  if (!provided) return false;
  const prefix = encoder.encode(`${timestamp}.`);
  const payload = new Uint8Array(prefix.byteLength + rawBody.byteLength);
  payload.set(prefix, 0);
  payload.set(rawBody, prefix.byteLength);
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  return crypto.subtle.verify("HMAC", key, provided, payload);
}

function clampDuration(raw: unknown, fallback: number): number {
  const n = typeof raw === "number" ? Math.round(raw) : fallback;
  if (!Number.isFinite(n)) return fallback;
  return Math.max(60, Math.min(1800, n));
}

function resolveTier(raw: unknown): SandboxTier {
  if (raw === "lite" || raw === "standard" || raw === "heavy") return raw;
  if (raw === undefined || raw === null || raw === "") return "standard";
  throw new SandboxError(400, "invalid_tier", "tier must be lite, standard, or heavy");
}

function resolveAgent(raw: unknown): string {
  if (raw === undefined || raw === null || raw === "") return "opencode";
  if (typeof raw !== "string") {
    throw new SandboxError(400, "invalid_agent", "agent must be opencode, claude, codex, or custom");
  }
  const value = raw.trim().toLowerCase();
  if (!ALLOWED_AGENTS.has(value)) {
    throw new SandboxError(400, "invalid_agent", "agent must be opencode, claude, codex, or custom");
  }
  return value;
}

function resolveCallbackUrl(raw: string | undefined): string | null {
  const url = isSafePublicHttpsUrl(raw?.trim() ?? "");
  return url ? url.toString() : null;
}

function resolveRepo(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === "") return null;
  const value = typeof raw === "string" ? raw.trim() : "";
  const match =
    /^(?:https:\/\/github\.com\/)?([A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}?)(?:\.git)?\/?$/.exec(value);
  if (!match || /\/\.{1,2}$/.test(match[1]!)) {
    throw new SandboxError(400, "invalid_repo", "repo must be a public GitHub repository as owner/name");
  }
  return match[1]!;
}

function resolveBranch(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === "") return null;
  const value = typeof raw === "string" ? raw.trim() : "";
  if (value.length > 200 || value.includes("..") || !/^[A-Za-z0-9_][A-Za-z0-9._/+@#-]*$/.test(value)) {
    throw new SandboxError(400, "invalid_branch", "branch must be a plain Git branch or tag name");
  }
  return value;
}

export interface DispatchCardInput {
  tier?: unknown;
  agent?: unknown;
  repo?: unknown;
  branch?: unknown;
  prompt?: unknown;
  max_duration_sec?: unknown;
  override_wip?: unknown;
}

async function requestSandboxStop(
  dispatchUrl: string,
  secret: string,
  runId: string,
  fetchImpl: typeof fetch,
): Promise<void> {
  const body = JSON.stringify({ run_id: runId });
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = await signSandboxBody(secret, ts, body);
  try {
    await fetchImpl(`${dispatchUrl}/runs/${encodeURIComponent(runId)}/stop`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-sandbox-timestamp": ts,
        "x-sandbox-signature": `sha256=${sig}`,
      },
      body,
    });
  } catch {
  }
}

export async function dispatchCardSandbox(
  env: Env,
  identity: Identity,
  cardId: string,
  input: DispatchCardInput,
  fetchImpl: typeof fetch = fetch,
): Promise<{ run: SandboxRunRow; card: CardRow & { blocked_by: string[] } }> {
  if (!isPrivileged(identity)) {
    throw new SandboxError(403, "forbidden", "Only owner or admin may dispatch a sandbox run");
  }
  const sandboxFlag = env.SANDBOX_ENABLED?.trim().toLowerCase();
  if (sandboxFlag === "false") {
    throw new SandboxError(
      501,
      "sandbox_disabled",
      "Cloud sandbox containers are opt-in and disabled by default",
    );
  }
  const workspaceId = identity.workspace_id || "workspace";
  if (workspaceId !== "workspace" || env.HOSTED_MULTI_TENANT?.trim().toLowerCase() === "true") {
    const ws = await env.DB.prepare("SELECT sandbox_enabled FROM workspaces WHERE id = ?")
      .bind(workspaceId)
      .first<{ sandbox_enabled: number }>();
    if (ws?.sandbox_enabled !== 1 && !(sandboxFlag === "true" && workspaceId === "workspace")) {
      throw new SandboxError(501, "sandbox_not_enabled", "Cloud sandbox containers are not enabled for this workspace");
    }
  }
  const dispatchUrl = env.SANDBOX_DISPATCH_URL?.trim().replace(/\/+$/, "") ?? "";
  const dispatchSecret = env.SANDBOX_DISPATCH_SECRET?.trim() ?? "";
  const callbackUrl = resolveCallbackUrl(env.SANDBOX_CALLBACK_URL);
  if (!dispatchUrl || !dispatchSecret || !callbackUrl) {
    throw new SandboxError(
      501,
      "sandbox_not_configured",
      "Cloud sandbox dispatch is not configured (set SANDBOX_DISPATCH_URL, SANDBOX_DISPATCH_SECRET and SANDBOX_CALLBACK_URL)",
    );
  }

  const card = await env.DB.prepare("SELECT * FROM cards WHERE id = ? AND workspace_id = ?")
    .bind(cardId, workspaceId)
    .first<CardRow>();
  if (!card) {
    throw new SandboxError(404, "not_found", "Card not found");
  }
  if (card.status === "running" || card.status === "done") {
    throw new SandboxError(
      409,
      "invalid_status",
      `Card cannot be dispatched from status "${card.status}"`,
    );
  }

  const blockers = await getOpenBlockersForCard(env.DB, cardId, workspaceId);
  if (blockers.length > 0) {
    throw new SandboxError(
      409,
      "blocked_by_dependencies",
      "Card is blocked by unfinished dependencies",
      { blockers },
    );
  }

  if (input.override_wip !== true) {
    const wipCap = await getWipCapState(env, undefined, workspaceId);
    if (wipCap.paused) {
      throw new SandboxError(
        429,
        "wip_cap_reached",
        "Human review queue is at WIP cap; clear Needs You items or set override_wip=true",
        wipCap,
      );
    }
  }

  const tier = resolveTier(input.tier);
  const spec = SANDBOX_TIERS[tier];
  const agent = resolveAgent(input.agent);
  const maxDurationSec = clampDuration(input.max_duration_sec, spec.default_max_duration_sec);
  const repo = resolveRepo(input.repo);
  const branch = resolveBranch(input.branch);
  const prompt = optionalString(input.prompt, 16_000) ?? card.description ?? card.title;

  const runId = newId("run");
  const dispatchPayload = JSON.stringify({
    run_id: runId,
    card_id: card.id,
    title: card.title,
    description: card.description ?? "",
    prompt,
    repo,
    branch,
    agent,
    tier,
    instance: {
      vcpu: spec.vcpu,
      memoryMib: spec.memory_mib,
      diskMb: spec.disk_mb,
    },
    max_duration_sec: maxDurationSec,
    callback_url: callbackUrl,
  });

  const ts = String(Math.floor(Date.now() / 1000));
  const sig = await signSandboxBody(dispatchSecret, ts, dispatchPayload);
  let upstream: Response;
  try {
    upstream = await fetchImpl(`${dispatchUrl}/dispatch`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-sandbox-timestamp": ts,
        "x-sandbox-signature": `sha256=${sig}`,
      },
      body: dispatchPayload,
    });
  } catch (err) {
    throw new SandboxError(
      502,
      "sandbox_dispatch_failed",
      `Failed to reach sandbox runner: ${err instanceof Error ? err.message : "network error"}`,
    );
  }
  if (!upstream.ok) {
    const errText = await upstream.text().catch(() => "");
    throw new SandboxError(
      502,
      "sandbox_dispatch_failed",
      `Sandbox runner returned HTTP ${upstream.status}: ${errText.slice(0, 300)}`,
    );
  }

  let sandboxId = runId;
  try {
    const json = (await upstream.json()) as { sandbox_id?: unknown };
    if (typeof json.sandbox_id === "string" && json.sandbox_id.trim()) {
      sandboxId = json.sandbox_id.trim().slice(0, 200);
    }
  } catch {
  }

  const now = nowIso();
  const leaseAgent = `@sandbox-${agent}`;
  const leaseExpiresAt = new Date(Date.now() + maxDurationSec * 1000).toISOString();
  const revision = newId("rev");
  const nextVersion = card.version + 1;

  const results = await env.DB.batch([
    env.DB.prepare(
      `UPDATE cards
          SET status = 'running', lease_agent = ?, lease_expires_at = ?,
              revision_token = ?, version = version + 1, updated_at = ?
        WHERE id = ? AND workspace_id = ? AND version = ?
        RETURNING *`,
    ).bind(leaseAgent, leaseExpiresAt, revision, now, card.id, workspaceId, card.version),
    env.DB.prepare(
      `INSERT INTO sandbox_runs
         (id, workspace_id, card_id, actor, agent, repo, branch, tier, vcpu, memory_mib, disk_mb,
          max_duration_sec, status, sandbox_id, prompt, started_at, updated_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?
        WHERE EXISTS (
          SELECT 1 FROM cards WHERE id = ? AND workspace_id = ? AND revision_token = ? AND version = ?
        )
       RETURNING *`,
    ).bind(
      runId,
      workspaceId,
      card.id,
      identity.handle,
      agent,
      repo,
      branch,
      tier,
      spec.vcpu,
      spec.memory_mib,
      spec.disk_mb,
      maxDurationSec,
      sandboxId,
      prompt,
      now,
      now,
      card.id,
      workspaceId,
      revision,
      nextVersion,
    ),
    env.DB.prepare(
      `INSERT INTO audit_events (workspace_id, id, actor, action, subject, detail, created_at)
       SELECT ?, ?, ?, 'sandbox.dispatch', ?, ?, ?
        WHERE EXISTS (
          SELECT 1 FROM cards WHERE id = ? AND workspace_id = ? AND revision_token = ? AND version = ?
        )`,
    ).bind(
      workspaceId,
      newId("aud"),
      identity.handle,
      card.id,
      JSON.stringify({ run_id: runId, tier, agent, max_duration_sec: maxDurationSec }),
      now,
      card.id,
      workspaceId,
      revision,
      nextVersion,
    ),
  ]);

  const updatedCard = (results[0]?.results?.[0] ?? null) as CardRow | null;
  const createdRun = (results[1]?.results?.[0] ?? null) as SandboxRunRow | null;
  if (!updatedCard || !createdRun) {
    await requestSandboxStop(dispatchUrl, dispatchSecret, runId, fetchImpl);
    throw new SandboxError(409, "version_conflict", "Card changed while dispatching sandbox");
  }

  const cardWithDeps = { ...updatedCard, blocked_by: blockers };
  await broadcast(env, "card", cardWithDeps, workspaceId);
  await broadcast(env, "sandbox_run", createdRun, workspaceId);
  return { run: createdRun, card: cardWithDeps };
}

export async function listSandboxRuns(
  db: D1Database,
  opts: { card_id?: string; status?: string; limit?: number } = {},
  workspaceId = "workspace",
): Promise<SandboxRunRow[]> {
  const limit = parsePositiveInt(opts.limit, 50, 1, 200);
  const clauses: string[] = ["workspace_id = ?"];
  const binds: unknown[] = [workspaceId];
  if (opts.card_id) {
    clauses.push("card_id = ?");
    binds.push(opts.card_id);
  }
  if (opts.status) {
    clauses.push("status = ?");
    binds.push(opts.status);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const rows = await db
    .prepare(`SELECT * FROM sandbox_runs ${where} ORDER BY started_at DESC LIMIT ?`)
    .bind(...binds, limit)
    .all<SandboxRunRow>();
  return rows.results ?? [];
}

export async function getSandboxRun(
  db: D1Database,
  runId: string,
  workspaceId?: string,
): Promise<SandboxRunRow | null> {
  if (workspaceId) {
    return db
      .prepare("SELECT * FROM sandbox_runs WHERE id = ? AND workspace_id = ?")
      .bind(runId, workspaceId)
      .first<SandboxRunRow>();
  }
  return db.prepare("SELECT * FROM sandbox_runs WHERE id = ?").bind(runId).first<SandboxRunRow>();
}

export async function stopSandboxRun(
  env: Env,
  identity: Identity,
  runId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ run: SandboxRunRow; card: (CardRow & { blocked_by: string[] }) | null }> {
  if (!isPrivileged(identity)) {
    throw new SandboxError(403, "forbidden", "Only owner or admin may stop a sandbox run");
  }
  const workspaceId = identity.workspace_id || "workspace";
  const run = await getSandboxRun(env.DB, runId, workspaceId);
  if (!run) {
    throw new SandboxError(404, "not_found", "Sandbox run not found");
  }
  if (TERMINAL_STATUSES.has(run.status)) {
    return { run, card: null };
  }

  const dispatchUrl = env.SANDBOX_DISPATCH_URL?.trim().replace(/\/+$/, "") ?? "";
  const dispatchSecret = env.SANDBOX_DISPATCH_SECRET?.trim() ?? "";
  if (dispatchUrl && dispatchSecret) {
    await requestSandboxStop(dispatchUrl, dispatchSecret, runId, fetchImpl);
  }

  const now = nowIso();
  const leaseAgent = `@sandbox-${run.agent}`;
  const results = await env.DB.batch([
    env.DB.prepare(
      `UPDATE cards
          SET status = 'ready', lease_agent = NULL, lease_expires_at = NULL,
              revision_token = ?, version = version + 1, updated_at = ?
        WHERE id = ? AND workspace_id = ? AND status = 'running' AND lease_agent = ?
          AND EXISTS (
            SELECT 1 FROM sandbox_runs WHERE id = ? AND workspace_id = ? AND status IN ('queued', 'running')
          )
        RETURNING *`,
    ).bind(newId("rev"), now, run.card_id, workspaceId, leaseAgent, runId, workspaceId),
    env.DB.prepare(
      `INSERT INTO audit_events (workspace_id, id, actor, action, subject, detail, created_at)
       SELECT ?, ?, ?, 'sandbox.stop', ?, ?, ?
        WHERE EXISTS (
          SELECT 1 FROM sandbox_runs WHERE id = ? AND workspace_id = ? AND status IN ('queued', 'running')
        )`,
    ).bind(
      workspaceId,
      newId("aud"),
      identity.handle,
      run.card_id,
      JSON.stringify({ run_id: runId }),
      now,
      runId,
      workspaceId,
    ),
    env.DB.prepare(
      `UPDATE sandbox_runs
          SET status = 'stopped', finished_at = ?, updated_at = ?
        WHERE id = ? AND workspace_id = ? AND status IN ('queued', 'running')
        RETURNING *`,
    ).bind(now, now, runId, workspaceId),
  ]);

  const updatedRun = (results[2]?.results?.[0] ?? null) as SandboxRunRow | null;
  if (!updatedRun) {
    return { run: (await getSandboxRun(env.DB, runId, workspaceId)) ?? run, card: null };
  }
  const updatedCardRaw = (results[0]?.results?.[0] ?? null) as CardRow | null;
  let cardWithDeps: (CardRow & { blocked_by: string[] }) | null = null;
  if (updatedCardRaw) {
    cardWithDeps = {
      ...updatedCardRaw,
      blocked_by: await getOpenBlockersForCard(env.DB, updatedCardRaw.id, workspaceId),
    };
    await broadcast(env, "card", cardWithDeps, workspaceId);
  }
  await broadcast(env, "sandbox_run", updatedRun, workspaceId);
  return { run: updatedRun, card: cardWithDeps };
}

export async function handleDispatchCard(c: Context<AppEnv>): Promise<Response> {
  const parsed = await readJsonObject(c);
  if (!parsed.ok) return parsed.response;
  try {
    const result = await dispatchCardSandbox(
      c.env,
      c.get("identity"),
      c.req.param("id") ?? "",
      parsed.value,
    );
    return c.json(result, 201);
  } catch (err) {
    if (err instanceof SandboxError) {
      return c.json(
        {
          error: {
            code: err.code,
            message: err.message,
            ...(err.detail === undefined ? {} : { detail: err.detail }),
          },
        },
        err.status,
      );
    }
    throw err;
  }
}

export async function handleListRuns(c: Context<AppEnv>): Promise<Response> {
  const runs = await listSandboxRuns(
    c.env.DB,
    {
      card_id: c.req.query("card_id") || undefined,
      status: c.req.query("status") || undefined,
      limit: c.req.query("limit") ? Number(c.req.query("limit")) : undefined,
    },
    c.get("identity").workspace_id,
  );
  return c.json({ runs });
}

export async function handleGetRun(c: Context<AppEnv>): Promise<Response> {
  const run = await getSandboxRun(
    c.env.DB,
    c.req.param("id") ?? "",
    c.get("identity").workspace_id,
  );
  if (!run) return jsonError(c, 404, "not_found", "Sandbox run not found");
  return c.json({ run });
}

export async function handleStopRun(c: Context<AppEnv>): Promise<Response> {
  try {
    const result = await stopSandboxRun(c.env, c.get("identity"), c.req.param("id") ?? "");
    return c.json(result);
  } catch (err) {
    if (err instanceof SandboxError) {
      return jsonError(c, err.status, err.code, err.message);
    }
    throw err;
  }
}

function nextCardStatusForRun(runStatus: SandboxRunStatus): CardStatus {
  switch (runStatus) {
    case "completed":
      return "review";
    case "stopped":
      return "ready";
    default:
      return "blocked";
  }
}

export async function handleSandboxCallback(c: Context<AppEnv>): Promise<Response> {
  const secret = c.env.SANDBOX_DISPATCH_SECRET?.trim() ?? "";
  if (!secret) {
    return jsonError(c, 501, "sandbox_not_configured", "SANDBOX_DISPATCH_SECRET is not configured");
  }

  let raw: Uint8Array<ArrayBuffer>;
  try {
    raw = await readCappedBody(c.req.raw, MAX_CALLBACK_BYTES);
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      return jsonError(c, 413, "payload_too_large", "Callback payload too large");
    }
    return jsonError(c, 400, "bad_body", "Could not read callback body");
  }

  const ok = await verifySandboxSignature(
    secret,
    c.req.header("x-sandbox-timestamp"),
    c.req.header("x-sandbox-signature"),
    raw,
  );
  if (!ok) {
    return jsonError(c, 401, "invalid_signature", "Invalid sandbox callback signature");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return jsonError(c, 400, "invalid_json", "Body is not valid JSON");
  }
  if (!isRecord(parsed)) {
    return jsonError(c, 400, "invalid_json", "Body must be a JSON object");
  }

  const runId = optionalString(parsed.run_id, 200);
  const rawStatus = parsed.status;
  if (
    !runId ||
    (rawStatus !== "completed" &&
      rawStatus !== "failed" &&
      rawStatus !== "stopped" &&
      rawStatus !== "timed_out")
  ) {
    return jsonError(c, 400, "invalid_callback", "run_id and terminal status are required");
  }
  const status: SandboxRunStatus = rawStatus;

  const existing = await getSandboxRun(c.env.DB, runId);
  if (!existing) return jsonError(c, 404, "not_found", "Sandbox run not found");
  const workspaceId = existing.workspace_id || "workspace";
  if (TERMINAL_STATUSES.has(existing.status)) {
    return c.json({ run: existing, card: null, duplicate: true });
  }

  const summary = optionalString(parsed.summary, 4000);
  const rawDiff = typeof parsed.diff_excerpt === "string" ? parsed.diff_excerpt : null;
  const diffExcerpt = rawDiff ? truncateUtf8(rawDiff, MAX_DIFF_BYTES) : null;
  const exitCode =
    typeof parsed.exit_code === "number" && Number.isInteger(parsed.exit_code)
      ? parsed.exit_code
      : null;
  const errorMsg = optionalString(parsed.error, 2000);
  const now = nowIso();
  const nextCardStatus = nextCardStatusForRun(status);
  const leaseAgent = `@sandbox-${existing.agent}`;
  const opsId = newId("ops");
  const opsKind = status === "completed" ? "needs_you" : status === "stopped" ? "info" : "broken";
  const opsPayload = {
    kind: opsKind,
    severity: status === "completed" ? "you" : status === "stopped" ? "info" : "bad",
    repo: existing.repo,
    title: `Sandbox ${status}: ${existing.card_id} (${existing.tier})`,
    detail: summary ?? errorMsg,
    run_id: runId,
    card_id: existing.card_id,
  };

  const results = await c.env.DB.batch([
    c.env.DB.prepare(
      `UPDATE cards
          SET status = ?,
              lease_agent = CASE WHEN ? = 'review' THEN lease_agent ELSE NULL END,
              lease_expires_at = CASE WHEN ? = 'review' THEN lease_expires_at ELSE NULL END,
              revision_token = ?, version = version + 1, updated_at = ?
        WHERE id = ? AND workspace_id = ? AND status = 'running' AND lease_agent = ?
          AND EXISTS (
            SELECT 1 FROM sandbox_runs WHERE id = ? AND workspace_id = ? AND status IN ('queued', 'running')
          )
        RETURNING *`,
    ).bind(
      nextCardStatus,
      nextCardStatus,
      nextCardStatus,
      newId("rev"),
      now,
      existing.card_id,
      workspaceId,
      leaseAgent,
      runId,
      workspaceId,
    ),
    c.env.DB.prepare(
      `INSERT INTO ops_events (workspace_id, id, type, source, payload, received_at)
       SELECT ?, ?, ?, 'sandbox', ?, ?
        WHERE EXISTS (
          SELECT 1 FROM sandbox_runs WHERE id = ? AND workspace_id = ? AND status IN ('queued', 'running')
        )`,
    ).bind(workspaceId, opsId, opsKind, JSON.stringify(opsPayload), now, runId, workspaceId),
    c.env.DB.prepare(
      `INSERT INTO audit_events (workspace_id, id, actor, action, subject, detail, created_at)
       SELECT ?, ?, ?, 'sandbox.callback', ?, ?, ?
        WHERE EXISTS (
          SELECT 1 FROM sandbox_runs WHERE id = ? AND workspace_id = ? AND status IN ('queued', 'running')
        )`,
    ).bind(
      workspaceId,
      newId("aud"),
      leaseAgent,
      existing.card_id,
      JSON.stringify({ run_id: runId, status, exit_code: exitCode }),
      now,
      runId,
      workspaceId,
    ),
    c.env.DB.prepare(
      `UPDATE sandbox_runs
          SET status = ?, summary = COALESCE(?, summary), diff_excerpt = COALESCE(?, diff_excerpt),
              exit_code = COALESCE(?, exit_code), error = COALESCE(?, error),
              finished_at = ?, updated_at = ?
        WHERE id = ? AND workspace_id = ? AND status IN ('queued', 'running')
        RETURNING *`,
    ).bind(status, summary, diffExcerpt, exitCode, errorMsg, now, now, runId, workspaceId),
  ]);

  const updatedRun = (results[3]?.results?.[0] ?? null) as SandboxRunRow | null;
  if (!updatedRun) {
    const settled = (await getSandboxRun(c.env.DB, runId, workspaceId)) ?? existing;
    return c.json({ run: settled, card: null, duplicate: true });
  }
  const updatedCardRaw = (results[0]?.results?.[0] ?? null) as CardRow | null;
  let cardWithDeps: (CardRow & { blocked_by: string[] }) | null = null;
  if (updatedCardRaw) {
    cardWithDeps = {
      ...updatedCardRaw,
      blocked_by: await getOpenBlockersForCard(c.env.DB, updatedCardRaw.id, workspaceId),
    };
    await broadcast(c.env, "card", cardWithDeps, workspaceId);
  }
  await broadcast(c.env, "sandbox_run", updatedRun, workspaceId);
  await broadcast(
    c.env,
    "ops",
    {
      events: [{ id: opsId, type: opsKind, source: "sandbox", payload: opsPayload, received_at: now }],
    },
    workspaceId,
  );

  return c.json({ run: updatedRun, card: cardWithDeps });
}
