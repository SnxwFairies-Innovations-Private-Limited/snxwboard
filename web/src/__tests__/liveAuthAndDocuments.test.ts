/** @vitest-environment happy-dom */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { DocumentsView } from '../components/DocumentsView';
import { MarkdownView } from '../components/MarkdownView';
import { SignInScreen } from '../components/SignInScreen';
import { looksLikeCsv, parseMarkdown } from '../lib/markdown';
import type { ConnectionConfig, Note } from '../lib/types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const LIVE_CONFIG: ConnectionConfig = {
  apiUrl: 'https://api.example.com',
  authMode: 'bearer',
  ownerHandle: '@owner',
  localDaemonUrl: 'http://127.0.0.1:7788',
};

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function sampleNote(overrides: Partial<Note> = {}): Note {
  return {
    id: 'note_1',
    project_id: null,
    card_id: null,
    title: 'Hermes architecture notes',
    body: '# Overview\n\nShared memory for agents.\n\n```csv\nname,value\nalpha,1\nbeta,2\n```',
    tags_list: ['memory', 'hermes'],
    pinned: true,
    slug: 'hermes-architecture',
    category: 'Agent Memory',
    source_agent: 'codex',
    created_by: '@owner',
    created_at: '2026-12-28T10:00:00Z',
    updated_at: '2026-12-28T11:00:00Z',
    ...overrides,
  };
}

describe('live sign-in screen and OAuth session', () => {
  it('renders Google/GitHub sign-in buttons and collapsible Advanced API token fallback', () => {
    const html = renderToStaticMarkup(
      createElement(SignInScreen, { apiUrl: 'https://api.snxwboard.app', onTokenSubmit: () => undefined }),
    );
    expect(html).toContain('Connect to your board');
    expect(html).toContain('Sign in with Google');
    expect(html).toContain('Sign in with GitHub');
    expect(html).toContain('https://api.snxwboard.app/v1/auth/google/start');
    expect(html).toContain('https://api.snxwboard.app/v1/auth/github/start');
    expect(html).toContain('Advanced: API Token');
  });

  it('auto-authenticates from /v1/auth/me cookie and streams with the session handle', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    let root: Root | null = createRoot(container);
    const fetched: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        fetched.push({ url, init });
        if (url.endsWith('/v1/auth/me')) {
          return jsonResponse({
            authenticated: true,
            handle: '@laptop',
            email: 'owner@example.com',
            role: 'owner',
            board_view: 'full',
            person: null,
          });
        }
        if (url.includes('/v1/inbox/stream')) {
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode(':ok\n\n'));
                init?.signal?.addEventListener('abort', () => {
                  try {
                    controller.close();
                  } catch {
                  }
                });
              },
            }),
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          );
        }
        if (url.includes('/v1/tasks')) return jsonResponse({ tasks: [], companies: [], people: [] });
        return jsonResponse({});
      }),
    );

    vi.stubGlobal('WebSocket', undefined);
    await act(async () => {
      root!.render(createElement(App, { initialConfig: LIVE_CONFIG, initialToken: '', initialTab: 'documents' }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
    });

    const meCall = fetched.find((call) => call.url.endsWith('/v1/auth/me'));
    expect(meCall?.init?.credentials).toBe('include');
    const streamCall = fetched.find((call) => call.url.includes('/v1/inbox/stream'));
    expect(streamCall?.url).toContain('handle=%40laptop');
    expect(container.textContent).toContain('Documents & Knowledge');
    expect(container.textContent).not.toContain('Demo Mode');

    await act(async () => root!.unmount());
    root = null;
    container.remove();
    vi.unstubAllGlobals();
  });
});

describe('markdown documents', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('parses markdown blocks including fenced CSV and detects raw CSV', () => {
    const blocks = parseMarkdown('# Title\n\n- one\n- two\n\n```csv\na,b\n1,2\n```');
    expect(blocks.map((block) => block.type)).toEqual(['heading', 'list', 'code']);
    expect(looksLikeCsv('a,b\n1,2\n3,4')).toBe(true);
    expect(looksLikeCsv('just text')).toBe(false);
  });

  it('renders markdown safely, escaping XSS and offering a CSV download button', () => {
    const html = renderToStaticMarkup(
      createElement(MarkdownView, {
        markdown:
          '# <script>alert(1)</script>\n\n[bad](javascript:alert(1)) [good](https://example.com)\n\n```csv\nname,value\nalpha,1\n```',
      }),
    );
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('href="javascript:');
    expect(html).toContain('href="https://example.com"');
    expect(html).toContain('CSV');
    expect(html).toContain('Download');
  });

  it('renders the document library with categories, tags, agent memory and reader', () => {
    const html = renderToStaticMarkup(
      createElement(DocumentsView, {
        notes: [sampleNote()],
        projects: [],
        onCreateNote: async () => undefined,
        onUpdateNote: async () => undefined,
        onDeleteNote: async () => undefined,
      }),
    );
    expect(html).toContain('Documents &amp; Knowledge');
    expect(html).toContain('Hermes architecture notes');
    expect(html).toContain('Agent Memory');
    expect(html).toContain('codex');
    expect(html).toContain('Shared memory for agents.');
    expect(html).toContain('CSV');
  });
});
