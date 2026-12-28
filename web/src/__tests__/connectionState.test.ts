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
});
