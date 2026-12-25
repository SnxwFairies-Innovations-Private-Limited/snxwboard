import type { Context } from "hono";
import type {
  AppEnv,
  CompanyFactDecisionRow,
  CompanyHealthSnapshotRow,
  CompanyKpiRow,
  CompanyWorkItemRow,
  EnterpriseCiStatus,
  EnterpriseCompanyRow,
  EnterpriseE2eStatus,
  EnterpriseFactKind,
  EnterpriseFactStatus,
  EnterpriseMasterRow,
  EnterpriseUptimeStatus,
  EnterpriseWorkPriority,
  EnterpriseWorkStatus,
  Env,
  Identity,
} from "./types";
import { auditStmt, broadcast } from "./core";
import { jsonError, newId, nowIso, readJsonObject } from "./http";

export const UPTIME_STATUSES: readonly EnterpriseUptimeStatus[] = [
  "up",
  "degraded",
  "down",
  "unknown",
];

export const CI_STATUSES: readonly EnterpriseCiStatus[] = [
  "passing",
  "failing",
  "running",
  "unknown",
];

export const WORK_STATUSES: readonly EnterpriseWorkStatus[] = [
  "todo",
  "in_progress",
  "blocked",
  "review",
  "done",
  "cancelled",
];

export const WORK_PRIORITIES: readonly EnterpriseWorkPriority[] = [
  "urgent",
  "high",
  "normal",
  "low",
];

export const E2E_STATUSES: readonly EnterpriseE2eStatus[] = [
  "pass",
  "fail",
  "running",
  "skipped",
  "not_run",
];

export const FACT_KINDS: readonly EnterpriseFactKind[] = [
  "fact",
  "owner_approval",
  "arch_rule",
  "open_question",
];

export const FACT_STATUSES: readonly EnterpriseFactStatus[] = [
  "active",
  "approved",
  "pending_owner",
  "superseded",
  "resolved",
];

const SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,119}$/;
const HTTP_URL_RE = /^https?:\/\/[^\s]+$/i;
const PERIOD_RE = /^[A-Za-z0-9._-]{1,32}$/;

export class EnterpriseError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "EnterpriseError";
  }
}

function invalid(code: string, message: string): EnterpriseError {
  return new EnterpriseError(400, code, message);
}

function requireWriter(identity: Identity): void {
  if (identity.role === "observer") {
    throw new EnterpriseError(403, "forbidden", "Observer identities are read-only");
  }
}

export function normalizeSlug(raw: unknown): string {
  if (typeof raw !== "string") throw invalid("invalid_slug", "company slug is required");
  const slug = raw.trim().toLowerCase();
  if (!SLUG_RE.test(slug)) {
    throw invalid("invalid_slug", "company slug must be lowercase letters, digits, dots, underscores, or dashes");
  }
  return slug;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], field: string, fallback?: T): T {
  if (value === undefined || value === null || value === "") {
    if (fallback !== undefined) return fallback;
    throw invalid(`invalid_${field}`, `${field} is required`);
  }
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
    throw invalid(`invalid_${field}`, `${field} must be one of: ${allowed.join(", ")}`);
  }
  return value as T;
}

function optionalInt(
  value: unknown,
  field: string,
  min = 0,
  max = 1_000_000_000,
): number | null {
  if (value === undefined || value === null || value === "") return null;
  const n = typeof value === "number" ? value : NaN;
  if (!Number.isInteger(n) || n < min || n > max) {
    throw invalid(`invalid_${field}`, `${field} must be an integer between ${min} and ${max}`);
  }
  return n;
}

function optionalFloat(
  value: unknown,
  field: string,
  min = 0,
  max = 1e12,
): number | null {
  if (value === undefined || value === null || value === "") return null;
  const n = typeof value === "number" ? value : NaN;
  if (!Number.isFinite(n) || n < min || n > max) {
    throw invalid(`invalid_${field}`, `${field} must be a number between ${min} and ${max}`);
  }
  return Math.round(n * 100) / 100;
}

function timestamp(value: unknown, field: string): string | null {
  const raw = textOrEmpty(value, field, 64);
  if (!raw) return null;
  if (!/^\d{4}-\d\d-\d\dT.*(Z|[+-]\d\d:\d\d)$/.test(raw) || !Number.isFinite(Date.parse(raw))) {
    throw invalid(`invalid_${field}`, `${field} must be an ISO timestamp with timezone`);
  }
  return new Date(raw).toISOString();
}

function optionalHttpUrl(value: unknown, field: string, max = 600): string {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") throw invalid(`invalid_${field}`, `${field} must be a string`);
  const trimmed = value.trim();
  if (!trimmed) return "";
  if (trimmed.length > max) throw invalid(`invalid_${field}`, `${field} exceeds ${max} characters`);
  if (!HTTP_URL_RE.test(trimmed)) {
    throw invalid(`invalid_${field}`, `${field} must start with https:// or http://`);
  }
  return trimmed;
}

function requiredText(value: unknown, field: string, max = 300): string {
  if (typeof value !== "string") throw invalid(`invalid_${field}`, `${field} is required`);
  const trimmed = value.trim();
  if (!trimmed) throw invalid(`invalid_${field}`, `${field} is required`);
  if (trimmed.length > max) throw invalid(`invalid_${field}`, `${field} exceeds ${max} characters`);
  return trimmed;
}

function textOrEmpty(value: unknown, field: string, max = 4000): string {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") throw invalid(`invalid_${field}`, `${field} must be a string`);
  const trimmed = value.trim();
  if (trimmed.length > max) throw invalid(`invalid_${field}`, `${field} exceeds ${max} characters`);
  return trimmed;
}

async function assertCompanyExists(env: Env, slug: string): Promise<EnterpriseCompanyRow> {
  const company = await env.DB.prepare("SELECT * FROM enterprise_companies WHERE slug = ?")
    .bind(slug)
    .first<EnterpriseCompanyRow>();
  if (!company) {
    throw new EnterpriseError(404, "company_not_found", `Unknown enterprise company: ${slug}`);
  }
  return company;
}

function normalizeMasterRow(row: EnterpriseMasterRow): EnterpriseMasterRow {
  return {
    ...row,
    http_status: row.http_status === null ? null : Number(row.http_status),
    latency_ms: row.latency_ms === null ? null : Number(row.latency_ms),
    neon_db_size_mb: row.neon_db_size_mb === null ? null : Number(row.neon_db_size_mb),
    open_prs: Number(row.open_prs ?? 0),
    active_alerts: Number(row.active_alerts ?? 0),
    total_work_items: Number(row.total_work_items ?? 0),
    open_work_items: Number(row.open_work_items ?? 0),
    blocked_work_items: Number(row.blocked_work_items ?? 0),
    e2e_failing_items: Number(row.e2e_failing_items ?? 0),
    done_work_items: Number(row.done_work_items ?? 0),
    total_facts_decisions: Number(row.total_facts_decisions ?? 0),
    open_questions_count: Number(row.open_questions_count ?? 0),
    owner_approvals_count: Number(row.owner_approvals_count ?? 0),
    active_tenants: Number(row.active_tenants ?? 0),
    active_users: Number(row.active_users ?? 0),
    mrr_inr: Number(row.mrr_inr ?? 0),
    revenue_inr: Number(row.revenue_inr ?? 0),
    db_cost_savings_inr: Number(row.db_cost_savings_inr ?? 0),
    infra_cost_inr: Number(row.infra_cost_inr ?? 0),
  };
}

export interface EnterpriseOverviewTotals {
  total_companies: number;
  healthy_count: number;
  degraded_count: number;
  down_count: number;
  unknown_count: number;
  ci_passing_count: number;
  ci_failing_count: number;
  total_open_prs: number;
  total_active_alerts: number;
  total_open_work: number;
  total_blocked_work: number;
  total_e2e_failing: number;
  total_open_questions: number;
  total_active_tenants: number;
  total_active_users: number;
  total_mrr_inr: number;
  total_revenue_inr: number;
  total_db_cost_savings_inr: number;
  total_neon_db_size_mb: number;
}

export function computeOverviewTotals(companies: EnterpriseMasterRow[]): EnterpriseOverviewTotals {
  let healthy_count = 0;
  let degraded_count = 0;
  let down_count = 0;
  let unknown_count = 0;
  let ci_passing_count = 0;
  let ci_failing_count = 0;
  let total_open_prs = 0;
  let total_active_alerts = 0;
  let total_open_work = 0;
  let total_blocked_work = 0;
  let total_e2e_failing = 0;
  let total_open_questions = 0;
  let total_active_tenants = 0;
  let total_active_users = 0;
  let total_mrr_inr = 0;
  let total_revenue_inr = 0;
  let total_db_cost_savings_inr = 0;
  let total_neon_db_size_mb = 0;

  for (const row of companies) {
    if (row.uptime_status === "up") healthy_count += 1;
    else if (row.uptime_status === "degraded") degraded_count += 1;
    else if (row.uptime_status === "down") down_count += 1;
    else unknown_count += 1;

    if (row.ci_status === "passing") ci_passing_count += 1;
    if (row.ci_status === "failing") ci_failing_count += 1;

    total_open_prs += row.open_prs;
    total_active_alerts += row.active_alerts;
    total_open_work += row.open_work_items;
    total_blocked_work += row.blocked_work_items;
    total_e2e_failing += row.e2e_failing_items;
    total_open_questions += row.open_questions_count;
    total_active_tenants += row.active_tenants;
    total_active_users += row.active_users;
    total_mrr_inr += row.mrr_inr;
    total_revenue_inr += row.revenue_inr;
    total_db_cost_savings_inr += row.db_cost_savings_inr;
    if (row.neon_db_size_mb !== null) total_neon_db_size_mb += row.neon_db_size_mb;
  }

  return {
    total_companies: companies.length,
    healthy_count,
    degraded_count,
    down_count,
    unknown_count,
    ci_passing_count,
    ci_failing_count,
    total_open_prs,
    total_active_alerts,
    total_open_work,
    total_blocked_work,
    total_e2e_failing,
    total_open_questions,
    total_active_tenants,
    total_active_users,
    total_mrr_inr: Math.round(total_mrr_inr * 100) / 100,
    total_revenue_inr: Math.round(total_revenue_inr * 100) / 100,
    total_db_cost_savings_inr: Math.round(total_db_cost_savings_inr * 100) / 100,
    total_neon_db_size_mb: Math.round(total_neon_db_size_mb * 100) / 100,
  };
}

export async function getEnterpriseOverview(
  env: Env,
  filters: { category?: string; status?: string; search?: string } = {},
) {
  const rows = await env.DB.prepare(
    "SELECT * FROM v_enterprise_master ORDER BY display_order ASC, slug ASC",
  ).all<EnterpriseMasterRow>();

  let companies = (rows.results ?? []).map(normalizeMasterRow);
  const category = filters.category?.trim().toLowerCase();
  const status = filters.status?.trim().toLowerCase();
  const search = filters.search?.trim().toLowerCase();

  if (category && category !== "all") {
    companies = companies.filter((c) => c.category.toLowerCase() === category);
  }
  if (status && status !== "all") {
    companies = companies.filter((c) => c.status.toLowerCase() === status);
  }
  if (search) {
    companies = companies.filter(
      (c) =>
        c.slug.toLowerCase().includes(search) ||
        c.name.toLowerCase().includes(search) ||
        (c.domain?.toLowerCase().includes(search) ?? false) ||
        (c.repo?.toLowerCase().includes(search) ?? false) ||
        c.entity_group.toLowerCase().includes(search),
    );
  }

  return {
    generated_at: nowIso(),
    totals: computeOverviewTotals(companies),
    companies,
  };
}

export async function getEnterpriseCompanyDetail(env: Env, rawSlug: string) {
  const slug = normalizeSlug(rawSlug);
  const company = await assertCompanyExists(env, slug);

  const [overviewRow, healthRes, workRes, factsRes, kpisRes] = await Promise.all([
    env.DB.prepare("SELECT * FROM v_enterprise_master WHERE slug = ?")
      .bind(slug)
      .first<EnterpriseMasterRow>(),
    env.DB.prepare(
      `SELECT * FROM company_health_snapshots
        WHERE company_slug = ?
        ORDER BY checked_at DESC, created_at DESC, rowid DESC
        LIMIT 30`,
    )
      .bind(slug)
      .all<CompanyHealthSnapshotRow>(),
    env.DB.prepare(
      `SELECT * FROM company_work_items
        WHERE company_slug = ?
        ORDER BY CASE status
          WHEN 'blocked' THEN 0
          WHEN 'in_progress' THEN 1
          WHEN 'review' THEN 2
          WHEN 'todo' THEN 3
          WHEN 'done' THEN 4
          ELSE 5
        END, updated_at DESC
        LIMIT 200`,
    )
      .bind(slug)
      .all<CompanyWorkItemRow>(),
    env.DB.prepare(
      `SELECT * FROM company_facts_decisions
        WHERE company_slug = ?
        ORDER BY CASE kind
          WHEN 'open_question' THEN 0
          WHEN 'owner_approval' THEN 1
          WHEN 'arch_rule' THEN 2
          ELSE 3
        END, updated_at DESC
        LIMIT 200`,
    )
      .bind(slug)
      .all<CompanyFactDecisionRow>(),
    env.DB.prepare(
      `SELECT * FROM company_kpis
        WHERE company_slug = ?
        ORDER BY updated_at DESC, rowid DESC
        LIMIT 50`,
    )
      .bind(slug)
      .all<CompanyKpiRow>(),
  ]);

  const healthHistory = healthRes.results ?? [];
  const kpis = kpisRes.results ?? [];

  return {
    company,
    overview: overviewRow ? normalizeMasterRow(overviewRow) : null,
    health_latest: healthHistory[0] ?? null,
    health_history: healthHistory,
    work_items: workRes.results ?? [],
    facts_decisions: factsRes.results ?? [],
    kpis,
    latest_kpi: kpis[0] ?? null,
  };
}

export async function recordCompanyHealth(
  env: Env,
  identity: Identity,
  rawSlug: string,
  body: Record<string, unknown>,
) {
  requireWriter(identity);
  const slug = normalizeSlug(rawSlug);
  await assertCompanyExists(env, slug);

  const uptimeStatus = oneOf(body.uptime_status, UPTIME_STATUSES, "uptime_status", "unknown");
  const httpStatus = optionalInt(body.http_status, "http_status", 100, 599);
  const latencyMs = optionalInt(body.latency_ms, "latency_ms", 0, 300_000);
  const neonDbSizeMb = optionalFloat(body.neon_db_size_mb, "neon_db_size_mb", 0, 10_000_000);
  const ciStatus = oneOf(body.ci_status, CI_STATUSES, "ci_status", "unknown");
  const openPrs = optionalInt(body.open_prs, "open_prs", 0, 10_000) ?? 0;
  const lastDeployAt = timestamp(body.last_deploy_at, "last_deploy_at");
  const lastDeploySha = textOrEmpty(body.last_deploy_sha, "last_deploy_sha", 64) || null;
  const activeAlerts = optionalInt(body.active_alerts, "active_alerts", 0, 10_000) ?? 0;
  const alertSummary = textOrEmpty(body.alert_summary, "alert_summary", 1000);
  const source = textOrEmpty(body.source, "source", 64) || "api";
  const now = nowIso();
  const checkedAt = timestamp(body.checked_at, "checked_at") ?? now;
  if (Date.parse(checkedAt) > Date.now() + 300_000) {
    throw invalid("invalid_checked_at", "Health check cannot be more than five minutes in the future");
  }
  const id = newId("hlt");

  const results = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO company_health_snapshots
         (id, company_slug, uptime_status, http_status, latency_ms, neon_db_size_mb,
          ci_status, open_prs, last_deploy_at, last_deploy_sha, active_alerts, alert_summary,
          source, checked_at, recorded_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       RETURNING *`,
    ).bind(
      id,
      slug,
      uptimeStatus,
      httpStatus,
      latencyMs,
      neonDbSizeMb,
      ciStatus,
      openPrs,
      lastDeployAt,
      lastDeploySha,
      activeAlerts,
      alertSummary,
      source,
      checkedAt,
      identity.handle,
      now,
    ),
    auditStmt(env.DB, {
      actor: identity.handle,
      action: "enterprise.health.record",
      subject: slug,
      detail: { id, uptime_status: uptimeStatus, http_status: httpStatus, ci_status: ciStatus },
    }),
  ]);

  const snapshot = results[0]?.results?.[0] as CompanyHealthSnapshotRow;
  await broadcast(env, "enterprise_update", { section: "health", company_slug: slug, id: snapshot.id });
  return { snapshot };
}

function checkExternalKey(error: unknown): never {
  if (error instanceof Error && /UNIQUE constraint failed: company_(work_items|facts_decisions).*external_key/i.test(error.message)) {
    throw new EnterpriseError(409, "key_conflict", "This external key already exists. Reload the record and retry.");
  }
  throw error;
}

export async function upsertCompanyWorkItem(
  env: Env,
  identity: Identity,
  rawSlug: string,
  body: Record<string, unknown>,
) {
  requireWriter(identity);
  const slug = normalizeSlug(rawSlug);
  await assertCompanyExists(env, slug);

  const requestedId = textOrEmpty(body.id, "id", 120) || null;
  const externalKey = textOrEmpty(body.external_key, "external_key", 160) || null;
  const now = nowIso();

  let existing: CompanyWorkItemRow | null = null;
  if (requestedId) {
    existing = await env.DB.prepare(
      "SELECT * FROM company_work_items WHERE id = ? AND company_slug = ?",
    )
      .bind(requestedId, slug)
      .first<CompanyWorkItemRow>();
    if (!existing) {
      throw new EnterpriseError(404, "work_item_not_found", `Work item not found: ${requestedId}`);
    }
  } else if (externalKey) {
    existing = await env.DB.prepare(
      "SELECT * FROM company_work_items WHERE company_slug = ? AND external_key = ?",
    )
      .bind(slug, externalKey)
      .first<CompanyWorkItemRow>();
  }

  const title =
    body.title === undefined && existing ? existing.title : requiredText(body.title, "title", 240);
  const agentOrOwner =
    body.agent_or_owner !== undefined
      ? (textOrEmpty(body.agent_or_owner, "agent_or_owner", 80) || null)
      : existing?.agent_or_owner ?? identity.handle;
  const status =
    body.status !== undefined
      ? oneOf(body.status, WORK_STATUSES, "status")
      : existing?.status ?? "todo";
  const priority =
    body.priority !== undefined
      ? oneOf(body.priority, WORK_PRIORITIES, "priority")
      : existing?.priority ?? "normal";
  const prUrl =
    body.pr_url !== undefined ? optionalHttpUrl(body.pr_url, "pr_url") : existing?.pr_url ?? "";
  const e2eStatus =
    body.e2e_status !== undefined
      ? oneOf(body.e2e_status, E2E_STATUSES, "e2e_status")
      : existing?.e2e_status ?? "not_run";
  const blockers =
    body.blockers !== undefined
      ? textOrEmpty(body.blockers, "blockers", 2000)
      : existing?.blockers ?? "";
  const resultSummary =
    body.result_summary !== undefined
      ? textOrEmpty(body.result_summary, "result_summary", 4000)
      : existing?.result_summary ?? "";

  if (existing) {
    if (externalKey && existing.external_key && existing.external_key !== externalKey) {
      throw new EnterpriseError(409, "key_conflict", "External key does not match the record");
    }
    const nextExternalKey = externalKey ?? existing.external_key;
    const results = await env.DB.batch([
      env.DB.prepare(
        `UPDATE company_work_items
            SET external_key = ?, title = ?, agent_or_owner = ?, status = ?, priority = ?,
                pr_url = ?, e2e_status = ?, blockers = ?, result_summary = ?,
                updated_by = ?, updated_at = ?
          WHERE id = ? AND company_slug = ?
          RETURNING *`,
      ).bind(
        nextExternalKey,
        title,
        agentOrOwner,
        status,
        priority,
        prUrl,
        e2eStatus,
        blockers,
        resultSummary,
        identity.handle,
        now,
        existing.id,
        slug,
      ),
      auditStmt(env.DB, {
        actor: identity.handle,
        action: "enterprise.work.update",
        subject: slug,
        detail: { id: existing.id, external_key: nextExternalKey, status, e2e_status: e2eStatus },
      }),
    ]).catch(checkExternalKey);
    const workItem = results[0]?.results?.[0] as CompanyWorkItemRow;
    await broadcast(env, "enterprise_update", { section: "work", company_slug: slug, id: workItem.id });
    return { work_item: workItem, created: false };
  }

  const id = newId("wrk");
  const results = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO company_work_items
         (id, company_slug, external_key, title, agent_or_owner, status, priority,
          pr_url, e2e_status, blockers, result_summary, updated_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       RETURNING *`,
    ).bind(
      id,
      slug,
      externalKey,
      title,
      agentOrOwner,
      status,
      priority,
      prUrl,
      e2eStatus,
      blockers,
      resultSummary,
      identity.handle,
      now,
      now,
    ),
    auditStmt(env.DB, {
      actor: identity.handle,
      action: "enterprise.work.create",
      subject: slug,
      detail: { id, external_key: externalKey, status, e2e_status: e2eStatus },
    }),
  ]).catch(checkExternalKey);
  const workItem = results[0]?.results?.[0] as CompanyWorkItemRow;
  await broadcast(env, "enterprise_update", { section: "work", company_slug: slug, id: workItem.id });
  return { work_item: workItem, created: true };
}

export async function upsertCompanyFactDecision(
  env: Env,
  identity: Identity,
  rawSlug: string,
  body: Record<string, unknown>,
) {
  requireWriter(identity);
  const slug = normalizeSlug(rawSlug);
  await assertCompanyExists(env, slug);

  const requestedId = textOrEmpty(body.id, "id", 120) || null;
  const externalKey = textOrEmpty(body.external_key, "external_key", 160) || null;
  const now = nowIso();

  let existing: CompanyFactDecisionRow | null = null;
  if (requestedId) {
    existing = await env.DB.prepare(
      "SELECT * FROM company_facts_decisions WHERE id = ? AND company_slug = ?",
    )
      .bind(requestedId, slug)
      .first<CompanyFactDecisionRow>();
    if (!existing) {
      throw new EnterpriseError(404, "fact_not_found", `Fact/decision not found: ${requestedId}`);
    }
  } else if (externalKey) {
    existing = await env.DB.prepare(
      "SELECT * FROM company_facts_decisions WHERE company_slug = ? AND external_key = ?",
    )
      .bind(slug, externalKey)
      .first<CompanyFactDecisionRow>();
  }

  const kind =
    body.kind !== undefined
      ? oneOf(body.kind, FACT_KINDS, "kind")
      : existing?.kind ?? "fact";
  const title =
    body.title === undefined && existing ? existing.title : requiredText(body.title, "title", 240);
  const detail =
    body.detail !== undefined
      ? textOrEmpty(body.detail, "detail", 4000)
      : existing?.detail ?? "";
  const defaultStatus: EnterpriseFactStatus =
    kind === "open_question" ? "pending_owner" : kind === "owner_approval" ? "approved" : "active";
  const status =
    body.status !== undefined
      ? oneOf(body.status, FACT_STATUSES, "status")
      : existing?.status ?? defaultStatus;
  if ((kind === "owner_approval" || status === "approved" || existing?.kind === "owner_approval" ||
       existing?.status === "approved") && identity.role !== "owner") {
    throw new EnterpriseError(403, "forbidden", "Only an owner can record or revise an approval");
  }
  const decidedBy = status === "approved"
    ? identity.handle
    : body.decided_by !== undefined
      ? textOrEmpty(body.decided_by, "decided_by", 80) || null
      : existing?.decided_by ?? null;
  const decidedAt =
    body.decided_at !== undefined
      ? timestamp(body.decided_at, "decided_at")
      : existing?.decided_at ?? (status === "approved" || status === "resolved" ? now : null);
  const sourceUrl =
    body.source_url !== undefined
      ? optionalHttpUrl(body.source_url, "source_url")
      : existing?.source_url ?? "";

  if (existing) {
    if (externalKey && existing.external_key && existing.external_key !== externalKey) {
      throw new EnterpriseError(409, "key_conflict", "External key does not match the record");
    }
    const nextExternalKey = externalKey ?? existing.external_key;
    const results = await env.DB.batch([
      env.DB.prepare(
        `UPDATE company_facts_decisions
            SET external_key = ?, kind = ?, title = ?, detail = ?, status = ?,
                decided_by = ?, decided_at = ?, source_url = ?, updated_by = ?, updated_at = ?
          WHERE id = ? AND company_slug = ?
            AND (? = 'owner' OR (kind <> 'owner_approval' AND status <> 'approved'))
          RETURNING *`,
      ).bind(
        nextExternalKey,
        kind,
        title,
        detail,
        status,
        decidedBy,
        decidedAt,
        sourceUrl,
        identity.handle,
        now,
        existing.id,
        slug,
        identity.role,
      ),
      auditStmt(env.DB, {
        actor: identity.handle,
        action: "enterprise.fact.update",
        subject: slug,
        detail: { id: existing.id, external_key: nextExternalKey, kind, status },
      }),
    ]).catch(checkExternalKey);
    const fact = results[0]?.results?.[0] as CompanyFactDecisionRow;
    if (!fact) throw new EnterpriseError(409, "fact_changed", "Decision changed. Reload before editing.");
    await broadcast(env, "enterprise_update", { section: "facts", company_slug: slug, id: fact.id });
    return { fact_decision: fact, created: false };
  }

  const id = newId("fct");
  const results = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO company_facts_decisions
         (id, company_slug, external_key, kind, title, detail, status,
          decided_by, decided_at, source_url, updated_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       RETURNING *`,
    ).bind(
      id,
      slug,
      externalKey,
      kind,
      title,
      detail,
      status,
      decidedBy,
      decidedAt,
      sourceUrl,
      identity.handle,
      now,
      now,
    ),
    auditStmt(env.DB, {
      actor: identity.handle,
      action: "enterprise.fact.create",
      subject: slug,
      detail: { id, external_key: externalKey, kind, status },
    }),
  ]).catch(checkExternalKey);
  const fact = results[0]?.results?.[0] as CompanyFactDecisionRow;
  await broadcast(env, "enterprise_update", { section: "facts", company_slug: slug, id: fact.id });
  return { fact_decision: fact, created: true };
}

export async function upsertCompanyKpi(
  env: Env,
  identity: Identity,
  rawSlug: string,
  body: Record<string, unknown>,
) {
  requireWriter(identity);
  const slug = normalizeSlug(rawSlug);
  await assertCompanyExists(env, slug);

  const rawPeriod = textOrEmpty(body.period, "period", 32) || "current";
  if (!PERIOD_RE.test(rawPeriod)) {
    throw invalid("invalid_period", "period must be 1-32 letters, digits, dots, dashes, or underscores (e.g. 2026-12 or current)");
  }

  const existing = await env.DB.prepare(
    "SELECT * FROM company_kpis WHERE company_slug = ? AND period = ?",
  )
    .bind(slug, rawPeriod)
    .first<CompanyKpiRow>();

  const activeTenants =
    body.active_tenants !== undefined
      ? (optionalInt(body.active_tenants, "active_tenants", 0, 100_000_000) ?? 0)
      : Number(existing?.active_tenants ?? 0);
  const activeUsers =
    body.active_users !== undefined
      ? (optionalInt(body.active_users, "active_users", 0, 1_000_000_000) ?? 0)
      : Number(existing?.active_users ?? 0);
  const mrrInr =
    body.mrr_inr !== undefined
      ? (optionalFloat(body.mrr_inr, "mrr_inr", 0, 1e12) ?? 0)
      : Number(existing?.mrr_inr ?? 0);
  const revenueInr =
    body.revenue_inr !== undefined
      ? (optionalFloat(body.revenue_inr, "revenue_inr", 0, 1e12) ?? 0)
      : Number(existing?.revenue_inr ?? 0);
  const dbCostSavingsInr =
    body.db_cost_savings_inr !== undefined
      ? (optionalFloat(body.db_cost_savings_inr, "db_cost_savings_inr", 0, 1e12) ?? 0)
      : Number(existing?.db_cost_savings_inr ?? 0);
  const infraCostInr =
    body.infra_cost_inr !== undefined
      ? (optionalFloat(body.infra_cost_inr, "infra_cost_inr", 0, 1e12) ?? 0)
      : Number(existing?.infra_cost_inr ?? 0);
  const notes =
    body.notes !== undefined
      ? textOrEmpty(body.notes, "notes", 2000)
      : existing?.notes ?? "";

  const now = nowIso();
  const id = existing?.id ?? newId("kpi");

  const results = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO company_kpis
         (id, company_slug, period, active_tenants, active_users, mrr_inr, revenue_inr,
          db_cost_savings_inr, infra_cost_inr, notes, recorded_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(company_slug, period) DO UPDATE SET
         active_tenants = excluded.active_tenants,
         active_users = excluded.active_users,
         mrr_inr = excluded.mrr_inr,
         revenue_inr = excluded.revenue_inr,
         db_cost_savings_inr = excluded.db_cost_savings_inr,
         infra_cost_inr = excluded.infra_cost_inr,
         notes = excluded.notes,
         recorded_by = excluded.recorded_by,
         updated_at = excluded.updated_at
       RETURNING *`,
    ).bind(
      id,
      slug,
      rawPeriod,
      activeTenants,
      activeUsers,
      mrrInr,
      revenueInr,
      dbCostSavingsInr,
      infraCostInr,
      notes,
      identity.handle,
      now,
      now,
    ),
    auditStmt(env.DB, {
      actor: identity.handle,
      action: "enterprise.kpi.upsert",
      subject: slug,
      detail: { id, period: rawPeriod },
    }),
  ]);

  const kpi = results[0]?.results?.[0] as CompanyKpiRow;
  await broadcast(env, "enterprise_update", { section: "kpis", company_slug: slug, id: kpi.id });
  return { kpi, created: !existing };
}

export type SheetCell = string | number | boolean;

export interface SheetTable {
  headers: string[];
  rows: SheetCell[][];
}

export interface SheetExportCompanyTab {
  slug: string;
  name: string;
  tab_name: string;
  sections: {
    health: SheetTable;
    work: SheetTable;
    facts: SheetTable;
    kpis: SheetTable;
  };
  rows: SheetCell[][];
}

export interface EnterpriseSheetExport {
  generated_at: string;
  spreadsheet_title: string;
  totals: EnterpriseOverviewTotals;
  master_tab: {
    name: string;
    headers: string[];
    rows: SheetCell[][];
  };
  company_tabs: SheetExportCompanyTab[];
}

function groupByCompany<T extends { company_slug: string }>(rows: T[]) {
  const grouped = new Map<string, T[]>();
  for (const row of rows) {
    const entries = grouped.get(row.company_slug) ?? [];
    entries.push(row);
    grouped.set(row.company_slug, entries);
  }
  return grouped;
}

export async function buildEnterpriseSheetExport(env: Env): Promise<EnterpriseSheetExport> {
  const generatedAt = nowIso();
  const [masterRes, healthRes, workRes, factsRes, kpisRes] = await env.DB.batch<unknown>([
    env.DB.prepare("SELECT * FROM v_enterprise_master ORDER BY display_order ASC, slug ASC"),
    env.DB.prepare(
      `SELECT h.* FROM enterprise_companies c JOIN company_health_snapshots h
        ON h.rowid IN (SELECT rowid FROM company_health_snapshots WHERE company_slug = c.slug
                        ORDER BY checked_at DESC, created_at DESC, rowid DESC LIMIT 15)
        ORDER BY h.company_slug, h.checked_at DESC, h.created_at DESC, h.rowid DESC`,
    ),
    env.DB.prepare(
      "SELECT * FROM company_work_items ORDER BY company_slug ASC, updated_at DESC",
    ),
    env.DB.prepare(
      "SELECT * FROM company_facts_decisions ORDER BY company_slug ASC, updated_at DESC",
    ),
    env.DB.prepare(
      "SELECT * FROM company_kpis ORDER BY company_slug ASC, updated_at DESC, rowid DESC",
    ),
  ]);

  const companies = (masterRes.results as EnterpriseMasterRow[]).map(normalizeMasterRow);
  const totals = computeOverviewTotals(companies);
  const healthBySlug = groupByCompany(healthRes.results as CompanyHealthSnapshotRow[]);
  const workBySlug = groupByCompany(workRes.results as CompanyWorkItemRow[]);
  const factsBySlug = groupByCompany(factsRes.results as CompanyFactDecisionRow[]);
  const kpisBySlug = groupByCompany(kpisRes.results as CompanyKpiRow[]);

  const masterHeaders = [
    "Slug",
    "Company",
    "Entity Group",
    "Category",
    "Status",
    "Uptime",
    "HTTP",
    "Latency (ms)",
    "Neon DB (MB)",
    "CI",
    "Open PRs",
    "Alerts",
    "Open Work",
    "Blocked Work",
    "E2E Failing",
    "Open Questions",
    "Owner Approvals",
    "Active Tenants",
    "Active Users",
    "MRR (INR)",
    "Revenue (INR)",
    "DB Savings (INR)",
    "Last Deploy",
    "Last Health Check",
    "Repo",
  ];

  const masterRows: SheetCell[][] = companies.map((c) => [
    c.slug,
    c.name,
    c.entity_group,
    c.category,
    c.status,
    c.uptime_status,
    c.http_status ?? "",
    c.latency_ms ?? "",
    c.neon_db_size_mb ?? "",
    c.ci_status,
    c.open_prs,
    c.active_alerts,
    c.open_work_items,
    c.blocked_work_items,
    c.e2e_failing_items,
    c.open_questions_count,
    c.owner_approvals_count,
    c.active_tenants,
    c.active_users,
    c.mrr_inr,
    c.revenue_inr,
    c.db_cost_savings_inr,
    c.last_deploy_at ?? "",
    c.health_checked_at ?? "",
    c.repo ?? "",
  ]);

  const companyTabs: SheetExportCompanyTab[] = companies.map((c) => {
    const healthRows: SheetCell[][] = (healthBySlug.get(c.slug) ?? []).map((h) => [
      h.checked_at,
      h.uptime_status,
      h.http_status ?? "",
      h.latency_ms ?? "",
      h.neon_db_size_mb ?? "",
      h.ci_status,
      h.open_prs,
      h.last_deploy_at ?? "",
      h.last_deploy_sha ?? "",
      h.active_alerts,
      h.alert_summary,
      h.source,
    ]);
    const healthSection: SheetTable = {
      headers: [
        "Checked At",
        "Uptime",
        "HTTP",
        "Latency (ms)",
        "Neon DB (MB)",
        "CI Status",
        "Open PRs",
        "Last Deploy",
        "Deploy SHA",
        "Active Alerts",
        "Alert Summary",
        "Source",
      ],
      rows: healthRows,
    };

    const workRows: SheetCell[][] = (workBySlug.get(c.slug) ?? []).map((w) => [
      w.external_key ?? w.id,
      w.title,
      w.agent_or_owner ?? "",
      w.status,
      w.priority,
      w.pr_url,
      w.e2e_status,
      w.blockers,
      w.result_summary,
      w.updated_at,
    ]);
    const workSection: SheetTable = {
      headers: [
        "Key / ID",
        "Task / Feature",
        "Agent / Owner",
        "Status",
        "Priority",
        "PR URL",
        "E2E",
        "Blockers",
        "Result Summary",
        "Updated At",
      ],
      rows: workRows,
    };

    const factRows: SheetCell[][] = (factsBySlug.get(c.slug) ?? []).map((f) => [
      f.external_key ?? f.id,
      f.kind,
      f.title,
      f.status,
      f.decided_by ?? "",
      f.decided_at ?? "",
      f.detail,
      f.source_url,
      f.updated_at,
    ]);
    const factsSection: SheetTable = {
      headers: [
        "Key / ID",
        "Kind",
        "Title",
        "Status",
        "Decided By",
        "Decided At",
        "Detail",
        "Source URL",
        "Updated At",
      ],
      rows: factRows,
    };

    const kpiRows: SheetCell[][] = (kpisBySlug.get(c.slug) ?? []).map((k) => [
      k.period,
      k.active_tenants,
      k.active_users,
      k.mrr_inr,
      k.revenue_inr,
      k.db_cost_savings_inr,
      k.infra_cost_inr,
      k.notes,
      k.updated_at,
    ]);
    const kpisSection: SheetTable = {
      headers: [
        "Period",
        "Active Tenants",
        "Active Users",
        "MRR (INR)",
        "Revenue (INR)",
        "DB Savings (INR)",
        "Infra Cost (INR)",
        "Notes",
        "Updated At",
      ],
      rows: kpiRows,
    };

    const gridRows: SheetCell[][] = [
      [`${c.name} (${c.slug})`, c.entity_group, c.category, c.domain ?? "", c.repo ?? "", `Synced: ${generatedAt}`],
      [],
      ["1. LIVE HEALTH & INFRA"],
      healthSection.headers,
      ...(healthRows.length > 0 ? healthRows : [["No health snapshots recorded yet"]]),
      [],
      ["2. WORK & PROGRESS"],
      workSection.headers,
      ...(workRows.length > 0 ? workRows : [["No work items recorded yet"]]),
      [],
      ["3. ULTIMATE FACTS & DECISIONS"],
      factsSection.headers,
      ...(factRows.length > 0 ? factRows : [["No facts or decisions recorded yet"]]),
      [],
      ["4. INVESTOR & BUSINESS KPIS"],
      kpisSection.headers,
      ...(kpiRows.length > 0 ? kpiRows : [["No KPIs recorded yet"]]),
    ];

    return {
      slug: c.slug,
      name: c.name,
      tab_name: c.slug,
      sections: {
        health: healthSection,
        work: workSection,
        facts: factsSection,
        kpis: kpisSection,
      },
      rows: gridRows,
    };
  });

  return {
    generated_at: generatedAt,
    spreadsheet_title: "SnxwFairies Enterprise Single Source of Truth",
    totals,
    master_tab: {
      name: "Master Overview",
      headers: masterHeaders,
      rows: masterRows,
    },
    company_tabs: companyTabs,
  };
}

function respondEnterpriseError(c: Context<AppEnv>, err: unknown): Response {
  if (err instanceof EnterpriseError) {
    return jsonError(c, err.status, err.code, err.message);
  }
  throw err;
}

export async function handleEnterpriseOverview(c: Context<AppEnv>): Promise<Response> {
  try {
    const result = await getEnterpriseOverview(c.env, {
      category: c.req.query("category"),
      status: c.req.query("status"),
      search: c.req.query("search"),
    });
    return c.json(result);
  } catch (err) {
    return respondEnterpriseError(c, err);
  }
}

export async function handleEnterpriseCompanyDetail(c: Context<AppEnv>): Promise<Response> {
  try {
    const slug = c.req.param("slug") ?? "";
    const result = await getEnterpriseCompanyDetail(c.env, slug);
    return c.json(result);
  } catch (err) {
    return respondEnterpriseError(c, err);
  }
}

export async function handleRecordEnterpriseHealth(c: Context<AppEnv>): Promise<Response> {
  const parsed = await readJsonObject(c);
  if (!parsed.ok) return parsed.response;
  try {
    const slug = c.req.param("slug") ?? "";
    const result = await recordCompanyHealth(c.env, c.get("identity"), slug, parsed.value);
    return c.json(result);
  } catch (err) {
    return respondEnterpriseError(c, err);
  }
}

export async function handleUpsertEnterpriseWork(c: Context<AppEnv>): Promise<Response> {
  const parsed = await readJsonObject(c);
  if (!parsed.ok) return parsed.response;
  try {
    const slug = c.req.param("slug") ?? "";
    const result = await upsertCompanyWorkItem(c.env, c.get("identity"), slug, parsed.value);
    return c.json(result);
  } catch (err) {
    return respondEnterpriseError(c, err);
  }
}

export async function handleUpsertEnterpriseFact(c: Context<AppEnv>): Promise<Response> {
  const parsed = await readJsonObject(c);
  if (!parsed.ok) return parsed.response;
  try {
    const slug = c.req.param("slug") ?? "";
    const result = await upsertCompanyFactDecision(c.env, c.get("identity"), slug, parsed.value);
    return c.json(result);
  } catch (err) {
    return respondEnterpriseError(c, err);
  }
}

export async function handleUpsertEnterpriseKpi(c: Context<AppEnv>): Promise<Response> {
  const parsed = await readJsonObject(c);
  if (!parsed.ok) return parsed.response;
  try {
    const slug = c.req.param("slug") ?? "";
    const result = await upsertCompanyKpi(c.env, c.get("identity"), slug, parsed.value);
    return c.json(result);
  } catch (err) {
    return respondEnterpriseError(c, err);
  }
}

export async function handleEnterpriseSheetExport(c: Context<AppEnv>): Promise<Response> {
  try {
    const result = await buildEnterpriseSheetExport(c.env);
    return c.json(result);
  } catch (err) {
    return respondEnterpriseError(c, err);
  }
}
