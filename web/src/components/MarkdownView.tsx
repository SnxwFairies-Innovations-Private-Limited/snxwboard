import { useState } from 'react';
import { Check, Copy, Download } from 'lucide-react';
import { parseInlineMarkdown, parseMarkdown, type InlineToken } from '../lib/markdown';
import { SAFE_LINK_REL } from '../lib/security';

function triggerCsvDownload(filename: string, content: string) {
  const blob = new Blob([content], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function InlineText({ text }: { text: string }) {
  const tokens: InlineToken[] = parseInlineMarkdown(text);
  return (
    <>
      {tokens.map((token, index) => {
        if (token.type === 'code') {
          return (
            <code
              key={index}
              className="surface-muted text-ink rounded-md border px-1.5 py-0.5 font-mono text-[0.85em]"
            >
              {token.text}
            </code>
          );
        }
        if (token.type === 'bold') {
          return (
            <strong key={index} className="text-ink font-semibold">
              <InlineText text={token.text} />
            </strong>
          );
        }
        if (token.type === 'italic') {
          return (
            <em key={index} className="text-ink-secondary italic">
              <InlineText text={token.text} />
            </em>
          );
        }
        if (token.type === 'link') {
          return (
            <a
              key={index}
              href={token.href}
              target="_blank"
              rel={SAFE_LINK_REL}
              className="safe-link break-words"
            >
              {token.text}
            </a>
          );
        }
        return <span key={index}>{token.text}</span>;
      })}
    </>
  );
}

function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const [copied, setCopied] = useState(false);
  const isCsv = lang === 'csv' || lang === 'tsv';
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      setCopied(false);
    }
  };
  return (
    <div className="surface-muted overflow-hidden rounded-2xl border">
      <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3.5 py-2">
        <span className="text-ink-muted font-mono text-[11px] uppercase tracking-wider">
          {lang || 'text'}
        </span>
        <div className="flex items-center gap-1.5">
          {isCsv && (
            <button
              type="button"
              onClick={() => triggerCsvDownload('document.csv', code)}
              aria-label="Download CSV"
              className="surface-panel text-ink-secondary inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] font-medium transition hover:opacity-90"
            >
              <Download className="h-3 w-3" />
              CSV
            </button>
          )}
          <button
            type="button"
            onClick={() => void copy()}
            className="surface-panel text-ink-secondary inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] font-medium transition hover:opacity-90"
          >
            {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
            {copied ? 'Copied' : 'Copy'}
          </button>
        </div>
      </div>
      <pre className="text-ink overflow-x-auto p-4 font-mono text-[12px] leading-relaxed">
        {code}
      </pre>
    </div>
  );
}

const HEADING_CLASS: Record<number, string> = {
  1: 'mt-8 first:mt-0 text-3xl font-semibold tracking-tight',
  2: 'mt-8 first:mt-0 text-2xl font-semibold tracking-tight',
  3: 'mt-6 first:mt-0 text-xl font-semibold tracking-tight',
  4: 'mt-5 first:mt-0 text-base font-semibold',
  5: 'mt-4 first:mt-0 text-sm font-semibold uppercase tracking-wider text-ink-secondary',
  6: 'mt-4 first:mt-0 text-xs font-semibold uppercase tracking-wider text-ink-muted',
};

export function MarkdownView({ markdown }: { markdown: string }) {
  const blocks = parseMarkdown(markdown);
  if (blocks.length === 0) {
    return <p className="text-ink-muted text-sm">This document is empty. Click Edit to start writing.</p>;
  }
  return (
    <article className="doc-prose space-y-4">
      {blocks.map((block, index) => {
        if (block.type === 'heading') {
          const headingClass = `${HEADING_CLASS[block.level] ?? HEADING_CLASS[4]} text-ink`;
          const content = <InlineText text={block.text} />;
          if (block.level === 1) return <h1 key={index} className={headingClass}>{content}</h1>;
          if (block.level === 2) return <h2 key={index} className={headingClass}>{content}</h2>;
          if (block.level === 3) return <h3 key={index} className={headingClass}>{content}</h3>;
          if (block.level === 4) return <h4 key={index} className={headingClass}>{content}</h4>;
          if (block.level === 5) return <h5 key={index} className={headingClass}>{content}</h5>;
          return <h6 key={index} className={headingClass}>{content}</h6>;
        }
        if (block.type === 'code') {
          return <CodeBlock key={index} lang={block.lang} code={block.code} />;
        }
        if (block.type === 'hr') {
          return <hr key={index} className="border-[var(--border-subtle)]" />;
        }
        if (block.type === 'quote') {
          return (
            <blockquote
              key={index}
              className="surface-muted text-ink-secondary border-l-4 border-[var(--border-subtle)] rounded-r-xl px-4 py-3 text-sm leading-relaxed whitespace-pre-wrap"
            >
              <InlineText text={block.text} />
            </blockquote>
          );
        }
        if (block.type === 'list') {
          const Tag = block.ordered ? 'ol' : 'ul';
          return (
            <Tag
              key={index}
              className={`text-ink-secondary space-y-1.5 pl-6 text-[15px] leading-relaxed ${
                block.ordered ? 'list-decimal' : 'list-disc'
              }`}
            >
              {block.items.map((item, itemIndex) => (
                <li key={itemIndex}>
                  <InlineText text={item} />
                </li>
              ))}
            </Tag>
          );
        }
        if (block.type === 'checklist') {
          return (
            <ul key={index} className="space-y-2">
              {block.items.map((item, itemIndex) => (
                <li key={itemIndex} className="text-ink-secondary flex items-start gap-2 text-[15px]">
                  <span
                    aria-hidden
                    className={`mt-1 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded border text-[10px] ${
                      item.checked ? 'signal-shipped border' : 'surface-muted border-[var(--border-subtle)]'
                    }`}
                  >
                    {item.checked ? '✓' : ''}
                  </span>
                  <span className={item.checked ? 'text-ink-muted line-through' : ''}>
                    <InlineText text={item.text} />
                  </span>
                </li>
              ))}
            </ul>
          );
        }
        if (block.type === 'table') {
          return (
            <div key={index} className="surface-muted overflow-x-auto rounded-2xl border">
              <table className="w-full border-collapse text-left text-sm">
                <thead>
                  <tr className="border-b border-[var(--border-subtle)]">
                    {block.headers.map((header, cellIndex) => (
                      <th key={cellIndex} className="text-ink px-3.5 py-2.5 font-semibold">
                        <InlineText text={header} />
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {block.rows.map((row, rowIndex) => (
                    <tr
                      key={rowIndex}
                      className="border-b border-[var(--border-subtle)] last:border-b-0"
                    >
                      {row.map((cell, cellIndex) => (
                        <td key={cellIndex} className="text-ink-secondary px-3.5 py-2.5">
                          <InlineText text={cell} />
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        }
        return (
          <p key={index} className="text-ink-secondary text-[15px] leading-7 whitespace-pre-wrap">
            <InlineText text={block.text} />
          </p>
        );
      })}
    </article>
  );
}
