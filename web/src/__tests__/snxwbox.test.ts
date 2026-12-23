/** @vitest-environment happy-dom */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { snxwboxHtmlPlugin } from '../../vite.config';
import worker from '../../worker/snxwbox';
import { App } from '../App';
import {
  defaultApiUrl,
  resolveApiTransportUrl,
  SNXWBOX_API_URL,
  SNXWBOX_BANNER_TEXT,
  SNXWBOX_HOST,
} from '../lib/snxwbox';
import type { ConnectionConfig } from '../lib/types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const DEMO_CONFIG: ConnectionConfig = {
  apiUrl: '',
  authMode: 'bearer',
  ownerHandle: '@owner',
  localDaemonUrl: '',
  demoMode: true,
};
const BANNER = '[data-testid="staging-banner"]';

describe('staging cockpit', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    document.title = 'snxwboard';
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('shows a banner that cannot be dismissed and marks the title', async () => {
    vi.stubEnv('VITE_SNXWBOX_ENV', 'staging');
    await act(async () => root.render(createElement(App, { initialConfig: DEMO_CONFIG })));
    const banner = container.querySelector(BANNER);
    expect(banner?.textContent).toBe(SNXWBOX_BANNER_TEXT);
    expect(banner?.querySelectorAll('button, a, [role="button"]')).toHaveLength(0);
    expect(banner?.closest('header')?.className).toContain('sticky');
    expect(document.title).toBe('[STAGING] snxwboard');
  });

  it('shows no banner and keeps the title in production', async () => {
    await act(async () => root.render(createElement(App, { initialConfig: DEMO_CONFIG })));
    expect(container.querySelector(BANNER)).toBeNull();
    expect(document.title).toBe('snxwboard');
    expect(defaultApiUrl()).toBe('https://api.snxwboard.app');
  });

  it('connects to the staging API with the Access session by default', async () => {
    vi.stubEnv('VITE_SNXWBOX_ENV', 'staging');
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response('{}', { status: 401 }));
    vi.stubGlobal('fetch', fetchMock);
    await act(async () => root.render(createElement(App)));
    expect(fetchMock).toHaveBeenCalled();
    for (const [url, init] of fetchMock.mock.calls) {
      expect(url.startsWith(`${SNXWBOX_API_URL}/v1/`)).toBe(true);
      expect(init?.credentials).toBe('include');
    }
  });

  it('sends staging API calls through the staging page origin only', () => {
    expect(resolveApiTransportUrl(SNXWBOX_API_URL)).toBe(SNXWBOX_API_URL);
    vi.stubGlobal('location', { hostname: SNXWBOX_HOST, origin: `https://${SNXWBOX_HOST}` });
    expect(resolveApiTransportUrl(SNXWBOX_API_URL)).toBe(`https://${SNXWBOX_HOST}`);
    expect(resolveApiTransportUrl('https://api.example.com')).toBe('https://api.example.com');
  });
});

describe('staging HTML', () => {
  const html = '<html><head><title>snxwboard</title></head></html>';
  const transform = snxwboxHtmlPlugin().transformIndexHtml as (input: string) => string;

  afterEach(() => vi.unstubAllEnvs());

  it('is marked only in a staging build', () => {
    expect(transform(html)).toBe(html);
    vi.stubEnv('VITE_SNXWBOX_ENV', 'staging');
    expect(transform(html)).toContain('<title>[STAGING] snxwboard</title>');
    expect(transform(html)).toContain('<meta name="robots" content="noindex, nofollow, noarchive" />');
  });
});

describe('staging web Worker', () => {
  const env = {
    ASSETS: { fetch: vi.fn(async () => new Response('page')) },
    EDGE: { fetch: vi.fn(async () => new Response('api')) },
  };
  const get = (path: string) => worker.fetch(new Request(`https://${SNXWBOX_HOST}${path}`), env);

  it('blocks crawlers and sets staging and security headers', async () => {
    const robots = await get('/robots.txt');
    expect(await robots.text()).toBe('User-agent: *\nDisallow: /\n');
    const page = await get('/');
    expect(await page.text()).toBe('page');
    for (const response of [robots, page]) {
      expect(response.headers.get('x-robots-tag')).toBe('noindex, nofollow, noarchive');
      expect(response.headers.get('x-snxwbox-env')).toBe('staging');
    }
    const csp = page.headers.get('content-security-policy') ?? '';
    expect(csp).toContain(
      "connect-src 'self' https://snxwbox-api.snxwboard.app wss://snxwbox-api.snxwboard.app;",
    );
    expect(csp).toContain("frame-ancestors 'none'");
    expect(page.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('stops the CDN from adding scripts to HTML and leaves other files cacheable', async () => {
    const serve = (type: string) =>
      env.ASSETS.fetch.mockResolvedValueOnce(
        new Response('x', { headers: { 'Content-Type': type, 'Cache-Control': 'public' } }),
      );
    serve('text/html; charset=utf-8');
    expect((await get('/')).headers.get('cache-control')).toBe('no-store, no-transform');
    serve('text/javascript');
    expect((await get('/assets/a.js')).headers.get('cache-control')).toBe('public');
  });

  it('sends only API reads and writes to the staging edge Worker', async () => {
    expect(await (await get('/v1/cards')).text()).toBe('api');
    expect(await (await get('/health')).text()).toBe('api');
    expect(await (await get('/api/internal/snxwbox/reset')).text()).toBe('page');
    expect(env.EDGE.fetch).toHaveBeenCalledTimes(2);
  });
});
