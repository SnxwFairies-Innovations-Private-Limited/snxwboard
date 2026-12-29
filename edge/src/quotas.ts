import type { Env } from "./types";
import { nowIso } from "./http";

const DEFAULT_WRITE_ROWS_CAP = 5_000;
const DEFAULT_WRITE_BYTES_CAP = 10 * 1024 * 1024;

function parseCap(raw: string | undefined, fallback: number): number {
  const trimmed = raw?.trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) return fallback;
  return Number(trimmed);
}

export function secondsUntilUtcMidnight(nowMs = Date.now()): number {
  const date = new Date(nowMs);
  const next = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1);
  return Math.max(1, Math.ceil((next - nowMs) / 1000));
}

export async function consumeWorkspaceWriteQuota(
  env: Env,
  workspaceId: string,
  bytes: number,
  nowMs = Date.now(),
): Promise<{ ok: true } | { ok: false; retryAfter: number }> {
  const rowsCapRaw = parseCap(env.WORKSPACE_DAILY_WRITES_CAP, DEFAULT_WRITE_ROWS_CAP);
  const bytesCapRaw = parseCap(env.WORKSPACE_DAILY_BYTES_CAP, DEFAULT_WRITE_BYTES_CAP);
  if (rowsCapRaw === 0 && bytesCapRaw === 0) return { ok: true };
  const maxRows = rowsCapRaw === 0 ? Number.MAX_SAFE_INTEGER : rowsCapRaw;
  const maxBytes = bytesCapRaw === 0 ? Number.MAX_SAFE_INTEGER : bytesCapRaw;
  const byteCost = Math.max(0, Math.floor(bytes));
  if (1 > maxRows || byteCost > maxBytes) {
    return { ok: false, retryAfter: secondsUntilUtcMidnight(nowMs) };
  }
  const day = new Date(nowMs).toISOString().slice(0, 10);
  const row = await env.DB.prepare(
    `INSERT INTO workspace_daily_quotas (workspace_id, day, write_rows, write_bytes, updated_at)
     VALUES (?, ?, 1, ?, ?)
     ON CONFLICT(workspace_id, day) DO UPDATE SET
       write_rows = workspace_daily_quotas.write_rows + 1,
       write_bytes = workspace_daily_quotas.write_bytes + excluded.write_bytes,
       updated_at = excluded.updated_at
     WHERE workspace_daily_quotas.write_rows + 1 <= ?
       AND workspace_daily_quotas.write_bytes + excluded.write_bytes <= ?
     RETURNING write_rows, write_bytes`,
  )
    .bind(workspaceId, day, byteCost, nowIso(), maxRows, maxBytes)
    .first<{ write_rows: number; write_bytes: number }>();
  if (!row) {
    return { ok: false, retryAfter: secondsUntilUtcMidnight(nowMs) };
  }
  return { ok: true };
}

export function parseMaxIdentities(raw: string | undefined): number {
  const trimmed = raw?.trim();
  if (trimmed === "0") return 0;
  if (!trimmed || !/^\d+$/.test(trimmed)) return 25;
  return Number(trimmed);
}

export function parseMaxDevices(raw: string | undefined): number {
  const trimmed = raw?.trim();
  if (trimmed === "0") return 0;
  if (!trimmed || !/^\d+$/.test(trimmed)) return 50;
  return Number(trimmed);
}
