/**
 * Strict Content-Security-Policy for the built static app (meta tag form —
 * frame-ancestors is emitted in public/_headers for HTTP responses).
 */
export const PRODUCTION_CSP_META = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self' https: http://localhost:* http://127.0.0.1:*",
  "base-uri 'none'",
  "form-action 'self'",
  "object-src 'none'",
].join('; ');

export const PRODUCTION_CSP_HEADER = `${PRODUCTION_CSP_META}; frame-ancestors 'none'`;

export const SAFE_LINK_REL = 'noopener noreferrer';

/**
 * Validates that an external link uses strictly http: or https: and has no embedded credentials.
 * Rejects javascript:, data:, vbscript:, file:, blob:, and protocol-relative URLs.
 */
export function sanitizeExternalUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('//')) return null;
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (url.username || url.password) return null;
    return url.toString();
  } catch {
    return null;
  }
}

/**
 * Validates and normalizes an API or local daemon base URL.
 * Allows only http:/https:, strips query strings, fragments, trailing slashes,
 * and any trailing `/v1` path segment so requests never produce `/v1/v1/...`.
 */
export function sanitizeApiBaseUrl(raw: string): string | null {
  const safe = sanitizeExternalUrl(raw);
  if (!safe) return null;
  const url = new URL(safe);
  url.search = '';
  url.hash = '';
  let pathname = url.pathname.replace(/\/+$/, '');
  while (/\/v1$/i.test(pathname)) {
    pathname = pathname.slice(0, -3).replace(/\/+$/, '');
  }
  return `${url.origin}${pathname}`;
}

export type TextSegment =
  | { type: 'text'; value: string }
  | { type: 'link'; href: string; label: string };

const CANDIDATE_URL_RE = /((?:https?:\/\/|javascript:|data:|vbscript:|file:\/\/)[^\s<>()[\]{}"']+)/gi;

/**
 * Splits plain text into inert text segments and verified http/https link segments.
 * Non-http(s) schemes (javascript:, data:, vbscript:, file:) are kept as plain inert text.
 */
export function splitTextWithSafeLinks(text: string): TextSegment[] {
  if (!text) return [];
  const segments: TextSegment[] = [];
  let lastIndex = 0;

  for (const match of text.matchAll(CANDIDATE_URL_RE)) {
    const rawMatch = match[0];
    const start = match.index ?? 0;

    if (start > lastIndex) {
      segments.push({ type: 'text', value: text.slice(lastIndex, start) });
    }

    // Trim trailing sentence punctuation from URLs.
    let candidate = rawMatch;
    let trailing = '';
    while (candidate.length > 0 && /[.,;:!?]$/.test(candidate)) {
      trailing = candidate.slice(-1) + trailing;
      candidate = candidate.slice(0, -1);
    }

    const safeHref = sanitizeExternalUrl(candidate);
    if (safeHref) {
      segments.push({ type: 'link', href: safeHref, label: candidate });
    } else {
      segments.push({ type: 'text', value: candidate });
    }

    if (trailing) {
      segments.push({ type: 'text', value: trailing });
    }

    lastIndex = start + rawMatch.length;
  }

  if (lastIndex < text.length) {
    segments.push({ type: 'text', value: text.slice(lastIndex) });
  }

  return segments;
}

/**
 * Ensures a bearer token never appears in error messages or UI notices.
 */
export function redactSecret(text: string, secret?: string): string {
  if (!secret || !text) return text;
  const trimmed = secret.trim();
  if (!trimmed) return text;
  return text.split(trimmed).join('[redacted]');
}
