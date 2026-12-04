import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { DeliveryBoard } from '../components/DeliveryBoard';
import { FleetAndSchedules } from '../components/FleetAndSchedules';
import { ReviewInbox } from '../components/ReviewInbox';
import { SafeText } from '../components/SafeText';
import { StandardsAndSettings } from '../components/StandardsAndSettings';
import { ApiError, mapEdgeCard, SnxwBoardClient } from '../lib/api';
import {
  PRODUCTION_CSP_HEADER,
  PRODUCTION_CSP_META,
  sanitizeApiBaseUrl,
  sanitizeExternalUrl,
  splitTextWithSafeLinks,
} from '../lib/security';

function collectSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (entry === '__tests__' || entry === 'node_modules' || entry === 'dist') continue;
    const stats = statSync(full);
    if (stats.isDirectory()) {
      out.push(...collectSourceFiles(full));
    } else if (full.endsWith('.ts') || full.endsWith('.tsx')) {
      out.push(full);
    }
  }
  return out;
}

describe('browser security controls', () => {
  it('never places bearer token in URLs, query strings, logs, or error messages', async () => {
    const fakeToken = 'tok_fake_secret_must_never_leak_9876543210';
    const seenUrls: string[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      const url = String(input);
      seenUrls.push(url);
      if (url.includes('/v1/cards')) {
        return new Response(
          JSON.stringify({ error: { code: 'unauthorized', message: `bad ${fakeToken}` } }),
          { status: 401, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/v1/inbox/stream')) {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(':ok\n\n'));
              controller.close();
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        );
      }
      return new Response(JSON.stringify({ presence: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const logSpies = [
      vi.spyOn(console, 'log').mockImplementation(() => undefined),
      vi.spyOn(console, 'info').mockImplementation(() => undefined),
      vi.spyOn(console, 'warn').mockImplementation(() => undefined),
      vi.spyOn(console, 'error').mockImplementation(() => undefined),
      vi.spyOn(console, 'debug').mockImplementation(() => undefined),
    ];

    try {
      // Base URL with accidental query/hash must have query/hash stripped.
      const client = new SnxwBoardClient({
        baseUrl: `https://api.example.com/?token=${fakeToken}#frag`,
        token: fakeToken,
        fetchImpl: fetchMock as unknown as typeof fetch,
      });

      await expect(client.getCards()).rejects.toThrow(ApiError);
      try {
        await client.getCards();
      } catch (err) {
        expect(err).toBeInstanceOf(ApiError);
        expect((err as ApiError).message).not.toContain(fakeToken);
        expect((err as ApiError).body).not.toContain(fakeToken);
      }

      await client.getPresence();
      const sub = client.subscribeInboxStream({
        handle: '@owner',
        maxRetries: 0,
        onEvent: () => undefined,
      });
      await new Promise((r) => setTimeout(r, 30));
      sub.close();

      expect(seenUrls.length).toBeGreaterThanOrEqual(3);
      for (const url of seenUrls) {
        expect(url).not.toContain(fakeToken);
        expect(url).not.toContain('token=');
      }

      for (const spy of logSpies) {
        for (const callArgs of spy.mock.calls) {
          expect(JSON.stringify(callArgs)).not.toContain(fakeToken);
        }
      }
    } finally {
      for (const spy of logSpies) spy.mockRestore();
    }
  });

  it('keeps the bearer token completely out of rendered page HTML across all surfaces', () => {
    const fakeToken = 'tok_fake_html_leak_check_1234567890';
    const liveConfig = {
      apiUrl: 'https://api.example.com',
      authMode: 'bearer' as const,
      ownerHandle: '@owner',
      localDaemonUrl: 'http://127.0.0.1:7766',
      demoMode: false,
    };

    for (const tab of ['inbox', 'board', 'fleet', 'standards'] as const) {
      const html = renderToStaticMarkup(
        createElement(App, {
          initialConfig: liveConfig,
          initialToken: fakeToken,
          initialTab: tab,
        }),
      );
      expect(html).not.toContain(fakeToken);
    }

    const settingsHtml = renderToStaticMarkup(
      createElement(StandardsAndSettings, {
        standards: [],
        cards: [],
        config: liveConfig,
        hasToken: true,
        streamStatus: 'connected',
        onCreateStandard: async () => undefined,
        onSaveConfig: () => undefined,
        onClearToken: () => undefined,
        onResetDemo: () => undefined,
      }),
    );
    expect(settingsHtml).not.toContain(fakeToken);
    expect(settingsHtml).toContain('Bearer token active');
  });

  it('renders agent- and user-supplied XSS payloads as escaped text without HTML injection', () => {
    const xss = '<script>alert(1)</script><img src=x onerror=alert(2)>';
    const hostileCard = mapEdgeCard({
      id: 'card_xss',
      title: xss,
      description: `Summary ${xss}`,
      status: 'review',
      assignee: '@builder-1',
      lease_agent: '@builder-1',
      reviewer_notes: `Note ${xss}`,
      diff: `+${xss}`,
    });

    const inboxHtml = renderToStaticMarkup(
      createElement(ReviewInbox, {
        cards: [hostileCard],
        selectedCardId: hostileCard.id,
        onSelectCard: () => undefined,
        showOtherStatuses: false,
        onToggleShowOtherStatuses: () => undefined,
        reviseCardId: null,
        onOpenRevise: () => undefined,
        onDecision: async () => undefined,
        busyCardId: null,
      }),
    );
    expect(inboxHtml).not.toContain('<script>');
    expect(inboxHtml).not.toContain('<img ');
    expect(inboxHtml).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');

    const boardHtml = renderToStaticMarkup(
      createElement(DeliveryBoard, {
        cards: [hostileCard],
        messages: [
          {
            id: 'msg_xss',
            card_id: 'card_xss',
            from_handle: '@builder-1',
            to_handle: '@owner',
            body: xss,
            created_at: '2026-12-02T00:00:00Z',
          },
        ],
        ownerHandle: '@owner',
        availableHandles: ['@builder-1'],
        onCreateCard: async () => undefined,
        onPostMessage: async () => undefined,
      }),
    );
    expect(boardHtml).not.toContain('<script>');
    expect(boardHtml).not.toContain('<img ');

    const fleetHtml = renderToStaticMarkup(
      createElement(FleetAndSchedules, {
        presence: [
          {
            id: 'p1',
            machine_name: xss,
            handle: '@builder-1',
            role: 'builder',
            status: 'online',
            stale: false,
            last_seen_at: '2026-12-02T00:00:00Z',
          },
        ],
        schedules: [
          {
            id: 'sch_xss',
            name: xss,
            cron: '0 9 * * *',
            to_handle: '@builder-1',
            body: xss,
            enabled: true,
          },
        ],
        availableHandles: ['@builder-1'],
        onCreateSchedule: async () => undefined,
        onDeleteSchedule: async () => undefined,
      }),
    );
    expect(fleetHtml).not.toContain('<script>');
    expect(fleetHtml).not.toContain('<img ');
  });

  it('restricts links from data strictly to http and https', () => {
    expect(sanitizeExternalUrl('https://example.com/docs?page=1')).toBe(
      'https://example.com/docs?page=1',
    );
    expect(sanitizeExternalUrl('http://localhost:8787/health')).toBe(
      'http://localhost:8787/health',
    );
    expect(sanitizeExternalUrl('javascript:alert(1)')).toBeNull();
    expect(sanitizeExternalUrl('JAVASCRIPT:alert(1)')).toBeNull();
    expect(sanitizeExternalUrl('data:text/html,<script>alert(1)</script>')).toBeNull();
    expect(sanitizeExternalUrl('vbscript:msgbox(1)')).toBeNull();
    expect(sanitizeExternalUrl('file:///etc/passwd')).toBeNull();
    expect(sanitizeExternalUrl('//evil.example.com/path')).toBeNull();
    expect(sanitizeExternalUrl('https://user:pass@example.com')).toBeNull();

    expect(sanitizeApiBaseUrl('https://api.example.com/v1?token=leak#x')).toBe(
      'https://api.example.com',
    );
    expect(sanitizeApiBaseUrl('https://api.example.com/')).toBe('https://api.example.com');
    expect(sanitizeApiBaseUrl('https://api.example.com/v1/')).toBe('https://api.example.com');
    expect(sanitizeApiBaseUrl('https://api.example.com/v1/v1/')).toBe('https://api.example.com');
    expect(sanitizeApiBaseUrl('https://api.example.com/edge/v1/')).toBe(
      'https://api.example.com/edge',
    );
    expect(sanitizeApiBaseUrl('https://api.example.com/v10/')).toBe(
      'https://api.example.com/v10',
    );
    expect(sanitizeApiBaseUrl('javascript:alert(1)')).toBeNull();

    const segments = splitTextWithSafeLinks(
      'Docs: https://example.com/spec and bad javascript:alert(1) and data:text/html,hi and file:///etc/hosts',
    );
    const links = segments.filter((s) => s.type === 'link');
    expect(links).toEqual([
      { type: 'link', href: 'https://example.com/spec', label: 'https://example.com/spec' },
    ]);

    const rendered = renderToStaticMarkup(
      createElement(SafeText, {
        text: 'Good https://example.com/ok Bad javascript:alert(1) Data data:text/html,<h1>x</h1>',
      }),
    );
    expect(rendered).toContain('href="https://example.com/ok"');
    expect(rendered).toContain('rel="noopener noreferrer"');
    expect(rendered).not.toContain('href="javascript:');
    expect(rendered).not.toContain('href="data:');
  });

  it('enforces a strict Content-Security-Policy and avoids unsafe DOM APIs in source', () => {
    for (const policy of [PRODUCTION_CSP_META, PRODUCTION_CSP_HEADER]) {
      expect(policy).toContain("default-src 'none'");
      expect(policy).toContain("script-src 'self'");
      expect(policy).toContain("style-src 'self'");
      expect(policy).toContain("object-src 'none'");
      expect(policy).toContain("base-uri 'none'");
      expect(policy).not.toContain('unsafe-inline');
      expect(policy).not.toContain('unsafe-eval');
    }
    expect(PRODUCTION_CSP_HEADER).toContain("frame-ancestors 'none'");

    const headersFile = readFileSync(new URL('../../public/_headers', import.meta.url), 'utf8');
    expect(headersFile).toContain(PRODUCTION_CSP_HEADER);

    const srcRoot = new URL('..', import.meta.url).pathname;
    const files = collectSourceFiles(srcRoot);
    expect(files.length).toBeGreaterThan(5);
    for (const file of files) {
      const content = readFileSync(file, 'utf8');
      expect(content, `${file} must not use dangerouslySetInnerHTML`).not.toContain(
        'dangerouslySetInnerHTML',
      );
      expect(content, `${file} must not use innerHTML`).not.toContain('.innerHTML');
      expect(content, `${file} must not use eval()`).not.toMatch(/\beval\s*\(/);
    }
  });
});
