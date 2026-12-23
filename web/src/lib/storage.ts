export type StorageKind = 'local' | 'session';

function getStorage(kind: StorageKind): Storage {
  return kind === 'local' ? localStorage : sessionStorage;
}

export function safeStorageGet(kind: StorageKind, key: string): string | null {
  try {
    return getStorage(kind).getItem(key);
  } catch {
    return null;
  }
}

export function safeStorageSet(kind: StorageKind, key: string, value: string | null): void {
  try {
    const storage = getStorage(kind);
    if (value === null) storage.removeItem(key);
    else storage.setItem(key, value);
  } catch {
  }
}

export const THEME_STORAGE_KEY = 'snxwboard.theme.v1';
