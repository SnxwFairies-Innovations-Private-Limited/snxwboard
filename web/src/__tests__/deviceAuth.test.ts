/** @vitest-environment happy-dom */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DeviceApprovePage } from '../components/DeviceApprovePage';
import { DevicesPanel } from '../components/DevicesPanel';
import { SnxwBoardClient } from '../lib/api';
import { isDevicePath } from '../lib/device';
import type { SSEEvent } from '../lib/types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

async function wait(ms = 30): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

afterEach(() => {
  document.body.querySelectorAll('[data-test-root]').forEach((node) => node.remove());
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function mount(): { container: HTMLDivElement; root: Root } {
  const container = document.createElement('div');
  container.setAttribute('data-test-root', '1');
  document.body.appendChild(container);
  return { container, root: createRoot(container) };
}

describe('/device approval page', () => {
  it('recognises only the /device path', () => {
    expect(isDevicePath('/device')).toBe(true);
    expect(isDevicePath('/device/')).toBe(true);
    expect(isDevicePath('/devices')).toBe(false);
    expect(isDevicePath('/')).toBe(false);
  });

  it('auto-reads ?code=, shows device details and approves with CSRF header', async () => {
    window.history.replaceState(null, '', '/device?code=SNXW-2345-6789');
    let approveRequest: { url: string; init?: RequestInit } | null = null;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith('/v1/auth/me')) {
          return jsonResponse({
            authenticated: true,
            handle: '@owner',
            role: 'owner',
            board_view: 'full',
            person: null,
          });
        }
        if (url.includes('/v1/auth/device/info')) {
          expect(url).toContain('code=SNXW-2345-6789');
          return jsonResponse({
            device_name: 'Workstation',
            machine_id: 'machine-1',
            os: 'linux',
            arch: 'amd64',
            expires_at: new Date(Date.now() + 600_000).toISOString(),
            created_at: new Date(Date.now() - 30_000).toISOString(),
            status: 'pending',
            scopes: ['presence', 'ops_events', 'inbox_sync', 'mcp_read_write', 'standards_read'],
            replaces_device: { id: 'dev_old', device_name: 'Old Workstation', handle: '@owner-old' },
          });
        }
        if (url.endsWith('/v1/auth/device/approve')) {
          approveRequest = { url, init };
          return jsonResponse({
            approved: true,
            device: {
              id: 'dev_1',
              device_name: 'Workstation',
              machine_id: 'machine-1',
              handle: '@owner-workstation',
              workspace_id: 'workspace',
            },
          });
        }
        return jsonResponse({ error: { code: 'not_found' } }, 404);
      }),
    );
    const { container, root } = mount();
    await act(async () => root.render(createElement(DeviceApprovePage)));
    await wait();
    const text = container.textContent ?? '';
    expect(text).toContain('Connect this device');
    expect(text).toContain('Workstation');
    expect(text).toContain('machine-1');
    expect(text).toContain('SNXW-2345-6789');
    expect(text).toContain('Approve this device');
    expect(text).toContain('Device tokens cannot approve review cards');
    expect(text).toContain('Only approve if you ran');
    expect(text).toContain('snxw login');
    expect(text).toContain('matches your terminal');
    expect(text).toContain('Requested');
    expect(text).toContain('This will replace the existing device Old Workstation');
    expect(text).toContain('@owner-old');

    const approveButton = Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Approve this device'),
    );
    expect(approveButton).toBeTruthy();
    await act(async () => {
      approveButton!.click();
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(container.textContent).toContain('Device connected!');
    expect(container.textContent).toContain('You can return to your terminal');
    expect(container.querySelector('a[href="/"]')?.textContent).toContain('Open your board');
    expect(approveRequest).toBeTruthy();
    expect(new Headers(approveRequest!.init?.headers).get('x-snxw-csrf')).toBe('1');
    expect(approveRequest!.init?.credentials).toBe('include');
    expect(JSON.parse(String(approveRequest!.init?.body))).toEqual({ code: 'SNXW-2345-6789' });
    await act(async () => root.unmount());
  });

  it('supports manual code entry when ?code= is absent and denies a request', async () => {
    window.history.replaceState(null, '', '/device');
    let infoCalls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith('/v1/auth/me')) {
          return jsonResponse({ authenticated: true, handle: '@owner', role: 'owner', board_view: 'full', person: null });
        }
        if (url.includes('/v1/auth/device/info')) {
          infoCalls += 1;
          return jsonResponse({
            device_name: 'Manual Laptop',
            machine_id: 'machine-2',
            os: 'darwin',
            arch: 'arm64',
            expires_at: new Date(Date.now() + 600_000).toISOString(),
            status: 'pending',
            scopes: ['presence'],
          });
        }
        if (url.endsWith('/v1/auth/device/deny')) {
          expect(JSON.parse(String(init?.body))).toEqual({ code: 'SNXW-2345-6789' });
          return jsonResponse({ denied: true });
        }
        return jsonResponse({}, 404);
      }),
    );
    const { container, root } = mount();
    await act(async () => root.render(createElement(DeviceApprovePage)));
    await wait();
    expect(infoCalls).toBe(0);
    expect(container.textContent).toContain('Device code');
    expect(container.querySelector('input#device-code')).toBeTruthy();
    expect(container.querySelector('button[type="submit"]')?.textContent).toContain('Continue');
    await act(async () => root.unmount());
  });

  it('renders SignInScreen when signed out and preserves /device?code= in OAuth next', async () => {
    window.history.replaceState(null, '', '/device?code=SNXW-2345-6789');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ error: { code: 'unauthorized', message: 'no' } }, 401)),
    );
    const { container, root } = mount();
    await act(async () => root.render(createElement(DeviceApprovePage)));
    await wait();
    const text = container.textContent ?? '';
    expect(text).toContain('Sign in with Google');
    expect(text).toContain('Sign in with GitHub');
    const google = container.querySelector('a[href*="/v1/auth/google/start"]');
    expect(google?.getAttribute('href')).toContain('next=%2Fdevice%3Fcode%3DSNXW-2345-6789');
    await act(async () => root.unmount());
  });

  it('denies a pending device request', async () => {
    window.history.replaceState(null, '', '/device?code=SNXW-2345-6789');
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith('/v1/auth/me')) {
          return jsonResponse({ authenticated: true, handle: '@owner', role: 'owner', board_view: 'full', person: null });
        }
        if (url.includes('/v1/auth/device/info')) {
          return jsonResponse({
            device_name: 'Deny Me',
            machine_id: 'machine-9',
            os: 'linux',
            arch: 'amd64',
            expires_at: new Date(Date.now() + 600_000).toISOString(),
            status: 'pending',
            scopes: ['presence'],
          });
        }
        if (url.endsWith('/v1/auth/device/deny')) {
          expect(JSON.parse(String(init?.body))).toEqual({ code: 'SNXW-2345-6789' });
          return jsonResponse({ denied: true });
        }
        return jsonResponse({}, 404);
      }),
    );
    const { container, root } = mount();
    await act(async () => root.render(createElement(DeviceApprovePage)));
    await wait();
    const denyButton = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Deny',
    );
    expect(denyButton).toBeTruthy();
    await act(async () => {
      denyButton!.click();
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(container.textContent).toContain('Device denied');
    await act(async () => root.unmount());
  });
});

describe('Connected Devices panel', () => {
  it('lists devices with agent pills and revokes with one click', async () => {
    const calls: Array<{ url: string; method: string; csrf: string | null; credentials?: RequestCredentials }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push({
        url,
        method,
        csrf: new Headers(init?.headers).get('x-snxw-csrf'),
        credentials: init?.credentials,
      });
      if (method === 'GET' && url.endsWith('/v1/devices')) {
        return jsonResponse({
          devices: [
            {
              id: 'dev_1',
              workspace_id: 'workspace',
              device_name: 'Alice Laptop',
              machine_id: 'machine-a',
              os: 'linux',
              arch: 'amd64',
              handle: '@alice-laptop',
              connected_agents: ['claude', 'codex'],
              last_seen_at: new Date().toISOString(),
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
              revoked_at: null,
              online: true,
              presence_status: 'running',
              presence_updated_at: new Date().toISOString(),
            },
          ],
        });
      }
      if (method === 'DELETE' && url.endsWith('/v1/devices/dev_1')) {
        return jsonResponse({ revoked: true, id: 'dev_1' });
      }
      return jsonResponse({}, 404);
    });
    const client = new SnxwBoardClient({
      baseUrl: 'https://api.example.com',
      token: 'snxd_demo',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    const { container, root } = mount();
    await act(async () => root.render(createElement(DevicesPanel, { client })));
    await wait();
    const text = container.textContent ?? '';
    expect(text).toContain('Connected Devices');
    expect(text).toContain('snxw login');
    expect(text).toContain('https://mcp.snxwboard.app');
    expect(text).toContain('Alice Laptop');
    expect(text).toContain('@alice-laptop');
    expect(text).toContain('claude');
    expect(text).toContain('codex');

    const revokeButton = Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Revoke'),
    );
    expect(revokeButton).toBeTruthy();
    await act(async () => {
      revokeButton!.click();
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(container.textContent).not.toContain('Alice Laptop');
    expect(container.textContent).toContain('No devices connected yet');
    const deleteCall = calls.find((call) => call.method === 'DELETE');
    expect(deleteCall?.url).toContain('/v1/devices/dev_1');
    expect(deleteCall?.csrf).toBe('1');
    expect(deleteCall?.credentials).toBe('include');
    await act(async () => root.unmount());
  });

  it('does not show the empty state when loading devices fails', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ error: { code: 'internal_error', message: 'nope' } }, 500),
    );
    const client = new SnxwBoardClient({
      baseUrl: 'https://api.example.com',
      token: 'snxd_demo',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    const { container, root } = mount();
    await act(async () => root.render(createElement(DevicesPanel, { client })));
    await wait();
    const text = container.textContent ?? '';
    expect(text).toContain('Could not load connected devices.');
    expect(text).not.toContain('No devices connected yet');
    await act(async () => root.unmount());
  });
});

describe('Hibernatable WebSocket inbox transport', () => {
  class FakeSocket {
    static instances: FakeSocket[] = [];
    url: string;
    sent: string[] = [];
    closed = false;
    onopen: (() => void) | null = null;
    onmessage: ((event: { data: string }) => void) | null = null;
    onclose: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(url: string) {
      this.url = url;
      FakeSocket.instances.push(this);
    }
    send(data: string): void {
      this.sent.push(data);
    }
    close(): void {
      if (this.closed) return;
      this.closed = true;
      this.onclose?.();
    }
  }

  it('requests a 30s ticket, connects over wss, and streams frames', async () => {
    FakeSocket.instances = [];
    vi.stubGlobal('WebSocket', FakeSocket);
    const ticketCalls: Array<{ url: string; headers: Headers }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith('/v1/inbox/ws-ticket')) {
          ticketCalls.push({ url, headers: new Headers(init?.headers) });
          return jsonResponse({ ticket: 'short-lived-ticket', expires_in: 30 });
        }
        return jsonResponse({}, 500);
      }),
    );
    const client = new SnxwBoardClient({ baseUrl: 'https://api.example.com', token: 'placeholder-token' });
    const events: SSEEvent[] = [];
    const statuses: string[] = [];
    const sub = client.subscribeInboxStream({
      handle: '@owner',
      initialLastEventId: '3',
      maxRetries: 0,
      onEvent: (event) => events.push(event),
      onStatusChange: (status) => statuses.push(status),
    });
    await wait(20);
    expect(ticketCalls).toHaveLength(1);
    expect(ticketCalls[0]?.headers.get('x-snxw-csrf')).toBe('1');
    expect(FakeSocket.instances).toHaveLength(1);
    const socket = FakeSocket.instances[0]!;
    expect(socket.url).toContain('wss://api.example.com/v1/inbox/ws?');
    expect(socket.url).toContain('handle=%40owner');
    expect(socket.url).toContain('ticket=short-lived-ticket');
    expect(socket.url).toContain('lastEventId=3');

    await act(async () => {
      socket.onopen?.();
    });
    expect(statuses).toContain('connected');
    await act(async () => {
      socket.onmessage?.({
        data: JSON.stringify({
          event: 'message',
          id: 7,
          data: { seq: 7, id: 'msg_7', from_handle: '@owner', to_handle: '@owner', body: 'ws-frame' },
        }),
      });
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ event: 'message', id: '7' });
    expect(JSON.parse(events[0]!.data)).toMatchObject({ body: 'ws-frame', seq: 7 });
    expect(sub.getLastEventId()).toBe('7');
    sub.close();
    expect(socket.closed).toBe(true);
  });

  it('closes a silent WebSocket after 60 seconds without inbound frames, resets on any message, and clears timers on close', async () => {
    vi.useFakeTimers();
    try {
      FakeSocket.instances = [];
      vi.stubGlobal('WebSocket', FakeSocket);
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url.endsWith('/v1/inbox/ws-ticket')) {
            return jsonResponse({ ticket: 'short-lived-ticket', expires_in: 30 });
          }
          return jsonResponse({}, 404);
        }),
      );
      const statuses: string[] = [];
      const client = new SnxwBoardClient({ baseUrl: 'https://api.example.com', token: 'placeholder-token' });
      const events: string[] = [];
      const sub = client.subscribeInboxStream({
        handle: '@owner',
        reconnectDelayMs: 1000,
        maxReconnectDelayMs: 1000,
        maxRetries: 3,
        onEvent: (event) => events.push(event.event),
        onStatusChange: (status) => statuses.push(status),
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(FakeSocket.instances).toHaveLength(1);
      const first = FakeSocket.instances[0]!;
      first.onopen?.();
      expect(statuses).toContain('connected');

      await vi.advanceTimersByTimeAsync(50_000);
      expect(first.sent.filter((item) => item === 'ping')).toHaveLength(3);
      expect(first.closed).toBe(false);

      first.onmessage?.({ data: 'pong' });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(first.closed).toBe(false);

      await vi.advanceTimersByTimeAsync(31_000);
      expect(first.closed).toBe(true);
      first.onmessage?.({ data: JSON.stringify({ event: 'message', data: {} }) });
      expect(events).toEqual([]);

      await vi.advanceTimersByTimeAsync(1_100);
      expect(FakeSocket.instances.length).toBeGreaterThanOrEqual(2);

      sub.close();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries WebSocket after a failed attempt instead of sticking on SSE forever', async () => {
    FakeSocket.instances = [];
    vi.stubGlobal('WebSocket', FakeSocket);
    let ticketCalls = 0;
    let streamCalls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith('/v1/inbox/ws-ticket')) {
          ticketCalls += 1;
          if (ticketCalls === 1) return jsonResponse({ error: { code: 'temporary' } }, 500);
          return jsonResponse({ ticket: `ticket-${ticketCalls}`, expires_in: 30 });
        }
        if (url.includes('/v1/inbox/stream')) {
          streamCalls += 1;
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode(':ok\n\n'));
                init?.signal?.addEventListener('abort', () => {
                  try {
                    controller.error(new Error('sse aborted for ws retry'));
                  } catch {
                  }
                });
              },
            }),
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          );
        }
        return jsonResponse({}, 404);
      }),
    );
    const client = new SnxwBoardClient({ baseUrl: 'https://api.example.com', token: 'placeholder-token' });
    const sub = client.subscribeInboxStream({
      handle: '@owner',
      maxRetries: 100,
      reconnectDelayMs: 10,
      maxReconnectDelayMs: 20,
      onEvent: () => undefined,
    });
    await wait(700);
    expect(ticketCalls).toBeGreaterThanOrEqual(2);
    expect(FakeSocket.instances.length).toBeGreaterThanOrEqual(1);
    expect(streamCalls).toBeGreaterThanOrEqual(1);
    sub.close();
  });

  it('falls back to SSE when WebSocket ticket fails or WebSocket is unavailable', async () => {
    FakeSocket.instances = [];
    vi.stubGlobal('WebSocket', FakeSocket);
    const urls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        urls.push(url);
        if (url.endsWith('/v1/inbox/ws-ticket')) {
          return jsonResponse({ error: { code: 'forbidden', message: 'no' } }, 403);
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
        return jsonResponse({}, 404);
      }),
    );
    const client = new SnxwBoardClient({ baseUrl: 'https://api.example.com', token: 'placeholder-token' });
    const statuses: string[] = [];
    const sub = client.subscribeInboxStream({
      handle: '@owner',
      maxRetries: 0,
      onEvent: () => undefined,
      onStatusChange: (status) => statuses.push(status),
    });
    await wait(30);
    expect(FakeSocket.instances).toHaveLength(0);
    expect(urls.some((url) => url.includes('/v1/inbox/ws-ticket'))).toBe(true);
    expect(urls.some((url) => url.includes('/v1/inbox/stream'))).toBe(true);
    expect(statuses).toContain('connected');
    sub.close();

    urls.length = 0;
    vi.unstubAllGlobals();
    vi.stubGlobal('WebSocket', undefined);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        urls.push(url);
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
        return jsonResponse({}, 404);
      }),
    );
    const client2 = new SnxwBoardClient({ baseUrl: 'https://api.example.com', token: 'placeholder-token' });
    const sub2 = client2.subscribeInboxStream({ handle: '@owner', maxRetries: 0, onEvent: () => undefined });
    await wait(20);
    expect(urls.some((url) => url.includes('/v1/inbox/ws-ticket'))).toBe(false);
    expect(urls.some((url) => url.includes('/v1/inbox/stream'))).toBe(true);
    sub2.close();
  });
});
