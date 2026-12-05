import { describe, expect, it, vi } from 'vitest';
import { buildDecisionPayload } from '../components/ReviewInbox';
import {
  ApiError,
  computeReconnectDelayMs,
  mapBoardStatusToEdge,
  mapEdgeCard,
  mapEdgeMessage,
  mapEdgePresence,
  mapEdgeSchedule,
  mapEdgeStandard,
  SnxwBoardClient,
  SSEStreamParser,
} from '../lib/api';
import { getComposerSuggestions, parseQuickCapture } from '../lib/quickCapture';
import type {
  EdgeCardRecord,
  EdgeDecisionResponse,
  EdgeMessageRecord,
  EdgePostMessageResponse,
  EdgePresenceRecord,
  EdgeScheduleRecord,
  EdgeStandardRecord,
  SSEEvent,
  StreamStatus,
} from '../lib/types';

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: status === 204 ? undefined : { 'Content-Type': 'application/json' },
  });
}

function makeChunkedStream(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}

function makeEdgeCard(overrides: Partial<EdgeCardRecord> = {}): EdgeCardRecord {
  return {
    id: 'card_101',
    title: 'Implement SSE cursor resume',
    description: 'Ensure Last-Event-ID replays missed messages.',
    status: 'ready',
    assignee: '@builder-1',
    lease_agent: '@builder-1',
    lease_expires_at: null,
    snoozed_until: null,
    blocked_by: [],
    revision_token: 'rev_1',
    version: 1,
    created_by: '@owner',
    created_at: '2026-12-02T04:10:00Z',
    updated_at: '2026-12-02T04:15:00Z',
    ...overrides,
  };
}

describe('SnxwBoardClient REST mappers and outbound payloads', () => {
  it('maps all 7 edge card statuses, presence, JSON-tagged standards, and cron schedules', () => {
    const edgeCards: EdgeCardRecord[] = [
      makeEdgeCard({ id: 'c_triage', status: 'triage', assignee: null, lease_agent: null }),
      makeEdgeCard({ id: 'c_todo', status: 'todo' }),
      makeEdgeCard({ id: 'c_ready', status: 'ready' }),
      makeEdgeCard({ id: 'c_run', status: 'running' }),
      makeEdgeCard({ id: 'c_blk', status: 'blocked' }),
      makeEdgeCard({ id: 'c_rev', status: 'review' }),
      makeEdgeCard({ id: 'c_done', status: 'done', lease_agent: null }),
    ];

    const mappedCards = edgeCards.map(mapEdgeCard);
    expect(mappedCards.map((c) => c.status)).toEqual([
      'ready',
      'ready',
      'ready',
      'running',
      'blocked',
      'needs_you',
      'shipped',
    ]);
    expect(mappedCards[0]?.assignee_handle).toBe('@owner');
    expect(mappedCards[5]?.edge_status).toBe('review');
    expect(mapBoardStatusToEdge('needs_you')).toBe('review');
    expect(mapBoardStatusToEdge('shipped')).toBe('done');

    const edgePresence: EdgePresenceRecord = {
      handle: '@builder-1',
      machine_id: 'workstation-01',
      status: 'waiting_for_you',
      repo: 'example/control-plane',
      branch: 'feat/sse-cursor',
      active_card_id: 'card_101',
      updated_at: '2026-12-02T04:30:00Z',
      stale: false,
    };
    expect(mapEdgePresence(edgePresence)).toMatchObject({
      id: '@builder-1::workstation-01',
      machine_name: 'workstation-01',
      handle: '@builder-1',
      role: 'builder',
      status: 'waiting',
      stale: false,
      active_repo: 'example/control-plane',
      active_branch: 'feat/sse-cursor',
      current_card_id: 'card_101',
    });

    const edgeStandard: EdgeStandardRecord = {
      id: 'std_wal_01',
      title: 'Checkpoint WAL before backup',
      body: 'Run PRAGMA wal_checkpoint(TRUNCATE) before snapshotting.',
      tags: JSON.stringify(['storage', 'card:card_101']),
      status: 'active',
      created_by: '@owner',
      created_at: '2026-12-02T03:00:00Z',
      updated_at: '2026-12-02T03:05:00Z',
    };
    expect(mapEdgeStandard(edgeStandard)).toMatchObject({
      id: 'std_wal_01',
      uri: 'snxw://standards/std_wal_01',
      category: 'storage',
      tags: ['storage', 'card:card_101'],
      source_card_id: 'card_101',
      status: 'active',
    });

    const edgeSchedule: EdgeScheduleRecord = {
      id: 'sch_01',
      name: 'Nightly audit',
      cron: '0 2 * * *',
      from_handle: '@owner',
      to_handle: '@reviewer',
      command: '/review',
      body: 'Run nightly security audit.',
      enabled: 1,
      last_run_at: '2026-12-01T02:00:00Z',
      next_run_at: '2026-12-02T02:00:00Z',
      created_by: '@owner',
      created_at: '2026-12-01T00:00:00Z',
      updated_at: '2026-12-01T02:00:00Z',
    };
    expect(mapEdgeSchedule(edgeSchedule)).toMatchObject({
      id: 'sch_01',
      name: 'Nightly audit',
      cron: '0 2 * * *',
      from_handle: '@owner',
      to_handle: '@reviewer',
      command: '/review',
      enabled: true,
    });
  });

  it('uses credentials: include in cloudflare_access mode and merges POST /v1/messages response', async () => {
    const edgeResp: EdgePostMessageResponse = {
      seq: 42,
      id: 'msg_1',
      status: 'unread',
    };
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      makeJsonResponse(edgeResp, 200),
    );

    const client = new SnxwBoardClient({
      baseUrl: 'https://api.example.com',
      authMode: 'cloudflare_access',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const msg = await client.postMessage({
      card_id: 'card_101',
      from_handle: '@owner',
      to_handle: '@builder-1',
      command: '/review',
      body: 'Please verify SSE cursor bounds.',
    });

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://api.example.com/v1/messages');
    expect(init?.method).toBe('POST');
    expect(init?.credentials).toBe('include');
    expect(msg).toMatchObject({
      id: 'msg_1',
      seq: 42,
      from_handle: '@owner',
      to_handle: '@builder-1',
      status: 'unread',
    });
  });

  it('normalizes API URLs with trailing /v1 or trailing slashes so requests never hit /v1/v1/...', async () => {
    const requestedUrls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.endsWith('/health')) {
        return makeJsonResponse({ ok: true, service: 'snxwboard-edge' });
      }
      if (url.includes('/v1/inbox/stream')) {
        return new Response(makeChunkedStream([':ok\n\n']), {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }
      return makeJsonResponse({ cards: [] });
    });

    for (const rawBase of [
      'https://api.example.com/',
      'https://api.example.com/v1',
      'https://api.example.com/v1/',
      'https://api.example.com/v1///',
    ]) {
      requestedUrls.length = 0;
      const client = new SnxwBoardClient({
        baseUrl: rawBase,
        token: 'placeholder-token-norm',
        fetchImpl: fetchMock as unknown as typeof fetch,
      });

      await client.checkHealth();
      await client.getCards();
      const sub = client.subscribeInboxStream({
        handle: '@owner',
        maxRetries: 0,
        onEvent: () => undefined,
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      sub.close();

      expect(requestedUrls).toEqual([
        'https://api.example.com/health',
        'https://api.example.com/v1/cards',
        'https://api.example.com/v1/inbox/stream?handle=%40owner',
      ]);
    }
  });
});

describe('SSEStreamParser and fetch-based Last-Event-ID reconnect', () => {
  it('parses chunked SSE frames, multi-line data, and updates lastEventId', () => {
    const parser = new SSEStreamParser();

    const first = parser.feed('id: 41\nevent: card\ndata: {"id":"card_1"}\n');
    expect(first).toEqual([]);
    expect(parser.lastEventId).toBe('41');

    const second = parser.feed(
      '\n: keepalive comment\nid: 42\nevent: message\ndata: line1\ndata: line2\n\n',
    );
    expect(second).toEqual([
      { id: '41', event: 'card', data: '{"id":"card_1"}' },
      { id: '42', event: 'message', data: 'line1\nline2' },
    ]);
    expect(parser.lastEventId).toBe('42');
  });

  it('streams via fetch() with Bearer auth header and sends numeric Last-Event-ID on reconnect', async () => {
    const received: SSEEvent[] = [];
    let callCount = 0;

    const fetchMock = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => {
      callCount += 1;
      if (callCount === 1) {
        return new Response(
          makeChunkedStream([
            'id: 1001\nevent: message\ndata: {"seq":1001,"id":"msg_1","thread_id":null,"card_id":null,"from_handle":"@builder-1","to_handle":"@owner","command":null,"body":"first","status":"unread","created_at":"2026-12-02T04:30:00Z"}\n\n',
          ]),
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
        );
      }
      return new Response(
        makeChunkedStream([
          'id: 1002\nevent: message\ndata: {"seq":1002,"id":"msg_2","thread_id":null,"card_id":null,"from_handle":"@builder-1","to_handle":"@owner","command":null,"body":"second","status":"unread","created_at":"2026-12-02T04:31:00Z"}\n\n',
        ]),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      );
    });

    const client = new SnxwBoardClient({
      baseUrl: 'https://api.example.com',
      token: 'placeholder-token-sse',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const sub = client.subscribeInboxStream({
      handle: '@owner',
      reconnectDelayMs: 10,
      maxRetries: 2,
      onEvent: (evt) => {
        received.push(evt);
        if (received.length >= 2) sub.close();
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 120));
    sub.close();

    expect(received.length).toBe(2);
    expect(sub.getLastEventId()).toBe('1002');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]![0]).toBe(
      'https://api.example.com/v1/inbox/stream?handle=%40owner',
    );
    expect((fetchMock.mock.calls[0]![1]?.headers as Record<string, string>).Authorization).toBe(
      'Bearer placeholder-token-sse',
    );
    expect((fetchMock.mock.calls[1]![1]?.headers as Record<string, string>)['Last-Event-ID']).toBe(
      '1001',
    );

    const parsedMsg = mapEdgeMessage(JSON.parse(received[0]!.data) as EdgeMessageRecord);
    expect(parsedMsg).toMatchObject({ id: 'msg_1', seq: 1001, body: 'first' });
  });

  it('stops retrying immediately on 401 and 403 and emits auth_error', async () => {
    for (const statusCode of [401, 403] as const) {
      const statuses: StreamStatus[] = [];
      const errors: unknown[] = [];
      const fetchMock = vi.fn(async () =>
        new Response(JSON.stringify({ error: { code: 'unauthorized', message: 'rejected' } }), {
          status: statusCode,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      const client = new SnxwBoardClient({
        baseUrl: 'https://api.example.com',
        token: 'placeholder-token-rejected',
        fetchImpl: fetchMock as unknown as typeof fetch,
      });

      const sub = client.subscribeInboxStream({
        handle: '@owner',
        reconnectDelayMs: 5,
        onEvent: () => undefined,
        onStatusChange: (status) => statuses.push(status),
        onError: (err) => errors.push(err),
      });

      await new Promise((resolve) => setTimeout(resolve, 60));
      sub.close();

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(statuses).toEqual(['connecting', 'auth_error']);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toBeInstanceOf(ApiError);
      expect((errors[0] as ApiError).status).toBe(statusCode);
    }
  });

  it('retries transient 5xx failures with capped exponential backoff and recovers', async () => {
    expect(computeReconnectDelayMs(1, 1500, 15000)).toBe(1500);
    expect(computeReconnectDelayMs(2, 1500, 15000)).toBe(2250);
    expect(computeReconnectDelayMs(20, 1500, 15000)).toBe(15000);

    let attempts = 0;
    const statuses: StreamStatus[] = [];
    const received: SSEEvent[] = [];

    const fetchMock = vi.fn(async () => {
      attempts += 1;
      if (attempts <= 2) {
        return new Response('temporary outage', { status: 503 });
      }
      return new Response(
        makeChunkedStream(['id: 55\nevent: message\ndata: {"id":"msg_ok","body":"ok"}\n\n']),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      );
    });

    const client = new SnxwBoardClient({
      baseUrl: 'https://api.example.com',
      token: 'placeholder-token-retry',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const sub = client.subscribeInboxStream({
      handle: '@owner',
      reconnectDelayMs: 5,
      maxReconnectDelayMs: 15,
      maxRetries: 5,
      onStatusChange: (status) => statuses.push(status),
      onEvent: (evt) => {
        received.push(evt);
        sub.close();
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 120));
    sub.close();

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(statuses).toContain('reconnecting');
    expect(statuses).toContain('connected');
    expect(received).toHaveLength(1);
  });
});

describe('Quick Capture @handle + /command parser', () => {
  it('extracts @handle, /command, and task body in any leading order', () => {
    expect(parseQuickCapture('@builder-2 /build add rate limiter middleware')).toEqual({
      raw: '@builder-2 /build add rate limiter middleware',
      toHandle: '@builder-2',
      command: '/build',
      body: 'add rate limiter middleware',
      isCardCreation: true,
    });

    expect(parseQuickCapture('/review @reviewer check SQL migrations')).toEqual({
      raw: '/review @reviewer check SQL migrations',
      toHandle: '@reviewer',
      command: '/review',
      body: 'check SQL migrations',
      isCardCreation: false,
    });
  });

  it('defaults to @builder-1 and card creation when no handle or command is given', () => {
    const parsed = parseQuickCapture('fix pagination offset on /v1/cards');
    expect(parsed.toHandle).toBe('@builder-1');
    expect(parsed.command).toBeUndefined();
    expect(parsed.body).toBe('fix pagination offset on /v1/cards');
    expect(parsed.isCardCreation).toBe(true);
  });

  it('provides @handle and /command autocomplete suggestions at cursor', () => {
    const handleSug = getComposerSuggestions('please ask @bu', 14);
    expect(handleSug.trigger).toBe('@');
    expect(handleSug.items).toEqual(['@builder-1', '@builder-2']);

    const cmdSug = getComposerSuggestions('@reviewer /re', 13);
    expect(cmdSug.trigger).toBe('/');
    expect(cmdSug.items).toEqual(['/review']);
  });
});

describe('Review Inbox decision & promote_to_standard payload', () => {
  it('constructs valid edge decision payloads and unwraps { card, message, standard }', async () => {
    expect(buildDecisionPayload('approve')).toEqual({ action: 'approve' });
    expect(buildDecisionPayload('revert')).toEqual({ action: 'revert' });

    const revisePayload = buildDecisionPayload(
      'revise',
      'Always checkpoint SQLite WAL before cold backups.',
      true,
      'Checkpoint SQLite WAL prior to backups',
    );
    expect(revisePayload).toEqual({
      action: 'revise',
      feedback: 'Always checkpoint SQLite WAL before cold backups.',
      promote_to_standard: true,
      standard_title: 'Checkpoint SQLite WAL prior to backups',
    });

    const autoTitled = buildDecisionPayload('revise', 'Keep migrations idempotent.', true, '');
    expect(autoTitled.promote_to_standard).toBe(true);
    expect(autoTitled.standard_title).toBe('Keep migrations idempotent.');

    const edgeDecision: EdgeDecisionResponse = {
      card: makeEdgeCard({
        id: 'card_102',
        status: 'todo',
        lease_agent: null,
        version: 2,
      }),
      message: { seq: 15, id: 'msg_rev_1', status: 'unread' },
      standard: {
        id: 'std_99',
        title: 'Checkpoint SQLite WAL prior to backups',
        body: 'Always checkpoint SQLite WAL before cold backups.',
        tags: JSON.stringify(['card:card_102']),
        status: 'active',
        created_by: '@owner',
        created_at: '2026-12-02T04:40:00Z',
        updated_at: '2026-12-02T04:40:00Z',
      },
    };

    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      makeJsonResponse(edgeDecision),
    );

    const client = new SnxwBoardClient({
      baseUrl: 'https://api.example.com',
      token: 'placeholder-token-decision',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const res = await client.decideCard('card_102', revisePayload);
    expect(res.card.status).toBe('ready');
    expect(res.card.edge_status).toBe('todo');
    expect(res.message).toEqual({ seq: 15, id: 'msg_rev_1', status: 'unread' });
    expect(res.promoted_standard?.id).toBe('std_99');
    expect(res.promoted_standard?.source_card_id).toBe('card_102');
    expect(res.promoted_standard?.uri).toBe('snxw://standards/std_99');
  });

  it('maps snoozed_until and blocked_by and posts POST /v1/cards/:id/snooze', async () => {
    const mapped = mapEdgeCard(
      makeEdgeCard({
        id: 'card_snoozed',
        status: 'review',
        snoozed_until: '2026-12-05T18:00:00Z',
        blocked_by: ['card_prereq'],
      }),
    );
    expect(mapped.snoozed_until).toBe('2026-12-05T18:00:00Z');
    expect(mapped.blocked_by).toEqual(['card_prereq']);

    const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/snooze')) {
        return makeJsonResponse({
          card: makeEdgeCard({
            id: 'card_snoozed',
            status: 'review',
            snoozed_until: '2026-12-05T20:00:00Z',
            version: 2,
          }),
        });
      }
      return makeJsonResponse({
        cards: [makeEdgeCard({ id: 'card_ready', blocked_by: ['card_prereq'] })],
        wip_cap: { active_needs_you: 2, max_needs_you: 5, paused: false },
      });
    });

    const client = new SnxwBoardClient({
      baseUrl: 'https://api.example.com',
      token: 'placeholder-token-snooze',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const withMeta = await client.getCardsWithMeta({ ready: true });
    expect(withMeta.wip_cap).toEqual({ active_needs_you: 2, max_needs_you: 5, paused: false });
    expect(withMeta.cards[0]?.blocked_by).toEqual(['card_prereq']);

    const snoozed = await client.snoozeCard('card_snoozed', 120);
    expect(snoozed.snoozed_until).toBe('2026-12-05T20:00:00Z');
    const [snoozeUrl, snoozeInit] = fetchMock.mock.calls[1]!;
    expect(snoozeUrl).toBe('https://api.example.com/v1/cards/card_snoozed/snooze');
    expect(snoozeInit?.method).toBe('POST');
    expect(JSON.parse(String(snoozeInit?.body))).toEqual({ duration_minutes: 120 });
  });
});
