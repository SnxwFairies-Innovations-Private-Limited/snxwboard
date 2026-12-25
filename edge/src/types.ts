import type { D1Database, DurableObjectNamespace, R2Bucket } from "@cloudflare/workers-types";

export type Role = "owner" | "admin" | "builder" | "observer";

export type BoardView = "full" | "company" | "mine";

export interface Identity {
  id: string;
  handle: string;
  email: string | null;
  role: Role;
  machine_id: string | null;
  board_view: BoardView;
  person: string | null;
}

export interface Env {
  DB: D1Database;
  WORKSPACE_HUB: DurableObjectNamespace;
  OPS_INGEST_SECRET?: string;
  GITHUB_WEBHOOK_SECRET?: string;
  SANDBOX_DISPATCH_URL?: string;
  SANDBOX_DISPATCH_SECRET?: string;
  SANDBOX_CALLBACK_URL?: string;
  CF_ACCESS_TEAM_DOMAIN?: string;
  CF_ACCESS_AUD?: string;
  WORKSPACE_ID?: string;
  HEARTBEAT_MS?: string;
  CORS_ALLOWED_ORIGINS?: string;
  MAX_NEEDS_YOU?: string;
  RATE_LIMIT_PER_MIN?: string;
  SNXWBOX_ENV?: string;
  APP_ENV?: string;
  SANDBOX_MODE?: string;
  SNXWBOX_RESET_TOKEN?: string;
  SNXWBOX_BUCKET?: R2Bucket;
}

interface AppVars {
  identity: Identity;
}

export type AppEnv = {
  Bindings: Env;
  Variables: AppVars;
};

export interface MessageRow {
  seq: number;
  id: string;
  thread_id: string | null;
  card_id: string | null;
  from_handle: string;
  to_handle: string;
  command: string | null;
  body: string;
  status: "unread" | "claimed" | "done";
  created_at: string;
  updated_at: string;
}

export type CardPriority = "urgent" | "high" | "medium" | "low";

export const CARD_PRIORITIES: readonly CardPriority[] = [
  "urgent",
  "high",
  "medium",
  "low",
];

export interface CardRow {
  id: string;
  title: string;
  description: string | null;
  status: CardStatus;
  assignee: string | null;
  lease_agent: string | null;
  lease_expires_at: string | null;
  snoozed_until: string | null;
  revision_token: string;
  version: number;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  blocked_by?: string[];
  project_id?: string | null;
  priority?: CardPriority;
  labels?: string;
  due_date?: string | null;
  estimated_minutes?: number | null;
}

export interface OpsEventRow {
  seq: number;
  id: string;
  type: string;
  source: string | null;
  payload: string;
  received_at: string;
}

export interface OpsDigestRow {
  id: string;
  date: string;
  title: string;
  summary: string;
  items_json: string;
  source: string | null;
  created_at: string;
  updated_at: string;
}

export interface RepoShipStatusRow {
  repo: string;
  product: string | null;
  deploy_target: string | null;
  default_branch: string;
  last_event_at: string | null;
  last_event_type: string | null;
  last_error: string | null;
  open_prs: number;
  failing_checks: number;
  metadata_json: string;
  updated_at: string;
}

export interface ProjectRow {
  id: string;
  slug: string;
  name: string;
  repo: string | null;
  description: string | null;
  status: "active" | "paused" | "archived";
  color: string;
  target_date: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface NoteRow {
  id: string;
  project_id: string | null;
  card_id: string | null;
  title: string;
  body: string;
  tags: string;
  pinned: number;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface TemplateRow {
  id: string;
  name: string;
  description: string;
  default_status: "triage" | "todo" | "ready";
  default_priority: CardPriority;
  default_labels: string;
  checklist_json: string;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface WorkLogRow {
  id: string;
  card_id: string | null;
  project_id: string | null;
  actor: string;
  started_at: string;
  ended_at: string | null;
  duration_sec: number;
  note: string | null;
  created_at: string;
}

export interface CompanyRow {
  id: string;
  name: string;
  full_name: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface TaskPersonRow {
  name: string;
  created_by: string | null;
  created_at: string;
}

export interface CompanyTaskRow {
  id: string;
  title: string;
  company_id: string | null;
  category: string;
  kind: "work" | "test";
  link: string;
  owner: string | null;
  stage: "todo" | "doing" | "blocked" | "review" | "done";
  priority: "high" | "normal" | "low";
  due_date: string | null;
  due_day: number | null;
  repeat_rule: "none" | "weekly" | "monthly" | "quarterly" | "yearly" | "tds" | "tds_return";
  note: string;
  proof: string;
  steps: string;
  last_update: string | null;
  last_update_by: string | null;
  last_update_at: string | null;
  done_at: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

export interface CompanyTaskUpdateRow {
  id: string;
  task_id: string;
  actor: string;
  body: string;
  created_at: string;
}

export interface AuditEventRow {
  seq: number;
  id: string;
  actor: string;
  action: string;
  subject: string | null;
  detail: string;
  created_at: string;
}

export type CardStatus =
  | "triage"
  | "todo"
  | "ready"
  | "running"
  | "blocked"
  | "review"
  | "done";

export interface StandardRow {
  id: string;
  title: string;
  body: string;
  tags: string;
  status: "active" | "archived";
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface ScheduleRow {
  id: string;
  name: string | null;
  cron: string;
  from_handle: string;
  to_handle: string;
  command: string | null;
  body: string;
  enabled: number;
  next_run_at: string | null;
  last_run_at: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export type PresenceStatus = "online" | "running" | "waiting_for_you" | "offline";

export interface PresenceRow {
  handle: string;
  machine_id: string;
  status: PresenceStatus;
  repo: string | null;
  branch: string | null;
  active_card_id: string | null;
  updated_at: string;
  stale?: boolean;
}

export const CARD_STATUSES: readonly CardStatus[] = [
  "triage",
  "todo",
  "ready",
  "running",
  "blocked",
  "review",
  "done",
];

export const PRESENCE_STATUSES: readonly PresenceStatus[] = [
  "online",
  "running",
  "waiting_for_you",
  "offline",
];

export type SandboxTier = "lite" | "standard" | "heavy";

export const SANDBOX_TIERS_LIST: readonly SandboxTier[] = ["lite", "standard", "heavy"];

export type SandboxRunStatus =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "stopped"
  | "timed_out";

export interface SandboxRunRow {
  id: string;
  card_id: string;
  actor: string;
  agent: string;
  repo: string | null;
  branch: string | null;
  tier: SandboxTier;
  vcpu: number;
  memory_mib: number;
  disk_mb: number;
  max_duration_sec: number;
  status: SandboxRunStatus;
  sandbox_id: string | null;
  prompt: string;
  summary: string | null;
  diff_excerpt: string | null;
  exit_code: number | null;
  error: string | null;
  started_at: string;
  finished_at: string | null;
  updated_at: string;
}

export const ROLES: readonly Role[] = ["owner", "admin", "builder", "observer"];

export type EnterpriseCompanyStatus = "active" | "staging" | "paused" | "archived";
export type EnterpriseUptimeStatus = "up" | "degraded" | "down" | "unknown";
export type EnterpriseCiStatus = "passing" | "failing" | "running" | "unknown";
export type EnterpriseWorkStatus = "todo" | "in_progress" | "blocked" | "review" | "done" | "cancelled";
export type EnterpriseWorkPriority = "urgent" | "high" | "normal" | "low";
export type EnterpriseE2eStatus = "pass" | "fail" | "running" | "skipped" | "not_run";
export type EnterpriseFactKind = "fact" | "owner_approval" | "arch_rule" | "open_question";
export type EnterpriseFactStatus = "active" | "approved" | "pending_owner" | "superseded" | "resolved";

export interface EnterpriseCompanyRow {
  slug: string;
  name: string;
  domain: string | null;
  repo: string | null;
  health_url: string | null;
  category: string;
  entity_group: string;
  owner: string | null;
  status: EnterpriseCompanyStatus;
  neon_project_id: string | null;
  display_order: number;
  created_at: string;
  updated_at: string;
}

export interface CompanyHealthSnapshotRow {
  id: string;
  company_slug: string;
  uptime_status: EnterpriseUptimeStatus;
  http_status: number | null;
  latency_ms: number | null;
  neon_db_size_mb: number | null;
  ci_status: EnterpriseCiStatus;
  open_prs: number;
  last_deploy_at: string | null;
  last_deploy_sha: string | null;
  active_alerts: number;
  alert_summary: string;
  source: string;
  checked_at: string;
  recorded_by: string | null;
  created_at: string;
}

export interface CompanyWorkItemRow {
  id: string;
  company_slug: string;
  external_key: string | null;
  title: string;
  agent_or_owner: string | null;
  status: EnterpriseWorkStatus;
  priority: EnterpriseWorkPriority;
  pr_url: string;
  e2e_status: EnterpriseE2eStatus;
  blockers: string;
  result_summary: string;
  updated_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface CompanyFactDecisionRow {
  id: string;
  company_slug: string;
  external_key: string | null;
  kind: EnterpriseFactKind;
  title: string;
  detail: string;
  status: EnterpriseFactStatus;
  decided_by: string | null;
  decided_at: string | null;
  source_url: string;
  updated_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface CompanyKpiRow {
  id: string;
  company_slug: string;
  period: string;
  active_tenants: number;
  active_users: number;
  mrr_inr: number;
  revenue_inr: number;
  db_cost_savings_inr: number;
  infra_cost_inr: number;
  notes: string;
  recorded_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface EnterpriseMasterRow {
  slug: string;
  name: string;
  domain: string | null;
  repo: string | null;
  health_url: string | null;
  category: string;
  entity_group: string;
  owner: string | null;
  status: EnterpriseCompanyStatus;
  neon_project_id: string | null;
  display_order: number;
  uptime_status: EnterpriseUptimeStatus;
  http_status: number | null;
  latency_ms: number | null;
  neon_db_size_mb: number | null;
  ci_status: EnterpriseCiStatus;
  open_prs: number;
  last_deploy_at: string | null;
  last_deploy_sha: string | null;
  active_alerts: number;
  alert_summary: string;
  health_checked_at: string | null;
  total_work_items: number;
  open_work_items: number;
  blocked_work_items: number;
  e2e_failing_items: number;
  done_work_items: number;
  latest_work_updated_at: string | null;
  total_facts_decisions: number;
  open_questions_count: number;
  owner_approvals_count: number;
  kpi_period: string | null;
  active_tenants: number;
  active_users: number;
  mrr_inr: number;
  revenue_inr: number;
  db_cost_savings_inr: number;
  infra_cost_inr: number;
  kpi_updated_at: string | null;
}
