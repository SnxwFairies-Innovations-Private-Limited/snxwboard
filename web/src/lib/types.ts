export type EdgeRole = 'owner' | 'admin' | 'builder' | 'observer';

export type EdgeCardStatus =
  | 'triage'
  | 'todo'
  | 'ready'
  | 'running'
  | 'blocked'
  | 'review'
  | 'done';

export type CardPriority = 'urgent' | 'high' | 'medium' | 'low';

export type BoardColumnStatus = 'ready' | 'running' | 'blocked' | 'needs_you' | 'shipped';

export type ReviewerVerdict = 'approved' | 'changes_requested' | 'warning' | 'pending';

export type DecisionAction = 'approve' | 'revise' | 'revert';

export type AgentPresenceStatus = 'online' | 'running' | 'waiting' | 'offline';

export type EdgePresenceStatus = 'online' | 'running' | 'waiting_for_you' | 'offline';

export type EdgeMessageStatus = 'unread' | 'claimed' | 'done';

export type SlashCommand = '/build' | '/review' | '/test' | '/ship';

export type AuthMode = 'bearer' | 'cloudflare_access';

export type SurfaceTab =
  | 'inbox'
  | 'enterprise'
  | 'tasks'
  | 'ops'
  | 'factory'
  | 'ship'
  | 'board'
  | 'projects'
  | 'graph'
  | 'workspace'
  | 'fleet'
  | 'standards';

export type ThemeMode = 'dark' | 'light';

export type StreamStatus =
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'auth_required'
  | 'auth_error'
  | 'closed';

export type AppStreamStatus = StreamStatus | 'demo';

export interface EdgeCardRecord {
  id: string;
  title: string;
  description: string | null;
  status: EdgeCardStatus;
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
  labels?: string | string[];
  due_date?: string | null;
  estimated_minutes?: number | null;
}

export interface WipCapState {
  active_needs_you: number;
  max_needs_you: number;
  paused: boolean;
}

export interface EdgePresenceRecord {
  handle: string;
  machine_id: string;
  status: EdgePresenceStatus;
  repo: string | null;
  branch: string | null;
  active_card_id: string | null;
  updated_at: string;
  stale?: boolean;
}

export interface EdgeStandardRecord {
  id: string;
  title: string;
  body: string;
  tags: string;
  status: 'active' | 'archived';
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface EdgeScheduleRecord {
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

export interface EdgeMessageRecord {
  seq: number;
  id: string;
  thread_id: string | null;
  card_id: string | null;
  from_handle: string;
  to_handle: string;
  command: string | null;
  body: string;
  status: EdgeMessageStatus;
  created_at: string;
  updated_at?: string;
}

export interface EdgePostMessageResponse {
  seq: number;
  id: string;
  status: EdgeMessageStatus;
}

export interface EdgeDecisionResponse {
  card: EdgeCardRecord;
  message?: EdgePostMessageResponse;
  standard?: EdgeStandardRecord;
}

export interface AgentRun {
  id: string;
  handle: string;
  status: 'running' | 'completed' | 'failed' | 'queued';
  duration_sec?: number;
  summary: string;
  started_at: string;
  finished_at?: string;
}

export interface Card {
  id: string;
  title: string;
  repo: string;
  branch: string;
  status: BoardColumnStatus;
  edge_status: EdgeCardStatus;
  assignee_handle: string;
  lease_agent: string | null;
  lease_expires_at: string | null;
  snoozed_until: string | null;
  blocked_by: string[];
  project_id?: string | null;
  priority?: CardPriority;
  labels?: string[];
  due_date?: string | null;
  estimated_minutes?: number | null;
  version: number;
  created_by: string | null;
  reviewer_handle?: string;
  reviewer_verdict: ReviewerVerdict;
  reviewer_notes?: string;
  summary: string;
  diff?: string;
  files_changed?: number;
  additions?: number;
  deletions?: number;
  agent_runs: AgentRun[];
  created_at: string;
  updated_at: string;
}

export interface CreateCardPayload {
  title: string;
  summary?: string;
  status?: BoardColumnStatus | EdgeCardStatus;
  assignee_handle?: string;
  lease_agent?: string;
  repo?: string;
  branch?: string;
  project_id?: string | null;
  priority?: CardPriority;
  labels?: string[];
  due_date?: string | null;
  estimated_minutes?: number | null;
  blocked_by?: string[];
}

export interface PatchCardPayload {
  title?: string;
  description?: string | null;
  status?: BoardColumnStatus | EdgeCardStatus;
  assignee?: string | null;
  project_id?: string | null;
  priority?: CardPriority;
  labels?: string[];
  due_date?: string | null;
  estimated_minutes?: number | null;
  version?: number;
}

export interface DecisionPayload {
  action: DecisionAction;
  feedback?: string;
  promote_to_standard?: boolean;
  standard_title?: string;
}

export interface DecisionResponse {
  card: Card;
  decision: DecisionAction;
  message?: EdgePostMessageResponse;
  promoted_standard?: Standard;
}

export interface ThreadMessage {
  id: string;
  seq?: number;
  thread_id?: string;
  card_id?: string;
  from_handle: string;
  to_handle: string;
  command?: SlashCommand | string;
  body: string;
  status?: EdgeMessageStatus;
  created_at: string;
}

export interface CreateMessagePayload {
  thread_id?: string;
  card_id?: string;
  from_handle: string;
  to_handle: string;
  command?: SlashCommand | string;
  body: string;
}

export interface PublishPresencePayload {
  handle?: string;
  machine_id: string;
  status: EdgePresenceStatus;
  repo?: string;
  branch?: string;
  active_card_id?: string;
}

export interface PresenceNode {
  id: string;
  machine_name: string;
  handle: string;
  role: EdgeRole;
  status: AgentPresenceStatus;
  stale: boolean;
  active_branch?: string;
  active_repo?: string;
  current_card_id?: string;
  last_seen_at: string;
}

export interface Standard {
  id: string;
  uri: string;
  title: string;
  category: string;
  tags: string[];
  status: 'active' | 'archived';
  body: string;
  source_card_id?: string;
  created_by: string;
  updated_at: string;
}

export interface CreateStandardPayload {
  title: string;
  body: string;
  category?: string;
  tags?: string[];
  source_card_id?: string;
}

export interface Schedule {
  id: string;
  name: string;
  cron: string;
  from_handle?: string;
  to_handle: string;
  command?: SlashCommand | string;
  body: string;
  enabled: boolean;
  next_run_at?: string;
  last_run_at?: string;
}

export interface CreateSchedulePayload {
  name?: string;
  cron: string;
  from_handle?: string;
  to_handle: string;
  command?: SlashCommand | string;
  body: string;
}

export interface ConnectionConfig {
  apiUrl: string;
  authMode: AuthMode;
  ownerHandle: string;
  localDaemonUrl: string;
  demoMode: boolean;
}

export interface SSEEvent {
  id?: string;
  event: 'message' | 'presence' | 'card' | 'ops' | string;
  data: string;
}

export interface ParsedQuickCapture {
  raw: string;
  toHandle: string;
  command?: SlashCommand;
  body: string;
  isCardCreation: boolean;
}

export interface OpsEvent {
  seq: number;
  id: string;
  type: string;
  kind: string;
  severity: string;
  repo: string | null;
  title: string;
  detail: string | null;
  link: string | null;
  resolves: string | null;
  source: string | null;
  received_at: string;
  resolved: boolean;
  payload: unknown;
}

export interface OpsDigest {
  id: string;
  date: string;
  title: string;
  summary: string;
  items: unknown[];
  source: string | null;
  created_at: string;
  updated_at: string;
}

export interface FactoryStageSummary {
  id: 'agent' | 'landing' | 'gate' | 'merge' | 'postmerge' | 'verdict';
  label: string;
  hint: string;
  kinds: string[];
  count: number;
  last: {
    id: string;
    kind: string;
    title: string;
    repo: string | null;
    received_at: string;
  } | null;
}

export interface FactoryRepoThroughput {
  repo: string;
  count: number;
  last_at: string;
  last_kind: string;
  last_title: string;
}

export interface FactorySummary {
  window_hours: number;
  stages: FactoryStageSummary[];
  merges_per_hour: number;
  queue: {
    needs_you: number;
    blocked: number;
    total: number;
  };
  break_fix_ratio: number | null;
  repos: FactoryRepoThroughput[];
  considered: number;
  has_machine_data: boolean;
}

export type ShipRepoState = 'ok' | 'stale' | 'never-synced' | 'error';

export interface ShipRepoStatus {
  repo: string;
  product: string | null;
  deploy_target: string | null;
  default_branch: string;
  last_commit_sha: string | null;
  last_commit_msg: string | null;
  last_deploy_status: string | null;
  last_event_at: string | null;
  last_event_type?: string | null;
  last_error: string | null;
  open_prs: number;
  failing_checks: number;
  state: ShipRepoState;
  age_minutes: number | null;
  metadata?: unknown;
  updated_at: string;
}

export interface ShipStatusCounts {
  total: number;
  ok: number;
  stale: number;
  never_synced: number;
  error: number;
}

export interface ShipStatusResponse {
  repos: ShipRepoStatus[];
  counts: ShipStatusCounts;
}

export interface UpsertShipRepoPayload {
  repo: string;
  product?: string;
  deploy_target?: string;
  default_branch?: string;
  open_prs?: number;
  failing_checks?: number;
  last_error?: string | null;
}

export type ProjectStatus = 'active' | 'paused' | 'archived';

export interface ProjectCounts {
  total: number;
  done: number;
  running: number;
  blocked: number;
  review: number;
}

export interface Project {
  id: string;
  slug: string;
  name: string;
  repo: string | null;
  description: string | null;
  status: ProjectStatus;
  color: string;
  target_date: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
  counts: ProjectCounts;
}

export interface CreateProjectPayload {
  name: string;
  slug?: string;
  repo?: string;
  description?: string;
  status?: ProjectStatus;
  color?: string;
  target_date?: string;
}

export interface UpdateProjectPayload {
  name?: string;
  repo?: string | null;
  description?: string | null;
  status?: ProjectStatus;
  color?: string;
  target_date?: string | null;
}

export interface Note {
  id: string;
  project_id: string | null;
  card_id: string | null;
  title: string;
  body: string;
  tags_list: string[];
  pinned: boolean;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface CreateNotePayload {
  title: string;
  body?: string;
  project_id?: string | null;
  card_id?: string | null;
  tags?: string[];
  pinned?: boolean;
}

export interface UpdateNotePayload {
  title?: string;
  body?: string;
  project_id?: string | null;
  card_id?: string | null;
  tags?: string[];
  pinned?: boolean;
}

export interface ClipNotePayload {
  url: string;
  project_id?: string | null;
  card_id?: string | null;
  tags?: string[];
  pinned?: boolean;
}

export interface ClipNoteResponse {
  note: Note;
  extracted: {
    url: string;
    title: string;
    authors: string[];
    published_at: string | null;
    chars: number;
  };
}

export type SandboxTier = 'lite' | 'standard' | 'heavy';

export type SandboxAgent = 'opencode' | 'claude' | 'codex';

export type SandboxRunStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'failed'
  | 'stopped'
  | 'timed_out';

export interface SandboxRun {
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

export interface DispatchSandboxPayload {
  tier?: SandboxTier;
  agent?: SandboxAgent;
  repo?: string;
  branch?: string;
  prompt?: string;
  max_duration_sec?: number;
  override_wip?: boolean;
}

export interface DispatchSandboxResponse {
  run: SandboxRun;
  card: Card;
}

export interface StopSandboxResponse {
  run: SandboxRun;
  card: Card | null;
}

export interface CardTemplate {
  id: string;
  name: string;
  description: string;
  default_status: 'triage' | 'todo' | 'ready';
  default_priority: CardPriority;
  labels: string[];
  checklist: string[];
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface CreateTemplatePayload {
  name: string;
  description?: string;
  default_status?: 'triage' | 'todo' | 'ready';
  default_priority?: CardPriority;
  default_labels?: string[];
  checklist?: string[];
}

export interface WorkLog {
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

export interface CreateWorkLogPayload {
  card_id?: string | null;
  project_id?: string | null;
  started_at?: string;
  ended_at?: string;
  duration_sec: number;
  note?: string;
}

export interface StandupCardRef {
  id: string;
  title: string;
  assignee: string | null;
  lease_agent?: string | null;
  updated_at: string;
}

export interface StandupSummary {
  window_hours: number;
  generated_at: string;
  shipped: StandupCardRef[];
  in_flight: StandupCardRef[];
  needs_you: StandupCardRef[];
  blocked: StandupCardRef[];
  merges: number;
  incidents: number;
  logged_seconds: number;
  markdown: string;
}

export interface WorkspaceSearchResults {
  cards: Array<{ id: string; title: string; status: string; assignee: string | null }>;
  ops_events: Array<{ seq: number; id: string; type: string; received_at: string }>;
  projects: Array<{ id: string; slug: string; name: string; repo: string | null; status: string }>;
  notes: Array<{ id: string; title: string; pinned: number | boolean; updated_at: string }>;
  standards: Array<{ id: string; title: string; status: string }>;
  messages: Array<{ seq: number; id: string; from_handle: string; to_handle: string; body: string }>;
}

export interface AuditEvent {
  seq: number;
  id: string;
  actor: string;
  action: string;
  subject: string | null;
  detail: string | null;
  created_at: string;
}

export type EnterpriseUptimeStatus = 'up' | 'degraded' | 'down' | 'unknown';
export type EnterpriseCiStatus = 'passing' | 'failing' | 'running' | 'unknown';
export type EnterpriseWorkStatus = 'todo' | 'in_progress' | 'blocked' | 'review' | 'done' | 'cancelled';
export type EnterpriseWorkPriority = 'urgent' | 'high' | 'normal' | 'low';
export type EnterpriseE2eStatus = 'pass' | 'fail' | 'running' | 'skipped' | 'not_run';
export type EnterpriseFactKind = 'fact' | 'owner_approval' | 'arch_rule' | 'open_question';
export type EnterpriseFactStatus = 'active' | 'approved' | 'pending_owner' | 'superseded' | 'resolved';

export interface EnterpriseCompany {
  slug: string;
  name: string;
  domain: string | null;
  repo: string | null;
  health_url: string | null;
  category: string;
  entity_group: string;
  owner: string | null;
  status: 'active' | 'staging' | 'paused' | 'archived';
  neon_project_id: string | null;
  display_order: number;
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
  status: 'active' | 'staging' | 'paused' | 'archived';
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

export interface EnterpriseOverviewResponse {
  generated_at: string;
  totals: EnterpriseOverviewTotals;
  companies: EnterpriseMasterRow[];
}

export interface EnterpriseHealthSnapshot {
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

export interface EnterpriseWorkItem {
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

export interface EnterpriseFactDecision {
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

export interface EnterpriseKpi {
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

export interface EnterpriseCompanyDetail {
  company: EnterpriseCompany;
  overview: EnterpriseMasterRow | null;
  health_latest: EnterpriseHealthSnapshot | null;
  health_history: EnterpriseHealthSnapshot[];
  work_items: EnterpriseWorkItem[];
  facts_decisions: EnterpriseFactDecision[];
  kpis: EnterpriseKpi[];
  latest_kpi: EnterpriseKpi | null;
}

export interface RecordEnterpriseHealthPayload {
  uptime_status: EnterpriseUptimeStatus;
  http_status?: number | null;
  latency_ms?: number | null;
  neon_db_size_mb?: number | null;
  ci_status?: EnterpriseCiStatus;
  open_prs?: number;
  last_deploy_at?: string | null;
  last_deploy_sha?: string | null;
  active_alerts?: number;
  alert_summary?: string;
  source?: string;
}

export interface UpsertEnterpriseWorkPayload {
  id?: string;
  external_key?: string;
  title: string;
  agent_or_owner?: string | null;
  status?: EnterpriseWorkStatus;
  priority?: EnterpriseWorkPriority;
  pr_url?: string;
  e2e_status?: EnterpriseE2eStatus;
  blockers?: string;
  result_summary?: string;
}

export interface UpsertEnterpriseFactPayload {
  id?: string;
  external_key?: string;
  kind?: EnterpriseFactKind;
  title: string;
  detail?: string;
  status?: EnterpriseFactStatus;
  decided_by?: string | null;
  decided_at?: string | null;
  source_url?: string;
}

export interface UpsertEnterpriseKpiPayload {
  period?: string;
  active_tenants?: number;
  active_users?: number;
  mrr_inr?: number;
  revenue_inr?: number;
  db_cost_savings_inr?: number;
  infra_cost_inr?: number;
  notes?: string;
}

export interface EnterpriseSheetExport {
  generated_at: string;
  spreadsheet_title: string;
  totals: EnterpriseOverviewTotals;
  master_tab: {
    name: string;
    headers: string[];
    rows: Array<Array<string | number | boolean>>;
  };
  company_tabs: Array<{
    slug: string;
    name: string;
    tab_name: string;
    sections: {
      health: { headers: string[]; rows: Array<Array<string | number | boolean>> };
      work: { headers: string[]; rows: Array<Array<string | number | boolean>> };
      facts: { headers: string[]; rows: Array<Array<string | number | boolean>> };
      kpis: { headers: string[]; rows: Array<Array<string | number | boolean>> };
    };
    rows: Array<Array<string | number | boolean>>;
  }>;
}
