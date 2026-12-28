import { PRODUCTION_CSP_HEADER } from './security';
import type { ConnectionConfig } from './types';

export const SNXWBOX_HOST = 'snxwbox.snxwboard.app';
export const SNXWBOX_API_URL = 'https://snxwbox-api.snxwboard.app';
export const PRODUCTION_API_URL = 'https://api.snxwboard.app';
export const DEFAULT_CONNECTION_CONFIG: ConnectionConfig = {
  apiUrl: PRODUCTION_API_URL,
  authMode: 'bearer',
  ownerHandle: '@owner',
  localDaemonUrl: 'http://127.0.0.1:7766',
};
export const SNXWBOX_OWNER_HANDLE = '@snxwbox-owner';
export const SNXWBOX_TITLE_PREFIX = '[STAGING] ';
export const SNXWBOX_ROBOTS = 'noindex, nofollow, noarchive';
export const SNXWBOX_BANNER_TEXT =
  'STAGING · SNXWBOX — Isolated test data resets nightly at 03:00 IST · Not Production';
export const SNXWBOX_CSP_HEADER = PRODUCTION_CSP_HEADER.replace(
  /connect-src [^;]+/,
  `connect-src 'self' ${SNXWBOX_API_URL} ${SNXWBOX_API_URL.replace('https:', 'wss:')}`,
);

function onSnxwboxHost(): boolean {
  return globalThis.location?.hostname === SNXWBOX_HOST;
}

export function isSnxwboxStaging(): boolean {
  return import.meta.env?.VITE_SNXWBOX_ENV === 'staging' || onSnxwboxHost();
}

export function defaultApiUrl(): string {
  return isSnxwboxStaging() ? SNXWBOX_API_URL : PRODUCTION_API_URL;
}

export function resolveApiTransportUrl(apiUrl: string): string {
  return apiUrl === SNXWBOX_API_URL && onSnxwboxHost() ? globalThis.location.origin : apiUrl;
}

export function withStagingTitle(title: string): string {
  return title.startsWith(SNXWBOX_TITLE_PREFIX) ? title : `${SNXWBOX_TITLE_PREFIX}${title}`;
}
