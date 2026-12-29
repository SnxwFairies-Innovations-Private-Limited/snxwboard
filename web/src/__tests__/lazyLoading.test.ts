/** @vitest-environment happy-dom */
import React, { Suspense, lazy, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App, ChunkLoadErrorBoundary } from '../App';
import type { ConnectionConfig } from '../lib/types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const LIVE_CONFIG: ConnectionConfig = {
  apiUrl: 'https://api.example.com',
  authMode: 'bearer',
  ownerHandle: '@owner',
  localDaemonUrl: 'http://127.0.0.1:8787',
};

function stubLiveFetch(): void {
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
      if (url.includes('/v1/tasks')) {
        return new Response(JSON.stringify({ tasks: [], companies: [], people: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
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

async function flush(times = 6) {
  for (let i = 0; i < times; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
  }
}

async function click(el: Element) {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 50));
  });
}

function text(container: HTMLElement): string {
  return container.textContent ?? '';
}

describe('ChunkLoadErrorBoundary', () => {
  let mounted: ReturnType<typeof render> | null = null;
  afterEach(() => {
    mounted?.unmount();
    mounted = null;
  });

  it('shows a reload fallback when a lazy chunk import fails instead of crashing the app', async () => {
    const Broken = lazy(() => Promise.reject(new Error('chunk missing')));
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    mounted = render(
      React.createElement(ChunkLoadErrorBoundary, {
        label: 'Delivery Board',
        children: React.createElement(
          Suspense,
          { fallback: React.createElement('div', null, 'Loading…') },
          React.createElement(Broken),
        ),
      }),
    );

    await flush();

    const alert = mounted.container.querySelector('[role="alert"]');
    expect(alert).not.toBeNull();
    expect(text(mounted.container)).toContain("Couldn't load Delivery Board.");
    expect(text(mounted.container)).toContain('Reload page');

    const reloadButton = Array.from(mounted.container.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('Reload page'),
    );
    expect(reloadButton).toBeTruthy();

    consoleError.mockRestore();
  });
});

describe('App lazy-loaded surfaces', () => {
  let mounted: ReturnType<typeof render> | null = null;

  beforeEach(() => {
    stubLiveFetch();
  });

  afterEach(() => {
    mounted?.unmount();
    mounted = null;
    vi.restoreAllMocks();
  });

  it('lazy-loads a tab on navigation and renders its content', async () => {
    mounted = render(
      React.createElement(App, { initialConfig: LIVE_CONFIG, initialToken: 'test-token-live', initialTab: 'inbox' }),
    );
    await flush();

    expect(text(mounted.container)).toContain('Review Inbox');

    const moreButton = Array.from(mounted.container.querySelectorAll('button')).find(
      (b) => (b.textContent ?? '').includes('More'),
    );
    expect(moreButton).toBeTruthy();
    await click(moreButton!);

    const boardTab = Array.from(mounted.container.querySelectorAll('button')).find(
      (b) => (b.textContent ?? '').includes('Delivery Board'),
    );
    expect(boardTab).toBeTruthy();

    await click(boardTab!);
    await flush();

    expect(text(mounted.container)).toContain('Delivery Board');
    expect(text(mounted.container)).toContain('Ready');
  });

  it('mounts the command palette on open and unmounts it on close', async () => {
    mounted = render(
      React.createElement(App, { initialConfig: LIVE_CONFIG, initialToken: 'test-token-live', initialTab: 'inbox' }),
    );
    await flush();

    const openButton = mounted.container.querySelector('button[aria-label="Open Command Palette"]');
    expect(openButton).toBeTruthy();
    expect(mounted.container.querySelector('[role="dialog"][aria-label="Global Command Palette"]')).toBeNull();

    await click(openButton!);
    await flush();

    expect(mounted.container.querySelector('[role="dialog"][aria-label="Global Command Palette"]')).not.toBeNull();

    await click(mounted.container.querySelector('[role="dialog"][aria-label="Global Command Palette"]')!);
    await flush();

    expect(mounted.container.querySelector('[role="dialog"][aria-label="Global Command Palette"]')).toBeNull();
  });

  it('mounts quick capture on open and unmounts it on close', async () => {
    mounted = render(
      React.createElement(App, { initialConfig: LIVE_CONFIG, initialToken: 'test-token-live', initialTab: 'inbox' }),
    );
    await flush();

    const openButton = mounted.container.querySelector('button[aria-label="Quick Capture"]');
    expect(openButton).toBeTruthy();
    expect(mounted.container.querySelector('[role="dialog"][aria-label="Quick Capture"]')).toBeNull();

    await click(openButton!);
    await flush();

    expect(mounted.container.querySelector('[role="dialog"][aria-label="Quick Capture"]')).not.toBeNull();

    await click(mounted.container.querySelector('[role="dialog"][aria-label="Quick Capture"]')!);
    await flush();

    expect(mounted.container.querySelector('[role="dialog"][aria-label="Quick Capture"]')).toBeNull();
  });
});
