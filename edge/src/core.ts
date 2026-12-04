import type { D1Database, DurableObjectStub } from "@cloudflare/workers-types";
import type { Env, MessageRow } from "./types";
import { newId, nowIso } from "./http";

export function hubStub(env: Env): DurableObjectStub {
  const name = env.WORKSPACE_ID?.trim() || "workspace";
  return env.WORKSPACE_HUB.get(env.WORKSPACE_HUB.idFromName(name));
}

export async function broadcast(env: Env, event: string, data: unknown): Promise<void> {
  try {
    await hubStub(env).fetch("https://workspace-hub/broadcast", {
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
}

export interface CreatedMessage {
  seq: number;
  id: string;
  status: MessageRow["status"];
}

export async function createMessage(env: Env, input: CreateMessageInput): Promise<CreatedMessage> {
  const now = nowIso();
  const id = newId("msg");
  const row = await env.DB.prepare(
    `INSERT INTO messages
       (id, thread_id, card_id, from_handle, to_handle, command, body, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'unread', ?, ?)
     RETURNING seq, id, thread_id, card_id, from_handle, to_handle, command, body, status, created_at, updated_at`,
  )
    .bind(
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

  await broadcast(env, "message", messagePayload(row));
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
}

export function auditStmt(db: D1Database, input: AuditInput) {
  return db
    .prepare(
      `INSERT INTO audit_events (id, actor, action, subject, detail, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      newId("aud"),
      input.actor,
      input.action,
      input.subject ?? null,
      JSON.stringify(input.detail ?? {}),
      nowIso(),
    );
}

export async function audit(db: D1Database, input: AuditInput): Promise<void> {
  await auditStmt(db, input).run();
}
