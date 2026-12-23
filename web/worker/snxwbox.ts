import { SNXWBOX_CSP_HEADER, SNXWBOX_ROBOTS } from '../src/lib/snxwbox';

interface Fetcher {
  fetch(request: Request): Promise<Response>;
}

export interface SnxwboxWebEnv {
  ASSETS: Fetcher;
  EDGE: Fetcher;
}

const STAGING_HEADERS = {
  'X-Robots-Tag': SNXWBOX_ROBOTS,
  'X-Snxwbox-Env': 'staging',
};

const PAGE_HEADERS = {
  ...STAGING_HEADERS,
  'Content-Security-Policy': SNXWBOX_CSP_HEADER,
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};

function withHeaders(response: Response, extra: Record<string, string>): Response {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(extra)) headers.set(name, value);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export default {
  async fetch(request: Request, env: SnxwboxWebEnv): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === '/robots.txt') {
      return new Response('User-agent: *\nDisallow: /\n', {
        headers: { ...PAGE_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' },
      });
    }
    if (pathname === '/health' || pathname.startsWith('/v1/')) {
      return withHeaders(await env.EDGE.fetch(request), STAGING_HEADERS);
    }
    const asset = await env.ASSETS.fetch(request);
    const isHtml = asset.headers.get('Content-Type')?.startsWith('text/html');
    return withHeaders(asset, isHtml ? { ...PAGE_HEADERS, 'Cache-Control': 'no-store, no-transform' } : PAGE_HEADERS);
  },
};
