import type { Context } from "hono";
import type { AppEnv, Env, Identity, NoteRow } from "./types";
import { auditStmt, broadcast } from "./core";
import {
  escapeLike,
  jsonError,
  newId,
  normalizeTags,
  nowIso,
  optionalString,
  parsePositiveInt,
  readJsonObject,
  utf8Length,
} from "./http";

export const MAX_DOCUMENT_BYTES = 100 * 1024;

export class DocumentError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409 | 413,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "DocumentError";
  }
}

export interface DocumentFilters {
  tag?: string;
  category?: string;
  project_id?: string;
  pinned?: boolean;
  q?: string;
  limit?: number;
}

export interface DocumentInput {
  id?: unknown;
  slug?: unknown;
  title?: unknown;
  body?: unknown;
  tags?: unknown;
  folder?: unknown;
  category?: unknown;
  pinned?: unknown;
  source_agent?: unknown;
  project_id?: unknown;
  card_id?: unknown;
}

function safeJsonArray(text: string): string[] {
  try {
    const parsed: unknown = JSON.parse(text);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

export function presentDocument(row: NoteRow): NoteRow & { tags_list: string[] } {
  return { ...row, tags_list: safeJsonArray(row.tags) };
}

export function normalizeDocumentSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-._]+|[-._]+$/g, "")
    .slice(0, 120);
}

function parseDocumentTags(value: unknown): string[] {
  if (typeof value === "string") {
    return normalizeTags(value.split(",").map((item) => item.trim()));
  }
  return normalizeTags(value);
}

function parsePinned(value: unknown): boolean {
  return value === true || value === 1 || value === "1" || value === "true";
}

function parseCategory(value: unknown): string | null {
  const category = optionalString(value, 80);
  return category ? category : null;
}

async function findDocument(
  env: Env,
  key: { id?: string | null; slug?: string | null },
  workspaceId = "workspace",
): Promise<NoteRow | null> {
  if (key.id) {
    const byId = await env.DB.prepare("SELECT * FROM notes WHERE id = ? AND workspace_id = ?")
      .bind(key.id, workspaceId)
      .first<NoteRow>();
    if (byId) return byId;
  }
  if (key.slug) {
    const slug = normalizeDocumentSlug(key.slug);
    if (slug) {
      return env.DB.prepare("SELECT * FROM notes WHERE slug = ? AND workspace_id = ?")
        .bind(slug, workspaceId)
        .first<NoteRow>();
    }
  }
  return null;
}

async function uniqueSlug(env: Env, workspaceId: string, base: string, excludeId?: string): Promise<string> {
  const root = normalizeDocumentSlug(base) || `doc-${crypto.randomUUID().slice(0, 8)}`;
  for (let suffix = 0; suffix < 100; suffix += 1) {
    const candidate = suffix === 0 ? root : `${root}-${suffix + 1}`.slice(0, 120);
    const existing = await env.DB.prepare("SELECT id FROM notes WHERE workspace_id = ? AND slug = ?")
      .bind(workspaceId, candidate)
      .first<{ id: string }>();
    if (!existing || existing.id === excludeId) return candidate;
  }
  return `${root.slice(0, 100)}-${crypto.randomUUID().slice(0, 8)}`;
}

export async function getDocumentByKey(
  env: Env,
  key: { id?: string | null; slug?: string | null },
  workspaceId = "workspace",
): Promise<(NoteRow & { tags_list: string[] }) | null> {
  const row = await findDocument(env, key, workspaceId);
  return row ? presentDocument(row) : null;
}

export async function listDocuments(
  env: Env,
  filters: DocumentFilters = {},
  workspaceId = "workspace",
) {
  const conditions: string[] = ["workspace_id = ?"];
  const binds: unknown[] = [workspaceId];

  if (filters.project_id) {
    conditions.push("project_id = ?");
    binds.push(filters.project_id);
  }
  if (filters.category) {
    conditions.push("category = ?");
    binds.push(filters.category);
  }
  if (filters.tag) {
    conditions.push("tags LIKE ? ESCAPE '\\'");
    binds.push(`%${escapeLike(filters.tag)}%`);
  }
  if (filters.pinned !== undefined) {
    conditions.push("pinned = ?");
    binds.push(filters.pinned ? 1 : 0);
  }
  if (filters.q && filters.q.trim()) {
    const like = `%${escapeLike(filters.q.trim())}%`;
    conditions.push("(title LIKE ? ESCAPE '\\' OR body LIKE ? ESCAPE '\\' OR tags LIKE ? ESCAPE '\\')");
    binds.push(like, like, like);
  }
  const limit = Math.max(1, Math.min(500, Math.floor(filters.limit ?? 100)));
  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const rows = await env.DB.prepare(
    `SELECT * FROM notes ${where} ORDER BY pinned DESC, updated_at DESC LIMIT ?`,
  )
    .bind(...binds, limit)
    .all<NoteRow>();
  return (rows.results ?? []).map(presentDocument);
}

export async function searchDocuments(
  env: Env,
  query: string,
  filters: Omit<DocumentFilters, "q"> = {},
  workspaceId = "workspace",
) {
  return listDocuments(env, { ...filters, q: query }, workspaceId);
}

export async function saveDocument(
  env: Env,
  identity: Identity,
  input: DocumentInput,
): Promise<{ document: NoteRow & { tags_list: string[] }; created: boolean }> {
  if (identity.role === "observer") {
    throw new DocumentError(403, "forbidden", "Observer identities are read-only");
  }

  const rawId = optionalString(input.id, 120);
  if (rawId && !/^[A-Za-z0-9._-]+$/.test(rawId)) {
    throw new DocumentError(400, "invalid_id", "id may only contain letters, numbers, dot, dash and underscore");
  }
  const rawSlug = optionalString(input.slug, 160);
  const requestedSlug = rawSlug ? normalizeDocumentSlug(rawSlug) : null;
  if (rawSlug && !requestedSlug) {
    throw new DocumentError(400, "invalid_slug", "slug must contain letters or numbers");
  }

  const workspaceId = identity.workspace_id || "workspace";
  const byId = rawId
    ? await env.DB.prepare("SELECT * FROM notes WHERE id = ? AND workspace_id = ?")
        .bind(rawId, workspaceId)
        .first<NoteRow>()
    : null;
  const bySlug = requestedSlug
    ? await env.DB.prepare("SELECT * FROM notes WHERE slug = ? AND workspace_id = ?")
        .bind(requestedSlug, workspaceId)
        .first<NoteRow>()
    : null;
  if (byId && bySlug && byId.id !== bySlug.id) {
    throw new DocumentError(409, "slug_conflict", "id and slug refer to different documents");
  }
  const existing = byId ?? bySlug;

  const rawTitle = input.title === undefined ? undefined : optionalString(input.title, 300);
  if (rawTitle === null || (rawTitle === "" && !existing)) {
    throw new DocumentError(400, "invalid_title", "title is required");
  }
  const title = rawTitle ?? existing?.title;
  if (!title) throw new DocumentError(400, "invalid_title", "title is required");

  let bodyText = existing?.body ?? "";
  if (input.body !== undefined) {
    if (typeof input.body !== "string") {
      throw new DocumentError(400, "invalid_body", "body must be a string");
    }
    if (utf8Length(input.body) > MAX_DOCUMENT_BYTES) {
      throw new DocumentError(413, "payload_too_large", "body exceeds 100 KiB");
    }
    bodyText = input.body;
  }

  const tags = input.tags === undefined
    ? existing ? safeJsonArray(existing.tags) : []
    : parseDocumentTags(input.tags);
  const category =
    parseCategory(input.category) ??
    parseCategory(input.folder) ??
    existing?.category ??
    "general";
  const pinned = input.pinned === undefined
    ? Number(existing?.pinned ?? 0)
    : parsePinned(input.pinned) ? 1 : 0;
  const sourceAgent =
    optionalString(input.source_agent, 120) ??
    existing?.source_agent ??
    identity.handle;
  const projectId = input.project_id === undefined
    ? existing?.project_id ?? null
    : optionalString(input.project_id, 200);
  const cardId = input.card_id === undefined
    ? existing?.card_id ?? null
    : optionalString(input.card_id, 200);

  const now = nowIso();
  if (existing) {
    const nextSlug = requestedSlug ?? existing.slug;
    if (nextSlug && nextSlug !== existing.slug) {
      const clash = await env.DB.prepare(
        "SELECT id FROM notes WHERE workspace_id = ? AND slug = ? AND id <> ?",
      )
        .bind(workspaceId, nextSlug, existing.id)
        .first<{ id: string }>();
      if (clash) throw new DocumentError(409, "slug_conflict", "Another document already uses that slug");
    }
    const updated = await env.DB.prepare(
      `UPDATE notes
          SET title = ?, body = ?, tags = ?, pinned = ?, slug = ?, category = ?, source_agent = ?,
              project_id = ?, card_id = ?, updated_at = ?
        WHERE id = ? AND workspace_id = ?
        RETURNING *`,
    )
      .bind(
        title,
        bodyText,
        JSON.stringify(tags),
        pinned,
        nextSlug,
        category,
        sourceAgent,
        projectId,
        cardId,
        now,
        existing.id,
        workspaceId,
      )
      .first<NoteRow>();
    if (!updated) throw new DocumentError(404, "not_found", "Document not found");
    const document = presentDocument(updated);
    await broadcast(env, "note", document, workspaceId);
    return { document, created: false };
  }

  const id = rawId ?? newId("note");
  const slug = requestedSlug ?? (await uniqueSlug(env, workspaceId, title));
  try {
    const results = await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO notes
           (id, workspace_id, project_id, card_id, title, body, tags, pinned, slug, category, source_agent, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         RETURNING *`,
      ).bind(
        id,
        workspaceId,
        projectId,
        cardId,
        title,
        bodyText,
        JSON.stringify(tags),
        pinned,
        slug,
        category,
        sourceAgent,
        identity.handle,
        now,
        now,
      ),
      auditStmt(env.DB, {
        actor: identity.handle,
        action: "document.save",
        subject: id,
        detail: { slug, title, category, source_agent: sourceAgent },
        workspace_id: workspaceId,
      }),
    ]);
    const row = (results[0]?.results?.[0] ?? null) as NoteRow | null;
    if (!row) throw new Error("document insert returned no row");
    const document = presentDocument(row);
    await broadcast(env, "note", document, workspaceId);
    return { document, created: true };
  } catch (error) {
    if (error instanceof DocumentError) throw error;
    throw new DocumentError(409, "conflict", "A document with that id or slug already exists");
  }
}

export async function deleteDocument(
  env: Env,
  identity: Identity,
  key: { id?: string | null; slug?: string | null },
): Promise<{ id: string; slug: string | null; deleted: true }> {
  if (identity.role === "observer") {
    throw new DocumentError(403, "forbidden", "Observer identities are read-only");
  }
  if ((key.id?.length ?? 0) > 128 || (key.slug?.length ?? 0) > 128) {
    throw new DocumentError(400, "invalid_key", "Document key is too long");
  }
  const workspaceId = identity.workspace_id || "workspace";
  const existing = await findDocument(env, key, workspaceId);
  if (!existing) throw new DocumentError(404, "not_found", "Document not found");
  const results = await env.DB.batch([
    env.DB.prepare("DELETE FROM notes WHERE id = ? AND workspace_id = ?").bind(existing.id, workspaceId),
    env.DB.prepare(
      `INSERT INTO audit_events (workspace_id, id, actor, action, subject, detail, created_at)
       SELECT ?, ?, ?, 'document.delete', ?, ?, ?
        WHERE changes() > 0`,
    ).bind(
      workspaceId,
      newId("aud"),
      identity.handle,
      existing.id,
      JSON.stringify({ slug: existing.slug }),
      nowIso(),
    ),
  ]);
  if (Number(results[0]?.meta?.changes ?? 0) === 0) {
    throw new DocumentError(404, "not_found", "Document not found");
  }
  await broadcast(env, "note_deleted", { id: existing.id, slug: existing.slug }, workspaceId);
  return { id: existing.id, slug: existing.slug, deleted: true };
}

function filtersFromQuery(c: Context<AppEnv>): DocumentFilters {
  const pinnedRaw = c.req.query("pinned");
  return {
    tag: c.req.query("tag")?.trim() || undefined,
    category: c.req.query("category")?.trim() || c.req.query("folder")?.trim() || undefined,
    project_id: c.req.query("project_id")?.trim() || undefined,
    pinned: pinnedRaw === "true" || pinnedRaw === "1" ? true : pinnedRaw === "false" || pinnedRaw === "0" ? false : undefined,
    q: c.req.query("q")?.trim() || undefined,
    limit: parsePositiveInt(c.req.query("limit"), 100, 1, 500),
  };
}

function documentErrorResponse(c: Context<AppEnv>, error: unknown): Response {
  if (error instanceof DocumentError) {
    return jsonError(c, error.status, error.code, error.message);
  }
  throw error;
}

export async function handleListDocuments(c: Context<AppEnv>): Promise<Response> {
  try {
    return c.json({
      documents: await listDocuments(
        c.env,
        filtersFromQuery(c),
        c.get("identity").workspace_id,
      ),
    });
  } catch (error) {
    return documentErrorResponse(c, error);
  }
}

export async function handleSearchDocuments(c: Context<AppEnv>): Promise<Response> {
  const query = c.req.query("q") ?? "";
  const filters = filtersFromQuery(c);
  return c.json({
    query,
    documents: await searchDocuments(
      c.env,
      query,
      {
        tag: filters.tag,
        category: filters.category,
        project_id: filters.project_id,
        pinned: filters.pinned,
        limit: filters.limit,
      },
      c.get("identity").workspace_id,
    ),
  });
}

export async function handleGetDocument(c: Context<AppEnv>): Promise<Response> {
  const key = decodeURIComponent(c.req.param("id") ?? "");
  const document = await getDocumentByKey(
    c.env,
    { id: key, slug: key },
    c.get("identity").workspace_id,
  );
  if (!document) return jsonError(c, 404, "not_found", "Document not found");
  return c.json({ document });
}

export async function handleSaveDocument(c: Context<AppEnv>): Promise<Response> {
  const parsed = await readJsonObject(c, MAX_DOCUMENT_BYTES + 32 * 1024);
  if (!parsed.ok) return parsed.response;
  try {
    const result = await saveDocument(c.env, c.get("identity"), parsed.value);
    return c.json({ document: result.document, created: result.created });
  } catch (error) {
    return documentErrorResponse(c, error);
  }
}

export async function handleUpdateDocument(c: Context<AppEnv>): Promise<Response> {
  const parsed = await readJsonObject(c, MAX_DOCUMENT_BYTES + 32 * 1024);
  if (!parsed.ok) return parsed.response;
  const key = decodeURIComponent(c.req.param("id") ?? "");
  const existing = await getDocumentByKey(
    c.env,
    { id: key, slug: key },
    c.get("identity").workspace_id,
  );
  if (!existing) return jsonError(c, 404, "not_found", "Document not found");
  try {
    const result = await saveDocument(c.env, c.get("identity"), { ...parsed.value, id: existing.id });
    return c.json({ document: result.document });
  } catch (error) {
    return documentErrorResponse(c, error);
  }
}

export async function handleDeleteDocument(c: Context<AppEnv>): Promise<Response> {
  const key = decodeURIComponent(c.req.param("id") ?? "");
  try {
    return c.json(await deleteDocument(c.env, c.get("identity"), { id: key, slug: key }));
  } catch (error) {
    return documentErrorResponse(c, error);
  }
}

