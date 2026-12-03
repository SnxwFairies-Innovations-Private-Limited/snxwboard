export type EdgeRole = 'owner' | 'admin' | 'builder' | 'observer';

export type EdgeCardStatus =
  | 'triage'
  | 'todo'
  | 'ready'
  | 'running'
  | 'blocked'
  | 'review'
  | 'done';

export type BoardColumnStatus = 'ready' | 'running' | 'blocked' | 'needs_you' | 'shipped';

export type ReviewerVerdict = 'approved' | 'changes_requested' | 'warning' | 'pending';

export type DecisionAction = 'approve' | 'revise' | 'revert';

export type AgentPresenceStatus = 'online' | 'running' | 'waiting' | 'offline';

export type EdgePresenceStatus = 'online' | 'running' | 'waiting_for_you' | 'offline';

export type EdgeMessageStatus = 'unread' | 'claimed' | 'done';

export type SlashCommand = '/build' | '/review' | '/test' | '/ship';

export type AuthMode = 'bearer' | 'cloudflare_access';

export type SurfaceTab = 'inbox' | 'board' | 'fleet' | 'standards';

export type ThemeMode = 'dark' | 'light';

export type StreamStatus = 'connecting' | 'connected' | 'reconnecting' | 'auth_error' | 'closed';

export type AppStreamStatus = StreamStatus | 'demo';

/** Exact shape returned by edge/src/index.ts and WorkspaceHub card broadcasts. */
export interface EdgeCardRecord {
  id: string;
  title: string;
  description: string | null;
  status: EdgeCardStatus;
  assignee: string | null;
  lease_agent: string | null;
  lease_expires_at: string | null;
  revision_token: string;
  version: number;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

/** Exact shape returned by GET/POST /v1/presence and presence SSE frames. */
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

/** Exact shape returned by GET/POST /v1/standards and decision standard promotion. */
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

/** Exact shape returned by GET/POST /v1/schedules. */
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

/** Exact shape emitted by WorkspaceHub SSE `event: message` frames. */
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

/** Exact shape returned by POST /v1/messages. */
export interface EdgePostMessageResponse {
  seq: number;
  id: string;
  status: EdgeMessageStatus;
}

/** Exact shape returned by POST /v1/cards/:id/decision. */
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

/** Persisted non-secret connection settings (bearer token is kept out of localStorage and HTML). */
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
