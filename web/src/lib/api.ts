import { redactSecret, sanitizeApiBaseUrl } from './security';
import type {
  AgentPresenceStatus,
  AuthMode,
  BoardColumnStatus,
  Card,
  CreateCardPayload,
  CreateMessagePayload,
  CreateSchedulePayload,
  CreateStandardPayload,
  DecisionPayload,
  DecisionResponse,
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
  PresenceNode,
  PublishPresencePayload,
  ReviewerVerdict,
  Schedule,
  SSEEvent,
  Standard,
  StreamStatus,
  ThreadMessage,
} from './types';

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

const VALID_EDGE_STATUSES = new Set<string>([
  'triage',
  'todo',
  'ready',
  'running',
  'blocked',
  'review',
  'done',
]);

function normalizeEdgeHandle(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed.startsWith('@') ? trimmed : `@${trimmed}`;
}

/**
 * Maps real edge CardStatus values (`triage|todo|ready|running|blocked|review|done`)
 * to the 5 Delivery Board columns (`ready|running|blocked|needs_you|shipped`).
 */
export function mapEdgeCardStatus(
  status: EdgeCardStatus | BoardColumnStatus | string | undefined,
): BoardColumnStatus {
  switch (status) {
    case 'triage':
    case 'todo':
    case 'ready':
      return 'ready';
    case 'running':
      return 'running';
    case 'blocked':
      return 'blocked';
    case 'review':
    case 'needs_you':
      return 'needs_you';
    case 'done':
    case 'shipped':
      return 'shipped';
    default:
      return 'ready';
  }
}

/**
 * Maps a UI board column status or edge status to a valid edge CardStatus for POST /v1/cards.
 */
export function mapBoardStatusToEdge(
  status: BoardColumnStatus | EdgeCardStatus | undefined,
): EdgeCardStatus {
  if (!status) return 'ready';
  if (VALID_EDGE_STATUSES.has(status)) return status as EdgeCardStatus;
  switch (status) {
    case 'needs_you':
      return 'review';
    case 'shipped':
      return 'done';
    default:
      return 'ready';
  }
}

function deriveEdgeStatus(
  status: EdgeCardStatus | BoardColumnStatus | string | undefined,
): EdgeCardStatus {
  if (status && VALID_EDGE_STATUSES.has(status)) {
    return status as EdgeCardStatus;
  }
  switch (status) {
    case 'needs_you':
      return 'review';
    case 'shipped':
      return 'done';
    default:
      return 'ready';
  }
}

function deriveReviewerVerdict(
  rawStatus: EdgeCardStatus | BoardColumnStatus | string | undefined,
  explicitVerdict?: ReviewerVerdict,
): ReviewerVerdict {
  if (explicitVerdict) return explicitVerdict;
  switch (rawStatus) {
    case 'done':
    case 'shipped':
      return 'approved';
    case 'blocked':
      return 'warning';
    default:
      return 'pending';
  }
}

export type RawCardInput = Partial<Omit<EdgeCardRecord, 'status'>> &
  Partial<Omit<Card, 'status' | 'edge_status' | 'assignee_handle' | 'lease_agent' | 'created_by'>> & {
    status?: EdgeCardStatus | BoardColumnStatus | string;
    edge_status?: EdgeCardStatus;
    assignee?: string | null;
    assignee_handle?: string;
    lease_agent?: string | null;
    created_by?: string | null;
  };

/**
 * Maps a real edge CardRow (or SSE `event: card` frame) into the UI Card view-model.
 */
export function mapEdgeCard(raw: RawCardInput): Card {
  const now = new Date().toISOString();
  const createdAt = raw.created_at ?? now;
  const updatedAt = raw.updated_at ?? createdAt;
  const edgeStatus = raw.edge_status ?? deriveEdgeStatus(raw.status);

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

/**
 * Maps real edge PresenceStatus (`online|running|waiting_for_you|offline`) to UI status.
 */
export function mapEdgePresenceStatus(
  status: EdgePresenceStatus | AgentPresenceStatus | string | undefined,
): AgentPresenceStatus {
  switch (status) {
    case 'online':
      return 'online';
    case 'running':
      return 'running';
    case 'waiting_for_you':
    case 'waiting':
      return 'waiting';
    case 'offline':
    default:
      return 'offline';
  }
}

export type RawPresenceInput = Partial<Omit<EdgePresenceRecord, 'status'>> &
  Partial<Omit<PresenceNode, 'status' | 'role'>> & {
    status?: EdgePresenceStatus | AgentPresenceStatus | string;
    role?: EdgeRole;
  };

/**
 * Maps a real edge PresenceRow (from GET /v1/presence or SSE `event: presence`) into PresenceNode.
 */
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

export function parseStandardTags(rawTags: string | string[] | null | undefined): string[] {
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
    // Fall back to comma-separated tags if not JSON.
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

/**
 * Maps a real edge StandardRow (where `tags` is JSON-encoded string[] in D1) into Standard.
 */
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

/**
 * Maps a real edge ScheduleRow (`cron`, `enabled: 0|1`) into Schedule.
 */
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

/**
 * Maps a real edge SSE message frame or POST /v1/messages response merged with request payload.
 */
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

/**
 * Incremental SSE parser for fetch() ReadableStream chunks,
 * preserving multi-line data fields, event types, and numeric Last-Event-ID.
 */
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

export class SnxwBoardClient {
  private readonly baseUrl: string;
  private readonly token?: string;
  private readonly authMode: AuthMode;
  private readonly fetchImpl: typeof fetch;

  constructor(options: ApiClientOptions) {
    const normalized = sanitizeApiBaseUrl(options.baseUrl);
    if (!normalized) {
      throw new Error('API URL must be a valid http:// or https:// URL');
    }
    this.baseUrl = normalized;
    this.token = options.token?.trim() || undefined;
    this.authMode = options.authMode ?? 'bearer';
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
    return this.authMode === 'cloudflare_access' ? 'include' : 'same-origin';
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const hasBody = init.body !== undefined;
    const headers = this.buildHeaders(
      hasBody ? { 'Content-Type': 'application/json' } : undefined,
    );

    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      ...init,
      credentials: this.getCredentials(),
      headers: {
        ...headers,
        ...(init.headers as Record<string, string> | undefined),
      },
    });

    if (!response.ok) {
      const rawError = await response.text().catch(() => '');
      const safeBody = redactSecret(rawError, this.token);
      throw new ApiError(response.status, safeBody);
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
      const rawError = await response.text().catch(() => '');
      throw new ApiError(response.status, redactSecret(rawError, this.token));
    }
    return (await response.json()) as { ok: boolean; service: string };
  }

  async getCards(params?: {
    status?: EdgeCardStatus;
    assignee?: string;
    lease_agent?: string;
    limit?: number;
  }): Promise<Card[]> {
    const query = new URLSearchParams();
    if (params?.status) query.set('status', params.status);
    if (params?.assignee) query.set('assignee', params.assignee);
    if (params?.lease_agent) query.set('lease_agent', params.lease_agent);
    if (params?.limit) query.set('limit', String(params.limit));
    const suffix = query.toString() ? `?${query.toString()}` : '';

    const raw = await this.request<{ cards?: RawCardInput[] }>(`/v1/cards${suffix}`, {
      method: 'GET',
    });
    const list = Array.isArray(raw?.cards) ? raw.cards : [];
    return list.map(mapEdgeCard);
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

    const raw = await this.request<{ card?: RawCardInput }>('/v1/cards', {
      method: 'POST',
      body: JSON.stringify(edgeBody),
    });
    const cardInput =
      isRecord(raw) && 'card' in raw && isRecord(raw.card)
        ? (raw.card as RawCardInput)
        : (raw as RawCardInput);
    const mapped = mapEdgeCard(cardInput);
    return {
      ...mapped,
      repo: payload.repo?.trim() || mapped.repo,
      branch: payload.branch?.trim() || mapped.branch,
    };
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
    const standardInput =
      isRecord(raw) && 'standard' in raw && isRecord(raw.standard)
        ? (raw.standard as RawStandardInput)
        : (raw as RawStandardInput);
    return mapEdgeStandard(standardInput);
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
    const scheduleInput =
      isRecord(raw) && 'schedule' in raw && isRecord(raw.schedule)
        ? (raw.schedule as RawScheduleInput)
        : (raw as RawScheduleInput);
    return mapEdgeSchedule(scheduleInput);
  }

  async deleteSchedule(scheduleId: string): Promise<void> {
    await this.request<{ id: string; deleted: boolean }>(
      `/v1/schedules/${encodeURIComponent(scheduleId)}`,
      {
        method: 'DELETE',
      },
    );
  }

  /**
   * Connects to GET /v1/inbox/stream?handle=@owner via fetch() streaming
   * (never EventSource, never token in URL) with automatic Last-Event-ID reconnect.
   */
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

    const run = async (): Promise<void> => {
      while (!closed && !controller.signal.aborted) {
        options.onStatusChange?.(retries === 0 ? 'connecting' : 'reconnecting');

        try {
          const headers = this.buildHeaders({
            Accept: 'text/event-stream',
            'Cache-Control': 'no-cache',
          });
          // Edge requires Last-Event-ID to be a non-negative integer.
          if (parser.lastEventId && /^\d+$/.test(parser.lastEventId)) {
            headers['Last-Event-ID'] = parser.lastEventId;
          }

          const url = `${this.baseUrl}/v1/inbox/stream?handle=${encodeURIComponent(options.handle)}`;
          const response = await this.fetchImpl(url, {
            method: 'GET',
            headers,
            credentials: this.getCredentials(),
            signal: controller.signal,
          });

          if (response.status === 401 || response.status === 403) {
            const rawError = await response.text().catch(() => '');
            const safeBody = redactSecret(rawError, this.token);
            authRejected = true;
            options.onError?.(
              new ApiError(response.status, safeBody, 'Signed out / token rejected'),
            );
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

          while (!closed && !controller.signal.aborted) {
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
          options.onError?.(err);
        }

        if (closed || controller.signal.aborted) break;

        retries += 1;
        if (retries > maxRetries) break;

        options.onStatusChange?.('reconnecting');
        const backoff = computeReconnectDelayMs(retries, reconnectDelayMs, maxReconnectDelayMs);
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, backoff);
          controller.signal.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              resolve();
            },
            { once: true },
          );
        });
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
      },
      getLastEventId: () => parser.lastEventId,
    };
  }
}
