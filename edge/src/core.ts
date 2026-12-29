import type { D1Database, DurableObjectStub } from "@cloudflare/workers-types";
import type { Env, MessageRow, StandardRow } from "./types";
import { escapeLike, newId, nowIso } from "./http";

export function resolveWorkspaceId(env: Env, workspaceId?: string | null): string {
  return workspaceId?.trim() || env.WORKSPACE_ID?.trim() || "workspace";
}

export function hubStub(env: Env, workspaceId?: string | null): DurableObjectStub {
  const name = resolveWorkspaceId(env, workspaceId);
  return env.WORKSPACE_HUB.get(env.WORKSPACE_HUB.idFromName(name));
}

export async function broadcast(
  env: Env,
  event: string,
  data: unknown,
  workspaceId?: string | null,
): Promise<void> {
  try {
    await hubStub(env, workspaceId).fetch("https://workspace-hub/broadcast", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ event, data }),
    });
  } catch (error) {
    console.error("workspace hub broadcast failed", error);
  }
}

export interface CreateMessageInput {
  thread_id?: string | null;
  card_id?: string | null;
  from_handle: string;
  to_handle: string;
  command?: string | null;
  body: string;
  workspace_id?: string | null;
}

export interface CreatedMessage {
  seq: number;
  id: string;
  status: MessageRow["status"];
}

export async function createMessage(env: Env, input: CreateMessageInput): Promise<CreatedMessage> {
  const now = nowIso();
  const id = newId("msg");
  const workspaceId = resolveWorkspaceId(env, input.workspace_id);
  const row = await env.DB.prepare(
    `INSERT INTO messages
       (workspace_id, id, thread_id, card_id, from_handle, to_handle, command, body, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'unread', ?, ?)
     RETURNING seq, id, thread_id, card_id, from_handle, to_handle, command, body, status, created_at, updated_at`,
  )
    .bind(
      workspaceId,
      id,
      input.thread_id ?? null,
      input.card_id ?? null,
      input.from_handle,
      input.to_handle,
      input.command ?? null,
      input.body,
      now,
      now,
    )
    .first<MessageRow>();

  if (!row) throw new Error("message insert returned no row");

  await broadcast(env, "message", messagePayload(row), workspaceId);
  return { seq: row.seq, id: row.id, status: row.status };
}

export function messagePayload(row: MessageRow) {
  return {
    seq: row.seq,
    id: row.id,
    thread_id: row.thread_id,
    card_id: row.card_id,
    from_handle: row.from_handle,
    to_handle: row.to_handle,
    command: row.command,
    body: row.body,
    status: row.status,
    created_at: row.created_at,
  };
}

export interface AuditInput {
  actor: string;
  action: string;
  subject?: string | null;
  detail?: unknown;
  workspace_id?: string | null;
}

export function auditStmt(db: D1Database, input: AuditInput) {
  return db
    .prepare(
      `INSERT INTO audit_events (workspace_id, id, actor, action, subject, detail, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      input.workspace_id?.trim() || "workspace",
      newId("aud"),
      input.actor,
      input.action,
      input.subject ?? null,
      JSON.stringify(input.detail ?? {}),
      nowIso(),
    );
}

export interface WipCapState {
  active_needs_you: number;
  max_needs_you: number;
  paused: boolean;
}

function resolveMaxNeedsYou(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return 5;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "0" || trimmed === "off") return 0;
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 1000) return 5;
  return parsed;
}

async function countActiveNeedsYou(
  db: D1Database,
  now = nowIso(),
  workspaceId = "workspace",
): Promise<number> {
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS c
         FROM cards
        WHERE workspace_id = ? AND status = 'review' AND (snoozed_until IS NULL OR snoozed_until <= ?)`,
    )
    .bind(workspaceId, now)
    .first<{ c: number }>();
  return Number(row?.c ?? 0);
}

export async function getWipCapState(
  env: Env,
  now = nowIso(),
  workspaceId = "workspace",
): Promise<WipCapState> {
  const maxNeedsYou = resolveMaxNeedsYou(env.MAX_NEEDS_YOU);
  const activeNeedsYou = await countActiveNeedsYou(env.DB, now, workspaceId);
  return {
    active_needs_you: activeNeedsYou,
    max_needs_you: maxNeedsYou,
    paused: maxNeedsYou > 0 && activeNeedsYou >= maxNeedsYou,
  };
}

export async function getOpenBlockersByCard(
  db: D1Database,
  cardIds?: string[],
  workspaceId = "workspace",
): Promise<Map<string, string[]>> {
  const map = new Map<string, string[]>();
  if (cardIds && cardIds.length === 0) return map;
  const rows = await db
    .prepare(
      `SELECT d.blocked_id, d.blocker_id
         FROM card_dependencies d
         JOIN cards b ON b.id = d.blocker_id
         JOIN cards c ON c.id = d.blocked_id
        WHERE b.workspace_id = ? AND c.workspace_id = ? AND b.status <> 'done'
        ORDER BY d.created_at ASC, d.blocker_id ASC`,
    )
    .bind(workspaceId, workspaceId)
    .all<{ blocked_id: string; blocker_id: string }>();
  const filter = cardIds ? new Set(cardIds) : null;
  for (const row of rows.results ?? []) {
    if (filter && !filter.has(row.blocked_id)) continue;
    const list = map.get(row.blocked_id);
    if (list) list.push(row.blocker_id);
    else map.set(row.blocked_id, [row.blocker_id]);
  }
  return map;
}

export async function getOpenBlockersForCard(
  db: D1Database,
  cardId: string,
  workspaceId = "workspace",
): Promise<string[]> {
  const rows = await db
    .prepare(
      `SELECT d.blocker_id
         FROM card_dependencies d
         JOIN cards b ON b.id = d.blocker_id
         JOIN cards c ON c.id = d.blocked_id
        WHERE d.blocked_id = ? AND b.workspace_id = ? AND c.workspace_id = ? AND b.status <> 'done'
        ORDER BY d.created_at ASC, d.blocker_id ASC`,
    )
    .bind(cardId, workspaceId, workspaceId)
    .all<{ blocker_id: string }>();
  return (rows.results ?? []).map((row) => row.blocker_id);
}

export async function listActiveStandards(
  db: D1Database,
  query: string | undefined,
  limit: number,
  workspaceId = "workspace",
): Promise<StandardRow[]> {
  if (query) {
    const pattern = `%${escapeLike(query)}%`;
    const rows = await db
      .prepare(
        `SELECT * FROM standards
          WHERE workspace_id = ? AND status = 'active' AND (title LIKE ? ESCAPE '\\' OR body LIKE ? ESCAPE '\\')
          ORDER BY updated_at DESC LIMIT ?`,
      )
      .bind(workspaceId, pattern, pattern, limit)
      .all<StandardRow>();
    return rows.results ?? [];
  }
  const rows = await db
    .prepare("SELECT * FROM standards WHERE workspace_id = ? AND status = 'active' ORDER BY updated_at DESC LIMIT ?")
    .bind(workspaceId, limit)
    .all<StandardRow>();
  return rows.results ?? [];
}
