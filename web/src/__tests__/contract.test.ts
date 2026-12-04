import { describe, expect, it } from 'vitest';
import { buildDecisionPayload } from '../components/ReviewInbox';
import {
  mapEdgeCard,
  mapEdgeMessage,
  mapEdgePresence,
  SnxwBoardClient,
  type RawCardInput,
  type RawMessageInput,
  type RawPresenceInput,
} from '../lib/api';
import type { EdgeRole, SSEEvent } from '../lib/types';

interface EdgeEnvLike {
  CORS_ALLOWED_ORIGINS?: string;
}

interface EdgeAppModule {
  app: {
    fetch: (request: Request, env: EdgeEnvLike) => Response | Promise<Response>;
  };
}

interface EdgeHarnessModule {
  createTestContext: () => { db: { close: () => void }; env: EdgeEnvLike };
  seedIdentity: (
    db: { close: () => void },
    handle: string,
    role: EdgeRole,
    token?: string,
    email?: string,
  ) => Promise<{ handle: string; token: string }>;
}

// Load real edge modules at runtime so web's tsconfig does not re-typecheck edge's
// separate tsconfig (edge runs its own `bun run typecheck`).
async function loadRealEdge(): Promise<{
  edgeApp: EdgeAppModule['app'];
  createTestContext: EdgeHarnessModule['createTestContext'];
  seedIdentity: EdgeHarnessModule['seedIdentity'];
}> {
  const indexSpecifier = '../../../edge/src/index.ts';
  const harnessSpecifier = '../../../edge/test/harness.ts';
  const [{ app: edgeApp }, { createTestContext, seedIdentity }] = (await Promise.all([
    import(/* @vite-ignore */ indexSpecifier),
    import(/* @vite-ignore */ harnessSpecifier),
  ])) as [EdgeAppModule, EdgeHarnessModule];
  return { edgeApp, createTestContext, seedIdentity };
}

/**
 * Adapts the real Hono edge app to a browser-compatible fetch() function so
 * SnxwBoardClient exercises real edge routes, real D1 SQLite migrations, and
 * the real WorkspaceHub Durable Object in-process with zero hand-written fixtures.
 */
function createEdgeFetch(
  edgeApp: EdgeAppModule['app'],
  env: EdgeEnvLike,
  origin?: string,
): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(rawUrl);
    const headers = new Headers(init?.headers);
    if (origin) headers.set('origin', origin);
    const request = new Request(parsed.toString(), {
      method: init?.method ?? 'GET',
      headers,
      body: init?.body,
      signal: init?.signal,
    });
    return edgeApp.fetch(request, env);
  }) as unknown as typeof fetch;
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 3000,
  stepMs = 15,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for contract condition after ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
}

describe('web <-> edge in-process contract', () => {
  it('reconciles cards, decisions, standards, schedules, presence, messages, and SSE against real edge', async () => {
    const { edgeApp, createTestContext, seedIdentity } = await loadRealEdge();
    const { db, env } = createTestContext();
    env.CORS_ALLOWED_ORIGINS = 'https://board.example.com';

    const owner = await seedIdentity(db, '@owner', 'owner');
    const builder = await seedIdentity(db, '@builder-1', 'builder');

    const ownerClient = new SnxwBoardClient({
      baseUrl: 'https://api.example.com',
      token: owner.token,
      fetchImpl: createEdgeFetch(edgeApp, env, 'https://board.example.com'),
    });

    const builderClient = new SnxwBoardClient({
      baseUrl: 'https://api.example.com',
      token: builder.token,
      fetchImpl: createEdgeFetch(edgeApp, env, 'https://board.example.com'),
    });

    // 1. Health check
    const health = await ownerClient.checkHealth();
    expect(health).toEqual({ ok: true, service: 'snxwboard-edge' });

    // 2. Create cards covering real edge statuses & list them back
    const reviewCard = await ownerClient.createCard({
      title: 'Implement cursor replay',
      summary: 'Replay unread messages from D1',
      status: 'review',
      assignee_handle: '@builder-1',
      lease_agent: '@builder-1',
    });
    expect(reviewCard.status).toBe('needs_you');
    expect(reviewCard.edge_status).toBe('review');
    expect(reviewCard.lease_agent).toBe('@builder-1');

    const blockedCard = await ownerClient.createCard({
      title: 'Investigate lock contention',
      status: 'blocked',
      assignee_handle: '@builder-1',
    });
    expect(blockedCard.status).toBe('blocked');
    expect(blockedCard.edge_status).toBe('blocked');

    const listedCards = await ownerClient.getCards();
    expect(listedCards.map((c) => c.id)).toContain(reviewCard.id);
    expect(listedCards.map((c) => c.id)).toContain(blockedCard.id);

    // 3. Revise with feedback + promote to standard (atomic D1 batch)
    const reviseRes = await ownerClient.decideCard(
      reviewCard.id,
      buildDecisionPayload(
        'revise',
        'Always verify Last-Event-ID is a non-negative integer.',
        true,
        'Validate Last-Event-ID cursors',
      ),
    );
    expect(reviseRes.card.status).toBe('ready');
    expect(reviseRes.card.edge_status).toBe('todo');
    expect(reviseRes.card.lease_agent).toBeNull();
    expect(reviseRes.message?.status).toBe('unread');
    expect(reviseRes.promoted_standard?.title).toBe('Validate Last-Event-ID cursors');
    expect(reviseRes.promoted_standard?.source_card_id).toBe(reviewCard.id);

    // 4. Approve and Revert decisions
    const approveRes = await ownerClient.decideCard(
      reviewCard.id,
      buildDecisionPayload('approve'),
    );
    expect(approveRes.card.status).toBe('shipped');
    expect(approveRes.card.edge_status).toBe('done');

    const revertRes = await ownerClient.decideCard(
      blockedCard.id,
      buildDecisionPayload('revert'),
    );
    expect(revertRes.card.status).toBe('ready');
    expect(revertRes.card.edge_status).toBe('ready');

    // 5. Standards create + query (D1 stores tags as JSON text)
    const createdStd = await ownerClient.createStandard({
      title: 'Use explicit CORS allowlists',
      category: 'security',
      body: 'Never return Access-Control-Allow-Origin: * with credentials.',
    });
    expect(createdStd.tags).toEqual(['security']);
    expect(createdStd.category).toBe('security');

    const standards = await ownerClient.getStandards('CORS');
    expect(standards.some((s) => s.id === createdStd.id)).toBe(true);

    // 6. Schedules create (real edge uses `cron`, not `cron_expr`), list, delete
    const createdSchedule = await ownerClient.createSchedule({
      name: 'Morning test sweep',
      cron: '30 6 * * 1-5',
      to_handle: '@builder-1',
      command: '/test',
      body: 'Run full test suite and report to @owner.',
    });
    expect(createdSchedule.cron).toBe('30 6 * * 1-5');
    expect(createdSchedule.enabled).toBe(true);
    expect(createdSchedule.to_handle).toBe('@builder-1');
    expect(createdSchedule.next_run_at).toBeTruthy();

    const schedules = await ownerClient.getSchedules();
    expect(schedules.some((s) => s.id === createdSchedule.id)).toBe(true);
    await ownerClient.deleteSchedule(createdSchedule.id);
    const schedulesAfterDelete = await ownerClient.getSchedules();
    expect(schedulesAfterDelete.some((s) => s.id === createdSchedule.id)).toBe(false);

    // 7. Presence publish + list
    const publishedPresence = await builderClient.publishPresence({
      machine_id: 'builder-node-01',
      status: 'waiting_for_you',
      repo: 'example/control-plane',
      branch: 'feat/web-app',
      active_card_id: reviewCard.id,
    });
    expect(publishedPresence.status).toBe('waiting');
    expect(publishedPresence.handle).toBe('@builder-1');

    const presenceList = await ownerClient.getPresence();
    expect(presenceList).toHaveLength(1);
    expect(presenceList[0]?.machine_name).toBe('builder-node-01');
    expect(presenceList[0]?.status).toBe('waiting');

    // 8. Messages post + ack + real SSE replay and live streaming from WorkspaceHub
    const replayMsg = await builderClient.postMessage({
      card_id: reviewCard.id,
      from_handle: '@builder-1',
      to_handle: '@owner',
      body: 'Unread message before SSE connect',
    });
    expect(replayMsg.seq).toBeGreaterThan(0);

    const sseEvents: SSEEvent[] = [];
    let connected = false;
    const sub = ownerClient.subscribeInboxStream({
      handle: '@owner',
      maxRetries: 0,
      onStatusChange: (status) => {
        if (status === 'connected') connected = true;
      },
      onEvent: (evt) => {
        sseEvents.push(evt);
      },
    });

    try {
      await waitForCondition(() => connected && sseEvents.some((e) => e.event === 'message'));

      // Live card broadcast
      const liveCard = await ownerClient.createCard({
        title: 'Live SSE card update',
        status: 'running',
        assignee_handle: '@builder-1',
      });

      // Live presence broadcast
      await builderClient.publishPresence({
        machine_id: 'builder-node-01',
        status: 'running',
        active_card_id: liveCard.id,
      });

      // Live message broadcast to @owner
      const liveMsg = await builderClient.postMessage({
        card_id: liveCard.id,
        from_handle: '@builder-1',
        to_handle: '@owner',
        command: '/review',
        body: 'Live SSE message frame',
      });

      await waitForCondition(
        () =>
          sseEvents.some((e) => e.event === 'card') &&
          sseEvents.some((e) => e.event === 'presence') &&
          sseEvents.filter((e) => e.event === 'message').length >= 2,
      );

      const cardEvt = sseEvents.find((e) => e.event === 'card')!;
      const mappedLiveCard = mapEdgeCard(JSON.parse(cardEvt.data) as RawCardInput);
      expect(mappedLiveCard.id).toBe(liveCard.id);
      expect(mappedLiveCard.status).toBe('running');

      const presenceEvt = sseEvents.find((e) => e.event === 'presence')!;
      const mappedLivePresence = mapEdgePresence(JSON.parse(presenceEvt.data) as RawPresenceInput);
      expect(mappedLivePresence.handle).toBe('@builder-1');
      expect(mappedLivePresence.status).toBe('running');

      const msgEvts = sseEvents.filter((e) => e.event === 'message');
      const mappedMsgs = msgEvts.map((e) => mapEdgeMessage(JSON.parse(e.data) as RawMessageInput));
      expect(mappedMsgs.map((m) => m.id)).toContain(replayMsg.id);
      expect(mappedMsgs.map((m) => m.id)).toContain(liveMsg.id);

      const cursor = sub.getLastEventId();
      expect(cursor).toBe(String(liveMsg.seq));

      const acked = await ownerClient.ackMessage(liveMsg.id, 'done');
      expect(acked).toEqual({ id: liveMsg.id, status: 'done' });
    } finally {
      sub.close();
      db.close();
    }
  });
});
