import type { Context } from "hono";
import type { AppEnv, CardRow } from "./types";
import { auditStmt, broadcast } from "./core";
import {
  PayloadTooLargeError,
  isRecord,
  jsonError,
  newId,
  nowIso,
  readCappedBody,
} from "./http";
import { hexToBytes } from "./ops";

const MAX_WEBHOOK_BYTES = 1024 * 1024;
const encoder = new TextEncoder();

interface MappedWebhook {
  kind: string;
  severity: "ok" | "bad" | "you" | "info";
  title: string;
  detail: string | null;
  link: string | null;
  lastError: string | null;
  branch: string | null;
  prAction: string | null;
  prMerged: boolean;
  openPrDelta: number;
  failingDelta: number;
}

function safeStr(value: unknown, max = 300): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed;
}

function mapGithubPayload(eventType: string, payload: Record<string, unknown>, repo: string): MappedWebhook {
  if (eventType === "pull_request" && isRecord(payload.pull_request)) {
    const pr = payload.pull_request;
    const action = safeStr(payload.action, 40) ?? "updated";
    const num = typeof pr.number === "number" ? `#${pr.number}` : "PR";
    const titleText = safeStr(pr.title, 200) ?? "Pull request";
    const merged = pr.merged === true;
    const head = isRecord(pr.head) ? safeStr(pr.head.ref, 200) : null;
    const link = safeStr(pr.html_url, 500);
    if (action === "closed" && merged) {
      return {
        kind: "merged",
        severity: "ok",
        title: `Merged ${num}: ${titleText}`,
        detail: `${repo} (${head ?? "branch"})`,
        link,
        lastError: null,
        branch: head,
        prAction: "merged",
        prMerged: true,
        openPrDelta: -1,
        failingDelta: 0,
      };
    }
    if (action === "opened" || action === "reopened") {
      return {
        kind: "pr_opened",
        severity: "info",
        title: `PR ${action} ${num}: ${titleText}`,
        detail: `${repo} (${head ?? "branch"})`,
        link,
        lastError: null,
        branch: head,
        prAction: action,
        prMerged: false,
        openPrDelta: 1,
        failingDelta: 0,
      };
    }
    return {
      kind: "pr_updated",
      severity: "info",
      title: `PR ${action} ${num}: ${titleText}`,
      detail: `${repo} (${head ?? "branch"})`,
      link,
      lastError: null,
      branch: head,
      prAction: action,
      prMerged: false,
      openPrDelta: action === "closed" ? -1 : 0,
      failingDelta: 0,
    };
  }

  if (eventType === "workflow_run" && isRecord(payload.workflow_run)) {
    const run = payload.workflow_run;
    const name = safeStr(run.name, 160) ?? "Workflow";
    const conclusion = safeStr(run.conclusion, 40) ?? safeStr(run.status, 40) ?? "unknown";
    const link = safeStr(run.html_url, 500);
    const branch = safeStr(run.head_branch, 200);
    const failed = conclusion === "failure" || conclusion === "timed_out" || conclusion === "action_required";
    const passed = conclusion === "success";
    return {
      kind: failed ? "broken" : passed ? "fixed" : "ci",
      severity: failed ? "bad" : passed ? "ok" : "info",
      title: `${name}: ${conclusion}`,
      detail: `${repo}${branch ? ` (${branch})` : ""}`,
      link,
      lastError: failed ? `${name} ${conclusion}` : null,
      branch,
      prAction: null,
      prMerged: false,
      openPrDelta: 0,
      failingDelta: failed ? 1 : passed ? -1 : 0,
    };
  }

  if (eventType === "check_run" && isRecord(payload.check_run)) {
    const run = payload.check_run;
    const name = safeStr(run.name, 160) ?? "Check";
    const conclusion = safeStr(run.conclusion, 40) ?? safeStr(run.status, 40) ?? "unknown";
    const link = safeStr(run.html_url, 500);
    const failed = conclusion === "failure" || conclusion === "timed_out";
    const passed = conclusion === "success";
    return {
      kind: failed ? "broken" : passed ? "fixed" : "ci",
      severity: failed ? "bad" : passed ? "ok" : "info",
      title: `Check ${name}: ${conclusion}`,
      detail: repo,
      link,
      lastError: failed ? `${name} ${conclusion}` : null,
      branch: null,
      prAction: null,
      prMerged: false,
      openPrDelta: 0,
      failingDelta: failed ? 1 : passed ? -1 : 0,
    };
  }

  if (eventType === "deployment_status" && isRecord(payload.deployment_status)) {
    const ds = payload.deployment_status;
    const state = safeStr(ds.state, 40) ?? "unknown";
    const desc = safeStr(ds.description, 240);
    const link = safeStr(ds.target_url, 500) ?? safeStr(ds.log_url, 500);
    const failed = state === "failure" || state === "error";
    return {
      kind: failed ? "broken" : state === "success" ? "fixed" : "ci",
      severity: failed ? "bad" : state === "success" ? "ok" : "info",
      title: `Deploy ${state}${desc ? `: ${desc}` : ""}`,
      detail: repo,
      link,
      lastError: failed ? desc ?? `deploy ${state}` : null,
      branch: null,
      prAction: null,
      prMerged: false,
      openPrDelta: 0,
      failingDelta: 0,
    };
  }

  if (eventType === "issues" && isRecord(payload.issue)) {
    const issue = payload.issue;
    const action = safeStr(payload.action, 40) ?? "updated";
    const num = typeof issue.number === "number" ? `#${issue.number}` : "Issue";
    return {
      kind: "issue",
      severity: "info",
      title: `Issue ${action} ${num}: ${safeStr(issue.title, 200) ?? "Issue"}`,
      detail: repo,
      link: safeStr(issue.html_url, 500),
      lastError: null,
      branch: null,
      prAction: null,
      prMerged: false,
      openPrDelta: 0,
      failingDelta: 0,
    };
  }

  if (eventType === "push") {
    const ref = safeStr(payload.ref, 200) ?? "";
    const branch = ref.replace(/^refs\/heads\//, "") || null;
    const commits = Array.isArray(payload.commits) ? payload.commits.length : 0;
    return {
      kind: "push",
      severity: "info",
      title: `Push to ${branch ?? "branch"} (${commits} commit${commits === 1 ? "" : "s"})`,
      detail: repo,
      link: safeStr(payload.compare, 500),
      lastError: null,
      branch,
      prAction: null,
      prMerged: false,
      openPrDelta: 0,
      failingDelta: 0,
    };
  }

  return {
    kind: eventType || "github",
    severity: "info",
    title: `GitHub event: ${eventType || "unknown"}`,
    detail: repo,
    link: null,
    lastError: null,
    branch: null,
    prAction: null,
    prMerged: false,
    openPrDelta: 0,
    failingDelta: 0,
  };
}

export async function handleGithubWebhook(c: Context<AppEnv>): Promise<Response> {
  const secret = c.env.GITHUB_WEBHOOK_SECRET;
  if (!secret || !secret.trim()) {
    return jsonError(c, 503, "github_webhook_disabled", "GitHub webhook secret is not configured");
  }

  const signatureHeader = c.req.header("x-hub-signature-256") ?? "";
  if (!signatureHeader.startsWith("sha256=")) {
    return jsonError(c, 401, "unauthorized", "Invalid or missing GitHub webhook signature");
  }
  const signature = hexToBytes(signatureHeader.slice("sha256=".length));
  if (!signature) {
    return jsonError(c, 401, "unauthorized", "Invalid or missing GitHub webhook signature");
  }

  let raw: Uint8Array<ArrayBuffer>;
  try {
    raw = await readCappedBody(c.req.raw, MAX_WEBHOOK_BYTES);
  } catch (error) {
    if (error instanceof PayloadTooLargeError) {
      return jsonError(c, 413, "payload_too_large", "Webhook payload exceeds 1 MB");
    }
    return jsonError(c, 400, "bad_body", "Could not read webhook body");
  }

  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const valid = await crypto.subtle.verify("HMAC", key, signature, raw);
  if (!valid) {
    return jsonError(c, 401, "unauthorized", "Invalid or missing GitHub webhook signature");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return jsonError(c, 400, "invalid_json", "Body is not valid JSON");
  }
  if (!isRecord(parsed)) {
    return jsonError(c, 400, "invalid_payload", "Webhook body must be a JSON object");
  }

  const eventType = (c.req.header("x-github-event") ?? "unknown").trim().slice(0, 80);
  const deliveryId = (c.req.header("x-github-delivery") ?? "").trim().slice(0, 160);
  const eventId = deliveryId ? `gh_${deliveryId}` : `gh_${newId("ev")}`;

  const repoObj = isRecord(parsed.repository) ? parsed.repository : {};
  const repo =
    safeStr(repoObj.full_name, 200) ??
    safeStr(repoObj.name, 200) ??
    "unknown/repo";
  const defaultBranch = safeStr(repoObj.default_branch, 120) ?? "main";
  const mapped = mapGithubPayload(eventType, parsed, repo);
  const now = nowIso();
  const workspaceId = "workspace";

  const payloadOut = {
    kind: mapped.kind,
    severity: mapped.severity,
    repo,
    title: mapped.title,
    detail: mapped.detail,
    link: mapped.link,
    branch: mapped.branch,
    github_event: eventType,
    delivery_id: deliveryId || null,
  };

  const insertRes = await c.env.DB.prepare(
    `INSERT OR IGNORE INTO ops_events (workspace_id, id, type, source, payload, received_at)
     VALUES (?, ?, ?, 'github', ?, ?)`,
  )
    .bind(workspaceId, eventId, mapped.kind, JSON.stringify(payloadOut), now)
    .run();

  const inserted = Number(insertRes.meta?.changes ?? 0) > 0;
  if (!inserted) {
    return c.json({ accepted: 0, duplicates: 1, id: eventId });
  }

  const shipRow = await c.env.DB.prepare(
    `INSERT INTO repo_ship_status
       (workspace_id, repo, default_branch, last_event_at, last_event_type, last_error, open_prs, failing_checks, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, MAX(0, ?), MAX(0, ?), ?)
     ON CONFLICT(workspace_id, repo) DO UPDATE SET
       default_branch = excluded.default_branch,
       last_event_at = excluded.last_event_at,
       last_event_type = excluded.last_event_type,
       last_error = CASE
         WHEN excluded.last_error IS NOT NULL THEN excluded.last_error
         WHEN ? = 'fixed' OR ? = 'merged' THEN NULL
         ELSE repo_ship_status.last_error
       END,
       open_prs = MAX(0, repo_ship_status.open_prs + ?),
       failing_checks = MAX(0, repo_ship_status.failing_checks + ?),
       updated_at = excluded.updated_at
     RETURNING *`,
  )
    .bind(
      workspaceId,
      repo,
      defaultBranch,
      now,
      eventType,
      mapped.lastError,
      mapped.openPrDelta,
      mapped.failingDelta,
      now,
      mapped.kind,
      mapped.kind,
      mapped.openPrDelta,
      mapped.failingDelta,
    )
    .first();

  await broadcast(
    c.env,
    "ops",
    { events: [{ id: eventId, type: mapped.kind, source: "github", payload: payloadOut, received_at: now }] },
    workspaceId,
  );
  if (shipRow) {
    await broadcast(c.env, "ship_update", { repo: shipRow }, workspaceId);
  }

  let transitionedCards = 0;
  if (eventType === "pull_request" && mapped.branch) {
    const branchNeedle = mapped.branch;
    const candidateRows = await c.env.DB.prepare(
      `SELECT * FROM cards
        WHERE workspace_id = ? AND status IN ('running', 'review')
          AND (revision_token = ? OR description LIKE ? ESCAPE '\\')
        LIMIT 20`,
    )
      .bind(workspaceId, branchNeedle, `%${branchNeedle.replace(/[\\%_]/g, "\\$&")}%`)
      .all<CardRow>();

    for (const card of candidateRows.results ?? []) {
      const nextStatus = mapped.prMerged
        ? "done"
        : (mapped.prAction === "opened" || mapped.prAction === "reopened") && card.status === "running"
          ? "review"
          : null;
      if (!nextStatus) continue;
      const rev = newId("rev");
      const batchRes = await c.env.DB.batch([
        c.env.DB.prepare(
          `UPDATE cards
              SET status = ?, revision_token = ?, version = version + 1,
                  lease_agent = CASE WHEN ? = 'done' THEN NULL ELSE lease_agent END,
                  lease_expires_at = CASE WHEN ? = 'done' THEN NULL ELSE lease_expires_at END,
                  updated_at = ?
            WHERE id = ? AND workspace_id = ? AND version = ?
            RETURNING *`,
        ).bind(nextStatus, rev, nextStatus, nextStatus, now, card.id, workspaceId, card.version),
        auditStmt(c.env.DB, {
          actor: "github-webhook",
          action: "card.github_transition",
          subject: card.id,
          detail: { repo, branch: branchNeedle, from: card.status, to: nextStatus, delivery_id: deliveryId || null },
          workspace_id: workspaceId,
        }),
      ]);
      const updated = (batchRes[0]?.results?.[0] ?? null) as CardRow | null;
      if (updated) {
        transitionedCards += 1;
        await broadcast(c.env, "card", updated, workspaceId);
      }
    }
  }

  return c.json({
    accepted: 1,
    duplicates: 0,
    id: eventId,
    repo,
    kind: mapped.kind,
    transitioned_cards: transitionedCards,
  });
}
