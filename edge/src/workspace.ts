import type { Context } from "hono";
import type {
  AppEnv,
  AuditEventRow,
  CardPriority,
  CardRow,
  Env,
  NoteRow,
  ProjectRow,
  RepoShipStatusRow,
  TemplateRow,
  WorkLogRow,
} from "./types";
import { CARD_PRIORITIES } from "./types";
import { isPrivileged } from "./auth";
import { auditStmt, broadcast } from "./core";
import { DocumentError, saveDocument } from "./documents";
import {
  escapeLike,
  isRecord,
  jsonError,
  newId,
  normalizeTags,
  nowIso,
  optionalString,
  parsePositiveInt,
  readJsonObject,
  utf8Length,
} from "./http";

const PROJECT_STATUSES = ["active", "paused", "archived"] as const;
const TEMPLATE_STATUSES = ["triage", "todo", "ready"] as const;
const STALE_MS = 24 * 3_600_000;

function rejectObserver(c: Context<AppEnv>): Response | null {
  if (c.get("identity").role === "observer") {
    return jsonError(c, 403, "forbidden", "Observer identities are read-only");
  }
  return null;
}

function isPriority(value: string): value is CardPriority {
  return (CARD_PRIORITIES as readonly string[]).includes(value);
}

function slugify(value: string): string {
  const cleaned = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return cleaned || `proj-${crypto.randomUUID().slice(0, 8)}`;
}

function safeJsonArray(text: string): unknown[] {
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export async function handleListShipStatus(c: Context<AppEnv>): Promise<Response> {
  const rows = await c.env.DB.prepare(
    `SELECT * FROM repo_ship_status WHERE workspace_id = ? ORDER BY COALESCE(last_event_at, updated_at) DESC LIMIT 200`,
  )
    .bind(c.get("identity").workspace_id)
    .all<RepoShipStatusRow>();

  const now = Date.now();
  let ok = 0;
  let stale = 0;
  let neverSynced = 0;
  let errorCount = 0;

  const repos = (rows.results ?? []).map((row) => {
    const parsedTs = row.last_event_at ? Date.parse(row.last_event_at) : NaN;
    const ageMinutes = Number.isFinite(parsedTs) ? Math.max(0, Math.round((now - parsedTs) / 60_000)) : null;
    let state: "ok" | "stale" | "never-synced" | "error";
    if ((row.last_error && row.last_error.trim()) || row.failing_checks > 0) {
      state = "error";
      errorCount += 1;
    } else if (!row.last_event_at || !Number.isFinite(parsedTs)) {
      state = "never-synced";
      neverSynced += 1;
    } else if (now - parsedTs > STALE_MS) {
      state = "stale";
      stale += 1;
    } else {
      state = "ok";
      ok += 1;
    }
    let metadata: unknown = {};
    try {
      metadata = JSON.parse(row.metadata_json);
    } catch {
      metadata = {};
    }
    return {
      ...row,
      state,
      age_minutes: ageMinutes,
      metadata,
    };
  });

  return c.json({
    repos,
    counts: {
      total: repos.length,
      ok,
      stale,
      never_synced: neverSynced,
      error: errorCount,
    },
  });
}

export async function handleUpsertShipRepo(c: Context<AppEnv>): Promise<Response> {
  const identity = c.get("identity");
  if (!isPrivileged(identity)) {
    return jsonError(c, 403, "forbidden", "Only owner or admin may configure tracked repos");
  }
  const parsed = await readJsonObject(c);
  if (!parsed.ok) return parsed.response;
  const body = parsed.value;
  const repo = optionalString(body.repo, 200);
  if (!repo || !repo.includes("/")) {
    return jsonError(c, 400, "invalid_repo", "repo must be in owner/name format");
  }
  const product = optionalString(body.product, 160);
  const deployTarget = optionalString(body.deploy_target, 160);
  const defaultBranch = optionalString(body.default_branch, 120) ?? "main";
  const lastError = body.last_error === null ? null : optionalString(body.last_error, 1000);
  const openPrs = body.open_prs === undefined ? 0 : Math.max(0, Math.min(9999, Number(body.open_prs) || 0));
  const failingChecks =
    body.failing_checks === undefined ? 0 : Math.max(0, Math.min(9999, Number(body.failing_checks) || 0));
  const metadata = isRecord(body.metadata) ? body.metadata : {};
  const now = nowIso();

  const row = await c.env.DB.prepare(
    `INSERT INTO repo_ship_status
       (workspace_id, repo, product, deploy_target, default_branch, last_error, open_prs, failing_checks, metadata_json, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(workspace_id, repo) DO UPDATE SET
       product = COALESCE(excluded.product, repo_ship_status.product),
       deploy_target = COALESCE(excluded.deploy_target, repo_ship_status.deploy_target),
       default_branch = excluded.default_branch,
       last_error = CASE WHEN ? THEN excluded.last_error ELSE repo_ship_status.last_error END,
       open_prs = CASE WHEN ? THEN excluded.open_prs ELSE repo_ship_status.open_prs END,
       failing_checks = CASE WHEN ? THEN excluded.failing_checks ELSE repo_ship_status.failing_checks END,
       metadata_json = CASE WHEN ? THEN excluded.metadata_json ELSE repo_ship_status.metadata_json END,
       updated_at = excluded.updated_at
     RETURNING *`,
  )
    .bind(
      identity.workspace_id,
      repo,
      product,
      deployTarget,
      defaultBranch,
      lastError,
      openPrs,
      failingChecks,
      JSON.stringify(metadata),
      now,
      body.last_error !== undefined ? 1 : 0,
      body.open_prs !== undefined ? 1 : 0,
      body.failing_checks !== undefined ? 1 : 0,
      body.metadata !== undefined ? 1 : 0,
    )
    .first<RepoShipStatusRow>();

  await broadcast(c.env, "ship_update", { repo: row }, identity.workspace_id);
  return c.json({ repo: row });
}

export async function handleDeleteShipRepo(c: Context<AppEnv>): Promise<Response> {
  const identity = c.get("identity");
  if (!isPrivileged(identity)) {
    return jsonError(c, 403, "forbidden", "Only owner or admin may remove tracked repos");
  }
  const rawParam = c.req.param("repo");
  const repo = (rawParam ? decodeURIComponent(rawParam) : c.req.query("repo") ?? "").trim();
  if (!repo) return jsonError(c, 400, "invalid_repo", "repo is required");

  const res = await c.env.DB.prepare(
    "DELETE FROM repo_ship_status WHERE workspace_id = ? AND repo = ?",
  )
    .bind(identity.workspace_id, repo)
    .run();
  return c.json({ repo, deleted: Number(res.meta?.changes ?? 0) > 0 });
}

export async function listProjectsWithCounts(env: Env, workspaceId = "workspace") {
  const projectsRes = await env.DB.prepare(
    `SELECT * FROM projects WHERE workspace_id = ? ORDER BY status ASC, updated_at DESC LIMIT 200`,
  )
    .bind(workspaceId)
    .all<ProjectRow>();

  const countsRes = await env.DB.prepare(
    `SELECT
       project_id,
       COUNT(*) AS total,
       SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS done,
       SUM(CASE WHEN status = 'running' THEN 1 ELSE 0 END) AS running,
       SUM(CASE WHEN status = 'blocked' THEN 1 ELSE 0 END) AS blocked,
       SUM(CASE WHEN status = 'review' THEN 1 ELSE 0 END) AS review
     FROM cards
     WHERE workspace_id = ? AND project_id IS NOT NULL
     GROUP BY project_id`,
  ).bind(workspaceId).all<{
    project_id: string;
    total: number;
    done: number;
    running: number;
    blocked: number;
    review: number;
  }>();

  const countsByProject = new Map(
    (countsRes.results ?? []).map((row) => [
      row.project_id,
      {
        total: Number(row.total ?? 0),
        done: Number(row.done ?? 0),
        running: Number(row.running ?? 0),
        blocked: Number(row.blocked ?? 0),
        review: Number(row.review ?? 0),
      },
    ]),
  );

  return (projectsRes.results ?? []).map((p) => ({
    ...p,
    counts: countsByProject.get(p.id) ?? { total: 0, done: 0, running: 0, blocked: 0, review: 0 },
  }));
}

export async function handleListProjects(c: Context<AppEnv>): Promise<Response> {
  return c.json({ projects: await listProjectsWithCounts(c.env, c.get("identity").workspace_id) });
}

export async function handleCreateProject(c: Context<AppEnv>): Promise<Response> {
  const denied = rejectObserver(c);
  if (denied) return denied;
  const parsed = await readJsonObject(c);
  if (!parsed.ok) return parsed.response;
  const body = parsed.value;
  const identity = c.get("identity");

  const name = optionalString(body.name, 200);
  if (!name) return jsonError(c, 400, "invalid_name", "name is required");
  const slug = slugify(optionalString(body.slug, 80) ?? name);
  const statusRaw = typeof body.status === "string" ? body.status : "active";
  if (!(PROJECT_STATUSES as readonly string[]).includes(statusRaw)) {
    return jsonError(c, 400, "invalid_status", "status must be active, paused, or archived");
  }
  const colorRaw = optionalString(body.color, 32) ?? "#3D6BFF";
  const color = /^#[0-9a-fA-F]{6}$/.test(colorRaw) ? colorRaw : "#3D6BFF";
  const now = nowIso();
  const id = newId("prj");

  try {
    const res = await c.env.DB.batch([
      c.env.DB.prepare(
        `INSERT INTO projects (id, workspace_id, slug, name, repo, description, status, color, target_date, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         RETURNING *`,
      ).bind(
        id,
        identity.workspace_id,
        slug,
        name,
        optionalString(body.repo, 200),
        optionalString(body.description, 4000),
        statusRaw,
        color,
        optionalString(body.target_date, 40),
        identity.handle,
        now,
        now,
      ),
      auditStmt(c.env.DB, {
        actor: identity.handle,
        action: "project.create",
        subject: id,
        detail: { name, slug },
        workspace_id: identity.workspace_id,
      }),
    ]);
    const project = res[0]?.results?.[0] ?? null;
    return c.json({
      project: project
        ? { ...(project as ProjectRow), counts: { total: 0, done: 0, running: 0, blocked: 0, review: 0 } }
        : null,
    });
  } catch {
    return jsonError(c, 409, "conflict", "A project with that slug already exists");
  }
}

export async function handleUpdateProject(c: Context<AppEnv>): Promise<Response> {
  const denied = rejectObserver(c);
  if (denied) return denied;
  const identity = c.get("identity");
  const id = c.req.param("id");
  const parsed = await readJsonObject(c);
  if (!parsed.ok) return parsed.response;
  const body = parsed.value;

  const sets: string[] = [];
  const binds: unknown[] = [];

  if (body.name !== undefined) {
    const name = optionalString(body.name, 200);
    if (!name) return jsonError(c, 400, "invalid_name", "name cannot be empty");
    sets.push("name = ?");
    binds.push(name);
  }
  if (body.repo !== undefined) {
    sets.push("repo = ?");
    binds.push(optionalString(body.repo, 200));
  }
  if (body.description !== undefined) {
    sets.push("description = ?");
    binds.push(optionalString(body.description, 4000));
  }
  if (body.status !== undefined) {
    const status = typeof body.status === "string" ? body.status : "";
    if (!(PROJECT_STATUSES as readonly string[]).includes(status)) {
      return jsonError(c, 400, "invalid_status", "status must be active, paused, or archived");
    }
    sets.push("status = ?");
    binds.push(status);
  }
  if (body.color !== undefined) {
    const color = optionalString(body.color, 32);
    if (!color || !/^#[0-9a-fA-F]{6}$/.test(color)) {
      return jsonError(c, 400, "invalid_color", "color must be a 6-digit hex code");
    }
    sets.push("color = ?");
    binds.push(color);
  }
  if (body.target_date !== undefined) {
    sets.push("target_date = ?");
    binds.push(optionalString(body.target_date, 40));
  }
  if (sets.length === 0) return jsonError(c, 400, "no_changes", "No supported fields provided");

  sets.push("updated_at = ?");
  binds.push(nowIso(), id, identity.workspace_id);

  const row = await c.env.DB.prepare(
    `UPDATE projects SET ${sets.join(", ")} WHERE id = ? AND workspace_id = ? RETURNING *`,
  )
    .bind(...binds)
    .first<ProjectRow>();
  if (!row) return jsonError(c, 404, "not_found", "Project not found");
  return c.json({ project: row });
}

export async function handleDeleteProject(c: Context<AppEnv>): Promise<Response> {
  const denied = rejectObserver(c);
  if (denied) return denied;
  const id = c.req.param("id") ?? "";
  if (!id || id.length > 128) {
    return jsonError(c, 400, "invalid_id", "Project id is invalid");
  }
  const identity = c.get("identity");
  const now = nowIso();
  const results = await c.env.DB.batch([
    c.env.DB.prepare(
      `UPDATE cards SET project_id = NULL
        WHERE workspace_id = ? AND project_id = ?
          AND EXISTS (SELECT 1 FROM projects WHERE workspace_id = ? AND id = ?)`,
    ).bind(identity.workspace_id, id, identity.workspace_id, id),
    c.env.DB.prepare(
      `UPDATE notes SET project_id = NULL
        WHERE workspace_id = ? AND project_id = ?
          AND EXISTS (SELECT 1 FROM projects WHERE workspace_id = ? AND id = ?)`,
    ).bind(identity.workspace_id, id, identity.workspace_id, id),
    c.env.DB.prepare("DELETE FROM projects WHERE workspace_id = ? AND id = ?").bind(
      identity.workspace_id,
      id,
    ),
    c.env.DB.prepare(
      `INSERT INTO audit_events (workspace_id, id, actor, action, subject, detail, created_at)
       SELECT ?, ?, ?, 'project.delete', ?, '{}', ?
        WHERE changes() > 0`,
    ).bind(identity.workspace_id, newId("aud"), identity.handle, id, now),
  ]);
  if (Number(results[2]?.meta?.changes ?? 0) === 0) {
    return jsonError(c, 404, "not_found", "Project not found");
  }
  return c.json({ id, deleted: true });
}

export async function handleListNotes(c: Context<AppEnv>): Promise<Response> {
  const identity = c.get("identity");
  const conditions: string[] = ["workspace_id = ?"];
  const binds: unknown[] = [identity.workspace_id];

  const projectId = c.req.query("project_id");
  if (projectId) {
    conditions.push("project_id = ?");
    binds.push(projectId);
  }
  const cardId = c.req.query("card_id");
  if (cardId) {
    conditions.push("card_id = ?");
    binds.push(cardId);
  }
  const tag = c.req.query("tag");
  if (tag) {
    conditions.push("tags LIKE ? ESCAPE '\\'");
    binds.push(`%${escapeLike(tag.trim())}%`);
  }
  const category = c.req.query("category")?.trim() || c.req.query("folder")?.trim();
  if (category) {
    conditions.push("category = ?");
    binds.push(category);
  }
  const slug = c.req.query("slug")?.trim().toLowerCase();
  if (slug) {
    conditions.push("slug = ?");
    binds.push(slug);
  }
  const q = c.req.query("q");
  if (q && q.trim()) {
    const like = `%${escapeLike(q.trim())}%`;
    conditions.push("(title LIKE ? ESCAPE '\\' OR body LIKE ? ESCAPE '\\')");
    binds.push(like, like);
  }

  const limit = parsePositiveInt(c.req.query("limit"), 100, 1, 200);
  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const rows = await c.env.DB.prepare(
    `SELECT * FROM notes ${where} ORDER BY pinned DESC, updated_at DESC LIMIT ?`,
  )
    .bind(...binds, limit)
    .all<NoteRow>();
  return c.json({
    notes: (rows.results ?? []).map((row) => ({ ...row, tags_list: safeJsonArray(row.tags) })),
  });
}

export async function handleCreateNote(c: Context<AppEnv>): Promise<Response> {
  const denied = rejectObserver(c);
  if (denied) return denied;
  const parsed = await readJsonObject(c);
  if (!parsed.ok) return parsed.response;
  try {
    const result = await saveDocument(c.env, c.get("identity"), parsed.value);
    return c.json({ note: result.document });
  } catch (error) {
    if (error instanceof DocumentError) {
      return jsonError(c, error.status, error.code, error.message);
    }
    throw error;
  }
}

export async function handleUpdateNote(c: Context<AppEnv>): Promise<Response> {
  const denied = rejectObserver(c);
  if (denied) return denied;
  const id = c.req.param("id");
  const parsed = await readJsonObject(c);
  if (!parsed.ok) return parsed.response;
  const body = parsed.value;

  const sets: string[] = [];
  const binds: unknown[] = [];

  if (body.title !== undefined) {
    const title = optionalString(body.title, 300);
    if (!title) return jsonError(c, 400, "invalid_title", "title cannot be empty");
    sets.push("title = ?");
    binds.push(title);
  }
  if (body.body !== undefined) {
    if (typeof body.body !== "string") {
      return jsonError(c, 400, "invalid_body", "body must be a string");
    }
    if (utf8Length(body.body) > 100 * 1024) {
      return jsonError(c, 413, "payload_too_large", "body exceeds 100 KiB");
    }
    sets.push("body = ?");
    binds.push(body.body);
  }
  if (body.project_id !== undefined) {
    sets.push("project_id = ?");
    binds.push(optionalString(body.project_id, 200));
  }
  if (body.card_id !== undefined) {
    sets.push("card_id = ?");
    binds.push(optionalString(body.card_id, 200));
  }
  if (body.tags !== undefined) {
    sets.push("tags = ?");
    binds.push(JSON.stringify(normalizeTags(body.tags)));
  }
  if (body.pinned !== undefined) {
    sets.push("pinned = ?");
    binds.push(body.pinned === true || body.pinned === 1 ? 1 : 0);
  }
  if (body.slug !== undefined) {
    const rawSlug = optionalString(body.slug, 160);
    const slug = rawSlug
      ? rawSlug.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[-._]+|[-._]+$/g, "").slice(0, 120)
      : null;
    if (rawSlug && !slug) return jsonError(c, 400, "invalid_slug", "slug must contain letters or numbers");
    sets.push("slug = ?");
    binds.push(slug);
  }
  if (body.category !== undefined || body.folder !== undefined) {
    const category = optionalString(body.category ?? body.folder, 80);
    sets.push("category = ?");
    binds.push(category ?? "general");
  }
  if (body.source_agent !== undefined) {
    sets.push("source_agent = ?");
    binds.push(optionalString(body.source_agent, 120));
  }
  if (sets.length === 0) return jsonError(c, 400, "no_changes", "No supported fields provided");
  const identity = c.get("identity");
  sets.push("updated_at = ?");
  binds.push(nowIso(), id, identity.workspace_id);

  try {
    const row = await c.env.DB.prepare(
      `UPDATE notes SET ${sets.join(", ")} WHERE id = ? AND workspace_id = ? RETURNING *`,
    )
      .bind(...binds)
      .first<NoteRow>();
    if (!row) return jsonError(c, 404, "not_found", "Note not found");
    const note = { ...row, tags_list: safeJsonArray(row.tags) };
    await broadcast(c.env, "note", note, identity.workspace_id);
    return c.json({ note });
  } catch {
    return jsonError(c, 409, "conflict", "slug or note conflicts with an existing note");
  }
}

export async function handleDeleteNote(c: Context<AppEnv>): Promise<Response> {
  const denied = rejectObserver(c);
  if (denied) return denied;
  const identity = c.get("identity");
  const id = c.req.param("id");
  const existing = await c.env.DB.prepare("SELECT * FROM notes WHERE id = ? AND workspace_id = ?")
    .bind(id, identity.workspace_id)
    .first<NoteRow>();
  const res = await c.env.DB.prepare("DELETE FROM notes WHERE id = ? AND workspace_id = ?")
    .bind(id, identity.workspace_id)
    .run();
  if (Number(res.meta?.changes ?? 0) === 0) return jsonError(c, 404, "not_found", "Note not found");
  if (existing) {
    await broadcast(c.env, "note_deleted", { id: existing.id, slug: existing.slug }, identity.workspace_id);
  }
  return c.json({ id, deleted: true });
}

export async function handleListTemplates(c: Context<AppEnv>): Promise<Response> {
  const rows = await c.env.DB.prepare(
    `SELECT * FROM templates WHERE workspace_id = ? ORDER BY updated_at DESC LIMIT 200`,
  )
    .bind(c.get("identity").workspace_id)
    .all<TemplateRow>();
  return c.json({
    templates: (rows.results ?? []).map((row) => ({
      ...row,
      labels: safeJsonArray(row.default_labels),
      checklist: safeJsonArray(row.checklist_json),
    })),
  });
}

export async function handleCreateTemplate(c: Context<AppEnv>): Promise<Response> {
  const denied = rejectObserver(c);
  if (denied) return denied;
  const parsed = await readJsonObject(c);
  if (!parsed.ok) return parsed.response;
  const body = parsed.value;
  const identity = c.get("identity");

  const name = optionalString(body.name, 200);
  if (!name) return jsonError(c, 400, "invalid_name", "name is required");
  const statusRaw = typeof body.default_status === "string" ? body.default_status : "ready";
  if (!(TEMPLATE_STATUSES as readonly string[]).includes(statusRaw)) {
    return jsonError(c, 400, "invalid_status", "default_status must be triage, todo, or ready");
  }
  const priorityRaw = typeof body.default_priority === "string" ? body.default_priority : "medium";
  if (!isPriority(priorityRaw)) {
    return jsonError(c, 400, "invalid_priority", "default_priority must be urgent, high, medium, or low");
  }
  const labels = normalizeTags(body.default_labels);
  const checklist = Array.isArray(body.checklist)
    ? body.checklist
        .filter((x): x is string => typeof x === "string")
        .map((x) => x.trim().slice(0, 240))
        .filter(Boolean)
        .slice(0, 50)
    : [];
  const now = nowIso();
  const id = newId("tpl");

  const row = await c.env.DB.prepare(
    `INSERT INTO templates
       (id, workspace_id, name, description, default_status, default_priority, default_labels, checklist_json, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     RETURNING *`,
  )
    .bind(
      id,
      identity.workspace_id,
      name,
      typeof body.description === "string" ? body.description.slice(0, 10_000) : "",
      statusRaw,
      priorityRaw,
      JSON.stringify(labels),
      JSON.stringify(checklist),
      identity.handle,
      now,
      now,
    )
    .first<TemplateRow>();
  return c.json({ template: row ? { ...row, labels, checklist } : null });
}

export async function handleDeleteTemplate(c: Context<AppEnv>): Promise<Response> {
  const denied = rejectObserver(c);
  if (denied) return denied;
  const identity = c.get("identity");
  const id = c.req.param("id");
  const res = await c.env.DB.prepare("DELETE FROM templates WHERE id = ? AND workspace_id = ?")
    .bind(id, identity.workspace_id)
    .run();
  if (Number(res.meta?.changes ?? 0) === 0) return jsonError(c, 404, "not_found", "Template not found");
  return c.json({ id, deleted: true });
}

export async function handleListWorkLogs(c: Context<AppEnv>): Promise<Response> {
  const identity = c.get("identity");
  const conditions: string[] = ["workspace_id = ?"];
  const binds: unknown[] = [identity.workspace_id];

  const cardId = c.req.query("card_id");
  if (cardId) {
    conditions.push("card_id = ?");
    binds.push(cardId);
  }
  const projectId = c.req.query("project_id");
  if (projectId) {
    conditions.push("project_id = ?");
    binds.push(projectId);
  }
  const actor = c.req.query("actor");
  if (actor) {
    conditions.push("actor = ?");
    binds.push(actor.startsWith("@") ? actor : `@${actor}`);
  }
  const limit = parsePositiveInt(c.req.query("limit"), 100, 1, 200);
  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const rows = await c.env.DB.prepare(
    `SELECT * FROM work_logs ${where} ORDER BY started_at DESC, created_at DESC LIMIT ?`,
  )
    .bind(...binds, limit)
    .all<WorkLogRow>();
  const logs = rows.results ?? [];
  const totalSeconds = logs.reduce((acc, row) => acc + Number(row.duration_sec ?? 0), 0);
  return c.json({ work_logs: logs, total_seconds: totalSeconds });
}

export async function handleCreateWorkLog(c: Context<AppEnv>): Promise<Response> {
  const denied = rejectObserver(c);
  if (denied) return denied;
  const parsed = await readJsonObject(c);
  if (!parsed.ok) return parsed.response;
  const body = parsed.value;
  const identity = c.get("identity");

  const durationRaw = Number(body.duration_sec);
  if (!Number.isFinite(durationRaw) || durationRaw < 0 || durationRaw > 86_400 * 7) {
    return jsonError(c, 400, "invalid_duration", "duration_sec must be between 0 and 604800");
  }
  const durationSec = Math.round(durationRaw);
  const now = nowIso();
  const startedAt = optionalString(body.started_at, 64) ?? new Date(Date.now() - durationSec * 1000).toISOString();
  const endedAt = optionalString(body.ended_at, 64) ?? now;
  const id = newId("log");

  const row = await c.env.DB.prepare(
    `INSERT INTO work_logs (id, workspace_id, card_id, project_id, actor, started_at, ended_at, duration_sec, note, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     RETURNING *`,
  )
    .bind(
      id,
      identity.workspace_id,
      optionalString(body.card_id, 200),
      optionalString(body.project_id, 200),
      identity.handle,
      startedAt,
      endedAt,
      durationSec,
      optionalString(body.note, 2000),
      now,
    )
    .first<WorkLogRow>();
  return c.json({ work_log: row });
}

export async function handleDeleteWorkLog(c: Context<AppEnv>): Promise<Response> {
  const denied = rejectObserver(c);
  if (denied) return denied;
  const id = c.req.param("id");
  const identity = c.get("identity");
  const existing = await c.env.DB.prepare(
    "SELECT actor FROM work_logs WHERE id = ? AND workspace_id = ?",
  )
    .bind(id, identity.workspace_id)
    .first<{ actor: string }>();
  if (!existing) return jsonError(c, 404, "not_found", "Work log not found");
  if (!isPrivileged(identity) && existing.actor !== identity.handle) {
    return jsonError(c, 403, "forbidden", "Only the author or an owner/admin may delete this work log");
  }
  await c.env.DB.prepare("DELETE FROM work_logs WHERE id = ? AND workspace_id = ?")
    .bind(id, identity.workspace_id)
    .run();
  return c.json({ id, deleted: true });
}

export async function handleStandup(c: Context<AppEnv>): Promise<Response> {
  const identity = c.get("identity");
  const ws = identity.workspace_id;
  const windowHours = parsePositiveInt(c.req.query("window_hours"), 24, 1, 168);
  const cutoffIso = new Date(Date.now() - windowHours * 3_600_000).toISOString();

  const [shippedRes, inFlightRes, needsYouRes, blockedRes, mergesRes, incidentsRes, logsRes] =
    await Promise.all([
      c.env.DB.prepare(
        `SELECT id, title, assignee, updated_at FROM cards WHERE workspace_id = ? AND status = 'done' AND updated_at >= ? ORDER BY updated_at DESC LIMIT 50`,
      ).bind(ws, cutoffIso).all<Pick<CardRow, "id" | "title" | "assignee" | "updated_at">>(),
      c.env.DB.prepare(
        `SELECT id, title, assignee, lease_agent, updated_at FROM cards WHERE workspace_id = ? AND status = 'running' ORDER BY updated_at DESC LIMIT 50`,
      ).bind(ws).all<Pick<CardRow, "id" | "title" | "assignee" | "lease_agent" | "updated_at">>(),
      c.env.DB.prepare(
        `SELECT id, title, assignee, updated_at FROM cards WHERE workspace_id = ? AND status = 'review' ORDER BY updated_at DESC LIMIT 50`,
      ).bind(ws).all<Pick<CardRow, "id" | "title" | "assignee" | "updated_at">>(),
      c.env.DB.prepare(
        `SELECT id, title, assignee, updated_at FROM cards WHERE workspace_id = ? AND status = 'blocked' ORDER BY updated_at DESC LIMIT 50`,
      ).bind(ws).all<Pick<CardRow, "id" | "title" | "assignee" | "updated_at">>(),
      c.env.DB.prepare(
        `SELECT COUNT(*) AS count FROM ops_events WHERE workspace_id = ? AND type = 'merged' AND received_at >= ?`,
      ).bind(ws, cutoffIso).first<{ count: number }>(),
      c.env.DB.prepare(
        `SELECT COUNT(*) AS count FROM ops_events WHERE workspace_id = ? AND type IN ('broken', 'needs_you') AND received_at >= ?`,
      ).bind(ws, cutoffIso).first<{ count: number }>(),
      c.env.DB.prepare(
        `SELECT COALESCE(SUM(duration_sec), 0) AS total FROM work_logs WHERE workspace_id = ? AND started_at >= ?`,
      ).bind(ws, cutoffIso).first<{ total: number }>(),
    ]);

  const shipped = shippedRes.results ?? [];
  const inFlight = inFlightRes.results ?? [];
  const needsYou = needsYouRes.results ?? [];
  const blocked = blockedRes.results ?? [];
  const merges = Number(mergesRes?.count ?? 0);
  const incidents = Number(incidentsRes?.count ?? 0);
  const loggedSeconds = Number(logsRes?.total ?? 0);
  const loggedHours = (loggedSeconds / 3600).toFixed(1);

  const lines: string[] = [
    `# Standup (${new Date().toISOString().slice(0, 10)}, last ${windowHours}h)`,
    "",
    `- Shipped cards: ${shipped.length} | Merged PRs: ${merges} | Logged time: ${loggedHours}h | Incidents: ${incidents}`,
    "",
    "## Shipped",
    ...(shipped.length > 0 ? shipped.map((cRow) => `- ${cRow.title} (${cRow.assignee ?? "unassigned"})`) : ["- None"]),
    "",
    "## In Flight",
    ...(inFlight.length > 0 ? inFlight.map((cRow) => `- ${cRow.title} (${cRow.lease_agent ?? cRow.assignee ?? "unassigned"})`) : ["- None"]),
    "",
    "## Needs You",
    ...(needsYou.length > 0 ? needsYou.map((cRow) => `- ${cRow.title}`) : ["- None"]),
    "",
    "## Blocked",
    ...(blocked.length > 0 ? blocked.map((cRow) => `- ${cRow.title}`) : ["- None"]),
  ];

  return c.json({
    standup: {
      window_hours: windowHours,
      generated_at: nowIso(),
      shipped,
      in_flight: inFlight,
      needs_you: needsYou,
      blocked,
      merges,
      incidents,
      logged_seconds: loggedSeconds,
      markdown: lines.join("\n"),
    },
  });
}

export async function searchWorkspaceData(
  env: Env,
  query: string,
  limit = 15,
  workspaceId = "workspace",
) {
  const trimmed = query.trim();
  if (!trimmed) {
    return { cards: [], ops_events: [], projects: [], notes: [], standards: [], messages: [], company_tasks: [] };
  }
  const like = `%${escapeLike(trimmed)}%`;
  const [cards, opsEvents, projects, notes, standards, messages, companyTasks] = await Promise.all([
    env.DB.prepare(
      `SELECT id, title, status, assignee, project_id, updated_at FROM cards
        WHERE workspace_id = ? AND (title LIKE ? ESCAPE '\\' OR COALESCE(description, '') LIKE ? ESCAPE '\\')
        ORDER BY updated_at DESC LIMIT ?`,
    ).bind(workspaceId, like, like, limit).all(),
    env.DB.prepare(
      `SELECT seq, id, type, source, payload, received_at FROM ops_events
        WHERE workspace_id = ? AND (type LIKE ? ESCAPE '\\' OR payload LIKE ? ESCAPE '\\')
        ORDER BY seq DESC LIMIT ?`,
    ).bind(workspaceId, like, like, limit).all(),
    env.DB.prepare(
      `SELECT id, slug, name, repo, status, color FROM projects
        WHERE workspace_id = ? AND (name LIKE ? ESCAPE '\\' OR COALESCE(description, '') LIKE ? ESCAPE '\\' OR COALESCE(repo, '') LIKE ? ESCAPE '\\')
        ORDER BY updated_at DESC LIMIT ?`,
    ).bind(workspaceId, like, like, like, limit).all(),
    env.DB.prepare(
      `SELECT id, title, project_id, pinned, slug, category, source_agent, updated_at FROM notes
        WHERE workspace_id = ? AND (title LIKE ? ESCAPE '\\' OR body LIKE ? ESCAPE '\\')
        ORDER BY pinned DESC, updated_at DESC LIMIT ?`,
    ).bind(workspaceId, like, like, limit).all(),
    env.DB.prepare(
      `SELECT id, title, tags, status, updated_at FROM standards
        WHERE workspace_id = ? AND status = 'active' AND (title LIKE ? ESCAPE '\\' OR body LIKE ? ESCAPE '\\')
        ORDER BY updated_at DESC LIMIT ?`,
    ).bind(workspaceId, like, like, limit).all(),
    env.DB.prepare(
      `SELECT seq, id, from_handle, to_handle, card_id, body, created_at FROM messages
        WHERE workspace_id = ? AND body LIKE ? ESCAPE '\\'
        ORDER BY seq DESC LIMIT ?`,
    ).bind(workspaceId, like, limit).all(),
    env.DB.prepare(
      `SELECT id, title, company_id, owner, stage, due_date, updated_at FROM company_tasks
        WHERE workspace_id = ? AND deleted_at IS NULL AND (title LIKE ? ESCAPE '\\' OR note LIKE ? ESCAPE '\\')
        ORDER BY updated_at DESC LIMIT ?`,
    ).bind(workspaceId, like, like, limit).all(),
  ]);

  return {
    cards: cards.results ?? [],
    ops_events: opsEvents.results ?? [],
    projects: projects.results ?? [],
    notes: notes.results ?? [],
    standards: standards.results ?? [],
    messages: messages.results ?? [],
    company_tasks: companyTasks.results ?? [],
  };
}

export async function handleSearch(c: Context<AppEnv>): Promise<Response> {
  const q = c.req.query("q") ?? "";
  const limit = parsePositiveInt(c.req.query("limit"), 15, 1, 50);
  return c.json({
    query: q.trim(),
    results: await searchWorkspaceData(c.env, q, limit, c.get("identity").workspace_id),
  });
}

export async function handleListAudit(c: Context<AppEnv>): Promise<Response> {
  const identity = c.get("identity");
  if (!isPrivileged(identity)) {
    return jsonError(c, 403, "forbidden", "Only owner or admin may read audit events");
  }
  const afterSeq = parsePositiveInt(c.req.query("after_seq"), 0, 0, Number.MAX_SAFE_INTEGER);
  const limit = parsePositiveInt(c.req.query("limit"), 100, 1, 200);
  const ws = identity.workspace_id;
  const rows = await c.env.DB.prepare(
    afterSeq > 0
      ? `SELECT * FROM audit_events WHERE workspace_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?`
      : `SELECT * FROM audit_events WHERE workspace_id = ? ORDER BY seq DESC LIMIT ?`,
  )
    .bind(...(afterSeq > 0 ? [ws, afterSeq, limit] : [ws, limit]))
    .all<AuditEventRow>();
  return c.json({ audit_events: rows.results ?? [] });
}
