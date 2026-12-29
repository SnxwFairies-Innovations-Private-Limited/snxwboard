// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { App } from '../App';
import type { ConnectionConfig } from '../lib/types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function presetConfig(overrides: Partial<ConnectionConfig> = {}): ConnectionConfig {
  return {
    apiUrl: 'https://api.example.com',
    authMode: 'bearer',
    ownerHandle: '@owner',
    localDaemonUrl: 'http://127.0.0.1:7766',
    ...overrides,
  };
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
  });
  await act(async () => {
    await Promise.resolve();
  });
}

describe('App connection/auth states', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    localStorage.clear();
    sessionStorage.clear();
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('preset API URL with no token shows neutral connect prompt and no sample data', async () => {
    const fetchMock = vi.fn(async () => new Response('unauthorized', { status: 401 }));
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      root.render(createElement(App, { initialConfig: presetConfig(), initialToken: '' }));
    });
    await flush();

    const text = container.textContent ?? '';
    expect(text).toContain('Connect to your board');
    expect(text).toContain('Sign in required');
    expect(text).not.toContain('token rejected');
    expect(text).not.toContain('Enforce strict Last-Event-ID cursor resume');
    expect(text).not.toContain('Migrate local daemon lease store');
  });

  it('a token that was sent but refused shows token rejected error', async () => {
    const fetchMock = vi.fn(async () => new Response('forbidden', { status: 403 }));
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      root.render(createElement(App, { initialConfig: presetConfig(), initialToken: 'bad-token' }));
    });
    await flush();

    const text = container.textContent ?? '';
    expect(text).toContain('token rejected');
    expect(text).not.toContain('Sign in required');
    expect(text).not.toContain('Enforce strict Last-Event-ID cursor resume');
  });

  it('is live-only by default and never falls back to sample data', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL) => new Response('unauthorized', { status: 401 }));
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      root.render(createElement(App));
    });
    await flush();

    const text = container.textContent ?? '';
    expect(fetchMock).toHaveBeenCalled();
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://api.snxwboard.app/v1/auth/me');
    expect(text).toContain('Sign in with Google');
    expect(text).toContain('Sign in with GitHub');
    expect(text).not.toContain('Demo Mode');
    expect(text).not.toContain('Enforce strict Last-Event-ID cursor resume');
  });

  it('does not render CockpitHero when connected to a live API URL', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ cards: [], presence: [], standards: [], schedules: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      root.render(
        createElement(App, {
          initialConfig: presetConfig(),
          initialToken: 'placeholder-live-token',
          initialTab: 'inbox',
        }),
      );
    });
    await flush();

    const text = container.textContent ?? '';
    expect(text).not.toContain('Keep the decisions. Delegate the grind.');
  });

  it('reloads the snapshot on reconnect after a disconnect without duplicating the first connect', async () => {
    class FakeSocket {
      static instances: FakeSocket[] = [];
      url: string;
      closed = false;
      onopen: (() => void) | null = null;
      onmessage: ((event: { data: string }) => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(url: string) {
        this.url = url;
        FakeSocket.instances.push(this);
      }
      send(): void {}
      close(): void {
        if (this.closed) return;
        this.closed = true;
        this.onclose?.();
      }
    }
    const respond = (body: unknown): Response =>
      new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    const calls: Record<string, number> = {};
    let failCards = false;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/v1/inbox/ws-ticket')) {
          return respond({ ticket: 'ticket', expires_in: 30 });
        }
        const path = new URL(url).pathname;
        calls[path] = (calls[path] ?? 0) + 1;
        if (path === '/v1/cards' && failCards) throw new TypeError('offline');
        if (path === '/v1/cards') return respond({ cards: [] });
        if (path === '/v1/presence') return respond({ presence: [] });
        if (path === '/v1/runs') return respond({ runs: [] });
        if (path === '/v1/tasks') return respond({ tasks: [], companies: [], people: [] });
        return respond({});
      }),
    );
    vi.stubGlobal('WebSocket', FakeSocket);

    await act(async () => {
      root.render(
        createElement(App, {
          initialConfig: presetConfig(),
          initialToken: 'placeholder-token-reconnect',
          initialTab: 'inbox',
        }),
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(FakeSocket.instances).toHaveLength(1);
    expect(calls['/v1/cards']).toBe(1);
    expect(calls['/v1/presence']).toBe(1);
    expect(calls['/v1/runs']).toBe(1);

    await act(async () => {
      FakeSocket.instances[0]!.onopen?.();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(calls['/v1/cards']).toBe(1);
    expect(calls['/v1/presence']).toBe(1);
    expect(calls['/v1/runs']).toBe(1);

    await act(async () => {
      FakeSocket.instances[0]!.onclose?.();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1700));
    });
    expect(FakeSocket.instances.length).toBeGreaterThanOrEqual(2);
    await act(async () => {
      FakeSocket.instances[1]!.onopen?.();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(calls['/v1/cards']).toBe(2);
    expect(calls['/v1/presence']).toBe(2);
    expect(calls['/v1/runs']).toBe(2);

    failCards = true;
    await act(async () => {
      FakeSocket.instances[1]!.onclose?.();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1700));
    });
    await act(async () => {
      FakeSocket.instances.at(-1)!.onopen?.();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(calls['/v1/cards']).toBe(3);
    expect(container.textContent).toContain('Could not reach edge API');
    expect(container.textContent).not.toContain('Offline');
  }, 10_000);
});
