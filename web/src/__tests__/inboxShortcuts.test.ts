// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import type { ConnectionConfig, EdgeCardRecord } from '../lib/types';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface DecisionCall {
  cardId: string;
  body: Record<string, unknown>;
}

function makeEdgeCard(overrides: Partial<EdgeCardRecord>): EdgeCardRecord {
  return {
    id: 'card_default',
    title: 'Default card',
    description: 'Card summary',
    status: 'review',
    assignee: '@builder-1',
    lease_agent: '@builder-1',
    lease_expires_at: null,
    snoozed_until: null,
    blocked_by: [],
    revision_token: 'rev_1',
    version: 1,
    created_by: '@owner',
    created_at: '2026-12-02T04:00:00Z',
    updated_at: '2026-12-02T04:05:00Z',
    ...overrides,
  };
}

const LIVE_CONFIG: ConnectionConfig = {
  apiUrl: 'https://api.example.com',
  authMode: 'bearer',
  ownerHandle: '@owner',
  localDaemonUrl: 'http://127.0.0.1:7766',
  demoMode: false,
};

function setupMockApi(cards: EdgeCardRecord[]) {
  const decisionCalls: DecisionCall[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';

    if (url.includes('/v1/inbox/stream')) {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(':ok\n\n'));
          init?.signal?.addEventListener('abort', () => {
            try {
              controller.close();
            } catch {
            }
          });
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    }

    const decisionMatch = url.match(/\/v1\/cards\/([^/]+)\/decision$/);
    if (method === 'POST' && decisionMatch) {
      const cardId = decodeURIComponent(decisionMatch[1]!);
      const parsedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      decisionCalls.push({ cardId, body: parsedBody });
      const existing = cards.find((c) => c.id === cardId) ?? makeEdgeCard({ id: cardId });
      const nextStatus =
        parsedBody.action === 'approve'
          ? 'done'
          : parsedBody.action === 'revise'
            ? 'todo'
            : 'ready';
      return new Response(
        JSON.stringify({
          card: {
            ...existing,
            status: nextStatus,
            lease_agent: null,
            snoozed_until: null,
            version: existing.version + 1,
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }

    const snoozeMatch = url.match(/\/v1\/cards\/([^/]+)\/snooze$/);
    if (method === 'POST' && snoozeMatch) {
      const cardId = decodeURIComponent(snoozeMatch[1]!);
      const parsedBody = JSON.parse(String(init?.body ?? '{}')) as { duration_minutes?: number | null };
      decisionCalls.push({ cardId, body: { action: 'snooze', ...parsedBody } });
      const existing = cards.find((c) => c.id === cardId) ?? makeEdgeCard({ id: cardId });
      const duration = parsedBody.duration_minutes;
      const snoozedUntil =
        duration === null || duration === 0
          ? null
          : new Date(Date.now() + (duration ?? 120) * 60_000).toISOString();
      return new Response(
        JSON.stringify({
          card: {
            ...existing,
            snoozed_until: snoozedUntil,
            version: existing.version + 1,
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }

    if (url.includes('/v1/cards')) {
      return new Response(JSON.stringify({ cards }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.includes('/v1/presence')) {
      return new Response(JSON.stringify({ presence: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.includes('/v1/standards')) {
      return new Response(JSON.stringify({ standards: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.includes('/v1/schedules')) {
      return new Response(JSON.stringify({ schedules: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({}), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });

  vi.stubGlobal('fetch', fetchMock);
  return { decisionCalls, fetchMock };
}

async function flushTicks(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

function findButtonByText(root: HTMLElement, text: string): HTMLButtonElement {
  const match = Array.from(root.querySelectorAll('button')).find((btn) =>
    btn.textContent?.includes(text),
  );
  if (!match) {
    throw new Error(`Button containing "${text}" not found`);
  }
  return match;
}

function findCardArticleByTitle(root: HTMLElement, title: string): HTMLElement {
  const match = Array.from(root.querySelectorAll('article')).find((article) =>
    article.textContent?.includes(title),
  );
  if (!match) {
    throw new Error(`Card article containing "${title}" not found`);
  }
  return match;
}

describe('Review Inbox keyboard shortcuts and card-id selection', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.unstubAllGlobals();
    localStorage.clear();
    sessionStorage.clear();
  });

  it('does not send a decision request when a, u, or f is pressed on a highlighted non-decision card', async () => {
    const cards: EdgeCardRecord[] = [
      makeEdgeCard({ id: 'card_needs_1', title: 'First needs-you card', status: 'review' }),
      makeEdgeCard({ id: 'card_needs_2', title: 'Second needs-you card', status: 'review' }),
      makeEdgeCard({ id: 'card_running_1', title: 'Currently running card', status: 'running' }),
    ];
    const { decisionCalls } = setupMockApi(cards);

    await act(async () => {
      root.render(
        createElement(App, {
          initialConfig: LIVE_CONFIG,
          initialToken: 'placeholder-token-shortcuts',
          initialTab: 'inbox',
        }),
      );
    });
    await flushTicks();

    const includeBtn = findButtonByText(container, 'Include other cards');
    await act(async () => {
      includeBtn.click();
    });

    const runningArticle = findCardArticleByTitle(container, 'Currently running card');
    await act(async () => {
      runningArticle.click();
    });

    for (const key of ['a', 'u', 'f']) {
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
      });
      await flushTicks();
    }

    expect(decisionCalls).toEqual([]);
    expect(container.querySelector('textarea')).toBeNull();
    expect(container.textContent).toMatch(/not awaiting a decision/i);
  });

  it('approves exactly the highlighted second needs-you card when pressing a', async () => {
    const cards: EdgeCardRecord[] = [
      makeEdgeCard({ id: 'card_needs_1', title: 'First needs-you card', status: 'review' }),
      makeEdgeCard({ id: 'card_needs_2', title: 'Second needs-you card', status: 'review' }),
      makeEdgeCard({ id: 'card_running_1', title: 'Currently running card', status: 'running' }),
    ];
    const { decisionCalls } = setupMockApi(cards);

    await act(async () => {
      root.render(
        createElement(App, {
          initialConfig: LIVE_CONFIG,
          initialToken: 'placeholder-token-shortcuts',
          initialTab: 'inbox',
        }),
      );
    });
    await flushTicks();

    const includeBtn = findButtonByText(container, 'Include other cards');
    await act(async () => {
      includeBtn.click();
    });

    const secondNeedsYou = findCardArticleByTitle(container, 'Second needs-you card');
    await act(async () => {
      secondNeedsYou.click();
    });

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }));
    });
    await flushTicks();

    expect(decisionCalls).toEqual([
      {
        cardId: 'card_needs_2',
        body: { action: 'approve' },
      },
    ]);
  });

  it('navigates all visible cards with j/k by card id without approving non-decision cards', async () => {
    const cards: EdgeCardRecord[] = [
      makeEdgeCard({ id: 'card_needs_1', title: 'First needs-you card', status: 'review' }),
      makeEdgeCard({ id: 'card_needs_2', title: 'Second needs-you card', status: 'review' }),
      makeEdgeCard({ id: 'card_running_1', title: 'Currently running card', status: 'running' }),
    ];
    const { decisionCalls } = setupMockApi(cards);

    await act(async () => {
      root.render(
        createElement(App, {
          initialConfig: LIVE_CONFIG,
          initialToken: 'placeholder-token-shortcuts',
          initialTab: 'inbox',
        }),
      );
    });
    await flushTicks();

    const includeBtn = findButtonByText(container, 'Include other cards');
    await act(async () => {
      includeBtn.click();
    });

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true }));
    });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true }));
    });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }));
    });
    await flushTicks();

    expect(decisionCalls).toEqual([]);

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', bubbles: true }));
    });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }));
    });
    await flushTicks();

    expect(decisionCalls).toEqual([
      {
        cardId: 'card_needs_2',
        body: { action: 'approve' },
      },
    ]);
  });

  it('surfaces "Signed out / token rejected" in the UI and stops retrying SSE on 401/403', async () => {
    for (const statusCode of [401, 403] as const) {
      let streamCalls = 0;
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/v1/inbox/stream')) {
          streamCalls += 1;
          return new Response(JSON.stringify({ error: { code: 'unauthorized' } }), {
            status: statusCode,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ cards: [], presence: [], standards: [], schedules: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      });
      vi.stubGlobal('fetch', fetchMock);

      await act(async () => {
        root.render(
          createElement(App, {
            initialConfig: LIVE_CONFIG,
            initialToken: 'placeholder-token-rejected-ui',
            initialTab: 'inbox',
          }),
        );
      });
      await flushTicks();
      await flushTicks();

      expect(streamCalls).toBe(1);
      expect(container.textContent).toContain('Signed out / token rejected');

      await act(async () => {
        root.unmount();
      });
      root = createRoot(container);
    }
  });

  it('snoozes the selected needs-you card when pressing z and moves it out of active Needs You', async () => {
    const cards: EdgeCardRecord[] = [
      makeEdgeCard({ id: 'card_needs_1', title: 'First needs-you card', status: 'review' }),
      makeEdgeCard({ id: 'card_needs_2', title: 'Second needs-you card', status: 'review' }),
    ];
    const { decisionCalls } = setupMockApi(cards);

    await act(async () => {
      root.render(
        createElement(App, {
          initialConfig: LIVE_CONFIG,
          initialToken: 'placeholder-token-snooze',
          initialTab: 'inbox',
        }),
      );
    });
    await flushTicks();

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', bubbles: true }));
    });
    await flushTicks();

    expect(decisionCalls).toEqual([
      {
        cardId: 'card_needs_1',
        body: { action: 'snooze', duration_minutes: 120 },
      },
    ]);
    expect(container.textContent).toContain('1 Needs You');
    expect(container.textContent).toContain('1 snoozed');
  });
});
