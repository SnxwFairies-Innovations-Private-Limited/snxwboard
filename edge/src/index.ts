import { Hono, type Context } from "hono";
import type {
  AppEnv,
  CardRow,
  CardStatus,
  Env,
  Identity,
  MessageRow,
  Role,
  ScheduleRow,
  StandardRow,
} from "./types";
import { CARD_PRIORITIES, CARD_STATUSES, PRESENCE_STATUSES, ROLES } from "./types";
import type { CardPriority } from "./types";
import {
  authenticateRequest,
  canActFor,
  enforceBoardView,
  identityForDeviceId,
  identityForId,
  isPrivileged,
  requireAuth,
  sha256Hex,
  signCookieValue,
  verifyCookieValue,
} from "./auth";
import {
  auditStmt,
  broadcast,
  createMessage,
  getOpenBlockersByCard,
  getOpenBlockersForCard,
  getWipCapState,
  hubStub,
  listActiveStandards,
  messagePayload,
} from "./core";
import {
  PayloadTooLargeError,
  errorBody,
  jsonError,
  newId,
  normalizeHandle,
  normalizeTags,
  nowIso,
  optionalString,
  parsePositiveInt,
  readCappedBody,
  readJsonObject,
  utf8Length,
} from "./http";
import {
  handleListOpsDigests,
  handleListOpsEvents,
  handleOpsEvent,
  handleOpsSummary,
  handleUpsertOpsDigest,
} from "./ops";
import { handleClipNote } from "./clip";
import {
  handleDeleteDocument,
  handleGetDocument,
  handleListDocuments,
  handleSaveDocument,
  handleSearchDocuments,
  handleUpdateDocument,
} from "./documents";
import {
  handleAuthLogout,
  handleAuthMe,
  handleGithubCallback,
  handleGithubStart,
  handleGoogleCallback,
  getOwnerEmails,
  handleGoogleStart,
  webAppOrigin,
} from "./oauth";
import { handleGithubWebhook } from "./github";
import {
  handleDispatchCard,
  handleGetRun,
  handleListRuns,
  handleSandboxCallback,
  handleStopRun,
} from "./sandbox";
import {
  handleCreateNote,
  handleCreateProject,
  handleCreateTemplate,
  handleCreateWorkLog,
  handleDeleteNote,
  handleDeleteProject,
  handleDeleteShipRepo,
  handleDeleteTemplate,
  handleDeleteWorkLog,
  handleListAudit,
  handleListNotes,
  handleListProjects,
  handleListShipStatus,
  handleListTemplates,
  handleListWorkLogs,
  handleSearch,
  handleStandup,
  handleUpdateNote,
  handleUpdateProject,
  handleUpsertShipRepo,
} from "./workspace";
import {
  handleAddPresets,
  handleAddTaskUpdate,
  handleCreateCompany,
  handleCreatePerson,
  handleCreateTask,
  handleDeleteCompany,
  handleDeletePerson,
  handleDeleteTask,
  handleExportTasks,
  handleImportTasks,
  handleListTaskUpdates,
  handleListTasks,
  handleRecordTestResult,
  handleRestoreTask,
  handleUpdateTask,
} from "./tasks";
import {
  closeIdentityStreams,
  handleAcceptInvite,
  handleCheckInvite,
  handleCreateSignInLink,
  handleListTeam,
  handleMe,
  handleSetTeamAccess,
  handleSignOut,
  teamMemberExists,
} from "./team";
import { handleMcp } from "./mcp";
import {
  handleAuthorizationServerMetadata,
  handleMcpAuthorize,
  handleMcpAuthorizeResume,
  handleMcpRegister,
  handleMcpToken,
  handleProtectedResourceMetadata,
} from "./mcp_oauth";
import {
  handleDeviceApprove,
  handleDeviceDeny,
  handleDeviceInfo,
  handleDevicePoll,
  handleDeviceStart,
  handleListDevices,
  handleRevokeDevice,
  handleSelfRevokeDevice,
  closeDeviceStreams,
  clientIp,
  recordDeviceHeartbeat,
} from "./device_auth";
import { isValidCron, nextRun, runDueSchedules } from "./schedules";
import { WorkspaceHub } from "./hub";
import { corsMiddleware, parseAllowedOrigins } from "./cors";
import { rateLimit } from "./ratelimit";
import { consumeWorkspaceWriteQuota, parseMaxIdentities } from "./quotas";
import {
  SNXWBOX_HEADERS,
  SNXWBOX_RESET_PATH,
  handleSnxwboxReset,
  isSnxwboxStaging,
  snxwboxIsolationError,
} from "./snxwbox";

export { WorkspaceHub };

const app = new Hono<AppEnv>();

function copyResponse(response: Response): Response {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    headers[key] = value;
  });
  return new Response(response.body as unknown as BodyInit, { status: response.status, headers });
}

function rejectObserver(c: Context<AppEnv>): Response | null {
  if (c.get("identity").role === "observer") {
    return jsonError(c, 403, "forbidden", "Observer identities are read-only");
  }
  return null;
}

function parseRequiredBody(
  c: Context<AppEnv>,
  raw: unknown,
  maxBytes: number,
  maxLabel: string,
): { ok: true; text: string } | { ok: false; response: Response } {
  const text =
    typeof raw === "string" ? raw : raw === undefined || raw === null ? "" : JSON.stringify(raw);
  if (!text) return { ok: false, response: jsonError(c, 400, "invalid_body", "body is required") };
  if (utf8Length(text) > maxBytes) {
    return { ok: false, response: jsonError(c, 413, "payload_too_large", `body exceeds ${maxLabel}`) };
  }
  return { ok: true, text };
}

function parseTokenField(
  c: Context<AppEnv>,
  raw: unknown,
): { ok: true; token: string } | { ok: false; response: Response } {
  if (typeof raw !== "string" || raw.trim().length < 16 || raw !== raw.trim()) {
    return {
      ok: false,
      response: jsonError(
        c,
        400,
        "invalid_token",
        "token must be a string of at least 16 characters without leading or trailing whitespace",
      ),
    };
  }
  return { ok: true, token: raw };
}

const DECISION_STATUS: Record<"approve" | "revise" | "revert", CardStatus> = {
  approve: "done",
  revise: "todo",
  revert: "ready",
};

app.use("*", async (c, next) => {
  await next();
  if (c.res.status === 101) return;
  c.header("x-content-type-options", "nosniff");
  c.header("referrer-policy", "no-referrer");
  if (!c.res.headers.has("cache-control")) c.header("cache-control", "no-store");
  if (isSnxwboxStaging(c.env)) {
    for (const [name, value] of Object.entries(SNXWBOX_HEADERS)) c.header(name, value);
  }
});

app.use("*", corsMiddleware);

app.use("*", async (c, next) => {
  if (isSnxwboxStaging(c.env) && c.req.path !== "/health" && c.req.path !== "/robots.txt") {
    const isolationError = snxwboxIsolationError(c.env);
    if (isolationError) {
      console.error("snxwbox isolation check failed", isolationError);
      return jsonError(c, 503, "snxwbox_misconfigured", "Staging is not isolated from production");
    }
  }
  return next();
});

const PUBLIC_AUTH_PATHS = new Set([
  "/v1/auth/google/start",
  "/v1/auth/google/callback",
  "/v1/auth/github/start",
  "/v1/auth/github/callback",
  "/v1/auth/logout",
  "/v1/auth/device/start",
  "/v1/auth/device/poll",
]);

const CSRF_SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

async function cookieCsrfMiddleware(c: Context<AppEnv>, next: () => Promise<void>): Promise<Response | void> {
  const method = c.req.method.toUpperCase();
  if (CSRF_SAFE_METHODS.has(method)) return next();
  let identity = c.get("identity") as Identity | undefined;
  if (!identity && c.req.path === "/v1/auth/logout" && method === "POST") {
    identity = (await authenticateRequest(c.req.raw, c.env)) ?? undefined;
  }
  if (!identity) return next();
  const origin = c.req.header("origin")?.trim();
  const hasCookie = Boolean(c.req.header("cookie")?.trim());
  const originAllowed =
    Boolean(origin) &&
    (origin === webAppOrigin(c.env) || parseAllowedOrigins(c.env.CORS_ALLOWED_ORIGINS).has(origin ?? ""));
  let enforce = false;
  if (identity.auth_method === "cookie") {
    enforce = true;
  } else if (identity.auth_method === "access") {
    if (origin && !originAllowed) {
      return jsonError(c, 403, "csrf_origin_mismatch", "Request origin is not allowed");
    }
    if (hasCookie) enforce = true;
  }
  if (!enforce) return next();
  if (!originAllowed) {
    return jsonError(c, 403, "csrf_origin_mismatch", "Request origin is not allowed");
  }
  if (c.req.header("x-snxw-csrf") !== "1") {
    return jsonError(c, 403, "csrf_header_required", "X-Snxw-Csrf: 1 is required");
  }
  const hasBody = c.req.raw.body !== null || Number(c.req.header("content-length") ?? "0") > 0;
  if (hasBody) {
    const contentType = (c.req.header("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
    if (contentType !== "application/json") {
      return jsonError(c, 415, "unsupported_media_type", "Content-Type: application/json is required");
    }
  }
  return next();
}

app.use("/v1/*", async (c, next) => {
  if (c.req.method === "POST" && c.req.path === "/v1/ops/events") return next();
  if (c.req.method === "POST" && c.req.path === "/v1/webhooks/github") return next();
  if (c.req.method === "POST" && c.req.path === "/v1/sandbox/callback") return next();
  if (c.req.method === "POST" && /^\/v1\/invites\/(accept|check)$/.test(c.req.path)) return next();
  if (c.req.method === "POST" && c.req.path === "/v1/ops/digests" && c.req.header("x-ops-signature")) {
    return next();
  }
  if (c.req.method === "GET" && c.req.path === "/v1/inbox/ws") return next();
  if (PUBLIC_AUTH_PATHS.has(c.req.path)) return next();
  return requireAuth(c, next);
});
app.use("/v1/*", cookieCsrfMiddleware);
app.use("/v1/*", rateLimit, enforceBoardView);

export const QUOTA_EXEMPT_MUTATIONS = [
  "POST /v1/auth/logout",
  "POST /v1/auth/device/start",
  "POST /v1/auth/device/poll",
  "POST /v1/auth/device/deny",
  "POST /v1/me/sign-out",
  "POST /v1/inbox/ws-ticket",
  "DELETE /v1/*",
  "POST /v1/devices/:id/revoke",
  "POST /v1/runs/:id/stop",
  "POST /v1/team (view=none with active member or demotion)",
  "PATCH /v1/identities/:handle (owner strict-demotion only)",
  "POST /v1/ops/events",
  "POST /v1/presence",
  "POST /v1/webhooks/github",
  "POST /v1/sandbox/callback",
  "POST /v1/invites/accept",
  "POST /v1/invites/check",
] as const;

export type WorkspaceWriteQuotaClassification = "metered" | "exempt" | "conditional";

export function classifyWorkspaceWriteRoute(method: string, path: string): WorkspaceWriteQuotaClassification {
  const upper = method.toUpperCase();
  if (upper === "GET" || upper === "HEAD" || upper === "OPTIONS") return "exempt";
  if (upper === "DELETE") return "exempt";
  if (upper === "POST" && path === "/v1/auth/device/approve") return "metered";
  if (path === "/v1/auth" || path.startsWith("/v1/auth/") || path === "/v1/me/sign-out" || path === "/v1/inbox/ws-ticket") {
    return "exempt";
  }
  if (upper === "POST" && /^\/v1\/devices\/[^/]+\/revoke$/.test(path)) return "exempt";
  if (upper === "POST" && /^\/v1\/runs\/[^/]+\/stop$/.test(path)) return "exempt";
  if (
    upper === "POST" &&
    (path === "/v1/ops/events" ||
      path === "/v1/presence" ||
      path === "/v1/webhooks/github" ||
      path === "/v1/sandbox/callback" ||
      path === "/v1/invites/accept" ||
      path === "/v1/invites/check")
  ) {
    return "exempt";
  }
  if (upper === "POST" && path === "/v1/team") return "conditional";
  if (upper === "PATCH" && /^\/v1\/identities\/[^/]+$/.test(path)) return "conditional";
  return "metered";
}

const BOARD_VIEW_RANK: Record<string, number> = { mine: 1, company: 2, full: 3 };
const ROLE_RANK: Record<string, number> = { observer: 0, builder: 1, admin: 2, owner: 3 };

function parseQuotaBody(raw: Uint8Array): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(raw));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

async function isConditionalQuotaExempt(
  env: Env,
  identity: Identity,
  method: string,
  path: string,
  body: Record<string, unknown> | null,
): Promise<boolean> {
  if (!body) return false;
  if (method === "POST" && path === "/v1/team") {
    const view = typeof body.view === "string" ? body.view : "";
    const person = typeof body.person === "string" ? body.person.trim() : "";
    if (view === "none") return teamMemberExists(env, identity.workspace_id, person);
    if (!person || BOARD_VIEW_RANK[view] === undefined) return false;
    const existing = await env.DB.prepare(
      "SELECT board_view FROM identities WHERE workspace_id = ? AND person = ? AND role NOT IN ('owner', 'admin')",
    )
      .bind(identity.workspace_id, person)
      .first<{ board_view: string }>();
    if (!existing) return false;
    return BOARD_VIEW_RANK[view]! < (BOARD_VIEW_RANK[existing.board_view] ?? 0);
  }
  if (method === "PATCH" && /^\/v1\/identities\/[^/]+$/.test(path)) {
    if (identity.role !== "owner") return false;
    const keys = Object.keys(body);
    if (keys.length === 0 || keys.some((key) => key !== "role" && key !== "board_view")) return false;
    const raw = path.slice("/v1/identities/".length);
    let decoded = raw;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
    }
    const handle = normalizeHandle(decoded);
    if (!handle) return false;
    const target = await env.DB.prepare(
      "SELECT role, board_view FROM identities WHERE handle = ? AND workspace_id = ?",
    )
      .bind(handle, identity.workspace_id)
      .first<{ role: string; board_view: string }>();
    if (!target) return false;
    let strictDrop = false;
    if (body.role !== undefined) {
      if (typeof body.role !== "string") return false;
      const oldRank = ROLE_RANK[target.role];
      const newRank = ROLE_RANK[body.role];
      if (oldRank === undefined || newRank === undefined || newRank > oldRank) return false;
      if (newRank < oldRank) strictDrop = true;
    }
    if (body.board_view !== undefined) {
      if (typeof body.board_view !== "string") return false;
      const oldRank = BOARD_VIEW_RANK[target.board_view];
      const newRank = BOARD_VIEW_RANK[body.board_view];
      if (oldRank === undefined || newRank === undefined || newRank > oldRank) return false;
      if (newRank < oldRank) strictDrop = true;
    }
    return strictDrop;
  }
  return false;
}

app.use("/v1/*", async (c, next) => {
  const method = c.req.method.toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return next();
  const identity = c.get("identity");
  if (!identity) return next();
  const path = c.req.path;
  const classification = classifyWorkspaceWriteRoute(method, path);
  if (classification === "exempt") return next();
  if (identity.role === "observer") {
    return jsonError(c, 403, "forbidden", "Observer identities are read-only");
  }
  let raw: Uint8Array<ArrayBuffer>;
  try {
    raw = await readCappedBody(c.req.raw.clone() as unknown as Request, 2 * 1024 * 1024);
  } catch (error) {
    if (error instanceof PayloadTooLargeError) {
      return jsonError(c, 413, "payload_too_large", "Request body exceeds 2 MiB");
    }
    throw error;
  }
  if (classification === "conditional") {
    const body = parseQuotaBody(raw);
    if (await isConditionalQuotaExempt(c.env, identity, method, path, body)) return next();
  }
  const quota = await consumeWorkspaceWriteQuota(c.env, identity.workspace_id, raw.byteLength);
  if (!quota.ok) {
    c.header("retry-after", String(quota.retryAfter));
    return jsonError(c, 429, "quota_exceeded", "Daily workspace write quota exceeded");
  }
  return next();
});
app.use("/mcp", requireAuth, rateLimit, enforceBoardView, cookieCsrfMiddleware);
app.use("/mcp/*", requireAuth, rateLimit, enforceBoardView, cookieCsrfMiddleware);

app.get("/health", (c) => c.json({ ok: true, service: "snxwboard-edge" }));
app.get("/robots.txt", (c) =>
  isSnxwboxStaging(c.env) ? c.text("User-agent: *\nDisallow: /\n") : c.notFound(),
);
app.post(SNXWBOX_RESET_PATH, handleSnxwboxReset);

app.get("/.well-known/oauth-protected-resource", handleProtectedResourceMetadata);
app.get("/.well-known/oauth-protected-resource/mcp", handleProtectedResourceMetadata);
app.get("/.well-known/oauth-authorization-server", handleAuthorizationServerMetadata);
app.get("/oauth/mcp/authorize", handleMcpAuthorize);
app.post("/oauth/mcp/authorize", handleMcpAuthorize);
app.get("/oauth/mcp/authorize/resume", handleMcpAuthorizeResume);
app.post("/oauth/mcp/register", handleMcpRegister);
app.post("/oauth/mcp/token", handleMcpToken);

app.post("/v1/ops/events", handleOpsEvent);
app.get("/v1/ops/events", handleListOpsEvents);
app.get("/v1/ops/summary", handleOpsSummary);
app.get("/v1/ops/digests", handleListOpsDigests);
app.post("/v1/ops/digests", handleUpsertOpsDigest);
app.post("/v1/webhooks/github", handleGithubWebhook);
app.post("/api/webhooks/github", handleGithubWebhook);
app.get("/v1/ship", handleListShipStatus);
app.put("/v1/ship/repos", handleUpsertShipRepo);
app.delete("/v1/ship/repos/:repo", handleDeleteShipRepo);
app.delete("/v1/ship/repos", handleDeleteShipRepo);
app.get("/v1/projects", handleListProjects);
app.post("/v1/projects", handleCreateProject);
app.patch("/v1/projects/:id", handleUpdateProject);
app.delete("/v1/projects/:id", handleDeleteProject);
app.get("/v1/notes", handleListNotes);
app.post("/v1/notes", handleCreateNote);
app.post("/v1/notes/clip", handleClipNote);
app.patch("/v1/notes/:id", handleUpdateNote);
app.delete("/v1/notes/:id", handleDeleteNote);
app.get("/v1/documents", handleListDocuments);
app.get("/v1/documents/search", handleSearchDocuments);
app.post("/v1/documents", handleSaveDocument);
app.get("/v1/documents/:id", handleGetDocument);
app.patch("/v1/documents/:id", handleUpdateDocument);
app.put("/v1/documents/:id", handleUpdateDocument);
app.delete("/v1/documents/:id", handleDeleteDocument);
app.get("/v1/templates", handleListTemplates);
app.post("/v1/templates", handleCreateTemplate);
app.delete("/v1/templates/:id", handleDeleteTemplate);
app.get("/v1/work-logs", handleListWorkLogs);
app.post("/v1/work-logs", handleCreateWorkLog);
app.delete("/v1/work-logs/:id", handleDeleteWorkLog);
app.get("/v1/tasks", handleListTasks);
app.post("/v1/tasks", handleCreateTask);
app.get("/v1/tasks/export", handleExportTasks);
app.post("/v1/tasks/import", handleImportTasks);
app.post("/v1/tasks/presets", handleAddPresets);
app.patch("/v1/tasks/:id", handleUpdateTask);
app.delete("/v1/tasks/:id", handleDeleteTask);
app.post("/v1/tasks/:id/restore", handleRestoreTask);
app.get("/v1/tasks/:id/updates", handleListTaskUpdates);
app.post("/v1/tasks/:id/updates", handleAddTaskUpdate);
app.post("/v1/tasks/:id/test-result", handleRecordTestResult);
app.get("/v1/auth/google/start", handleGoogleStart);
app.get("/v1/auth/google/callback", handleGoogleCallback);
app.get("/v1/auth/github/start", handleGithubStart);
app.get("/v1/auth/github/callback", handleGithubCallback);
app.get("/v1/auth/me", handleAuthMe);
app.post("/v1/auth/logout", handleAuthLogout);
app.get("/v1/me", handleMe);
app.post("/v1/me/sign-out", handleSignOut);
app.get("/v1/team", handleListTeam);
app.post("/v1/team", handleSetTeamAccess);
app.post("/v1/team/link", handleCreateSignInLink);
app.post("/v1/invites/accept", handleAcceptInvite);
app.post("/v1/invites/check", handleCheckInvite);
app.post("/v1/companies", handleCreateCompany);
app.delete("/v1/companies/:id", handleDeleteCompany);
app.post("/v1/people", handleCreatePerson);
app.delete("/v1/people/:name", handleDeletePerson);
app.get("/v1/standup", handleStandup);
app.get("/v1/search", handleSearch);
app.get("/v1/audit", handleListAudit);
app.post("/v1/cards/:id/dispatch", handleDispatchCard);
app.get("/v1/runs", handleListRuns);
app.get("/v1/runs/:id", handleGetRun);
app.post("/v1/runs/:id/stop", handleStopRun);
app.post("/v1/sandbox/callback", handleSandboxCallback);

app.post("/v1/messages", async (c) => {
  const parsed = await readJsonObject(c);
  if (!parsed.ok) return parsed.response;
  const body = parsed.value;

  const from = normalizeHandle(body.from_handle);
  const to = normalizeHandle(body.to_handle);
  if (!from) return jsonError(c, 400, "invalid_handle", "from_handle is invalid");
  if (!to) return jsonError(c, 400, "invalid_handle", "to_handle is invalid");

  const identity = c.get("identity");
  const denied = rejectObserver(c);
  if (denied) return denied;
  if (!canActFor(identity, from)) {
    return jsonError(c, 403, "forbidden", "Caller may not send messages as another handle");
  }

  const textRes = parseRequiredBody(c, body.body, 65_536, "64 KiB");
  if (!textRes.ok) return textRes.response;

  const result = await createMessage(c.env, {
    from_handle: from,
    to_handle: to,
    body: textRes.text,
    thread_id: optionalString(body.thread_id, 200),
    card_id: optionalString(body.card_id, 200),
    command: optionalString(body.command, 200),
    workspace_id: identity.workspace_id,
  });
  return c.json(result);
});

app.post("/v1/messages/:id/ack", async (c) => {
  const id = c.req.param("id");
  const parsed = await readJsonObject(c);
  if (!parsed.ok) return parsed.response;

  const status = parsed.value.status;
  if (status !== "claimed" && status !== "done") {
    return jsonError(c, 400, "invalid_status", 'status must be "claimed" or "done"');
  }

  const identity = c.get("identity");
  const message = await c.env.DB.prepare("SELECT * FROM messages WHERE id = ? AND workspace_id = ?")
    .bind(id, identity.workspace_id)
    .first<MessageRow>();
  if (!message) return jsonError(c, 404, "not_found", "Message not found");
  const denied = rejectObserver(c);
  if (denied) return denied;
  if (!canActFor(identity, message.to_handle)) {
    return jsonError(c, 403, "forbidden", "Only the recipient may acknowledge this message");
  }
  if (message.status === "done" && status !== "done") {
    return jsonError(c, 409, "invalid_transition", "A completed message cannot be reopened");
  }

  const updated = await c.env.DB.prepare(
    "UPDATE messages SET status = ?, updated_at = ? WHERE id = ? AND workspace_id = ? AND (? = 'done' OR status <> 'done')",
  )
    .bind(status, nowIso(), id, identity.workspace_id, status)
    .run();
  if (Number(updated.meta?.changes ?? 0) === 0) {
    return jsonError(c, 409, "invalid_transition", "A completed message cannot be reopened");
  }
  return c.json({ id, status });
});

app.post("/v1/presence", async (c) => {
  const parsed = await readJsonObject(c);
  if (!parsed.ok) return parsed.response;
  const body = parsed.value;
  const identity = c.get("identity");

  const requested = body.handle === undefined ? identity.handle : normalizeHandle(body.handle);
  if (!requested) return jsonError(c, 400, "invalid_handle", "handle is invalid");
  if (!canActFor(identity, requested)) {
    return jsonError(c, 403, "forbidden", "Caller may not publish presence for another handle");
  }

  if (typeof body.status !== "string" || !(PRESENCE_STATUSES as readonly string[]).includes(body.status)) {
    return jsonError(c, 400, "invalid_status", "status is not a known presence state");
  }
  const machineId =
    optionalString(body.machine_id, 200) ?? identity.machine_id ?? null;
  if (!machineId) return jsonError(c, 400, "invalid_machine_id", "machine_id is required");

  const connectedAgents = Array.isArray(body.connected_agents)
    ? body.connected_agents
        .filter((value): value is string => typeof value === "string")
        .map((value) => value.trim().toLowerCase())
        .filter((value) => /^[a-z0-9][a-z0-9._-]{0,39}$/.test(value))
        .filter((value, index, list) => list.indexOf(value) === index)
        .slice(0, 16)
    : undefined;

  const response = await hubStub(c.env, identity.workspace_id).fetch("https://workspace-hub/presence", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      handle: requested,
      machine_id: machineId,
      status: body.status,
      repo: optionalString(body.repo, 500),
      branch: optionalString(body.branch, 500),
      active_card_id: optionalString(body.active_card_id, 200),
      ...(connectedAgents ? { connected_agents: connectedAgents } : {}),
    }),
  });
  await recordDeviceHeartbeat(c.env, identity, connectedAgents);
  return copyResponse(response as unknown as Response);
});

app.get("/v1/presence", async (c) => {
  const handleParam = c.req.query("handle");
  const handle = handleParam === undefined ? null : normalizeHandle(handleParam);
  if (handleParam !== undefined && !handle) {
    return jsonError(c, 400, "invalid_handle", "handle is invalid");
  }
  const url = new URL("https://workspace-hub/presence");
  if (handle) url.searchParams.set("handle", handle);
  const response = await hubStub(c.env, c.get("identity").workspace_id).fetch(url.toString());
  return copyResponse(response as unknown as Response);
});

function isCardStatus(value: string): value is CardStatus {
  return (CARD_STATUSES as readonly string[]).includes(value);
}

app.get("/v1/cards", async (c) => {
  const identity = c.get("identity");
  const conditions: string[] = ["workspace_id = ?"];
  const binds: unknown[] = [identity.workspace_id];

  const status = c.req.query("status");
  if (status !== undefined) {
    if (!isCardStatus(status)) return jsonError(c, 400, "invalid_status", "Unknown card status");
    conditions.push("status = ?");
    binds.push(status);
  }

  if (c.req.query("ready") === "true") {
    conditions.push(
      "status = 'ready' AND NOT EXISTS (SELECT 1 FROM card_dependencies d JOIN cards b ON b.id = d.blocker_id WHERE d.blocked_id = cards.id AND b.workspace_id = cards.workspace_id AND b.status <> 'done')",
    );
  }

  for (const [param, column] of [
    ["assignee", "assignee"],
    ["lease_agent", "lease_agent"],
  ] as const) {
    const raw = c.req.query(param);
    if (raw === undefined) continue;
    const handle = normalizeHandle(raw);
    if (!handle) return jsonError(c, 400, "invalid_handle", `${param} is invalid`);
    conditions.push(`${column} = ?`);
    binds.push(handle);
  }

  const limit = parsePositiveInt(c.req.query("limit"), 100, 1, 200);
  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const rows = await c.env.DB.prepare(
    `SELECT * FROM cards ${where} ORDER BY updated_at DESC LIMIT ?`,
  )
    .bind(...binds, limit)
    .all<CardRow>();

  const cardRows = rows.results ?? [];
  const blockersByCard = await getOpenBlockersByCard(
    c.env.DB,
    cardRows.map((row) => row.id),
    identity.workspace_id,
  );
  const cards = cardRows.map((row) => ({
    ...row,
    blocked_by: blockersByCard.get(row.id) ?? [],
  }));
  const wipCap = await getWipCapState(c.env, undefined, identity.workspace_id);

  return c.json({ cards, wip_cap: wipCap });
});

app.post("/v1/cards", async (c) => {
  const parsed = await readJsonObject(c);
  if (!parsed.ok) return parsed.response;
  const body = parsed.value;
  const denied = rejectObserver(c);
  if (denied) return denied;
  const identity = c.get("identity");

  const title = optionalString(body.title, 300);
  if (!title) return jsonError(c, 400, "invalid_title", "title is required");

  const status = body.status === undefined ? "triage" : String(body.status);
  if (!isCardStatus(status)) return jsonError(c, 400, "invalid_status", "Unknown card status");
  if (status === "done" && !isPrivileged(identity)) {
    return jsonError(c, 403, "forbidden", "Only owner or admin may create a done card");
  }

  const assignee = body.assignee === undefined ? null : normalizeHandle(body.assignee);
  if (body.assignee !== undefined && !assignee) {
    return jsonError(c, 400, "invalid_handle", "assignee is invalid");
  }

  const leaseAgent = body.lease_agent === undefined ? null : normalizeHandle(body.lease_agent);
  if (body.lease_agent !== undefined && !leaseAgent) {
    return jsonError(c, 400, "invalid_handle", "lease_agent is invalid");
  }
  if (leaseAgent && leaseAgent !== identity.handle && !isPrivileged(identity)) {
    return jsonError(c, 403, "forbidden", "Only owner/admin may lease a card to another handle");
  }

  const blockerIds: string[] = [];
  if (body.blocked_by !== undefined) {
    if (!Array.isArray(body.blocked_by) || body.blocked_by.length > 20) {
      return jsonError(c, 400, "invalid_dependency", "blocked_by must be an array of at most 20 card IDs");
    }
    const seen = new Set<string>();
    for (const rawId of body.blocked_by) {
      if (typeof rawId !== "string" || !rawId.trim()) {
        return jsonError(c, 400, "invalid_dependency", "blocked_by entries must be non-empty strings");
      }
      const trimmed = rawId.trim();
      if (!seen.has(trimmed)) {
        seen.add(trimmed);
        blockerIds.push(trimmed);
      }
    }
  }

  let openBlockerIds: string[] = [];
  if (blockerIds.length > 0) {
    const placeholders = blockerIds.map(() => "?").join(", ");
    const existing = await c.env.DB.prepare(
      `SELECT id, status FROM cards WHERE workspace_id = ? AND id IN (${placeholders})`,
    )
      .bind(identity.workspace_id, ...blockerIds)
      .all<{ id: string; status: CardStatus }>();
    const foundMap = new Map((existing.results ?? []).map((row) => [row.id, row.status]));
    if (foundMap.size !== blockerIds.length) {
      return jsonError(c, 400, "invalid_dependency", "One or more blocked_by card IDs do not exist");
    }
    openBlockerIds = blockerIds.filter((id) => foundMap.get(id) !== "done");
  }

  const now = nowIso();
  const cardId = newId("card");
  const leaseExpiresAt = leaseAgent ? new Date(Date.now() + 900_000).toISOString() : null;
  const projectId = optionalString(body.project_id, 200);
  const rawPriority = body.priority === undefined ? "medium" : String(body.priority);
  if (!(CARD_PRIORITIES as readonly string[]).includes(rawPriority)) {
    return jsonError(c, 400, "invalid_priority", "priority must be urgent, high, medium, or low");
  }
  const priority = rawPriority as CardPriority;
  const labels = JSON.stringify(normalizeTags(body.labels));
  const dueDate = optionalString(body.due_date, 40);
  const estimatedMinutes =
    body.estimated_minutes === undefined || body.estimated_minutes === null
      ? null
      : Math.max(0, Math.min(100_000, Math.round(Number(body.estimated_minutes) || 0)));
  const statements = [
    c.env.DB.prepare(
      `INSERT INTO cards
         (id, workspace_id, title, description, status, assignee, lease_agent, lease_expires_at, snoozed_until, revision_token, version, created_by, created_at, updated_at, project_id, priority, labels, due_date, estimated_minutes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)
       RETURNING *`,
    ).bind(
      cardId,
      identity.workspace_id,
      title,
      optionalString(body.description, 20_000),
      status,
      assignee,
      leaseAgent,
      leaseExpiresAt,
      newId("rev"),
      identity.handle,
      now,
      now,
      projectId,
      priority,
      labels,
      dueDate,
      estimatedMinutes,
    ),
  ];
  if (leaseAgent) {
    statements.push(
      auditStmt(c.env.DB, {
        actor: identity.handle,
        action: "card.lease_create",
        subject: cardId,
        detail: { lease_agent: leaseAgent },
        workspace_id: identity.workspace_id,
      }),
    );
  }
  for (const blockerId of blockerIds) {
    statements.push(
      c.env.DB.prepare(
        `INSERT INTO card_dependencies (blocker_id, blocked_id, created_by, created_at)
         VALUES (?, ?, ?, ?)`,
      ).bind(blockerId, cardId, identity.handle, now),
    );
  }

  const results = await c.env.DB.batch(statements);
  const card = (results[0]?.results?.[0] ?? null) as CardRow | null;
  if (!card) throw new Error("card insert returned no row");

  const cardWithDeps = { ...card, blocked_by: openBlockerIds };
  await broadcast(c.env, "card", cardWithDeps, identity.workspace_id);

  return c.json({ card: cardWithDeps });
});

app.patch("/v1/cards/:id", async (c) => {
  const denied = rejectObserver(c);
  if (denied) return denied;
  const identity = c.get("identity");
  const cardId = c.req.param("id");
  const parsed = await readJsonObject(c);
  if (!parsed.ok) return parsed.response;
  const body = parsed.value;

  const existing = await c.env.DB.prepare("SELECT * FROM cards WHERE id = ? AND workspace_id = ?")
    .bind(cardId, identity.workspace_id)
    .first<CardRow>();
  if (!existing) return jsonError(c, 404, "not_found", "Card not found");

  if (body.version !== undefined) {
    const expected = Number(body.version);
    if (!Number.isInteger(expected) || expected !== existing.version) {
      return jsonError(c, 409, "version_conflict", "Card changed before update could be applied");
    }
  }

  const sets: string[] = [];
  const binds: unknown[] = [];

  if (body.title !== undefined) {
    const title = optionalString(body.title, 300);
    if (!title) return jsonError(c, 400, "invalid_title", "title cannot be empty");
    sets.push("title = ?");
    binds.push(title);
  }
  if (body.description !== undefined) {
    sets.push("description = ?");
    binds.push(optionalString(body.description, 20_000));
  }
  if (body.status !== undefined) {
    const nextStatus = String(body.status);
    if (!isCardStatus(nextStatus)) return jsonError(c, 400, "invalid_status", "Unknown card status");
    if (nextStatus === "done" && !isPrivileged(identity)) {
      return jsonError(c, 403, "forbidden", "Only owner or admin may mark a card done");
    }
    sets.push("status = ?");
    binds.push(nextStatus);
  }
  if (body.assignee !== undefined) {
    const assignee = body.assignee === null ? null : normalizeHandle(body.assignee);
    if (body.assignee !== null && !assignee) {
      return jsonError(c, 400, "invalid_handle", "assignee is invalid");
    }
    sets.push("assignee = ?");
    binds.push(assignee);
  }
  if (body.project_id !== undefined) {
    sets.push("project_id = ?");
    binds.push(optionalString(body.project_id, 200));
  }
  if (body.priority !== undefined) {
    const nextPriority = String(body.priority);
    if (!(CARD_PRIORITIES as readonly string[]).includes(nextPriority)) {
      return jsonError(c, 400, "invalid_priority", "priority must be urgent, high, medium, or low");
    }
    sets.push("priority = ?");
    binds.push(nextPriority);
  }
  if (body.labels !== undefined) {
    sets.push("labels = ?");
    binds.push(JSON.stringify(normalizeTags(body.labels)));
  }
  if (body.due_date !== undefined) {
    sets.push("due_date = ?");
    binds.push(optionalString(body.due_date, 40));
  }
  if (body.estimated_minutes !== undefined) {
    sets.push("estimated_minutes = ?");
    binds.push(
      body.estimated_minutes === null
        ? null
        : Math.max(0, Math.min(100_000, Math.round(Number(body.estimated_minutes) || 0))),
    );
  }
  if (sets.length === 0) return jsonError(c, 400, "no_changes", "No supported fields provided");

  const now = nowIso();
  const rev = newId("rev");
  const nextVersion = existing.version + 1;
  sets.push("revision_token = ?", "version = version + 1", "updated_at = ?");
  binds.push(rev, now);

  const results = await c.env.DB.batch([
    c.env.DB.prepare(
      `UPDATE cards SET ${sets.join(", ")} WHERE id = ? AND workspace_id = ? AND version = ? RETURNING *`,
    ).bind(...binds, cardId, identity.workspace_id, existing.version),
    c.env.DB.prepare(
      `INSERT INTO audit_events (workspace_id, id, actor, action, subject, detail, created_at)
       SELECT ?, ?, ?, 'card.update', ?, ?, ?
        WHERE EXISTS (SELECT 1 FROM cards WHERE id = ? AND workspace_id = ? AND revision_token = ? AND version = ?)`,
    ).bind(
      identity.workspace_id,
      newId("aud"),
      identity.handle,
      cardId,
      JSON.stringify({ fields: Object.keys(body) }),
      now,
      cardId,
      identity.workspace_id,
      rev,
      nextVersion,
    ),
  ]);

  const updated = (results[0]?.results?.[0] ?? null) as CardRow | null;
  if (!updated) return jsonError(c, 409, "version_conflict", "Card changed while updating");
  const blockedBy = await getOpenBlockersForCard(c.env.DB, updated.id, identity.workspace_id);
  const cardWithDeps = { ...updated, blocked_by: blockedBy };
  await broadcast(c.env, "card", cardWithDeps, identity.workspace_id);
  return c.json({ card: cardWithDeps });
});

app.post("/v1/cards/:id/decision", async (c) => {
  const cardId = c.req.param("id");
  const parsed = await readJsonObject(c);
  if (!parsed.ok) return parsed.response;
  const body = parsed.value;
  const identity = c.get("identity");

  const action = body.action;
  if (action !== "approve" && action !== "revise" && action !== "revert") {
    return jsonError(c, 400, "invalid_action", 'action must be "approve", "revise" or "revert"');
  }

  const card = await c.env.DB.prepare("SELECT * FROM cards WHERE id = ? AND workspace_id = ?")
    .bind(cardId, identity.workspace_id)
    .first<CardRow>();
  if (!card) return jsonError(c, 404, "not_found", "Card not found");

  if (card.lease_agent !== null && card.lease_agent === identity.handle && !isPrivileged(identity)) {
    return jsonError(c, 403, "self_approval_forbidden", "A builder cannot decide its own leased card");
  }
  if (!isPrivileged(identity)) {
    return jsonError(c, 403, "forbidden", "Only owner or admin may decide a card");
  }

  const feedback = optionalString(body.feedback, 10_000);
  if (action === "revise" && !feedback) {
    return jsonError(c, 400, "feedback_required", "revise requires feedback");
  }
  if (action === "revise" && !card.lease_agent) {
    return jsonError(c, 400, "no_lease_agent", "card has no lease agent to revise");
  }

  const promote = body.promote_to_standard === true;
  const standardTitle = optionalString(body.standard_title, 300);
  if (promote && !standardTitle) {
    return jsonError(c, 400, "standard_title_required", "promote_to_standard requires standard_title");
  }

  const status = DECISION_STATUS[action];
  const now = nowIso();
  const revision = newId("rev");
  const nextVersion = card.version + 1;
  const statements = [
    c.env.DB.prepare(
      `UPDATE cards
          SET status = ?, lease_agent = NULL, lease_expires_at = NULL, snoozed_until = NULL,
              revision_token = ?, version = version + 1, updated_at = ?
        WHERE id = ? AND workspace_id = ? AND version = ?
        RETURNING *`,
    ).bind(status, revision, now, cardId, identity.workspace_id, card.version),
    c.env.DB.prepare(
      `INSERT INTO audit_events (workspace_id, id, actor, action, subject, detail, created_at)
       SELECT ?, ?, ?, 'card.decision', ?, ?, ?
        WHERE EXISTS (SELECT 1 FROM cards WHERE id = ? AND workspace_id = ? AND revision_token = ? AND version = ?)`,
    ).bind(
      identity.workspace_id,
      newId("aud"),
      identity.handle,
      cardId,
      JSON.stringify({
        action,
        previous_status: card.status,
        next_status: status,
        feedback: feedback ?? null,
        promote_to_standard: promote,
      }),
      now,
      cardId,
      identity.workspace_id,
      revision,
      nextVersion,
    ),
  ];

  if (action === "revise") {
    statements.push(
      c.env.DB.prepare(
        `INSERT INTO messages
           (workspace_id, id, thread_id, card_id, from_handle, to_handle, command, body, status, created_at, updated_at)
         SELECT workspace_id, ?, NULL, ?, ?, ?, 'decision:revise', ?, 'unread', ?, ?
          FROM cards
          WHERE id = ? AND workspace_id = ? AND revision_token = ? AND version = ?
         RETURNING seq, id, thread_id, card_id, from_handle, to_handle, command, body, status, created_at, updated_at`,
      ).bind(
        newId("msg"),
        cardId,
        identity.handle,
        card.lease_agent,
        feedback,
        now,
        now,
        cardId,
        identity.workspace_id,
        revision,
        nextVersion,
      ),
    );
  }

  if (promote) {
    statements.push(
      c.env.DB.prepare(
        `INSERT INTO standards (workspace_id, id, title, body, tags, status, created_by, created_at, updated_at)
         SELECT workspace_id, ?, ?, ?, ?, 'active', ?, ?, ?
          FROM cards
          WHERE id = ? AND workspace_id = ? AND revision_token = ? AND version = ?
         RETURNING *`,
      ).bind(
        newId("std"),
        standardTitle,
        feedback ?? card.description ?? card.title,
        JSON.stringify([`card:${card.id}`]),
        identity.handle,
        now,
        now,
        cardId,
        identity.workspace_id,
        revision,
        nextVersion,
      ),
    );
  }

  const results = await c.env.DB.batch(statements);
  const updated = (results[0]?.results?.[0] ?? null) as CardRow | null;
  if (!updated) {
    return jsonError(c, 409, "version_conflict", "Card changed while the decision was being applied");
  }

  const message = action === "revise" ? ((results[2]?.results?.[0] ?? null) as MessageRow | null) : null;
  const standard = promote
    ? ((results[action === "revise" ? 3 : 2]?.results?.[0] ?? null) as StandardRow | null)
    : null;

  const blockedBy = await getOpenBlockersForCard(c.env.DB, updated.id, identity.workspace_id);
  const updatedWithDeps = { ...updated, blocked_by: blockedBy };

  await broadcast(c.env, "card", updatedWithDeps, identity.workspace_id);
  if (message) {
    await broadcast(c.env, "message", messagePayload(message), identity.workspace_id);
  }

  return c.json({
    card: updatedWithDeps,
    ...(message ? { message: { seq: message.seq, id: message.id, status: message.status } } : {}),
    ...(standard ? { standard } : {}),
  });
});

app.post("/v1/cards/:id/snooze", async (c) => {
  const identity = c.get("identity");
  if (!isPrivileged(identity)) {
    return jsonError(c, 403, "forbidden", "Only owner or admin may snooze cards");
  }

  const cardId = c.req.param("id");
  const parsed = await readJsonObject(c);
  if (!parsed.ok) return parsed.response;
  const body = parsed.value;

  const card = await c.env.DB.prepare("SELECT * FROM cards WHERE id = ? AND workspace_id = ?")
    .bind(cardId, identity.workspace_id)
    .first<CardRow>();
  if (!card) return jsonError(c, 404, "not_found", "Card not found");

  const unsnooze =
    body.duration_minutes === null || body.duration_minutes === 0 || body.until === null;
  let snoozedUntil: string | null = null;
  if (!unsnooze) {
    if (card.status !== "review") {
      return jsonError(c, 409, "invalid_status", "Only cards in review may be snoozed");
    }
    const rawDuration = body.duration_minutes;
    let durationMinutes = 120;
    if (rawDuration !== undefined) {
      if (
        typeof rawDuration !== "number" ||
        !Number.isInteger(rawDuration) ||
        rawDuration < 5 ||
        rawDuration > 10_080
      ) {
        return jsonError(
          c,
          400,
          "invalid_duration",
          "duration_minutes must be an integer between 5 and 10080, or null to unsnooze",
        );
      }
      durationMinutes = rawDuration;
    }
    snoozedUntil = new Date(Date.now() + durationMinutes * 60_000).toISOString();
  }

  const now = nowIso();
  const revision = newId("rev");
  const nextVersion = card.version + 1;
  const results = await c.env.DB.batch([
    c.env.DB.prepare(
      `UPDATE cards
          SET snoozed_until = ?, revision_token = ?, version = version + 1, updated_at = ?
        WHERE id = ? AND workspace_id = ? AND version = ?
        RETURNING *`,
    ).bind(snoozedUntil, revision, now, cardId, identity.workspace_id, card.version),
    c.env.DB.prepare(
      `INSERT INTO audit_events (workspace_id, id, actor, action, subject, detail, created_at)
       SELECT ?, ?, ?, 'card.snooze', ?, ?, ?
        WHERE EXISTS (SELECT 1 FROM cards WHERE id = ? AND workspace_id = ? AND revision_token = ? AND version = ?)`,
    ).bind(
      identity.workspace_id,
      newId("aud"),
      identity.handle,
      cardId,
      JSON.stringify({ snoozed_until: snoozedUntil }),
      now,
      cardId,
      identity.workspace_id,
      revision,
      nextVersion,
    ),
  ]);

  const updated = (results[0]?.results?.[0] ?? null) as CardRow | null;
  if (!updated) {
    return jsonError(c, 409, "version_conflict", "Card changed while applying snooze");
  }

  const blockedBy = await getOpenBlockersForCard(c.env.DB, updated.id, identity.workspace_id);
  const updatedWithDeps = { ...updated, blocked_by: blockedBy };
  await broadcast(c.env, "card", updatedWithDeps, identity.workspace_id);

  return c.json({ card: updatedWithDeps });
});

app.post("/v1/cards/:id/dependencies", async (c) => {
  const denied = rejectObserver(c);
  if (denied) return denied;
  const identity = c.get("identity");

  const cardId = c.req.param("id");
  const parsed = await readJsonObject(c);
  if (!parsed.ok) return parsed.response;
  const blockerId = optionalString(parsed.value.blocker_id, 200);
  if (!blockerId) {
    return jsonError(c, 400, "invalid_dependency", "blocker_id is required");
  }
  if (blockerId === cardId) {
    return jsonError(c, 400, "self_dependency", "A card cannot block itself");
  }

  const existing = await c.env.DB.prepare("SELECT id FROM cards WHERE workspace_id = ? AND id IN (?, ?)")
    .bind(identity.workspace_id, cardId, blockerId)
    .all<{ id: string }>();
  if ((existing.results ?? []).length < 2) {
    return jsonError(c, 404, "not_found", "Card or blocker card not found");
  }

  const reverse = await c.env.DB.prepare(
    `SELECT 1 AS ok FROM card_dependencies d
      JOIN cards c ON c.id = d.blocked_id
     WHERE d.blocker_id = ? AND d.blocked_id = ? AND c.workspace_id = ?`,
  )
    .bind(cardId, blockerId, identity.workspace_id)
    .first<{ ok: number }>();
  if (reverse) {
    return jsonError(c, 409, "dependency_cycle", "Dependency would create a cycle");
  }

  const now = nowIso();
  await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT OR IGNORE INTO card_dependencies (blocker_id, blocked_id, created_by, created_at)
       VALUES (?, ?, ?, ?)`,
    ).bind(blockerId, cardId, identity.handle, now),
    auditStmt(c.env.DB, {
      actor: identity.handle,
      action: "card.dependency_add",
      subject: cardId,
      detail: { blocker_id: blockerId },
      workspace_id: identity.workspace_id,
    }),
  ]);

  return c.json({ card_id: cardId, blocker_id: blockerId, added: true });
});

app.delete("/v1/cards/:id/dependencies/:blockerId", async (c) => {
  const denied = rejectObserver(c);
  if (denied) return denied;
  const identity = c.get("identity");

  const cardId = c.req.param("id") ?? "";
  const blockerId = c.req.param("blockerId") ?? "";
  if (!cardId || cardId.length > 128 || !blockerId || blockerId.length > 128) {
    return jsonError(c, 400, "invalid_id", "Dependency id is invalid");
  }
  const results = await c.env.DB.batch([
    c.env.DB.prepare(
      `DELETE FROM card_dependencies
        WHERE blocker_id = ? AND blocked_id = ?
          AND EXISTS (SELECT 1 FROM cards WHERE id = ? AND workspace_id = ?)`,
    ).bind(blockerId, cardId, cardId, identity.workspace_id),
    c.env.DB.prepare(
      `INSERT INTO audit_events (workspace_id, id, actor, action, subject, detail, created_at)
       SELECT ?, ?, ?, 'card.dependency_remove', ?, ?, ?
        WHERE changes() > 0`,
    ).bind(
      identity.workspace_id,
      newId("aud"),
      identity.handle,
      cardId,
      JSON.stringify({ blocker_id: blockerId }),
      nowIso(),
    ),
  ]);

  const deleted = Number(results[0]?.meta?.changes ?? 0) > 0;
  return c.json({ card_id: cardId, blocker_id: blockerId, deleted });
});

app.get("/v1/standards", async (c) => {
  const query = c.req.query("q");
  const limit = parsePositiveInt(c.req.query("limit"), 100, 1, 200);
  return c.json({
    standards: await listActiveStandards(c.env.DB, query, limit, c.get("identity").workspace_id),
  });
});

app.post("/v1/standards", async (c) => {
  const parsed = await readJsonObject(c);
  if (!parsed.ok) return parsed.response;
  const body = parsed.value;
  const identity = c.get("identity");
  if (!isPrivileged(identity)) {
    return jsonError(c, 403, "forbidden", "Only owner or admin may create standards");
  }

  const title = optionalString(body.title, 300);
  if (!title) return jsonError(c, 400, "invalid_title", "title is required");
  const textRes = parseRequiredBody(c, body.body, 100_000, "100 KiB");
  if (!textRes.ok) return textRes.response;
  const text = textRes.text;

  if (
    body.status !== undefined &&
    body.status !== "active" &&
    body.status !== "archived"
  ) {
    return jsonError(c, 400, "invalid_status", 'status must be "active" or "archived"');
  }
  const status = body.status === "archived" ? "archived" : "active";
  const tags = normalizeTags(body.tags);
  const now = nowIso();
  const standardId = newId("std");

  const results = await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO standards (workspace_id, id, title, body, tags, status, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       RETURNING *`,
    ).bind(identity.workspace_id, standardId, title, text, JSON.stringify(tags), status, identity.handle, now, now),
    auditStmt(c.env.DB, {
      actor: identity.handle,
      action: "standard.create",
      subject: standardId,
      detail: { title, tags },
      workspace_id: identity.workspace_id,
    }),
  ]);

  const standard = (results[0]?.results?.[0] ?? null) as StandardRow | null;
  return c.json({ standard });
});

app.get("/v1/schedules", async (c) => {
  const rows = await c.env.DB.prepare(
    "SELECT * FROM schedules WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 200",
  )
    .bind(c.get("identity").workspace_id)
    .all<ScheduleRow>();
  return c.json({ schedules: rows.results ?? [] });
});

app.post("/v1/schedules", async (c) => {
  const denied = rejectObserver(c);
  if (denied) return denied;
  const parsed = await readJsonObject(c);
  if (!parsed.ok) return parsed.response;
  const body = parsed.value;
  const identity = c.get("identity");

  const cron = typeof body.cron === "string" ? body.cron.trim() : "";
  if (!cron || !isValidCron(cron)) {
    return jsonError(c, 400, "invalid_cron", "cron must be a valid five-field expression");
  }

  const to = normalizeHandle(body.to_handle);
  if (!to) return jsonError(c, 400, "invalid_handle", "to_handle is invalid");
  const target = await c.env.DB.prepare(
    "SELECT 1 AS ok FROM identities WHERE handle = ? AND workspace_id = ?",
  )
    .bind(to, identity.workspace_id)
    .first<{ ok: number }>();
  if (!target) return jsonError(c, 400, "unknown_handle", "to_handle is not a registered identity");

  const from = body.from_handle === undefined ? identity.handle : normalizeHandle(body.from_handle);
  if (!from) return jsonError(c, 400, "invalid_handle", "from_handle is invalid");
  if (!canActFor(identity, from)) {
    return jsonError(c, 403, "forbidden", "Caller may not schedule messages as another handle");
  }

  const textRes = parseRequiredBody(c, body.body, 65_536, "64 KiB");
  if (!textRes.ok) return textRes.response;
  const text = textRes.text;

  const owned = await c.env.DB.prepare(
    "SELECT COUNT(*) AS c FROM schedules WHERE workspace_id = ? AND created_by = ?",
  )
    .bind(identity.workspace_id, identity.handle)
    .first<{ c: number }>();
  if (Number(owned?.c ?? 0) >= 50) {
    return jsonError(c, 429, "schedule_limit", "At most 50 schedules may be created per identity");
  }

  const now = nowIso();
  const scheduleId = newId("sch");
  let nextAt: string;
  try {
    nextAt = nextRun(cron, new Date());
  } catch {
    return jsonError(c, 400, "invalid_cron", "cron must be a valid five-field expression");
  }

  const results = await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO schedules
         (workspace_id, id, name, cron, from_handle, to_handle, command, body, enabled, next_run_at, last_run_at, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, NULL, ?, ?, ?)
       RETURNING *`,
    ).bind(
      identity.workspace_id,
      scheduleId,
      optionalString(body.name, 200),
      cron,
      from,
      to,
      optionalString(body.command, 200),
      text,
      nextAt,
      identity.handle,
      now,
      now,
    ),
    auditStmt(c.env.DB, {
      actor: identity.handle,
      action: "schedule.create",
      subject: scheduleId,
      detail: { cron, from_handle: from, to_handle: to },
      workspace_id: identity.workspace_id,
    }),
  ]);

  const schedule = (results[0]?.results?.[0] ?? null) as ScheduleRow | null;
  return c.json({ schedule });
});

app.delete("/v1/schedules/:id", async (c) => {
  const id = c.req.param("id") ?? "";
  if (!id || id.length > 128) return jsonError(c, 400, "invalid_id", "Schedule id is invalid");
  const denied = rejectObserver(c);
  if (denied) return denied;
  const identity = c.get("identity");
  const schedule = await c.env.DB.prepare(
    "SELECT created_by FROM schedules WHERE id = ? AND workspace_id = ?",
  )
    .bind(id, identity.workspace_id)
    .first<{ created_by: string | null }>();
  if (!schedule) return jsonError(c, 404, "not_found", "Schedule not found");
  if (!isPrivileged(identity) && schedule.created_by !== identity.handle) {
    return jsonError(c, 403, "forbidden", "Only the creator or an owner/admin may delete this schedule");
  }

  const results = await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM schedules WHERE id = ? AND workspace_id = ?").bind(
      id,
      identity.workspace_id,
    ),
    c.env.DB.prepare(
      `INSERT INTO audit_events (workspace_id, id, actor, action, subject, detail, created_at)
       SELECT ?, ?, ?, 'schedule.delete', ?, '{}', ?
        WHERE changes() > 0`,
    ).bind(identity.workspace_id, newId("aud"), identity.handle, id, nowIso()),
  ]);
  if (Number(results[0]?.meta?.changes ?? 0) === 0) {
    return jsonError(c, 404, "not_found", "Schedule not found");
  }
  return c.json({ id, deleted: true });
});

function isRole(value: string): value is Role {
  return (ROLES as readonly string[]).includes(value);
}

app.post("/v1/identities", async (c) => {
  const identity = c.get("identity");
  if (!isPrivileged(identity)) return jsonError(c, 403, "forbidden", "owner or admin role required");

  const parsed = await readJsonObject(c);
  if (!parsed.ok) return parsed.response;
  const body = parsed.value;

  const handle = normalizeHandle(body.handle);
  if (!handle) return jsonError(c, 400, "invalid_handle", "handle is invalid");
  const role = typeof body.role === "string" ? body.role : "";
  if (!isRole(role)) return jsonError(c, 400, "invalid_role", "role is invalid");
  if ((role === "owner" || role === "admin") && identity.role !== "owner") {
    return jsonError(c, 403, "forbidden", "Only an owner may create owner or admin identities");
  }

  let token: string | null = null;
  if (body.token !== undefined && body.token !== null) {
    const tokenRes = parseTokenField(c, body.token);
    if (!tokenRes.ok) return tokenRes.response;
    token = tokenRes.token;
  }
  const tokenHash = token ? await sha256Hex(token) : null;
  const email = optionalString(body.email, 320);
  const normalizedEmail = email ? email.toLowerCase() : null;
  if (
    normalizedEmail &&
    getOwnerEmails(c.env).includes(normalizedEmail) &&
    (identity.role !== "owner" || identity.workspace_id !== "workspace")
  ) {
    return jsonError(c, 403, "forbidden", "This email address is reserved");
  }
  const identityLimit = parseMaxIdentities(c.env.MAX_IDENTITIES_PER_WORKSPACE);
  if (identityLimit > 0) {
    const count = await c.env.DB.prepare(
      "SELECT COUNT(*) AS c FROM identities WHERE workspace_id = ?",
    )
      .bind(identity.workspace_id)
      .first<{ c: number }>();
    if (Number(count?.c ?? 0) >= identityLimit) {
      return jsonError(c, 429, "identity_limit_reached", "Workspace identity limit reached");
    }
  }
  const now = nowIso();
  const id = newId("idn");

  try {
    const results = await c.env.DB.batch([
      c.env.DB.prepare(
        `INSERT INTO identities (id, handle, email, display_name, role, token_hash, machine_id, workspace_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         RETURNING id, handle, email, display_name, role, machine_id, workspace_id, created_at, updated_at`,
      ).bind(
        id,
        handle,
        normalizedEmail,
        optionalString(body.display_name, 200),
        role,
        tokenHash,
        optionalString(body.machine_id, 200),
        identity.workspace_id,
        now,
        now,
      ),
      auditStmt(c.env.DB, {
        actor: identity.handle,
        action: "identity.create",
        subject: handle,
        detail: { role, token_set: token !== null, email: normalizedEmail },
        workspace_id: identity.workspace_id,
      }),
    ]);
    return c.json({ identity: results[0]?.results?.[0] ?? null });
  } catch {
    return jsonError(c, 409, "conflict", "handle, email or token is already in use");
  }
});

app.patch("/v1/identities/:handle", async (c) => {
  const identity = c.get("identity");
  if (!isPrivileged(identity)) return jsonError(c, 403, "forbidden", "owner or admin role required");

  const handle = normalizeHandle(c.req.param("handle"));
  if (!handle) return jsonError(c, 400, "invalid_handle", "handle is invalid");

  const parsed = await readJsonObject(c);
  if (!parsed.ok) return parsed.response;
  const body = parsed.value;

  let requestedRole: Role | null = null;
  if (body.role !== undefined) {
    const role = typeof body.role === "string" ? body.role : "";
    if (!isRole(role)) return jsonError(c, 400, "invalid_role", "role is invalid");
    requestedRole = role;
  }
  let requestedBoardView: "full" | "company" | "mine" | null = null;
  if (body.board_view !== undefined) {
    if (body.board_view !== "full" && body.board_view !== "company" && body.board_view !== "mine") {
      return jsonError(c, 400, "invalid_board_view", "board_view must be full, company, or mine");
    }
    requestedBoardView = body.board_view;
  }
  let normalizedEmail: string | null | undefined;
  if (body.email !== undefined) {
    const email = optionalString(body.email, 320);
    normalizedEmail = email ? email.toLowerCase() : null;
    if (
      normalizedEmail &&
      getOwnerEmails(c.env).includes(normalizedEmail) &&
      (identity.role !== "owner" || identity.workspace_id !== "workspace")
    ) {
      return jsonError(c, 403, "forbidden", "This email address is reserved");
    }
  }
  let tokenHash: string | null | undefined;
  if (body.token !== undefined) {
    const tokenRes = parseTokenField(c, body.token);
    if (!tokenRes.ok) return tokenRes.response;
    tokenHash = await sha256Hex(tokenRes.token);
  }

  const existing = await c.env.DB.prepare(
    "SELECT id, role, email, email_verified_at, board_view FROM identities WHERE handle = ? AND workspace_id = ?",
  )
    .bind(handle, identity.workspace_id)
    .first<{
      id: string;
      role: Role;
      email: string | null;
      email_verified_at: string | null;
      board_view: string;
    }>();
  if (!existing) return jsonError(c, 404, "not_found", "Identity not found");

  if (handle === identity.handle && (body.role !== undefined || body.token !== undefined)) {
    return jsonError(c, 403, "self_change_forbidden", "Change your own role or token from another owner account");
  }
  if (identity.role !== "owner" && (existing.role === "owner" || existing.role === "admin")) {
    return jsonError(c, 403, "forbidden", "Only an owner may modify an owner or admin identity");
  }
  if (requestedRole !== null && identity.role !== "owner") {
    if (requestedRole === "owner" || requestedRole === "admin") {
      return jsonError(c, 403, "forbidden", "Only an owner may grant owner or admin");
    }
  }

  const sets: string[] = [];
  const binds: unknown[] = [];
  const changed: string[] = [];
  const auditDetail: Record<string, unknown> = { changed };
  const nextRole = requestedRole ?? existing.role;

  if (requestedRole !== null) {
    sets.push("role = ?");
    binds.push(requestedRole);
    changed.push("role");
    auditDetail.role = { from: existing.role, to: requestedRole };
  }
  if (normalizedEmail !== undefined && normalizedEmail !== existing.email) {
    if (handle === identity.handle && existing.email_verified_at !== null) {
      return jsonError(c, 403, "email_change_unsupported", "A verified email cannot be changed from this account");
    }
    sets.push("email = ?", "email_verified_at = NULL");
    binds.push(normalizedEmail);
    changed.push("email", "email_verified_at");
    auditDetail.email = { from: existing.email, to: normalizedEmail };
  }
  const nextBoardView = requestedBoardView ?? existing.board_view;
  if (requestedBoardView !== null) {
    sets.push("board_view = ?");
    binds.push(requestedBoardView);
    changed.push("board_view");
    auditDetail.board_view = { from: existing.board_view, to: requestedBoardView };
  }
  if (body.display_name !== undefined) {
    sets.push("display_name = ?");
    binds.push(optionalString(body.display_name, 200));
    changed.push("display_name");
  }
  if (body.machine_id !== undefined) {
    sets.push("machine_id = ?");
    binds.push(optionalString(body.machine_id, 200));
    changed.push("machine_id");
  }
  if (tokenHash !== undefined) {
    sets.push("token_hash = ?");
    binds.push(tokenHash);
    changed.push("token");
    auditDetail.token_set = true;
  }

  if (sets.length === 0) return jsonError(c, 400, "no_changes", "No supported fields were provided");
  sets.push("updated_at = ?");
  binds.push(nowIso());
  binds.push(handle, identity.workspace_id, existing.role);

  let results: Array<{ results?: unknown[]; meta?: { changes?: number } }>;
  try {
    results = await c.env.DB.batch([
      c.env.DB.prepare(
        `UPDATE identities SET ${sets.join(", ")}
          WHERE handle = ? AND workspace_id = ? AND role = ?
         RETURNING id, handle, email, display_name, role, machine_id, workspace_id, created_at, updated_at`,
      ).bind(...binds),
      c.env.DB.prepare(
        `INSERT INTO audit_events (workspace_id, id, actor, action, subject, detail, created_at)
         SELECT ?, ?, ?, 'identity.update', ?, ?, ?
          WHERE changes() > 0`,
      ).bind(
        identity.workspace_id,
        newId("aud"),
        identity.handle,
        handle,
        JSON.stringify(auditDetail),
        nowIso(),
      ),
    ]);
  } catch {
    return jsonError(c, 409, "conflict", "email or token is already in use");
  }
  if (Number(results[0]?.meta?.changes ?? 0) === 0 || !results[0]?.results?.[0]) {
    return jsonError(c, 409, "conflict", "Identity role changed concurrently; retry");
  }
  let streamsError = false;
  if (nextRole !== existing.role || nextBoardView !== existing.board_view) {
    try {
      await closeIdentityStreams(c.env, identity.workspace_id, existing.id);
    } catch (error) {
      streamsError = true;
      console.error("failed to close identity streams", error);
    }
    try {
      const ownedDevices = await c.env.DB.prepare(
        "SELECT id FROM devices WHERE owner_identity_id = ? AND workspace_id = ? AND revoked_at IS NULL",
      )
        .bind(existing.id, identity.workspace_id)
        .all<{ id: string }>();
      for (const device of ownedDevices.results ?? []) {
        const closed = await closeDeviceStreams(c.env, identity.workspace_id, device.id);
        if (closed.error) streamsError = true;
      }
    } catch (error) {
      streamsError = true;
      console.error("failed to close identity streams", error);
    }
  }
  return c.json({
    identity: results[0]?.results?.[0] ?? null,
    ...(streamsError ? { streams_error: true } : {}),
  });
});

const WS_TICKET_TTL_SECONDS = 30;

function wsSecret(env: Env): string | null {
  return env.SESSION_SECRET?.trim() || null;
}

function randomHexBytes(bytes: number): string {
  const buf = crypto.getRandomValues(new Uint8Array(bytes));
  return [...buf].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

app.post("/v1/inbox/ws-ticket", async (c) => {
  const identity = c.get("identity");
  const secret = wsSecret(c.env);
  if (!secret) {
    return jsonError(c, 503, "ws_not_configured", "WebSocket tickets are not configured");
  }
  const exp = Math.floor(Date.now() / 1000) + WS_TICKET_TTL_SECONDS;
  const jti = randomHexBytes(16);
  const payload = identity.device_id
    ? {
        typ: "ws-ticket",
        jti,
        kind: "device",
        sub: identity.device_id,
        did: identity.device_id,
        wid: identity.workspace_id,
        handle: identity.handle,
        bv: identity.board_view,
        exp,
      }
    : {
        typ: "ws-ticket",
        jti,
        kind: "identity",
        sub: identity.id,
        did: null,
        wid: identity.workspace_id,
        handle: identity.handle,
        bv: identity.board_view,
        sv: identity.session_version,
        exp,
      };
  const ticket = await signCookieValue(JSON.stringify(payload), secret, "ws-ticket");
  return c.json({ ticket, expires_in: WS_TICKET_TTL_SECONDS });
});

function originAllowedForWs(c: Context<AppEnv>): boolean {
  const origin = c.req.header("origin")?.trim();
  if (!origin) return false;
  if (origin === webAppOrigin(c.env)) return true;
  return parseAllowedOrigins(c.env.CORS_ALLOWED_ORIGINS).has(origin);
}

interface VerifiedWsTicket {
  identity: Identity;
  jti: string;
  exp: number;
}

async function wsTicketIdentity(c: Context<AppEnv>, ticket: string): Promise<VerifiedWsTicket | null> {
  const secret = wsSecret(c.env);
  if (!secret) return null;
  const text = await verifyCookieValue(ticket, secret, "ws-ticket");
  if (!text) return null;
  let payload: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(text);
    if (!isRecordForWs(parsed)) return null;
    payload = parsed;
  } catch {
    return null;
  }
  if (payload.typ !== "ws-ticket") return null;
  if (typeof payload.jti !== "string" || payload.jti.length < 16) return null;
  if (typeof payload.exp !== "number" || payload.exp <= Math.floor(Date.now() / 1000)) return null;
  if (typeof payload.wid !== "string" || typeof payload.handle !== "string") return null;
  const did = typeof payload.did === "string" && payload.did ? payload.did : null;
  if (payload.kind === "device" || did) {
    if (payload.kind !== "device" || !did || payload.sub !== did) return null;
    const identity = await identityForDeviceId(c.env.DB, did);
    if (!identity) return null;
    if (identity.workspace_id !== payload.wid || identity.handle !== payload.handle) return null;
    return { identity, jti: payload.jti, exp: payload.exp };
  }
  if (payload.kind !== "identity" || typeof payload.sub !== "string") return null;
  if (typeof payload.sv !== "number" || !Number.isInteger(payload.sv)) return null;
  const identity = await identityForId(c.env.DB, payload.sub);
  if (!identity) return null;
  if (identity.workspace_id !== payload.wid || identity.handle !== payload.handle) return null;
  if (identity.session_version !== payload.sv) return null;
  return {
    identity: {
      ...identity,
      board_view: payload.bv === "mine" || payload.bv === "company" ? payload.bv : identity.board_view,
    },
    jti: payload.jti,
    exp: payload.exp,
  };
}

function isRecordForWs(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

app.get("/v1/inbox/ws", async (c) => {
  if ((c.req.header("upgrade") ?? "").trim().toLowerCase() !== "websocket") {
    return jsonError(c, 400, "upgrade_required", "WebSocket upgrade required");
  }
  const ticket = c.req.query("ticket");
  const ticketMeta: { jti?: string; exp?: number } = {};
  let identity: Identity | null;
  if (ticket) {
    if (!wsSecret(c.env)) {
      return jsonError(c, 503, "ws_not_configured", "WebSocket tickets are not configured");
    }
    const verified = await wsTicketIdentity(c, ticket);
    if (!verified) return jsonError(c, 401, "unauthorized", "WebSocket ticket is invalid or expired");
    identity = verified.identity;
    ticketMeta.jti = verified.jti;
    ticketMeta.exp = verified.exp;
  } else {
    identity = await authenticateRequest(c.req.raw, c.env);
    if (!identity) return jsonError(c, 401, "unauthorized", "Authentication is required");
    if ((identity.auth_method === "cookie" || identity.auth_method === "access") && !originAllowedForWs(c)) {
      return jsonError(c, 403, "csrf_origin_mismatch", "WebSocket origin is not allowed");
    }
  }

  const rawHandle = c.req.query("handle");
  const handle =
    rawHandle === undefined || rawHandle.trim() === "" ? identity.handle : normalizeHandle(rawHandle);
  if (!handle) return jsonError(c, 400, "invalid_handle", "handle is invalid");
  if (!canActFor(identity, handle)) {
    return jsonError(c, 403, "forbidden", "Caller may not read another handle's inbox");
  }

  const url = new URL("https://workspace-hub/ws");
  url.searchParams.set("handle", handle);
  url.searchParams.set("workspace_id", identity.workspace_id);
  url.searchParams.set("identity_id", identity.id);
  url.searchParams.set("client_ip", clientIp(c.req.raw));
  if (identity.device_id) url.searchParams.set("device_id", identity.device_id);
  if (identity.board_view !== "full") url.searchParams.set("tasks_only", "1");
  if (ticketMeta.jti && ticketMeta.exp) {
    url.searchParams.set("jti", ticketMeta.jti);
    url.searchParams.set("exp", String(ticketMeta.exp));
  }
  const queryCursor = c.req.query("lastEventId");
  if (queryCursor) url.searchParams.set("lastEventId", queryCursor);
  const headerCursor = c.req.header("last-event-id");
  const headers: Record<string, string> = { upgrade: "websocket" };
  if (headerCursor) headers["last-event-id"] = headerCursor;
  const upstream = await hubStub(c.env, identity.workspace_id).fetch(url.toString(), {
    method: "GET",
    headers,
  });
  return upstream as unknown as Response;
});

app.get("/v1/devices", handleListDevices);
app.post("/v1/devices/self/revoke", handleSelfRevokeDevice);
app.delete("/v1/devices/:id", handleRevokeDevice);
app.post("/v1/devices/:id/revoke", handleRevokeDevice);
app.post("/v1/auth/device/start", handleDeviceStart);
app.post("/v1/auth/device/poll", handleDevicePoll);
app.get("/v1/auth/device/info", handleDeviceInfo);
app.post("/v1/auth/device/approve", handleDeviceApprove);
app.post("/v1/auth/device/deny", handleDeviceDeny);

app.get("/v1/inbox/stream", async (c) => {
  const identity = c.get("identity");
  const rawHandle = c.req.query("handle");
  const handle =
    rawHandle === undefined || rawHandle.trim() === ""
      ? identity.handle
      : normalizeHandle(rawHandle);
  if (!handle) return jsonError(c, 400, "invalid_handle", "handle is invalid");
  if (!canActFor(identity, handle)) {
    return jsonError(c, 403, "forbidden", "Caller may not read another handle's inbox");
  }

  const url = new URL("https://workspace-hub/stream");
  url.searchParams.set("handle", handle);
  url.searchParams.set("workspace_id", identity.workspace_id);
  url.searchParams.set("identity_id", identity.id);
  if (identity.device_id) url.searchParams.set("device_id", identity.device_id);
  if (identity.board_view !== "full") url.searchParams.set("tasks_only", "1");
  const queryCursor = c.req.query("lastEventId");
  if (queryCursor) url.searchParams.set("lastEventId", queryCursor);

  const lastEventId = c.req.header("last-event-id");
  const requestHeaders: Record<string, string> = lastEventId ? { "last-event-id": lastEventId } : {};
  const upstream = await hubStub(c.env, identity.workspace_id).fetch(url.toString(), {
    method: "GET",
    headers: requestHeaders,
  });
  return copyResponse(upstream as unknown as Response);
});

app.all("/mcp", (c) => handleMcp(c, c.get("identity")));

app.notFound((c) => c.json(errorBody("not_found", "Route not found"), 404));
app.onError((error, c) => {
  console.error("unhandled request error", error);
  return c.json(errorBody("internal_error", "Internal server error"), 500);
});

export { app };

async function scheduled(event: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
  const now =
    typeof event?.scheduledTime === "number" && Number.isFinite(event.scheduledTime)
      ? new Date(event.scheduledTime)
      : new Date();
  await runDueSchedules(env, now);
  if (now.getUTCMinutes() < 5) {
    await env.DB.prepare("DELETE FROM device_auth_requests WHERE expires_at <= ?")
      .bind(now.toISOString())
      .run();
    const retentionCutoff = new Date(now.getTime() - 30 * 86_400_000).toISOString();
    for (let batch = 0; batch < 25; batch += 1) {
      const result = await env.DB.prepare(
        `DELETE FROM ops_events
          WHERE seq IN (
            SELECT seq FROM ops_events
             WHERE workspace_id <> 'workspace' AND received_at < ?
             LIMIT 1000
          )`,
      )
        .bind(retentionCutoff)
        .run();
      if (Number(result.meta?.changes ?? 0) < 1000) break;
    }
    const quotaCutoff = new Date(now.getTime() - 7 * 86_400_000).toISOString().slice(0, 10);
    await env.DB.prepare("DELETE FROM workspace_daily_quotas WHERE day < ?")
      .bind(quotaCutoff)
      .run();
  }
}

export default {
  fetch: app.fetch,
  scheduled,
};
