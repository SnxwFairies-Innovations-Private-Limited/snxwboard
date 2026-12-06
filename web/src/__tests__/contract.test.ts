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

async function loadRealEdge(): Promise<{
  edgeApp: EdgeAppModule['app'];
  createTestContext: EdgeHarnessModule['createTestContext'];
  seedIdentity: EdgeHarnessModule['seedIdentity'];
}> {
  const indexSpecifier = new URL('../../../edge/src/index.ts', import.meta.url).href;
  const harnessSpecifier = new URL('../../../edge/test/harness.ts', import.meta.url).href;
  const [{ app: edgeApp }, { createTestContext, seedIdentity }] = (await Promise.all([
    import(/* @vite-ignore */ indexSpecifier),
    import(/* @vite-ignore */ harnessSpecifier),
  ])) as [EdgeAppModule, EdgeHarnessModule];
  return { edgeApp, createTestContext, seedIdentity };
}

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

    const health = await ownerClient.checkHealth();
    expect(health).toEqual({ ok: true, service: 'snxwboard-edge' });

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

    const createdStd = await ownerClient.createStandard({
      title: 'Use explicit CORS allowlists',
      category: 'security',
      body: 'Never return Access-Control-Allow-Origin: * with credentials.',
    });
    expect(createdStd.tags).toEqual(['security']);
    expect(createdStd.category).toBe('security');

    await expect(
      builderClient.createStandard({
        title: 'Builder rule',
        category: 'security',
        body: 'Should be rejected with 403.',
      }),
    ).rejects.toMatchObject({ status: 403 });

    const snoozedCard = await ownerClient.snoozeCard(blockedCard.id, 120).catch((err) => err);
    expect((snoozedCard as { status: number }).status).toBe(409);

    const reviewCard2 = await ownerClient.createCard({
      title: 'Snoozable review card',
      status: 'review',
      lease_agent: '@builder-1',
    });
    const snoozedOk = await ownerClient.snoozeCard(reviewCard2.id, 120);
    expect(snoozedOk.snoozed_until).toBeTruthy();
    const unsnoozedOk = await ownerClient.snoozeCard(reviewCard2.id, null);
    expect(unsnoozedOk.snoozed_until).toBeNull();

    const standards = await ownerClient.getStandards('CORS');
    expect(standards.some((s) => s.id === createdStd.id)).toBe(true);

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

      const liveCard = await ownerClient.createCard({
        title: 'Live SSE card update',
        status: 'running',
        assignee_handle: '@builder-1',
      });

      await builderClient.publishPresence({
        machine_id: 'builder-node-01',
        status: 'running',
        active_card_id: liveCard.id,
      });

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
