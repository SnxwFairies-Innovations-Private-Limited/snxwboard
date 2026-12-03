import { useEffect, useRef, useState } from 'react';
import { Send, Zap } from 'lucide-react';
import { KNOWN_COMMANDS, KNOWN_HANDLES, parseQuickCapture } from '../lib/quickCapture';
import type { ParsedQuickCapture } from '../lib/types';

export interface QuickCaptureModalProps {
  open: boolean;
  onClose: () => void;
  availableHandles: string[];
  onSubmit: (parsed: ParsedQuickCapture, repo: string) => Promise<void>;
}

export function QuickCaptureModal({
  open,
  onClose,
  availableHandles,
  onSubmit,
}: QuickCaptureModalProps) {
  const [input, setInput] = useState('');
  const [repo, setRepo] = useState('example/control-plane');
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (open) {
      setInput('');
      setTimeout(() => inputRef.current?.focus(), 0);
    }
  }, [open]);

  if (!open) return null;

  const parsed = parseQuickCapture(input);
  const handles = Array.from(
    new Set([...KNOWN_HANDLES.filter((h) => h !== '@owner'), ...availableHandles]),
  );

  const appendToken = (token: string) => {
    setInput((prev) => {
      const trimmed = prev.trim();
      return trimmed ? `${trimmed} ${token} ` : `${token} `;
    });
    inputRef.current?.focus();
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!parsed.body) return;
    setBusy(true);
    try {
      await onSubmit(parsed, repo.trim());
      onClose();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Quick Capture"
      onClick={onClose}
      className="fixed inset-0 z-50 flex items-start justify-center bg-[#0B1026]/65 px-4 pt-[14vh] backdrop-blur-xs"
    >
      <form
        onSubmit={(e) => void handleSubmit(e)}
        onClick={(e) => e.stopPropagation()}
        className="surface-panel w-full max-w-xl overflow-hidden rounded-2xl border shadow-2xl"
      >
        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-4 py-3.5">
          <div className="flex items-center gap-2">
            <Zap className="h-4 w-4 text-[#124DA3] dark:text-[#85D0FF]" />
            <h2 className="text-ink text-sm font-semibold">Quick Capture</h2>
          </div>
          <kbd className="surface-muted text-ink-muted rounded border px-1.5 py-0.5 text-[10px]">
            ESC
          </kbd>
        </div>

        <div className="space-y-3 p-4">
          <input
            ref={inputRef}
            type="text"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                onClose();
              }
            }}
            placeholder="@builder-1 /build add retry jitter to webhook worker"
            className="field-input w-full rounded-xl border px-3.5 py-2.5 font-mono text-sm"
          />

          <div className="flex flex-wrap gap-1.5">
            {handles.map((h) => (
              <button
                key={h}
                type="button"
                onClick={() => appendToken(h)}
                className="surface-muted text-ink-secondary rounded-md border px-2 py-0.5 font-mono text-[11px] transition hover:opacity-85"
              >
                {h}
              </button>
            ))}
            {KNOWN_COMMANDS.map((c) => (
              <button
                key={c}
                type="button"
                onClick={() => appendToken(c)}
                className="signal-running rounded-md border px-2 py-0.5 font-mono text-[11px] font-medium transition hover:opacity-90"
              >
                {c}
              </button>
            ))}
          </div>

          <div className="surface-muted flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3 py-2 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-ink-muted">Target:</span>
              <span className="text-ink font-mono font-semibold">{parsed.toHandle}</span>
              {parsed.command && (
                <span className="signal-running rounded border px-1.5 py-0.5 font-mono text-[11px] font-semibold">
                  {parsed.command}
                </span>
              )}
              <span className="text-ink-muted">·</span>
              <span className="text-ink-secondary">
                {parsed.isCardCreation ? 'Creates Card + Dispatches' : 'Sends Direct Message'}
              </span>
            </div>
            <input
              type="text"
              value={repo}
              onChange={(e) => setRepo(e.target.value)}
              aria-label="Repository context"
              className="surface-panel text-ink w-44 rounded border px-2 py-0.5 font-mono text-[11px]"
            />
          </div>
        </div>

        <div className="surface-muted flex items-center justify-end gap-2 border-t px-4 py-3">
          <button
            type="button"
            onClick={onClose}
            className="surface-panel text-ink-secondary rounded-lg border px-3 py-1.5 text-xs font-medium"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={busy || !parsed.body}
            className="btn-cruising inline-flex items-center gap-1.5 rounded-lg px-4 py-1.5 text-xs font-semibold disabled:opacity-50"
          >
            <Send className="h-3.5 w-3.5" />
            Dispatch
          </button>
        </div>
      </form>
    </div>
  );
}
