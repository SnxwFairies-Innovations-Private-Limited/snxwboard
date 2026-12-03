import type { ParsedQuickCapture, SlashCommand } from './types';

export const KNOWN_HANDLES = [
  '@builder-1',
  '@builder-2',
  '@reviewer',
  '@claude-1',
  '@codex',
  '@opencode',
  '@owner',
] as const;

export const KNOWN_COMMANDS: readonly SlashCommand[] = [
  '/build',
  '/review',
  '/test',
  '/ship',
] as const;

const COMMAND_SET = new Set<string>(KNOWN_COMMANDS);

/**
 * Parses a Quick Capture input string like:
 * - "@builder-1 /build add rate limiter middleware"
 * - "/review @reviewer check SQL migrations"
 * - "@opencode investigate flaky websocket test"
 * - "fix pagination offset on /v1/cards" (defaults to @builder-1 and card creation)
 */
export function parseQuickCapture(
  input: string,
  defaultHandle = '@builder-1',
): ParsedQuickCapture {
  const raw = input.trim();
  if (!raw) {
    return {
      raw: '',
      toHandle: defaultHandle,
      body: '',
      isCardCreation: true,
    };
  }

  const tokens = raw.split(/\s+/);
  let toHandle: string | undefined;
  let command: SlashCommand | undefined;
  const remaining: string[] = [];

  for (const token of tokens) {
    if (!toHandle && /^@[a-zA-Z0-9._-]+$/.test(token)) {
      toHandle = token.toLowerCase();
      continue;
    }
    if (!command && COMMAND_SET.has(token.toLowerCase())) {
      command = token.toLowerCase() as SlashCommand;
      continue;
    }
    remaining.push(token);
  }

  const body = remaining.join(' ').trim();
  const hasExplicitTarget = Boolean(toHandle || command);

  return {
    raw,
    toHandle: toHandle ?? defaultHandle,
    command,
    body: body || raw,
    isCardCreation: !hasExplicitTarget || command === '/build',
  };
}

/**
 * Finds autocomplete suggestions for the word currently under the caret.
 */
export function getComposerSuggestions(
  text: string,
  cursorPos: number,
  extraHandles: string[] = [],
): { trigger: '@' | '/' | null; query: string; items: string[]; replaceStart: number } {
  const beforeCursor = text.slice(0, cursorPos);
  const match = beforeCursor.match(/(?:^|\s)([@/][a-zA-Z0-9._-]*)$/);

  if (!match || !match[1]) {
    return { trigger: null, query: '', items: [], replaceStart: cursorPos };
  }

  const token = match[1];
  const trigger = token[0] as '@' | '/';
  const query = token.toLowerCase();
  const replaceStart = cursorPos - token.length;

  const pool =
    trigger === '@'
      ? Array.from(new Set([...KNOWN_HANDLES, ...extraHandles]))
      : [...KNOWN_COMMANDS];

  const items = pool.filter((item) => item.toLowerCase().startsWith(query));
  return { trigger, query, items, replaceStart };
}
