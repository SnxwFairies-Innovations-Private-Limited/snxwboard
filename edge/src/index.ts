import { Hono } from "hono";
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
import { CARD_STATUSES, PRESENCE_STATUSES, ROLES } from "./types";
import { canActFor, isPrivileged, requireAuth, sha256Hex } from "./auth";
import { auditStmt, createMessage, hubStub } from "./core";
import {
  errorBody,
  escapeLike,
  jsonError,
  newId,
  normalizeHandle,
  normalizeTags,
  nowIso,
  optionalString,
  parsePositiveInt,
  readJsonObject,
  utf8Length,
} from "./http";
import { handleOpsEvent } from "./ops";
import { handleMcp } from "./mcp";
import { isValidCron, nextRun, runDueSchedules } from "./schedules";
import { WorkspaceHub } from "./hub";
import { corsMiddleware } from "./cors";

export { WorkspaceHub };

const app = new Hono<AppEnv>();

/** Copies a Durable Object response without buffering its body. */
function copyResponse(response: Response): Response {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    headers[key] = value;
  });
  return new Response(response.body as unknown as BodyInit, { status: response.status, headers });
}

app.use("*", async (c, next) => {
  await next();
  c.header("x-content-type-options", "nosniff");
  c.header("referrer-policy", "no-referrer");
  if (!c.res.headers.has("cache-control")) c.header("cache-control", "no-store");
});

app.use("*", corsMiddleware);

// Machine ingest is authenticated by its HMAC, not by a bearer token.
app.use("/v1/*", async (c, next) => {
  if (c.req.method === "POST" && c.req.path === "/v1/ops/events") return next();
  return requireAuth(c, next);
});
app.use("/mcp", requireAuth);
app.use("/mcp/*", requireAuth);

app.get("/health", (c) => c.json({ ok: true, service: "snxwboard-edge" }));

app.post("/v1/ops/events", handleOpsEvent);

/* ── Messages ─────────────────────────────────────────────────────── */

app.post("/v1/messages", async (c) => {
  const parsed = await readJsonObject(c);
  if (!parsed.ok) return parsed.response;
  const body = parsed.value;

  const from = normalizeHandle(body.from_handle);
  const to = normalizeHandle(body.to_handle);
  if (!from) return jsonError(c, 400, "invalid_handle", "from_handle is invalid");
  if (!to) return jsonError(c, 400, "invalid_handle", "to_handle is invalid");

  const identity = c.get("identity");
  if (identity.role === "observer") {
    return jsonError(c, 403, "forbidden", "Observer identities are read-only");
  }
  if (!canActFor(identity, from)) {
    return jsonError(c, 403, "forbidden", "Caller may not send messages as another handle");
  }

  const text =
    typeof body.body === "string"
      ? body.body
      : body.body === undefined || body.body === null
        ? ""
        : JSON.stringify(body.body);
  if (!text) return jsonError(c, 400, "invalid_body", "body is required");
  if (utf8Length(text) > 65_536) return jsonError(c, 413, "payload_too_large", "body exceeds 64 KiB");

  const result = await createMessage(c.env, {
    from_handle: from,
    to_handle: to,
    body: text,
    thread_id: optionalString(body.thread_id, 200),
    card_id: optionalString(body.card_id, 200),
    command: optionalString(body.command, 200),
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

  const message = await c.env.DB.prepare("SELECT * FROM messages WHERE id = ?")
    .bind(id)
    .first<MessageRow>();
  if (!message) return jsonError(c, 404, "not_found", "Message not found");

  const identity = c.get("identity");
  if (identity.role === "observer") {
    return jsonError(c, 403, "forbidden", "Observer identities are read-only");
  }
  if (!canActFor(identity, message.to_handle)) {
    return jsonError(c, 403, "forbidden", "Only the recipient may acknowledge this message");
  }
  if (message.status === "done" && status !== "done") {
    return jsonError(c, 409, "invalid_transition", "A completed message cannot be reopened");
  }

  const updated = await c.env.DB.prepare(
    "UPDATE messages SET status = ?, updated_at = ? WHERE id = ? AND (? = 'done' OR status <> 'done')",
  )
    .bind(status, nowIso(), id, status)
    .run();
  if (Number(updated.meta?.changes ?? 0) === 0) {
    return jsonError(c, 409, "invalid_transition", "A completed message cannot be reopened");
  }
  return c.json({ id, status });
});

/* ── Presence ─────────────────────────────────────────────────────── */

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

  const response = await hubStub(c.env).fetch("https://workspace-hub/presence", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      handle: requested,
      machine_id: machineId,
      status: body.status,
      repo: optionalString(body.repo, 500),
      branch: optionalString(body.branch, 500),
      active_card_id: optionalString(body.active_card_id, 200),
    }),
  });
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
  const response = await hubStub(c.env).fetch(url.toString());
  return copyResponse(response as unknown as Response);
});

/* ── Cards ────────────────────────────────────────────────────────── */

function isCardStatus(value: string): value is CardStatus {
  return (CARD_STATUSES as readonly string[]).includes(value);
}

app.get("/v1/cards", async (c) => {
  const conditions: string[] = [];
  const binds: unknown[] = [];

  const status = c.req.query("status");
  if (status !== undefined) {
    if (!isCardStatus(status)) return jsonError(c, 400, "invalid_status", "Unknown card status");
    conditions.push("status = ?");
    binds.push(status);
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

  return c.json({ cards: rows.results ?? [] });
});

app.post("/v1/cards", async (c) => {
  const parsed = await readJsonObject(c);
  if (!parsed.ok) return parsed.response;
  const body = parsed.value;
  const identity = c.get("identity");
  if (identity.role === "observer") {
    return jsonError(c, 403, "forbidden", "Observer identities are read-only");
  }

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

  const now = nowIso();
  const cardId = newId("card");
  const leaseExpiresAt = leaseAgent ? new Date(Date.now() + 900_000).toISOString() : null;
  const statements = [
    c.env.DB.prepare(
      `INSERT INTO cards
         (id, title, description, status, assignee, lease_agent, lease_expires_at, revision_token, version, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
       RETURNING *`,
    ).bind(
      cardId,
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
    ),
  ];
  if (leaseAgent) {
    statements.push(
      auditStmt(c.env.DB, {
        actor: identity.handle,
        action: "card.lease_create",
        subject: cardId,
        detail: { lease_agent: leaseAgent },
      }),
    );
  }

  const results = await c.env.DB.batch(statements);
  const card = (results[0]?.results?.[0] ?? null) as CardRow | null;
  if (!card) throw new Error("card insert returned no row");

  try {
    await hubStub(c.env).fetch("https://workspace-hub/broadcast", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ event: "card", data: card }),
    });
  } catch (error) {
    console.error("workspace hub card broadcast failed", error);
  }

  return c.json({ card });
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

  const card = await c.env.DB.prepare("SELECT * FROM cards WHERE id = ?")
    .bind(cardId)
    .first<CardRow>();
  if (!card) return jsonError(c, 404, "not_found", "Card not found");

  // Fail closed: the agent holding the lease may never approve its own work
  // unless it is an owner or admin.
  if (card.lease_agent !== null && card.lease_agent === identity.handle && !isPrivileged(identity)) {
    return jsonError(c, 403, "self_approval_forbidden", "A builder cannot decide its own leased card");
  }
  // Decisions and standard promotion are review authority, not worker actions.
  // Builders execute; owners/admins decide.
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

  const status: CardStatus = action === "approve" ? "done" : action === "revise" ? "todo" : "ready";
  const now = nowIso();
  const revision = newId("rev");
  const nextVersion = card.version + 1;
  const statements = [
    c.env.DB.prepare(
      `UPDATE cards
          SET status = ?, lease_agent = NULL, lease_expires_at = NULL,
              revision_token = ?, version = version + 1, updated_at = ?
        WHERE id = ? AND version = ?
        RETURNING *`,
    ).bind(status, revision, now, cardId, card.version),
    c.env.DB.prepare(
      `INSERT INTO audit_events (id, actor, action, subject, detail, created_at)
       SELECT ?, ?, 'card.decision', ?, ?, ?
        WHERE EXISTS (SELECT 1 FROM cards WHERE id = ? AND revision_token = ? AND version = ?)`,
    ).bind(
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
      revision,
      nextVersion,
    ),
  ];

  if (action === "revise") {
    statements.push(
      c.env.DB.prepare(
        `INSERT INTO messages
           (id, thread_id, card_id, from_handle, to_handle, command, body, status, created_at, updated_at)
         SELECT ?, NULL, ?, ?, ?, 'decision:revise', ?, 'unread', ?, ?
          WHERE EXISTS (SELECT 1 FROM cards WHERE id = ? AND revision_token = ? AND version = ?)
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
        revision,
        nextVersion,
      ),
    );
  }

  if (promote) {
    statements.push(
      c.env.DB.prepare(
        `INSERT INTO standards (id, title, body, tags, status, created_by, created_at, updated_at)
         SELECT ?, ?, ?, ?, 'active', ?, ?, ?
          WHERE EXISTS (SELECT 1 FROM cards WHERE id = ? AND revision_token = ? AND version = ?)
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

  try {
    await hubStub(c.env).fetch("https://workspace-hub/broadcast", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ event: "card", data: updated }),
    });
    if (message) {
      await hubStub(c.env).fetch("https://workspace-hub/broadcast", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          event: "message",
          data: {
            seq: message.seq,
            id: message.id,
            thread_id: message.thread_id,
            card_id: message.card_id,
            from_handle: message.from_handle,
            to_handle: message.to_handle,
            command: message.command,
            body: message.body,
            status: message.status,
            created_at: message.created_at,
          },
        }),
      });
    }
  } catch (error) {
    console.error("workspace hub decision broadcast failed", error);
  }

  return c.json({
    card: updated,
    ...(message ? { message: { seq: message.seq, id: message.id, status: message.status } } : {}),
    ...(standard ? { standard } : {}),
  });
});

/* ── Standards ────────────────────────────────────────────────────── */

app.get("/v1/standards", async (c) => {
  const query = c.req.query("q");
  const limit = parsePositiveInt(c.req.query("limit"), 100, 1, 200);

  if (query) {
    const pattern = `%${escapeLike(query)}%`;
    const rows = await c.env.DB.prepare(
      `SELECT * FROM standards
        WHERE status = 'active' AND (title LIKE ? ESCAPE '\\' OR body LIKE ? ESCAPE '\\')
        ORDER BY updated_at DESC LIMIT ?`,
    )
      .bind(pattern, pattern, limit)
      .all<StandardRow>();
    return c.json({ standards: rows.results ?? [] });
  }

  const rows = await c.env.DB.prepare(
    "SELECT * FROM standards WHERE status = 'active' ORDER BY updated_at DESC LIMIT ?",
  )
    .bind(limit)
    .all<StandardRow>();
  return c.json({ standards: rows.results ?? [] });
});

app.post("/v1/standards", async (c) => {
  const parsed = await readJsonObject(c);
  if (!parsed.ok) return parsed.response;
  const body = parsed.value;
  const identity = c.get("identity");
  if (identity.role === "observer") {
    return jsonError(c, 403, "forbidden", "Observer identities are read-only");
  }

  const title = optionalString(body.title, 300);
  if (!title) return jsonError(c, 400, "invalid_title", "title is required");
  const text =
    typeof body.body === "string"
      ? body.body
      : body.body === undefined || body.body === null
        ? ""
        : JSON.stringify(body.body);
  if (!text) return jsonError(c, 400, "invalid_body", "body is required");
  if (utf8Length(text) > 100_000) return jsonError(c, 413, "payload_too_large", "body exceeds 100 KiB");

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
      `INSERT INTO standards (id, title, body, tags, status, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       RETURNING *`,
    ).bind(standardId, title, text, JSON.stringify(tags), status, identity.handle, now, now),
    auditStmt(c.env.DB, {
      actor: identity.handle,
      action: "standard.create",
      subject: standardId,
      detail: { title, tags },
    }),
  ]);

  const standard = (results[0]?.results?.[0] ?? null) as StandardRow | null;
  return c.json({ standard });
});

/* ── Schedules ────────────────────────────────────────────────────── */

app.get("/v1/schedules", async (c) => {
  const rows = await c.env.DB.prepare(
    "SELECT * FROM schedules ORDER BY created_at DESC LIMIT 200",
  ).all<ScheduleRow>();
  return c.json({ schedules: rows.results ?? [] });
});

app.post("/v1/schedules", async (c) => {
  const parsed = await readJsonObject(c);
  if (!parsed.ok) return parsed.response;
  const body = parsed.value;
  const identity = c.get("identity");
  if (identity.role === "observer") {
    return jsonError(c, 403, "forbidden", "Observer identities are read-only");
  }

  const cron = typeof body.cron === "string" ? body.cron.trim() : "";
  if (!cron || !isValidCron(cron)) {
    return jsonError(c, 400, "invalid_cron", "cron must be a valid five-field expression");
  }

  const to = normalizeHandle(body.to_handle);
  if (!to) return jsonError(c, 400, "invalid_handle", "to_handle is invalid");
  const target = await c.env.DB.prepare("SELECT 1 AS ok FROM identities WHERE handle = ?")
    .bind(to)
    .first<{ ok: number }>();
  if (!target) return jsonError(c, 400, "unknown_handle", "to_handle is not a registered identity");

  const from = body.from_handle === undefined ? identity.handle : normalizeHandle(body.from_handle);
  if (!from) return jsonError(c, 400, "invalid_handle", "from_handle is invalid");
  if (!canActFor(identity, from)) {
    return jsonError(c, 403, "forbidden", "Caller may not schedule messages as another handle");
  }

  const text =
    typeof body.body === "string"
      ? body.body
      : body.body === undefined || body.body === null
        ? ""
        : JSON.stringify(body.body);
  if (!text) return jsonError(c, 400, "invalid_body", "body is required");
  if (utf8Length(text) > 65_536) return jsonError(c, 413, "payload_too_large", "body exceeds 64 KiB");

  const owned = await c.env.DB.prepare("SELECT COUNT(*) AS c FROM schedules WHERE created_by = ?")
    .bind(identity.handle)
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
         (id, name, cron, from_handle, to_handle, command, body, enabled, next_run_at, last_run_at, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, NULL, ?, ?, ?)
       RETURNING *`,
    ).bind(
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
    }),
  ]);

  const schedule = (results[0]?.results?.[0] ?? null) as ScheduleRow | null;
  return c.json({ schedule });
});

app.delete("/v1/schedules/:id", async (c) => {
  const id = c.req.param("id");
  const identity = c.get("identity");
  if (identity.role === "observer") {
    return jsonError(c, 403, "forbidden", "Observer identities are read-only");
  }
  const schedule = await c.env.DB.prepare("SELECT created_by FROM schedules WHERE id = ?")
    .bind(id)
    .first<{ created_by: string | null }>();
  if (!schedule) return jsonError(c, 404, "not_found", "Schedule not found");
  if (!isPrivileged(identity) && schedule.created_by !== identity.handle) {
    return jsonError(c, 403, "forbidden", "Only the creator or an owner/admin may delete this schedule");
  }

  const results = await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM schedules WHERE id = ?").bind(id),
    c.env.DB.prepare(
      `INSERT INTO audit_events (id, actor, action, subject, detail, created_at)
       SELECT ?, ?, 'schedule.delete', ?, '{}', ?
        WHERE changes() > 0`,
    ).bind(newId("aud"), identity.handle, id, nowIso()),
  ]);
  if (Number(results[0]?.meta?.changes ?? 0) === 0) {
    return jsonError(c, 404, "not_found", "Schedule not found");
  }
  return c.json({ id, deleted: true });
});

/* ── Identity administration (owner/admin only) ──────────────────── */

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
    if (
      typeof body.token !== "string" ||
      body.token.trim().length < 16 ||
      body.token !== body.token.trim()
    ) {
      return jsonError(c, 400, "invalid_token", "token must be a string of at least 16 characters without leading or trailing whitespace");
    }
    token = body.token;
  }
  const tokenHash = token ? await sha256Hex(token) : null;
  const email = optionalString(body.email, 320);
  const now = nowIso();
  const id = newId("idn");

  try {
    const results = await c.env.DB.batch([
      c.env.DB.prepare(
        `INSERT INTO identities (id, handle, email, display_name, role, token_hash, machine_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         RETURNING id, handle, email, display_name, role, machine_id, created_at, updated_at`,
      ).bind(
        id,
        handle,
        email ? email.toLowerCase() : null,
        optionalString(body.display_name, 200),
        role,
        tokenHash,
        optionalString(body.machine_id, 200),
        now,
        now,
      ),
      auditStmt(c.env.DB, {
        actor: identity.handle,
        action: "identity.create",
        subject: handle,
        detail: { role, token_set: token !== null, email },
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

  const existing = await c.env.DB.prepare("SELECT id, role, email FROM identities WHERE handle = ?")
    .bind(handle)
    .first<{ id: string; role: Role; email: string | null }>();
  if (!existing) return jsonError(c, 404, "not_found", "Identity not found");

  const parsed = await readJsonObject(c);
  if (!parsed.ok) return parsed.response;
  const body = parsed.value;

  if (handle === identity.handle && (body.role !== undefined || body.token !== undefined)) {
    return jsonError(c, 403, "self_change_forbidden", "Change your own role or token from another owner account");
  }
  if (identity.role !== "owner" && (existing.role === "owner" || existing.role === "admin")) {
    return jsonError(c, 403, "forbidden", "Only an owner may modify an owner or admin identity");
  }
  if (body.role !== undefined && identity.role !== "owner") {
    const requested = typeof body.role === "string" ? body.role : "";
    if (requested === "owner" || requested === "admin") {
      return jsonError(c, 403, "forbidden", "Only an owner may grant owner or admin");
    }
  }

  const sets: string[] = [];
  const binds: unknown[] = [];
  const changed: string[] = [];
  const auditDetail: Record<string, unknown> = { changed };

  if (body.role !== undefined) {
    const role = typeof body.role === "string" ? body.role : "";
    if (!isRole(role)) return jsonError(c, 400, "invalid_role", "role is invalid");
    sets.push("role = ?");
    binds.push(role);
    changed.push("role");
    auditDetail.role = { from: existing.role, to: role };
  }
  if (body.email !== undefined) {
    const email = optionalString(body.email, 320);
    const normalisedEmail = email ? email.toLowerCase() : null;
    sets.push("email = ?");
    binds.push(normalisedEmail);
    changed.push("email");
    auditDetail.email = { from: existing.email, to: normalisedEmail };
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
  if (body.token !== undefined) {
    if (
      typeof body.token !== "string" ||
      body.token.trim().length < 16 ||
      body.token !== body.token.trim()
    ) {
      return jsonError(c, 400, "invalid_token", "token must be a string of at least 16 characters without leading or trailing whitespace");
    }
    sets.push("token_hash = ?");
    binds.push(await sha256Hex(body.token));
    changed.push("token");
    auditDetail.token_set = true;
  }

  if (sets.length === 0) return jsonError(c, 400, "no_changes", "No supported fields were provided");
  sets.push("updated_at = ?");
  binds.push(nowIso());
  binds.push(handle);

  try {
    const results = await c.env.DB.batch([
      c.env.DB.prepare(
        `UPDATE identities SET ${sets.join(", ")} WHERE handle = ?
         RETURNING id, handle, email, display_name, role, machine_id, created_at, updated_at`,
      ).bind(...binds),
      c.env.DB.prepare(
        `INSERT INTO audit_events (id, actor, action, subject, detail, created_at)
         SELECT ?, ?, 'identity.update', ?, ?, ?
          WHERE changes() > 0`,
      ).bind(
        newId("aud"),
        identity.handle,
        handle,
        JSON.stringify(auditDetail),
        nowIso(),
      ),
    ]);
    return c.json({ identity: results[0]?.results?.[0] ?? null });
  } catch {
    return jsonError(c, 409, "conflict", "email or token is already in use");
  }
});

/* ── Streams and MCP ──────────────────────────────────────────────── */

app.get("/v1/inbox/stream", async (c) => {
  const identity = c.get("identity");
  const handle = normalizeHandle(c.req.query("handle"));
  if (!handle) return jsonError(c, 400, "invalid_handle", "handle is required");
  if (!canActFor(identity, handle)) {
    return jsonError(c, 403, "forbidden", "Caller may not read another handle's inbox");
  }

  const url = new URL("https://workspace-hub/stream");
  url.searchParams.set("handle", handle);
  const queryCursor = c.req.query("lastEventId");
  if (queryCursor) url.searchParams.set("lastEventId", queryCursor);

  const lastEventId = c.req.header("last-event-id");
  const requestHeaders: Record<string, string> = lastEventId ? { "last-event-id": lastEventId } : {};
  const upstream = await hubStub(c.env).fetch(url.toString(), { method: "GET", headers: requestHeaders });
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
}

export default {
  fetch: app.fetch,
  scheduled,
};
