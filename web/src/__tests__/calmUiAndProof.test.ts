/** @vitest-environment happy-dom */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { extractCardProof, ReviewInbox } from '../components/ReviewInbox';
import { mapEdgeCard, type RawCardInput } from '../lib/api';
import type { ConnectionConfig, DeviceRecord } from '../lib/types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const LIVE_CONFIG: ConnectionConfig = {
  apiUrl: 'https://api.example.com',
  authMode: 'bearer',
  ownerHandle: '@owner',
  localDaemonUrl: 'http://127.0.0.1:7766',
};

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function makeEdgeCard(overrides: Partial<RawCardInput> = {}): RawCardInput {
  return {
    id: 'card_proof',
    title: 'Proof card',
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
    created_at: '2026-12-28T04:00:00Z',
    updated_at: '2026-12-28T04:05:00Z',
    ...overrides,
  };
}

function makeDevice(overrides: Partial<DeviceRecord> = {}): DeviceRecord {
  return {
    id: 'dev_1',
    workspace_id: 'ws_1',
    device_name: 'Workstation',
    machine_id: 'machine-1',
    os: 'linux',
    arch: 'amd64',
    handle: '@owner',
    connected_agents: ['claude', 'codex'],
    last_seen_at: '2026-12-28T04:00:00Z',
    created_at: '2026-12-28T03:00:00Z',
    updated_at: '2026-12-28T04:00:00Z',
    revoked_at: null,
    online: true,
    presence_status: 'online',
    presence_updated_at: '2026-12-28T04:00:00Z',
    ...overrides,
  };
}

function stubLiveApi(options: { devices?: DeviceRecord[]; presence?: unknown[] } = {}): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v1/inbox/stream')) {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(':ok\n\n'));
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        );
      }
      if (url.includes('/v1/cards')) {
        return jsonResponse({ cards: [], wip_cap: { active_needs_you: 0, max_needs_you: 5, paused: false } });
      }
      if (url.includes('/v1/presence')) {
        return jsonResponse({ presence: options.presence ?? [] });
      }
      if (url.includes('/v1/standards')) {
        return jsonResponse({ standards: [] });
      }
      if (url.includes('/v1/schedules')) {
        return jsonResponse({ schedules: [] });
      }
      if (url.includes('/v1/devices')) {
        return jsonResponse({ devices: options.devices ?? [] });
      }
      return jsonResponse({});
    }),
  );
}

function render(ui: React.ReactElement) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root: Root = createRoot(container);
  act(() => {
    root.render(ui);
  });
  return {
    container,
    rerender(next: React.ReactElement) {
      act(() => {
        root.render(next);
      });
    },
    unmount() {
      act(() => {
        root.unmount();
      });
      container.remove();
    },
  };
}

async function flush(times = 6): Promise<void> {
  for (let i = 0; i < times; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  }
}

async function click(el: Element): Promise<void> {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
}

function navButtonTexts(container: HTMLElement, label: string): string[] {
  const nav = container.querySelector(`nav[aria-label="${label}"]`);
  if (!nav) return [];
  return Array.from(nav.querySelectorAll('button')).map((button) =>
    (button.textContent ?? '').replace(/\s+/g, ' ').trim(),
  );
}

describe('calm 4-tab primary navigation', () => {
  let mounted: ReturnType<typeof render> | null = null;

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    stubLiveApi();
  });

  afterEach(() => {
    mounted?.unmount();
    mounted = null;
    localStorage.clear();
    sessionStorage.clear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('shows only Inbox, Docs, Devices, and Standards by default on desktop and mobile', async () => {
    mounted = render(
      React.createElement(App, {
        initialConfig: LIVE_CONFIG,
        initialToken: 'test-token-live',
        initialTab: 'inbox',
      }),
    );
    await flush();

    const desktop = navButtonTexts(mounted.container, 'Primary');
    expect(desktop.some((text) => text.includes('Review Inbox'))).toBe(true);
    expect(desktop.some((text) => text.includes('Documents'))).toBe(true);
    expect(desktop.some((text) => text.includes('Devices'))).toBe(true);
    expect(desktop.some((text) => text.includes('Standards'))).toBe(true);
    for (const hidden of [
      'Delivery Board',
      'Tasks',
      'Ops',
      'Factory',
      'Ship',
      'Projects',
      'Graph',
      'Workspace',
      'Fleet & Cron',
    ]) {
      expect(desktop.some((text) => text.includes(hidden))).toBe(false);
    }

    const mobile = navButtonTexts(mounted.container, 'Mobile Navigation');
    expect(mobile).toEqual(['Inbox', 'Docs', 'Devices', 'Standards']);
  });

  it('reveals advanced views behind the More toggle and persists the choice in localStorage', async () => {
    mounted = render(
      React.createElement(App, {
        initialConfig: LIVE_CONFIG,
        initialToken: 'test-token-live',
        initialTab: 'inbox',
      }),
    );
    await flush();

    const more = mounted.container.querySelector('button[aria-label="More views"]');
    expect(more).not.toBeNull();
    await click(more!);

    const expanded = navButtonTexts(mounted.container, 'Primary');
    for (const label of [
      'Delivery Board',
      'Tasks',
      'Ops',
      'Factory',
      'Ship',
      'Projects',
      'Graph',
      'Workspace',
      'Fleet & Cron',
    ]) {
      expect(expanded.some((text) => text.includes(label))).toBe(true);
    }
    expect(localStorage.getItem('snxwboard.nav.expanded.v1')).toBe('1');

    mounted.unmount();
    mounted = render(
      React.createElement(App, {
        initialConfig: LIVE_CONFIG,
        initialToken: 'test-token-live',
        initialTab: 'inbox',
      }),
    );
    await flush();
    expect(
      navButtonTexts(mounted.container, 'Primary').some((text) => text.includes('Delivery Board')),
    ).toBe(true);

    const moreAgain = mounted.container.querySelector('button[aria-label="More views"]');
    await click(moreAgain!);
    expect(localStorage.getItem('snxwboard.nav.expanded.v1')).toBe('0');
    expect(
      navButtonTexts(mounted.container, 'Primary').some((text) => text.includes('Delivery Board')),
    ).toBe(false);
  });

  it('keeps an advanced active tab visible and renders its view when selected directly', async () => {
    mounted = render(
      React.createElement(App, {
        initialConfig: LIVE_CONFIG,
        initialToken: 'test-token-live',
        initialTab: 'board',
      }),
    );
    await flush();

    const desktop = navButtonTexts(mounted.container, 'Primary');
    expect(desktop.some((text) => text.includes('Delivery Board'))).toBe(true);
    expect(desktop.some((text) => text.includes('Fleet & Cron'))).toBe(false);
    expect((mounted.container.textContent ?? '').includes('Delivery Board')).toBe(true);
    expect((mounted.container.textContent ?? '').includes('Ready')).toBe(true);
  });

  it('renders the dedicated Devices view with presence and device management', async () => {
    stubLiveApi({
      devices: [makeDevice()],
      presence: [
        {
          handle: '@owner',
          machine_id: 'machine-1',
          status: 'online',
          repo: 'acme/snxwboard',
          branch: 'main',
          active_card_id: null,
          updated_at: '2026-12-28T04:00:00Z',
        },
      ],
    });
    mounted = render(
      React.createElement(App, {
        initialConfig: LIVE_CONFIG,
        initialToken: 'test-token-live',
        initialTab: 'devices',
      }),
    );
    await flush();

    const text = mounted.container.textContent ?? '';
    expect(text).toContain('Devices');
    expect(text).toContain('Connected Devices');
    expect(text).toContain('snxw login');
    expect(text).toContain('https://mcp.snxwboard.app');
    expect(text).toContain('Workstation');
    expect(text).toContain('claude');
    expect(text).toContain('codex');
    expect(text).toContain('Revoke');
    expect(text).toContain('Live Agent Presence');
    expect(text).toContain('acme/snxwboard');
  });
});

describe('15-second guided empty-state onboarding', () => {
  const baseProps = {
    selectedCardId: null,
    onSelectCard: () => undefined,
    showOtherStatuses: false,
    onToggleShowOtherStatuses: () => undefined,
    reviseCardId: null,
    onOpenRevise: () => undefined,
    onDecision: async () => undefined,
    busyCardId: null,
    streamStatus: 'connected' as const,
  };

  it('renders Quick Start when there are no cards and no connected devices', () => {
    const html = renderToStaticMarkup(
      React.createElement(ReviewInbox, {
        ...baseProps,
        cards: [],
        connectedDevicesCount: 0,
        onOpenDevices: () => undefined,
      }),
    );
    expect(html).toContain('Connect your first machine in 15 seconds');
    expect(html).toContain(
      'Keep using Claude Code, Codex, Cursor, or OpenCode. Only decisions that need you land here.',
    );
    expect(html).toContain('curl -fsSL https://snxwboard.app/install.sh | sh &amp;&amp; snxw login');
    expect(html).toContain('Click Approve in your browser');
    expect(html).toContain('https://mcp.snxwboard.app');
    expect(html).toContain('Manage Connected Devices');
    expect(html).not.toContain('Inbox zero');
  });

  it('renders the calm Inbox zero state when a device is connected or cards exist', () => {
    const withDevice = renderToStaticMarkup(
      React.createElement(ReviewInbox, {
        ...baseProps,
        cards: [],
        connectedDevicesCount: 1,
        onOpenDevices: () => undefined,
      }),
    );
    expect(withDevice).toContain('Inbox zero');
    expect(withDevice).toContain('nothing needs you right now');
    expect(withDevice).not.toContain('Connect your first machine in 15 seconds');

    const otherCard = mapEdgeCard(makeEdgeCard({ status: 'running' }));
    const withCards = renderToStaticMarkup(
      React.createElement(ReviewInbox, {
        ...baseProps,
        cards: [otherCard],
        connectedDevicesCount: 0,
      }),
    );
    expect(withCards).toContain('Inbox zero');
    expect(withCards).not.toContain('Connect your first machine in 15 seconds');
  });

  it('shows Quick Start in the live App inbox on a brand-new workspace', async () => {
    localStorage.clear();
    stubLiveApi();
    const mounted = render(
      React.createElement(App, {
        initialConfig: LIVE_CONFIG,
        initialToken: 'test-token-live',
        initialTab: 'inbox',
      }),
    );
    await flush();
    const text = mounted.container.textContent ?? '';
    expect(text).toContain('Connect your first machine in 15 seconds');
    const manage = Array.from(mounted.container.querySelectorAll('button')).find((button) =>
      (button.textContent ?? '').includes('Manage Connected Devices'),
    );
    expect(manage).toBeTruthy();
    await click(manage!);
    await flush();
    expect((mounted.container.textContent ?? '').includes('Connected Devices')).toBe(true);
    mounted.unmount();
    vi.unstubAllGlobals();
  });
});

describe('extractCardProof and proof-on-review-card', () => {
  it('extracts goal, categorized safe https proof links, and verification lines', () => {
    const card = mapEdgeCard(
      makeEdgeCard({
        description: [
          'Goal: Ship a calm Review Inbox',
          'Pull request: https://github.com/acme/repo/pull/42',
          'Video: https://cdn.example.com/demo.mp4 and https://loom.com/share/abc123',
          'Screenshot: https://cdn.example.com/shot.png',
          'Docs: https://docs.example.com/spec.',
          'Bad: javascript:alert(1) data:text/html,hi http://evil.example/track',
          'Tests: vitest run — 12 passed',
          'PASS lint',
        ].join('\n'),
        reviewer_notes: 'Verification: manual review approved',
      }),
    );

    const proof = extractCardProof(card);
    expect(proof.goal).toBe('Ship a calm Review Inbox');
    expect(proof.links.map((link) => link.kind)).toEqual([
      'pr',
      'video',
      'video',
      'screenshot',
      'link',
    ]);
    expect(proof.links.map((link) => link.url)).toEqual([
      'https://github.com/acme/repo/pull/42',
      'https://cdn.example.com/demo.mp4',
      'https://loom.com/share/abc123',
      'https://cdn.example.com/shot.png',
      'https://docs.example.com/spec',
    ]);
    expect(proof.links.every((link) => link.url.startsWith('https://'))).toBe(true);
    expect(proof.checks).toContain('Tests: vitest run — 12 passed');
    expect(proof.checks).toContain('PASS lint');
    expect(proof.checks).toContain('Verification: manual review approved');
  });

  it('rejects unsafe proof URLs cleanly', () => {
    const card = mapEdgeCard(
      makeEdgeCard({
        description: [
          'javascript:alert(1)',
          'data:text/html,<script>alert(1)</script>',
          'http://evil.example/phish',
          'https://user:pass@example.com/secret',
          '//evil.example/protocol-relative',
        ].join('\n'),
      }),
    );
    const proof = extractCardProof(card);
    expect(proof.links).toEqual([]);
    expect(proof.goal).toBeNull();
  });

  it('renders proof chips and verification status safely on Review cards', () => {
    const card = mapEdgeCard(
      makeEdgeCard({
        description: [
          'Goal: Show proof on every card',
          'PR https://github.com/acme/repo/pull/7',
          'Video https://cdn.example.com/walkthrough.mp4',
          'Shot https://cdn.example.com/result.png',
          'Tests: vitest passed',
          'Evil javascript:alert(1) data:text/html,hi',
        ].join('\n'),
      }),
    );
    const html = renderToStaticMarkup(
      React.createElement(ReviewInbox, {
        cards: [card],
        selectedCardId: card.id,
        onSelectCard: () => undefined,
        showOtherStatuses: false,
        onToggleShowOtherStatuses: () => undefined,
        reviseCardId: null,
        onOpenRevise: () => undefined,
        onDecision: async () => undefined,
        busyCardId: null,
      }),
    );
    expect(html).toContain('Goal:');
    expect(html).toContain('Show proof on every card');
    expect(html).toContain('Video Proof');
    expect(html).toContain('Screenshot Proof');
    expect(html).toContain('Pull Request');
    expect(html).toContain('Tests: vitest passed');
    expect(html).toContain('href="https://github.com/acme/repo/pull/7"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).not.toContain('href="javascript:');
    expect(html).not.toContain('href="data:');
  });

  it('shows a subtle no-proof indicator when a card has neither diff nor proof links', () => {
    const bareCard = mapEdgeCard(makeEdgeCard({ description: 'No attachments yet' }));
    const html = renderToStaticMarkup(
      React.createElement(ReviewInbox, {
        cards: [bareCard],
        selectedCardId: bareCard.id,
        onSelectCard: () => undefined,
        showOtherStatuses: false,
        onToggleShowOtherStatuses: () => undefined,
        reviseCardId: null,
        onOpenRevise: () => undefined,
        onDecision: async () => undefined,
        busyCardId: null,
      }),
    );
    expect(html).toContain('No proof attached yet');

    const withDiff = mapEdgeCard(
      makeEdgeCard({ description: 'Code change', diff: '@@ -1 +1 @@\n+console.log("ok")' }),
    );
    const diffHtml = renderToStaticMarkup(
      React.createElement(ReviewInbox, {
        cards: [withDiff],
        selectedCardId: withDiff.id,
        onSelectCard: () => undefined,
        showOtherStatuses: false,
        onToggleShowOtherStatuses: () => undefined,
        reviseCardId: null,
        onOpenRevise: () => undefined,
        onDecision: async () => undefined,
        busyCardId: null,
      }),
    );
    expect(diffHtml).not.toContain('No proof attached yet');
  });
});
