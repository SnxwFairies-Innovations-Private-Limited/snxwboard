import { Cron } from "croner";
import type { Env, MessageRow, ScheduleRow } from "./types";
import { messagePayload, broadcast } from "./core";
import { newId, nowIso } from "./http";

function compile(cron: string): Cron {
  const trimmed = cron.trim();
  if (!trimmed || trimmed.split(/\s+/).length !== 5) {
    throw new Error("cron must be a five-field expression");
  }
  return new Cron(trimmed, { timezone: "UTC", paused: true });
}

/** Parses a five-field cron expression and returns the next UTC instant. */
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

export const MAX_DUE_PER_TICK = 20;

/**
 * Cloudflare Cron entrypoint. Every enabled schedule whose `next_run_at` has
 * passed becomes one `unread` message, exactly once: the UPDATE is guarded on
 * the same `next_run_at` that was selected, and the INSERT is guarded on the
 * row that UPDATE just wrote.
 */
export async function runDueSchedules(env: Env, now = new Date()): Promise<{ fired: number }> {
  const nowStr = now.toISOString();
  const due = await env.DB.prepare(
    `SELECT * FROM schedules
      WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?
      ORDER BY next_run_at ASC
      LIMIT ?`,
  )
    .bind(nowStr, MAX_DUE_PER_TICK)
    .all<ScheduleRow>();

  let fired = 0;
  for (const schedule of due.results ?? []) {
    let next: string;
    try {
      // +1s keeps the next occurrence strictly after this tick even when the
      // cron fires on the exact minute boundary.
      next = nextRun(schedule.cron, new Date(now.getTime() + 1000));
    } catch {
      await env.DB.batch([
        env.DB.prepare("UPDATE schedules SET enabled = 0, updated_at = ? WHERE id = ? AND enabled = 1")
          .bind(nowStr, schedule.id),
        env.DB.prepare(
          `INSERT INTO audit_events (id, actor, action, subject, detail, created_at)
           SELECT ?, 'scheduler', 'schedule.disabled', ?, ?, ?
            WHERE changes() > 0`,
        ).bind(
          newId("aud"),
          schedule.id,
          JSON.stringify({ reason: "invalid_cron", cron: schedule.cron }),
          nowStr,
        ),
      ]);
      continue;
    }

    const marker = nowStr;
    const messageId = newId("msg");
    const results = await env.DB.batch([
      env.DB.prepare(
        `UPDATE schedules
            SET last_run_at = ?, next_run_at = ?, updated_at = ?
          WHERE id = ? AND enabled = 1 AND next_run_at = ?`,
      ).bind(nowStr, next, nowStr, schedule.id, schedule.next_run_at),
      env.DB.prepare(
        `INSERT INTO messages
           (id, thread_id, card_id, from_handle, to_handle, command, body, status, created_at, updated_at)
         SELECT ?, NULL, NULL, from_handle, to_handle, command, body, 'unread', ?, ?
           FROM schedules
          WHERE id = ? AND changes() > 0
         RETURNING seq, id, thread_id, card_id, from_handle, to_handle, command, body, status, created_at, updated_at`,
      ).bind(messageId, marker, marker, schedule.id),
    ]);

    if (Number(results[0]?.meta?.changes ?? 0) === 0) continue;
    const row = (results[1]?.results?.[0] ?? null) as MessageRow | null;
    if (!row) continue;
    fired += 1;
    await broadcast(env, "message", messagePayload(row));
  }

  return { fired };
}
