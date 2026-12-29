import { Cron } from "croner";
import type { Env, MessageRow, ScheduleRow } from "./types";
import { messagePayload, broadcast } from "./core";
import { newId, utf8Length } from "./http";
import { consumeWorkspaceWriteQuota } from "./quotas";

function compile(cron: string): Cron {
  const trimmed = cron.trim();
  if (!trimmed || trimmed.split(/\s+/).length !== 5) {
    throw new Error("cron must be a five-field expression");
  }
  return new Cron(trimmed, { timezone: "UTC", paused: true });
}

export function nextRun(cron: string, from: Date): string {
  const job = compile(cron);
  try {
    const next = job.nextRun(from);
    if (!next) throw new Error("cron has no next occurrence");
    return next.toISOString();
  } finally {
    job.stop();
  }
}

export function isValidCron(cron: string): boolean {
  try {
    compile(cron).stop();
    return true;
  } catch {
    return false;
  }
}

const MAX_DUE_PER_TICK = 20;
const MAX_DUE_PER_WORKSPACE = 5;

export async function runDueSchedules(env: Env, now = new Date()): Promise<{ fired: number }> {
  const nowStr = now.toISOString();
  const due = await env.DB.prepare(
    `SELECT * FROM (
       SELECT s.*,
              ROW_NUMBER() OVER (PARTITION BY s.workspace_id ORDER BY s.next_run_at ASC, s.id ASC) AS rn
         FROM schedules s
        WHERE s.enabled = 1 AND s.next_run_at IS NOT NULL AND s.next_run_at <= ?
     )
      WHERE rn <= ?
      ORDER BY next_run_at ASC, id ASC
      LIMIT ?`,
  )
    .bind(nowStr, MAX_DUE_PER_WORKSPACE, MAX_DUE_PER_TICK)
    .all<ScheduleRow>();

  let fired = 0;
  for (const schedule of due.results ?? []) {
    const workspaceId = schedule.workspace_id?.trim() || "workspace";
    let next: string;
    try {
      next = nextRun(schedule.cron, new Date(now.getTime() + 1000));
    } catch {
      await env.DB.batch([
        env.DB.prepare(
          "UPDATE schedules SET enabled = 0, updated_at = ? WHERE id = ? AND workspace_id = ? AND enabled = 1",
        ).bind(nowStr, schedule.id, workspaceId),
        env.DB.prepare(
          `INSERT INTO audit_events (workspace_id, id, actor, action, subject, detail, created_at)
           SELECT ?, ?, 'scheduler', 'schedule.disabled', ?, ?, ?
            WHERE changes() > 0`,
        ).bind(
          workspaceId,
          newId("aud"),
          schedule.id,
          JSON.stringify({ reason: "invalid_cron", cron: schedule.cron }),
          nowStr,
        ),
      ]);
      continue;
    }

    const quota = await consumeWorkspaceWriteQuota(
      env,
      workspaceId,
      utf8Length(schedule.body) + 256,
      now.getTime(),
    );
    if (!quota.ok) {
      await env.DB.prepare(
        `UPDATE schedules
            SET next_run_at = ?, updated_at = ?
          WHERE id = ? AND workspace_id = ? AND enabled = 1 AND next_run_at = ?`,
      )
        .bind(next, nowStr, schedule.id, workspaceId, schedule.next_run_at)
        .run();
      continue;
    }

    const marker = nowStr;
    const messageId = newId("msg");
    const results = await env.DB.batch([
      env.DB.prepare(
        `UPDATE schedules
            SET last_run_at = ?, next_run_at = ?, updated_at = ?
          WHERE id = ? AND workspace_id = ? AND enabled = 1 AND next_run_at = ?`,
      ).bind(nowStr, next, nowStr, schedule.id, workspaceId, schedule.next_run_at),
      env.DB.prepare(
        `INSERT INTO messages
           (workspace_id, id, thread_id, card_id, from_handle, to_handle, command, body, status, created_at, updated_at)
         SELECT workspace_id, ?, NULL, NULL, from_handle, to_handle, command, body, 'unread', ?, ?
           FROM schedules
          WHERE id = ? AND workspace_id = ? AND changes() > 0
         RETURNING seq, id, thread_id, card_id, from_handle, to_handle, command, body, status, created_at, updated_at`,
      ).bind(messageId, marker, marker, schedule.id, workspaceId),
    ]);

    if (Number(results[0]?.meta?.changes ?? 0) === 0) continue;
    const row = (results[1]?.results?.[0] ?? null) as MessageRow | null;
    if (!row) continue;
    fired += 1;
    await broadcast(env, "message", messagePayload(row), workspaceId);
  }

  return { fired };
}
