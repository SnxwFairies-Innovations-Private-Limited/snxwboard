export type MarkdownBlock =
  | { type: 'heading'; level: 1 | 2 | 3 | 4 | 5 | 6; text: string }
  | { type: 'paragraph'; text: string }
  | { type: 'code'; lang: string; code: string }
  | { type: 'list'; ordered: boolean; items: string[] }
  | { type: 'checklist'; items: { text: string; checked: boolean }[] }
  | { type: 'quote'; text: string }
  | { type: 'table'; headers: string[]; rows: string[][] }
  | { type: 'hr' };

export type InlineToken =
  | { type: 'text'; text: string }
  | { type: 'code'; text: string }
  | { type: 'bold'; text: string }
  | { type: 'italic'; text: string }
  | { type: 'link'; text: string; href: string };

const SAFE_INLINE_RE = /`([^`]+)`|\*\*([^*]+)\*\*|\*([^*\n]+)\*|\[([^\]]+)\]\(([^)\s]+)\)/g;

function isSafeHref(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    if (url.username || url.password) return false;
    return true;
  } catch {
    return false;
  }
}

export function parseInlineMarkdown(text: string): InlineToken[] {
  const tokens: InlineToken[] = [];
  let lastIndex = 0;
  for (const match of text.matchAll(SAFE_INLINE_RE)) {
    const index = match.index ?? 0;
    if (index > lastIndex) tokens.push({ type: 'text', text: text.slice(lastIndex, index) });
    if (match[1] !== undefined) tokens.push({ type: 'code', text: match[1] });
    else if (match[2] !== undefined) tokens.push({ type: 'bold', text: match[2] });
    else if (match[3] !== undefined) tokens.push({ type: 'italic', text: match[3] });
    else if (match[4] !== undefined && match[5] !== undefined) {
      if (isSafeHref(match[5])) tokens.push({ type: 'link', text: match[4], href: match[5] });
      else tokens.push({ type: 'text', text: match[0] });
    }
    lastIndex = index + match[0].length;
  }
  if (lastIndex < text.length) tokens.push({ type: 'text', text: text.slice(lastIndex) });
  return tokens.length > 0 ? tokens : [{ type: 'text', text }];
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map((cell) => cell.trim());
}

function isTableSeparator(line: string): boolean {
  const cells = splitTableRow(line);
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell));
}

export function parseMarkdown(source: string): MarkdownBlock[] {
  const lines = source.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? '';
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    const fence = /^```\s*([A-Za-z0-9_+-]*)\s*$/.exec(trimmed);
    if (fence) {
      const lang = (fence[1] ?? '').toLowerCase();
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i] ?? '')) {
        codeLines.push(lines[i] ?? '');
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push({ type: 'code', lang, code: codeLines.join('\n') });
      continue;
    }

    const heading = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(trimmed);
    if (heading) {
      const level = Math.min(6, Math.max(1, heading[1]!.length)) as 1 | 2 | 3 | 4 | 5 | 6;
      blocks.push({ type: 'heading', level, text: heading[2]!.trim() });
      i += 1;
      continue;
    }

    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push({ type: 'hr' });
      i += 1;
      continue;
    }

    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = [];
      while (i < lines.length && (lines[i] ?? '').trim().startsWith('>')) {
        quoteLines.push((lines[i] ?? '').trim().replace(/^>\s?/, ''));
        i += 1;
      }
      blocks.push({ type: 'quote', text: quoteLines.join('\n') });
      continue;
    }

    if (
      trimmed.includes('|') &&
      i + 1 < lines.length &&
      isTableSeparator(lines[i + 1] ?? '')
    ) {
      const headers = splitTableRow(trimmed);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length) {
        const rowLine = (lines[i] ?? '').trim();
        if (!rowLine || !rowLine.includes('|')) break;
        const cells = splitTableRow(rowLine);
        while (cells.length < headers.length) cells.push('');
        rows.push(cells.slice(0, headers.length));
        i += 1;
      }
      blocks.push({ type: 'table', headers, rows });
      continue;
    }

    const checklist = /^[-*+]\s+\[([ xX])\]\s+(.*)$/;
    if (checklist.test(trimmed)) {
      const items: { text: string; checked: boolean }[] = [];
      while (i < lines.length) {
        const match = checklist.exec((lines[i] ?? '').trim());
        if (!match) break;
        items.push({ checked: match[1]!.toLowerCase() === 'x', text: match[2]!.trim() });
        i += 1;
      }
      blocks.push({ type: 'checklist', items });
      continue;
    }

    const unordered = /^[-*+]\s+(.*)$/;
    const ordered = /^\d+[.)]\s+(.*)$/;
    if (unordered.test(trimmed) || ordered.test(trimmed)) {
      const isOrdered = ordered.test(trimmed);
      const items: string[] = [];
      const matcher = isOrdered ? ordered : unordered;
      while (i < lines.length) {
        const match = matcher.exec((lines[i] ?? '').trim());
        if (!match) break;
        items.push(match[1]!.trim());
        i += 1;
      }
      blocks.push({ type: 'list', ordered: isOrdered, items });
      continue;
    }

    const paraLines: string[] = [];
    while (i < lines.length) {
      const current = lines[i] ?? '';
      const currentTrim = current.trim();
      if (
        !currentTrim ||
        /^```/.test(currentTrim) ||
        /^#{1,6}\s+/.test(currentTrim) ||
        currentTrim.startsWith('>') ||
        /^[-*+]\s+/.test(currentTrim) ||
        /^\d+[.)]\s+/.test(currentTrim) ||
        /^(-{3,}|\*{3,}|_{3,})$/.test(currentTrim)
      ) {
        break;
      }
      paraLines.push(currentTrim);
      i += 1;
    }
    blocks.push({ type: 'paragraph', text: paraLines.join('\n') });
  }

  return blocks;
}

export function looksLikeCsv(text: string): boolean {
  const lines = text
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length < 2) return false;
  if (lines.some((line) => line.startsWith('```') || line.startsWith('#'))) return false;
  const counts = lines.slice(0, 20).map((line) => line.split(',').length);
  return (counts[0] ?? 0) >= 2 && counts.every((count) => count === counts[0]);
}
