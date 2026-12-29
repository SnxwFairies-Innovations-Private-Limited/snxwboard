import { redactSecret, sanitizeApiBaseUrl } from './security';
import type {
  Company,
  CompanyTask,
  CompanyTaskBackup,
  CompanyTaskBoard,
  CompanyTaskChange,
  CompanyTaskFields,
  CompanyTaskPresetsPayload,
  CompanyTasksApi,
  CompanyTaskUpdate,
} from './companyTasks';
import type { Me, SignInInvite, TeamAccess, TeamAccessResult, TeamApi, TeamMember } from './team';
import type {
  AgentPresenceStatus,
  AppStreamStatus,
  AuditEvent,
  AuthMe,
  AuthMode,
  BoardColumnStatus,
  Card,
  CardPriority,
  CardTemplate,
  ClipNotePayload,
  ClipNoteResponse,
  CreateCardPayload,
  CreateMessagePayload,
  CreateNotePayload,
  CreateProjectPayload,
  CreateSchedulePayload,
  CreateStandardPayload,
  CreateTemplatePayload,
  CreateWorkLogPayload,
  DecisionPayload,
  DeviceAuthInfo,
  DeviceRecord,
  DecisionResponse,
  DispatchSandboxPayload,
  DispatchSandboxResponse,
  EdgeCardRecord,
  EdgeCardStatus,
  EdgeDecisionResponse,
  EdgeMessageRecord,
  EdgePostMessageResponse,
  EdgePresenceRecord,
  EdgePresenceStatus,
  EdgeRole,
  EdgeScheduleRecord,
  EdgeStandardRecord,
  FactorySummary,
  Note,
  OpsDigest,
  OpsEvent,
  PatchCardPayload,
  PresenceNode,
  Project,
  PublishPresencePayload,
  ReviewerVerdict,
  SandboxRun,
  Schedule,
  ShipRepoStatus,
  ShipStatusResponse,
  SSEEvent,
  Standard,
  StandupSummary,
  StopSandboxResponse,
  StreamStatus,
  ThreadMessage,
  UpdateNotePayload,
  UpdateProjectPayload,
  UpsertShipRepoPayload,
  WipCapState,
  WorkLog,
  WorkspaceSearchResults,
} from './types';

export function isStreamDisconnected(status?: AppStreamStatus): boolean {
  return status === 'auth_required' || status === 'auth_error' || status === 'closed';
}

export function unwrapEnvelope<T extends object>(raw: unknown, key: string): T {
  if (isRecord(raw) && key in raw && isRecord(raw[key])) {
    return raw[key] as T;
  }
  return raw as T;
}

export interface ApiClientOptions {
  baseUrl: string;
  token?: string;
  authMode?: AuthMode;
  fetchImpl?: typeof fetch;
}

export class ApiError extends Error {
  readonly status: number;
  readonly body: string;

  constructor(status: number, body: string, message?: string) {
    super(message ?? `snxwboard API error (${status}): ${body}`);
    this.name = 'ApiError';
    this.status = status;
    this.body = body;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const EDGE_TO_BOARD_STATUS: Record<string, BoardColumnStatus> = {
  triage: 'ready',
  todo: 'ready',
  ready: 'ready',
  running: 'running',
  blocked: 'blocked',
  review: 'needs_you',
  needs_you: 'needs_you',
  done: 'shipped',
  shipped: 'shipped',
};

const BOARD_TO_EDGE_STATUS: Record<string, EdgeCardStatus> = {
  triage: 'triage',
  todo: 'todo',
  ready: 'ready',
  running: 'running',
  blocked: 'blocked',
  review: 'review',
  done: 'done',
  needs_you: 'review',
  shipped: 'done',
};

const STATUS_TO_VERDICT: Record<string, ReviewerVerdict> = {
  done: 'approved',
  shipped: 'approved',
  blocked: 'warning',
};

const EDGE_TO_PRESENCE_STATUS: Record<string, AgentPresenceStatus> = {
  online: 'online',
  running: 'running',
  waiting_for_you: 'waiting',
  waiting: 'waiting',
  offline: 'offline',
};

function lookupStatus<T>(table: Record<string, T>, key: string | undefined, fallback: T): T {
  return key && Object.hasOwn(table, key) ? table[key]! : fallback;
}

function normalizeEdgeHandle(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed.startsWith('@') ? trimmed : `@${trimmed}`;
}

function mapEdgeCardStatus(
  status: EdgeCardStatus | BoardColumnStatus | string | undefined,
): BoardColumnStatus {
  return lookupStatus(EDGE_TO_BOARD_STATUS, status, 'ready');
}

export function mapBoardStatusToEdge(
  status: BoardColumnStatus | EdgeCardStatus | string | undefined,
): EdgeCardStatus {
  return lookupStatus(BOARD_TO_EDGE_STATUS, status, 'ready');
}

function deriveReviewerVerdict(
  rawStatus: EdgeCardStatus | BoardColumnStatus | string | undefined,
  explicitVerdict?: ReviewerVerdict,
): ReviewerVerdict {
  return explicitVerdict ?? lookupStatus(STATUS_TO_VERDICT, rawStatus, 'pending');
}

export type RawCardInput = Partial<Omit<EdgeCardRecord, 'status' | 'labels'>> &
  Partial<Omit<Card, 'status' | 'edge_status' | 'assignee_handle' | 'lease_agent' | 'created_by' | 'labels'>> & {
    status?: EdgeCardStatus | BoardColumnStatus | string;
    edge_status?: EdgeCardStatus;
    assignee?: string | null;
    assignee_handle?: string;
    lease_agent?: string | null;
    created_by?: string | null;
    labels?: string | string[];
  };

function parseLabelList(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
  }
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.filter(
          (item): item is string => typeof item === 'string' && item.trim().length > 0,
        );
      }
    } catch {
      return raw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    }
  }
  return [];
}

function normalizePriority(raw: unknown): CardPriority | undefined {
  return raw === 'urgent' || raw === 'high' || raw === 'medium' || raw === 'low' ? raw : undefined;
}

export function mapEdgeCard(raw: RawCardInput): Card {
  const now = new Date().toISOString();
  const createdAt = raw.created_at ?? now;
  const updatedAt = raw.updated_at ?? createdAt;
  const edgeStatus = raw.edge_status ?? mapBoardStatusToEdge(raw.status);

  return {
    id: raw.id ?? `card_${Date.now()}`,
    title: raw.title ?? '',
    repo: raw.repo ?? '',
    branch: raw.branch ?? '',
    status: mapEdgeCardStatus(raw.status ?? edgeStatus),
    edge_status: edgeStatus,
    assignee_handle:
      raw.assignee_handle || raw.assignee || raw.lease_agent || raw.created_by || 'unassigned',
    lease_agent: raw.lease_agent ?? null,
    lease_expires_at: raw.lease_expires_at ?? null,
    snoozed_until: raw.snoozed_until ?? null,
    blocked_by: Array.isArray(raw.blocked_by)
      ? raw.blocked_by.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
      : [],
    project_id: raw.project_id ?? null,
    priority: normalizePriority(raw.priority) ?? 'medium',
    labels: parseLabelList(raw.labels),
    due_date: raw.due_date ?? null,
    estimated_minutes:
      typeof raw.estimated_minutes === 'number' && Number.isFinite(raw.estimated_minutes)
        ? raw.estimated_minutes
        : null,
    version: typeof raw.version === 'number' && Number.isFinite(raw.version) ? raw.version : 1,
    created_by: raw.created_by ?? null,
    reviewer_handle: raw.reviewer_handle ?? undefined,
    reviewer_verdict: deriveReviewerVerdict(raw.status ?? edgeStatus, raw.reviewer_verdict),
    reviewer_notes: raw.reviewer_notes ?? undefined,
    summary: raw.summary ?? raw.description ?? '',
    diff: raw.diff ?? undefined,
    files_changed: raw.files_changed ?? undefined,
    additions: raw.additions ?? undefined,
    deletions: raw.deletions ?? undefined,
    agent_runs: Array.isArray(raw.agent_runs) ? raw.agent_runs : [],
    created_at: createdAt,
    updated_at: updatedAt,
  };
}

function mapEdgePresenceStatus(
  status: EdgePresenceStatus | AgentPresenceStatus | string | undefined,
): AgentPresenceStatus {
  return lookupStatus(EDGE_TO_PRESENCE_STATUS, status, 'offline');
}

export type RawPresenceInput = Partial<Omit<EdgePresenceRecord, 'status'>> &
  Partial<Omit<PresenceNode, 'status' | 'role'>> & {
    status?: EdgePresenceStatus | AgentPresenceStatus | string;
    role?: EdgeRole;
  };

export function mapEdgePresence(raw: RawPresenceInput): PresenceNode {
  const handle = raw.handle || '@unknown';
  const machineName = raw.machine_name || raw.machine_id || 'unknown';
  const role: EdgeRole = raw.role ?? (handle === '@owner' ? 'owner' : 'builder');
  return {
    id: raw.id || `${handle}::${machineName}`,
    machine_name: machineName,
    handle,
    role,
    status: mapEdgePresenceStatus(raw.status),
    stale: Boolean(raw.stale),
    active_branch: raw.active_branch ?? raw.branch ?? undefined,
    active_repo: raw.active_repo ?? raw.repo ?? undefined,
    current_card_id: raw.current_card_id ?? raw.active_card_id ?? undefined,
    last_seen_at: raw.last_seen_at || raw.updated_at || new Date().toISOString(),
  };
}

function parseStandardTags(rawTags: string | string[] | null | undefined): string[] {
  if (Array.isArray(rawTags)) {
    return rawTags.filter((tag): tag is string => typeof tag === 'string' && tag.trim().length > 0);
  }
  if (typeof rawTags !== 'string' || !rawTags.trim()) return [];
  try {
    const parsed: unknown = JSON.parse(rawTags);
    if (Array.isArray(parsed)) {
      return parsed.filter(
        (tag): tag is string => typeof tag === 'string' && tag.trim().length > 0,
      );
    }
  } catch {
  }
  return rawTags
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);
}

export type RawStandardInput = Partial<Omit<EdgeStandardRecord, 'tags'>> &
  Partial<Omit<Standard, 'tags' | 'source_card_id' | 'created_by'>> & {
    tags?: string | string[] | null;
    source_card_id?: string | null;
    created_by?: string | null;
  };

export function mapEdgeStandard(raw: RawStandardInput): Standard {
  const id = raw.id ?? `std_${Date.now()}`;
  const tags = parseStandardTags(raw.tags);
  const cardTag = tags.find((tag) => tag.startsWith('card:'));
  const derivedSourceCard = cardTag ? cardTag.slice('card:'.length) : undefined;
  const firstCategoryTag = tags.find((tag) => !tag.startsWith('card:'));

  return {
    id,
    uri: raw.uri || `snxw://standards/${id}`,
    title: raw.title ?? '',
    category: raw.category || firstCategoryTag || 'general',
    tags,
    status: raw.status === 'archived' ? 'archived' : 'active',
    body: raw.body ?? '',
    source_card_id: raw.source_card_id ?? derivedSourceCard,
    created_by: raw.created_by || '@owner',
    updated_at: raw.updated_at || raw.created_at || new Date().toISOString(),
  };
}

export type RawScheduleInput = Partial<Omit<EdgeScheduleRecord, 'enabled' | 'name'>> &
  Partial<Omit<Schedule, 'enabled' | 'command' | 'next_run_at' | 'last_run_at' | 'name'>> & {
    name?: string | null;
    command?: string | null;
    next_run_at?: string | null;
    last_run_at?: string | null;
    enabled?: boolean | number;
  };

export function mapEdgeSchedule(raw: RawScheduleInput): Schedule {
  return {
    id: raw.id ?? `sch_${Date.now()}`,
    name: raw.name ?? '',
    cron: raw.cron ?? '',
    from_handle: raw.from_handle ?? undefined,
    to_handle: raw.to_handle ?? '',
    command: raw.command ?? undefined,
    body: raw.body ?? '',
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : raw.enabled !== 0,
    next_run_at: raw.next_run_at ?? undefined,
    last_run_at: raw.last_run_at ?? undefined,
  };
}

export type RawMessageInput = Partial<EdgeMessageRecord> &
  Partial<Omit<ThreadMessage, 'thread_id' | 'card_id' | 'command'>> & {
    thread_id?: string | null;
    card_id?: string | null;
    command?: string | null;
  };

export function mapEdgeMessage(
  raw: RawMessageInput,
  fallback?: Partial<CreateMessagePayload>,
): ThreadMessage {
  return {
    id: raw.id ?? `msg_${Date.now()}`,
    seq: typeof raw.seq === 'number' ? raw.seq : undefined,
    thread_id: raw.thread_id ?? fallback?.thread_id ?? undefined,
    card_id: raw.card_id ?? fallback?.card_id ?? undefined,
    from_handle: raw.from_handle ?? fallback?.from_handle ?? '@unknown',
    to_handle: raw.to_handle ?? fallback?.to_handle ?? '',
    command: raw.command ?? fallback?.command ?? undefined,
    body: raw.body ?? fallback?.body ?? '',
    status: raw.status ?? undefined,
    created_at: raw.created_at || new Date().toISOString(),
  };
}

export type RawNoteInput = Omit<Note, 'pinned'> & { pinned: boolean | number };

export function mapEdgeNote(raw: RawNoteInput): Note {
  return {
    ...raw,
    pinned: Boolean(raw.pinned),
    slug: raw.slug ?? null,
    category: raw.category?.trim() || 'general',
    source_agent: raw.source_agent ?? raw.created_by ?? null,
    tags_list: Array.isArray(raw.tags_list) ? raw.tags_list : [],
  };
}

export function getApiErrorMessage(err: unknown): string | null {
  if (!(err instanceof ApiError)) return null;
  try {
    const parsed: unknown = JSON.parse(err.body);
    const detail = isRecord(parsed) && isRecord(parsed.error) ? parsed.error.message : null;
    return typeof detail === 'string' && detail ? detail : null;
  } catch {
    return null;
  }
}

export class SSEStreamParser {
  private buffer = '';
  private currentEvent = 'message';
  private currentId: string | undefined;
  private dataLines: string[] = [];
  public lastEventId: string | undefined;

  constructor(initialLastEventId?: string) {
    this.lastEventId = initialLastEventId;
  }

  feed(chunk: string): SSEEvent[] {
    this.buffer += chunk.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const events: SSEEvent[] = [];

    let newlineIndex = this.buffer.indexOf('\n');
    while (newlineIndex !== -1) {
      const line = this.buffer.slice(0, newlineIndex);
      this.buffer = this.buffer.slice(newlineIndex + 1);

      if (line === '') {
        const flushed = this.flushEvent();
        if (flushed) events.push(flushed);
      } else if (!line.startsWith(':')) {
        const colonIdx = line.indexOf(':');
        const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
        let value = colonIdx === -1 ? '' : line.slice(colonIdx + 1);
        if (value.startsWith(' ')) {
          value = value.slice(1);
        }

        if (field === 'event') {
          this.currentEvent = value || 'message';
        } else if (field === 'data') {
          this.dataLines.push(value);
        } else if (field === 'id') {
          if (!value.includes('\0')) {
            this.currentId = value;
            this.lastEventId = value;
          }
        }
      }

      newlineIndex = this.buffer.indexOf('\n');
    }

    return events;
  }

  private flushEvent(): SSEEvent | null {
    if (this.dataLines.length === 0) {
      this.currentEvent = 'message';
      this.currentId = undefined;
      return null;
    }

    const evt: SSEEvent = {
      id: this.currentId,
      event: this.currentEvent,
      data: this.dataLines.join('\n'),
    };

    this.currentEvent = 'message';
    this.currentId = undefined;
    this.dataLines = [];
    return evt;
  }
}

export interface StreamSubscriptionOptions {
  handle: string;
  initialLastEventId?: string;
  onEvent: (event: SSEEvent) => void;
  onError?: (error: unknown) => void;
  onStatusChange?: (status: StreamStatus) => void;
  reconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
  maxRetries?: number;
}

export function computeReconnectDelayMs(
  attempt: number,
  baseDelayMs: number,
  maxDelayMs = 15000,
): number {
  return Math.min(baseDelayMs * Math.pow(1.5, Math.max(0, attempt - 1)), maxDelayMs);
}

export class SnxwBoardClient implements CompanyTasksApi, TeamApi {
  private readonly baseUrl: string;
  private readonly token?: string;
  private readonly authMode: AuthMode;
  private readonly fetchImpl: typeof fetch;
  private readonly usesDefaultFetch: boolean;

  constructor(options: ApiClientOptions) {
    const normalized = sanitizeApiBaseUrl(options.baseUrl);
    if (!normalized) {
      throw new Error('API URL must be a valid http:// or https:// URL');
    }
    this.baseUrl = normalized;
    this.token = options.token?.trim() || undefined;
    this.authMode = options.authMode ?? 'bearer';
    this.usesDefaultFetch = options.fetchImpl === undefined;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  private buildHeaders(extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...extra,
    };
    if (this.authMode === 'bearer' && this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }
    return headers;
  }

  private getCredentials(): RequestCredentials {
    return 'include';
  }

  private async toApiError(response: Response, message?: string): Promise<ApiError> {
    const rawError = await response.text().catch(() => '');
    return new ApiError(response.status, redactSecret(rawError, this.token), message);
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const hasBody = init.body !== undefined;
    const method = (init.method ?? 'GET').toUpperCase();
    const mutating = !['GET', 'HEAD', 'OPTIONS'].includes(method);
    const headers = this.buildHeaders({
      ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
      ...(mutating ? { 'X-Snxw-Csrf': '1' } : {}),
    });

    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      ...init,
      credentials: this.getCredentials(),
      headers: {
        ...headers,
        ...(init.headers as Record<string, string> | undefined),
      },
    });

    if (!response.ok) {
      throw await this.toApiError(response);
    }

    if (response.status === 204) {
      return undefined as T;
    }

    return (await response.json()) as T;
  }

  async checkHealth(): Promise<{ ok: boolean; service: string }> {
    const response = await this.fetchImpl(`${this.baseUrl}/health`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      credentials: this.getCredentials(),
    });
    if (!response.ok) {
      throw await this.toApiError(response);
    }
    return (await response.json()) as { ok: boolean; service: string };
  }

  async getCards(params?: {
    status?: EdgeCardStatus;
    assignee?: string;
    lease_agent?: string;
    ready?: boolean;
    limit?: number;
  }): Promise<Card[]> {
    const res = await this.getCardsWithMeta(params);
    return res.cards;
  }

  async getCardsWithMeta(params?: {
    status?: EdgeCardStatus;
    assignee?: string;
    lease_agent?: string;
    ready?: boolean;
    limit?: number;
  }): Promise<{ cards: Card[]; wip_cap?: WipCapState }> {
    const query = new URLSearchParams();
    if (params?.status) query.set('status', params.status);
    if (params?.assignee) query.set('assignee', params.assignee);
    if (params?.lease_agent) query.set('lease_agent', params.lease_agent);
    if (params?.ready) query.set('ready', 'true');
    if (params?.limit) query.set('limit', String(params.limit));
    const suffix = query.toString() ? `?${query.toString()}` : '';

    const raw = await this.request<{ cards?: RawCardInput[]; wip_cap?: WipCapState }>(
      `/v1/cards${suffix}`,
      {
        method: 'GET',
      },
    );
    const list = Array.isArray(raw?.cards) ? raw.cards : [];
    return {
      cards: list.map(mapEdgeCard),
      ...(raw?.wip_cap ? { wip_cap: raw.wip_cap } : {}),
    };
  }

  async snoozeCard(cardId: string, durationMinutes: number | null = 120): Promise<Card> {
    const raw = await this.request<{ card?: RawCardInput }>(
      `/v1/cards/${encodeURIComponent(cardId)}/snooze`,
      {
        method: 'POST',
        body: JSON.stringify({ duration_minutes: durationMinutes }),
      },
    );
    return mapEdgeCard(unwrapEnvelope<RawCardInput>(raw, 'card'));
  }

  async createCard(payload: CreateCardPayload): Promise<Card> {
    const edgeBody: Record<string, unknown> = {
      title: payload.title,
      status: mapBoardStatusToEdge(payload.status),
    };
    const descriptionParts: string[] = [];
    if (payload.summary?.trim()) descriptionParts.push(payload.summary.trim());
    if (payload.repo?.trim() || payload.branch?.trim()) {
      const meta = [payload.repo?.trim(), payload.branch?.trim()].filter(Boolean).join(' · ');
      if (meta && !descriptionParts.some((p) => p.includes(meta))) {
        descriptionParts.push(meta);
      }
    }
    if (descriptionParts.length > 0) {
      edgeBody.description = descriptionParts.join('\n');
    }

    const assignee = normalizeEdgeHandle(payload.assignee_handle);
    if (assignee) edgeBody.assignee = assignee;

    const leaseAgent = normalizeEdgeHandle(payload.lease_agent);
    if (leaseAgent) edgeBody.lease_agent = leaseAgent;
    if (payload.project_id !== undefined) edgeBody.project_id = payload.project_id;
    if (payload.priority) edgeBody.priority = payload.priority;
    if (Array.isArray(payload.labels)) edgeBody.labels = payload.labels;
    if (payload.due_date !== undefined) edgeBody.due_date = payload.due_date;
    if (payload.estimated_minutes !== undefined) edgeBody.estimated_minutes = payload.estimated_minutes;
    if (Array.isArray(payload.blocked_by) && payload.blocked_by.length > 0) {
      edgeBody.blocked_by = payload.blocked_by;
    }

    const raw = await this.request<{ card?: RawCardInput }>('/v1/cards', {
      method: 'POST',
      body: JSON.stringify(edgeBody),
    });
    const mapped = mapEdgeCard(unwrapEnvelope<RawCardInput>(raw, 'card'));
    return {
      ...mapped,
      repo: payload.repo?.trim() || mapped.repo,
      branch: payload.branch?.trim() || mapped.branch,
    };
  }

  async patchCard(cardId: string, payload: PatchCardPayload): Promise<Card> {
    const body: Record<string, unknown> = { ...payload };
    if (payload.status !== undefined) {
      body.status = mapBoardStatusToEdge(payload.status);
    }
    if (payload.assignee !== undefined && payload.assignee !== null) {
      body.assignee = normalizeEdgeHandle(payload.assignee) ?? payload.assignee;
    }
    const raw = await this.request<{ card?: RawCardInput }>(
      `/v1/cards/${encodeURIComponent(cardId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(body),
      },
    );
    return mapEdgeCard(unwrapEnvelope<RawCardInput>(raw, 'card'));
  }

  async decideCard(cardId: string, payload: DecisionPayload): Promise<DecisionResponse> {
    const raw = await this.request<EdgeDecisionResponse>(
      `/v1/cards/${encodeURIComponent(cardId)}/decision`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    );

    const mappedCard = mapEdgeCard(raw.card);
    const promotedStandard = raw.standard ? mapEdgeStandard(raw.standard) : undefined;

    return {
      card: mappedCard,
      decision: payload.action,
      ...(raw.message ? { message: raw.message } : {}),
      ...(promotedStandard ? { promoted_standard: promotedStandard } : {}),
    };
  }

  async postMessage(payload: CreateMessagePayload): Promise<ThreadMessage> {
    const edgeBody: Record<string, unknown> = {
      from_handle: normalizeEdgeHandle(payload.from_handle) ?? payload.from_handle,
      to_handle: normalizeEdgeHandle(payload.to_handle) ?? payload.to_handle,
      body: payload.body,
    };
    if (payload.thread_id) edgeBody.thread_id = payload.thread_id;
    if (payload.card_id) edgeBody.card_id = payload.card_id;
    if (payload.command) edgeBody.command = payload.command;

    const raw = await this.request<EdgePostMessageResponse>('/v1/messages', {
      method: 'POST',
      body: JSON.stringify(edgeBody),
    });
    return mapEdgeMessage(raw, payload);
  }

  async ackMessage(
    messageId: string,
    status: 'claimed' | 'done',
  ): Promise<{ id: string; status: 'claimed' | 'done' }> {
    return this.request<{ id: string; status: 'claimed' | 'done' }>(
      `/v1/messages/${encodeURIComponent(messageId)}/ack`,
      {
        method: 'POST',
        body: JSON.stringify({ status }),
      },
    );
  }

  async getPresence(handle?: string): Promise<PresenceNode[]> {
    const suffix = handle ? `?handle=${encodeURIComponent(handle)}` : '';
    const raw = await this.request<{ presence?: RawPresenceInput[] }>(`/v1/presence${suffix}`, {
      method: 'GET',
    });
    const list = Array.isArray(raw?.presence) ? raw.presence : [];
    return list.map(mapEdgePresence);
  }

  async publishPresence(payload: PublishPresencePayload): Promise<PresenceNode> {
    const raw = await this.request<{ presence: RawPresenceInput }>('/v1/presence', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    return mapEdgePresence(raw.presence);
  }

  async getStandards(query?: string): Promise<Standard[]> {
    const suffix = query?.trim() ? `?q=${encodeURIComponent(query.trim())}` : '';
    const raw = await this.request<{ standards?: RawStandardInput[] }>(`/v1/standards${suffix}`, {
      method: 'GET',
    });
    const list = Array.isArray(raw?.standards) ? raw.standards : [];
    return list.map(mapEdgeStandard);
  }

  async createStandard(payload: CreateStandardPayload): Promise<Standard> {
    const tags: string[] = [];
    if (payload.category?.trim()) tags.push(payload.category.trim().toLowerCase());
    if (Array.isArray(payload.tags)) {
      for (const tag of payload.tags) {
        const clean = tag.trim();
        if (clean && !tags.includes(clean)) tags.push(clean);
      }
    }
    if (payload.source_card_id?.trim()) {
      const cardTag = `card:${payload.source_card_id.trim()}`;
      if (!tags.includes(cardTag)) tags.push(cardTag);
    }

    const edgeBody: Record<string, unknown> = {
      title: payload.title,
      body: payload.body,
      tags,
      status: 'active',
    };

    const raw = await this.request<{ standard?: RawStandardInput }>('/v1/standards', {
      method: 'POST',
      body: JSON.stringify(edgeBody),
    });
    return mapEdgeStandard(unwrapEnvelope<RawStandardInput>(raw, 'standard'));
  }

  async getSchedules(): Promise<Schedule[]> {
    const raw = await this.request<{ schedules?: RawScheduleInput[] }>('/v1/schedules', {
      method: 'GET',
    });
    const list = Array.isArray(raw?.schedules) ? raw.schedules : [];
    return list.map(mapEdgeSchedule);
  }

  async createSchedule(payload: CreateSchedulePayload): Promise<Schedule> {
    const edgeBody: Record<string, unknown> = {
      cron: payload.cron,
      to_handle: normalizeEdgeHandle(payload.to_handle) ?? payload.to_handle,
      body: payload.body,
    };
    if (payload.name?.trim()) edgeBody.name = payload.name.trim();
    if (payload.from_handle?.trim()) {
      edgeBody.from_handle = normalizeEdgeHandle(payload.from_handle);
    }
    if (payload.command?.trim()) edgeBody.command = payload.command.trim();

    const raw = await this.request<{ schedule?: RawScheduleInput }>('/v1/schedules', {
      method: 'POST',
      body: JSON.stringify(edgeBody),
    });
    return mapEdgeSchedule(unwrapEnvelope<RawScheduleInput>(raw, 'schedule'));
  }

  async deleteSchedule(scheduleId: string): Promise<void> {
    await this.request<{ id: string; deleted: boolean }>(
      `/v1/schedules/${encodeURIComponent(scheduleId)}`,
      {
        method: 'DELETE',
      },
    );
  }

  async getOpsEvents(params?: {
    after_seq?: number;
    limit?: number;
    type?: string;
    repo?: string;
    severity?: string;
    unresolved?: boolean;
  }): Promise<OpsEvent[]> {
    const query = new URLSearchParams();
    if (params?.after_seq) query.set('after_seq', String(params.after_seq));
    if (params?.limit) query.set('limit', String(params.limit));
    if (params?.type) query.set('type', params.type);
    if (params?.repo) query.set('repo', params.repo);
    if (params?.severity) query.set('severity', params.severity);
    if (params?.unresolved) query.set('unresolved', '1');
    const suffix = query.toString() ? `?${query.toString()}` : '';
    const raw = await this.request<{ events?: OpsEvent[] }>(`/v1/ops/events${suffix}`, {
      method: 'GET',
    });
    return Array.isArray(raw?.events) ? raw.events : [];
  }

  async getOpsSummary(windowHours = 24): Promise<FactorySummary | null> {
    const raw = await this.request<{ summary?: FactorySummary }>(
      `/v1/ops/summary?window_hours=${encodeURIComponent(String(windowHours))}`,
      { method: 'GET' },
    );
    return raw?.summary ?? null;
  }

  async getOpsDigests(limit = 30): Promise<OpsDigest[]> {
    const raw = await this.request<{ digests?: OpsDigest[] }>(
      `/v1/ops/digests?limit=${encodeURIComponent(String(limit))}`,
      { method: 'GET' },
    );
    return Array.isArray(raw?.digests) ? raw.digests : [];
  }

  async getShipStatus(): Promise<ShipStatusResponse> {
    const raw = await this.request<Partial<ShipStatusResponse>>('/v1/ship', { method: 'GET' });
    return {
      repos: Array.isArray(raw?.repos) ? raw.repos : [],
      counts: raw?.counts ?? { total: 0, ok: 0, stale: 0, never_synced: 0, error: 0 },
    };
  }

  async upsertShipRepo(payload: UpsertShipRepoPayload): Promise<ShipRepoStatus> {
    const raw = await this.request<{ repo: ShipRepoStatus }>('/v1/ship/repos', {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
    return raw.repo;
  }

  async deleteShipRepo(repo: string): Promise<void> {
    await this.request<{ repo: string; deleted: boolean }>(
      `/v1/ship/repos/${encodeURIComponent(repo)}`,
      { method: 'DELETE' },
    );
  }

  async getProjects(): Promise<Project[]> {
    const raw = await this.request<{ projects?: Project[] }>('/v1/projects', { method: 'GET' });
    return Array.isArray(raw?.projects) ? raw.projects : [];
  }

  async createProject(payload: CreateProjectPayload): Promise<Project> {
    const raw = await this.request<{ project: Project }>('/v1/projects', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    return raw.project;
  }

  async updateProject(projectId: string, payload: UpdateProjectPayload): Promise<Project> {
    const raw = await this.request<{ project: Partial<Project> }>(
      `/v1/projects/${encodeURIComponent(projectId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(payload),
      },
    );
    return {
      ...(raw.project as Project),
      counts: raw.project.counts ?? { total: 0, done: 0, running: 0, blocked: 0, review: 0 },
    };
  }

  async deleteProject(projectId: string): Promise<void> {
    await this.request<{ id: string; deleted: boolean }>(
      `/v1/projects/${encodeURIComponent(projectId)}`,
      { method: 'DELETE' },
    );
  }

  async getNotes(params?: { project_id?: string; card_id?: string; tag?: string; q?: string }): Promise<Note[]> {
    const query = new URLSearchParams();
    if (params?.project_id) query.set('project_id', params.project_id);
    if (params?.card_id) query.set('card_id', params.card_id);
    if (params?.tag) query.set('tag', params.tag);
    if (params?.q) query.set('q', params.q);
    const suffix = query.toString() ? `?${query.toString()}` : '';
    const raw = await this.request<{ notes?: RawNoteInput[] }>(
      `/v1/notes${suffix}`,
      { method: 'GET' },
    );
    return (raw?.notes ?? []).map(mapEdgeNote);
  }

  async createNote(payload: CreateNotePayload): Promise<Note> {
    const raw = await this.request<{ note: RawNoteInput }>(
      '/v1/notes',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    );
    return mapEdgeNote(raw.note);
  }

  async updateNote(noteId: string, payload: UpdateNotePayload): Promise<Note> {
    const raw = await this.request<{ note: RawNoteInput }>(
      `/v1/notes/${encodeURIComponent(noteId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(payload),
      },
    );
    return mapEdgeNote(raw.note);
  }

  async deleteNote(noteId: string): Promise<void> {
    await this.request<{ id: string; deleted: boolean }>(
      `/v1/notes/${encodeURIComponent(noteId)}`,
      { method: 'DELETE' },
    );
  }

  async clipNote(payload: ClipNotePayload): Promise<ClipNoteResponse> {
    const raw = await this.request<Omit<ClipNoteResponse, 'note'> & { note: RawNoteInput }>(
      '/v1/notes/clip',
      { method: 'POST', body: JSON.stringify(payload) },
    );
    return { ...raw, note: mapEdgeNote(raw.note) };
  }

  async listRuns(params?: { card_id?: string; status?: string; limit?: number }): Promise<SandboxRun[]> {
    const query = new URLSearchParams();
    if (params?.card_id) query.set('card_id', params.card_id);
    if (params?.status) query.set('status', params.status);
    if (params?.limit) query.set('limit', String(params.limit));
    const suffix = query.toString() ? `?${query.toString()}` : '';
    const raw = await this.request<{ runs?: SandboxRun[] }>(`/v1/runs${suffix}`, { method: 'GET' });
    return Array.isArray(raw?.runs) ? raw.runs : [];
  }

  async dispatchCard(cardId: string, payload: DispatchSandboxPayload): Promise<DispatchSandboxResponse> {
    const raw = await this.request<{ run: SandboxRun; card: RawCardInput }>(
      `/v1/cards/${encodeURIComponent(cardId)}/dispatch`,
      { method: 'POST', body: JSON.stringify(payload) },
    );
    return { run: raw.run, card: mapEdgeCard(raw.card) };
  }

  async stopRun(runId: string): Promise<StopSandboxResponse> {
    const raw = await this.request<{ run: SandboxRun; card: RawCardInput | null }>(
      `/v1/runs/${encodeURIComponent(runId)}/stop`,
      { method: 'POST' },
    );
    return { run: raw.run, card: raw.card ? mapEdgeCard(raw.card) : null };
  }

  async getTemplates(): Promise<CardTemplate[]> {
    const raw = await this.request<{ templates?: CardTemplate[] }>('/v1/templates', {
      method: 'GET',
    });
    return Array.isArray(raw?.templates) ? raw.templates : [];
  }

  async createTemplate(payload: CreateTemplatePayload): Promise<CardTemplate> {
    const raw = await this.request<{ template: CardTemplate }>('/v1/templates', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    return raw.template;
  }

  async deleteTemplate(templateId: string): Promise<void> {
    await this.request<{ id: string; deleted: boolean }>(
      `/v1/templates/${encodeURIComponent(templateId)}`,
      { method: 'DELETE' },
    );
  }

  async getWorkLogs(params?: { card_id?: string; project_id?: string; actor?: string }): Promise<{
    work_logs: WorkLog[];
    total_seconds: number;
  }> {
    const query = new URLSearchParams();
    if (params?.card_id) query.set('card_id', params.card_id);
    if (params?.project_id) query.set('project_id', params.project_id);
    if (params?.actor) query.set('actor', params.actor);
    const suffix = query.toString() ? `?${query.toString()}` : '';
    const raw = await this.request<{ work_logs?: WorkLog[]; total_seconds?: number }>(
      `/v1/work-logs${suffix}`,
      { method: 'GET' },
    );
    return {
      work_logs: Array.isArray(raw?.work_logs) ? raw.work_logs : [],
      total_seconds: Number(raw?.total_seconds ?? 0),
    };
  }

  async createWorkLog(payload: CreateWorkLogPayload): Promise<WorkLog> {
    const raw = await this.request<{ work_log: WorkLog }>('/v1/work-logs', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    return raw.work_log;
  }

  async deleteWorkLog(logId: string): Promise<void> {
    await this.request<{ id: string; deleted: boolean }>(
      `/v1/work-logs/${encodeURIComponent(logId)}`,
      { method: 'DELETE' },
    );
  }

  async getStandup(windowHours = 24): Promise<StandupSummary | null> {
    const raw = await this.request<{ standup?: StandupSummary }>(
      `/v1/standup?window_hours=${encodeURIComponent(String(windowHours))}`,
      { method: 'GET' },
    );
    return raw?.standup ?? null;
  }

  async searchWorkspace(query: string, limit = 12): Promise<WorkspaceSearchResults> {
    const raw = await this.request<{ results: WorkspaceSearchResults }>(
      `/v1/search?q=${encodeURIComponent(query)}&limit=${encodeURIComponent(String(limit))}`,
      { method: 'GET' },
    );
    return raw.results;
  }

  async getAuditEvents(params?: { after_seq?: number; limit?: number }): Promise<AuditEvent[]> {
    const query = new URLSearchParams();
    if (params?.after_seq) query.set('after_seq', String(params.after_seq));
    if (params?.limit) query.set('limit', String(params.limit));
    const suffix = query.toString() ? `?${query.toString()}` : '';
    const raw = await this.request<{ audit_events?: AuditEvent[] }>(`/v1/audit${suffix}`, {
      method: 'GET',
    });
    return Array.isArray(raw?.audit_events) ? raw.audit_events : [];
  }

  private send<T>(method: string, path: string, body?: unknown): Promise<T> {
    return this.request<T>(path, {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  getCompanyTasks(): Promise<CompanyTaskBoard> {
    return this.send('GET', '/v1/tasks');
  }

  async createCompanyTask(fields: CompanyTaskFields): Promise<CompanyTask> {
    return (await this.send<{ task: CompanyTask }>('POST', '/v1/tasks', fields)).task;
  }

  updateCompanyTask(id: string, patch: Partial<CompanyTaskFields>, update?: string): Promise<CompanyTaskChange> {
    return this.send('PATCH', `/v1/tasks/${encodeURIComponent(id)}`, { ...patch, update });
  }

  async deleteCompanyTask(id: string): Promise<void> {
    await this.send('DELETE', `/v1/tasks/${encodeURIComponent(id)}`);
  }

  async restoreCompanyTask(id: string): Promise<CompanyTask> {
    const raw = await this.send<{ task: CompanyTask }>('POST', `/v1/tasks/${encodeURIComponent(id)}/restore`);
    return raw.task;
  }

  async getCompanyTaskUpdates(id: string): Promise<CompanyTaskUpdate[]> {
    const raw = await this.send<{ updates: CompanyTaskUpdate[] }>('GET', `/v1/tasks/${encodeURIComponent(id)}/updates`);
    return raw.updates;
  }

  async addCompanyTaskUpdate(id: string, body: string): Promise<CompanyTask> {
    const raw = await this.send<{ task: CompanyTask }>('POST', `/v1/tasks/${encodeURIComponent(id)}/updates`, { body });
    return raw.task;
  }

  recordTestResult(id: string, passed: boolean, note: string): Promise<CompanyTaskChange> {
    return this.send('POST', `/v1/tasks/${encodeURIComponent(id)}/test-result`, { passed, note });
  }

  addCompliancePresets(payload: CompanyTaskPresetsPayload): Promise<{ added: number; skipped: number }> {
    return this.send('POST', '/v1/tasks/presets', payload);
  }

  async createCompany(name: string): Promise<void> {
    await this.send<{ company: Company }>('POST', '/v1/companies', { name });
  }

  async deleteCompany(id: string): Promise<void> {
    await this.send('DELETE', `/v1/companies/${encodeURIComponent(id)}`);
  }

  async createTaskPerson(name: string): Promise<void> {
    await this.send('POST', '/v1/people', { name });
  }

  async deleteTaskPerson(name: string): Promise<void> {
    await this.send('DELETE', `/v1/people/${encodeURIComponent(name)}`);
  }

  exportCompanyTasks(): Promise<CompanyTaskBackup> {
    return this.send('GET', '/v1/tasks/export');
  }

  async importCompanyTasks(backup: Partial<CompanyTaskBackup>): Promise<void> {
    await this.send('POST', '/v1/tasks/import', backup);
  }

  getMe(): Promise<Me> {
    return this.send('GET', '/v1/me');
  }

  getAuthMe(): Promise<AuthMe> {
    return this.send('GET', '/v1/auth/me');
  }

  getDeviceAuthInfo(code: string): Promise<DeviceAuthInfo> {
    return this.request<DeviceAuthInfo>(
      `/v1/auth/device/info?code=${encodeURIComponent(code)}`,
      { method: 'GET' },
    );
  }

  async approveDeviceAuth(code: string): Promise<{ approved: boolean; device: DeviceRecord }> {
    return this.request<{ approved: boolean; device: DeviceRecord }>('/v1/auth/device/approve', {
      method: 'POST',
      body: JSON.stringify({ code }),
    });
  }

  async denyDeviceAuth(code: string): Promise<{ denied: boolean }> {
    return this.request<{ denied: boolean }>('/v1/auth/device/deny', {
      method: 'POST',
      body: JSON.stringify({ code }),
    });
  }

  async getDevices(includeRevoked = false): Promise<DeviceRecord[]> {
    const suffix = includeRevoked ? '?include_revoked=1' : '';
    const raw = await this.request<{ devices?: DeviceRecord[] }>(`/v1/devices${suffix}`, {
      method: 'GET',
    });
    return Array.isArray(raw?.devices) ? raw.devices : [];
  }

  async revokeDevice(id: string): Promise<{ revoked: boolean; id: string }> {
    return this.request<{ revoked: boolean; id: string }>(
      `/v1/devices/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    );
  }

  async createWsTicket(): Promise<string> {
    const raw = await this.request<{ ticket?: unknown }>('/v1/inbox/ws-ticket', { method: 'POST' });
    if (typeof raw?.ticket !== 'string' || !raw.ticket) {
      throw new ApiError(502, 'WebSocket ticket unavailable');
    }
    return raw.ticket;
  }

  async logout(): Promise<void> {
    await this.send('POST', '/v1/auth/logout');
  }

  async signOut(): Promise<void> {
    await this.send('POST', '/v1/me/sign-out');
  }

  async acceptInvite(code: string): Promise<string> {
    return (await this.send<{ token: string }>('POST', '/v1/invites/accept', { code })).token;
  }

  async checkInvite(code: string): Promise<string | null> {
    return (await this.send<{ person: string | null }>('POST', '/v1/invites/check', { code })).person;
  }

  async getTeam(): Promise<TeamMember[]> {
    return (await this.send<{ members: TeamMember[] }>('GET', '/v1/team')).members;
  }

  setTeamAccess(person: string, view: TeamAccess): Promise<TeamAccessResult> {
    return this.send('POST', '/v1/team', { person, view });
  }

  async createSignInLink(person: string): Promise<SignInInvite> {
    return (await this.send<{ invite: SignInInvite }>('POST', '/v1/team/link', { person })).invite;
  }

  subscribeInboxStream(options: StreamSubscriptionOptions): {
    close: () => void;
    getLastEventId: () => string | undefined;
  } {
    const controller = new AbortController();
    const parser = new SSEStreamParser(options.initialLastEventId);
    const reconnectDelayMs = options.reconnectDelayMs ?? 1500;
    const maxReconnectDelayMs = options.maxReconnectDelayMs ?? 15000;
    const maxRetries = options.maxRetries ?? Infinity;

    let closed = false;
    let authRejected = false;
    let retries = 0;
    let wsFailures = 0;
    let nextWsAttemptAt = 0;
    let activeSocket: WebSocket | null = null;

    const wait = (ms: number): Promise<void> =>
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ms);
        controller.signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });

    const buildWsUrl = (ticket: string | null): string => {
      const wsBase = this.baseUrl.replace(/^http/i, 'ws');
      const params = new URLSearchParams({ handle: options.handle });
      if (parser.lastEventId && /^\d+$/.test(parser.lastEventId)) {
        params.set('lastEventId', parser.lastEventId);
      }
      if (ticket) params.set('ticket', ticket);
      return `${wsBase}/v1/inbox/ws?${params.toString()}`;
    };

    const runWsSession = async (): Promise<{ opened: boolean; authRejected: boolean }> => {
      let ticket: string | null = null;
      if (this.authMode === 'bearer' && this.token) {
        try {
          ticket = await this.createWsTicket();
        } catch (err) {
          if (err instanceof ApiError && err.status === 401) {
            return { opened: false, authRejected: true };
          }
          return { opened: false, authRejected: false };
        }
      }
      if (closed || controller.signal.aborted) return { opened: false, authRejected: false };
      let ws: WebSocket;
      try {
        ws = new WebSocket(buildWsUrl(ticket));
      } catch {
        return { opened: false, authRejected: false };
      }
      activeSocket = ws;
      options.onStatusChange?.(retries === 0 ? 'connecting' : 'reconnecting');
      return await new Promise((resolve) => {
        let opened = false;
        let settled = false;
        let openTimer: ReturnType<typeof setTimeout> | undefined;
        let pingTimer: ReturnType<typeof setInterval> | undefined;
        let idleTimer: ReturnType<typeof setTimeout> | undefined;
        const clearTimers = () => {
          if (openTimer !== undefined) clearTimeout(openTimer);
          if (pingTimer !== undefined) clearInterval(pingTimer);
          if (idleTimer !== undefined) clearTimeout(idleTimer);
        };
        const finish = (authError = false) => {
          if (settled) return;
          settled = true;
          clearTimers();
          if (activeSocket === ws) activeSocket = null;
          try {
            ws.close();
          } catch {
          }
          resolve({ opened, authRejected: authError });
        };
        const noteActivity = () => {
          if (idleTimer !== undefined) clearTimeout(idleTimer);
          idleTimer = setTimeout(() => {
            try {
              ws.send('ping');
            } catch {
            }
            idleTimer = setTimeout(() => finish(), 10_000);
          }, 50_000);
        };
        openTimer = setTimeout(() => {
          if (!opened) finish();
        }, 5000);
        ws.onopen = () => {
          if (settled) return;
          if (closed || controller.signal.aborted) {
            finish();
            return;
          }
          opened = true;
          if (openTimer !== undefined) clearTimeout(openTimer);
          retries = 0;
          options.onStatusChange?.('connected');
          noteActivity();
          pingTimer = setInterval(() => {
            try {
              ws.send('ping');
            } catch {
            }
          }, 25000);
        };
        ws.onmessage = (event: MessageEvent) => {
          if (settled || closed || controller.signal.aborted) return;
          noteActivity();
          if (typeof event.data !== 'string') return;
          let frame: unknown;
          try {
            frame = JSON.parse(event.data);
          } catch {
            return;
          }
          if (!isRecord(frame) || typeof frame.event !== 'string') return;
          if (frame.event === 'ready') return;
          if (!('data' in frame)) return;
          const id =
            typeof frame.id === 'number'
              ? String(frame.id)
              : typeof frame.id === 'string'
                ? frame.id
                : undefined;
          if (id && /^\d+$/.test(id)) parser.lastEventId = id;
          options.onEvent({
            ...(id ? { id } : {}),
            event: frame.event,
            data: typeof frame.data === 'string' ? frame.data : JSON.stringify(frame.data),
          });
        };
        ws.onerror = () => {
        };
        ws.onclose = () => finish();
      });
    };

    const run = async (): Promise<void> => {
      while (!closed && !controller.signal.aborted) {
        const canTryWs =
          this.usesDefaultFetch &&
          typeof WebSocket !== 'undefined' &&
          Date.now() >= nextWsAttemptAt;
        if (canTryWs) {
          const result = await runWsSession();
          if (closed || controller.signal.aborted) break;
          if (result.authRejected) {
            authRejected = true;
            options.onError?.(new ApiError(401, 'WebSocket ticket rejected', 'Signed out / token rejected'));
            options.onStatusChange?.('auth_error');
            break;
          }
          if (result.opened) {
            wsFailures = 0;
            retries += 1;
            if (retries > maxRetries) break;
            options.onStatusChange?.('reconnecting');
            await wait(computeReconnectDelayMs(retries, reconnectDelayMs, maxReconnectDelayMs));
            continue;
          }
          wsFailures += 1;
          const backoff = Math.min(60_000, 500 * Math.pow(2, Math.min(wsFailures - 1, 7)));
          nextWsAttemptAt = Date.now() + backoff;
        }

        options.onStatusChange?.(retries === 0 ? 'connecting' : 'reconnecting');

        const sseController = new AbortController();
        const abortSseForClose = () => sseController.abort();
        controller.signal.addEventListener('abort', abortSseForClose, { once: true });
        let retryTimer: ReturnType<typeof setTimeout> | undefined;
        let abortedForWsRetry = false;
        if (
          this.usesDefaultFetch &&
          typeof WebSocket !== 'undefined' &&
          nextWsAttemptAt > Date.now()
        ) {
          const delayMs = Math.max(50, nextWsAttemptAt - Date.now());
          retryTimer = setTimeout(() => {
            abortedForWsRetry = true;
            sseController.abort();
          }, delayMs);
        }

        try {
          const headers = this.buildHeaders({
            Accept: 'text/event-stream',
            'Cache-Control': 'no-cache',
          });
          if (parser.lastEventId && /^\d+$/.test(parser.lastEventId)) {
            headers['Last-Event-ID'] = parser.lastEventId;
          }

          const url = `${this.baseUrl}/v1/inbox/stream?handle=${encodeURIComponent(options.handle)}`;
          const response = await this.fetchImpl(url, {
            method: 'GET',
            headers,
            credentials: this.getCredentials(),
            signal: sseController.signal,
          });

          if (response.status === 401 || response.status === 403) {
            authRejected = true;
            options.onError?.(await this.toApiError(response, 'Signed out / token rejected'));
            options.onStatusChange?.('auth_error');
            break;
          }

          if (!response.ok || !response.body) {
            throw new ApiError(response.status, 'Failed to open SSE stream');
          }

          retries = 0;
          options.onStatusChange?.('connected');

          const reader = response.body.getReader();
          const decoder = new TextDecoder('utf-8');

          while (!closed && !controller.signal.aborted && !sseController.signal.aborted) {
            const { value, done } = await reader.read();
            if (done) break;
            if (value) {
              const text = decoder.decode(value, { stream: true });
              const events = parser.feed(text);
              for (const evt of events) {
                options.onEvent(evt);
              }
            }
          }
        } catch (err) {
          if (closed || controller.signal.aborted) {
            break;
          }
          if (!abortedForWsRetry) {
            options.onError?.(err);
          }
        } finally {
          if (retryTimer !== undefined) clearTimeout(retryTimer);
          controller.signal.removeEventListener('abort', abortSseForClose);
        }

        if (closed || controller.signal.aborted) break;
        if (abortedForWsRetry) continue;

        retries += 1;
        if (retries > maxRetries) break;

        options.onStatusChange?.('reconnecting');
        const backoff = computeReconnectDelayMs(retries, reconnectDelayMs, maxReconnectDelayMs);
        await wait(backoff);
      }

      if (!authRejected) {
        options.onStatusChange?.('closed');
      }
    };

    void run();

    return {
      close: () => {
        closed = true;
        controller.abort();
        try {
          activeSocket?.close();
        } catch {
        }
      },
      getLastEventId: () => parser.lastEventId,
    };
  }
}
