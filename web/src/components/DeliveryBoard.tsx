import { useState } from 'react';
import { GitBranch, Link2, MessageSquare, Plus, Send } from 'lucide-react';
import { isStreamDisconnected } from '../lib/api';
import { getComposerSuggestions, KNOWN_HANDLES, parseQuickCapture } from '../lib/quickCapture';
import { SafeText } from './SafeText';
import { SandboxPanel } from './SandboxPanel';
import type {
  AppStreamStatus,
  BoardColumnStatus,
  Card,
  CreateCardPayload,
  CreateMessagePayload,
  DispatchSandboxPayload,
  EdgeCardStatus,
  SandboxRun,
  ThreadMessage,
} from '../lib/types';

export interface DeliveryBoardProps {
  cards: Card[];
  messages: ThreadMessage[];
  ownerHandle: string;
  availableHandles: string[];
  onCreateCard: (payload: CreateCardPayload) => Promise<void>;
  onPostMessage: (payload: CreateMessagePayload) => Promise<void>;
  streamStatus?: AppStreamStatus;
  runs?: SandboxRun[];
  onDispatchCard?: (cardId: string, payload: DispatchSandboxPayload) => Promise<void>;
  onStopRun?: (runId: string) => Promise<void>;
}

const COLUMNS: {
  key: BoardColumnStatus;
  label: string;
  dotClass: string;
}[] = [
  { key: 'ready', label: 'Ready', dotClass: 'bg-[#6F96F0]' },
  { key: 'running', label: 'Running', dotClass: 'dot-running' },
  { key: 'blocked', label: 'Blocked', dotClass: 'dot-failed' },
  { key: 'needs_you', label: 'Needs You', dotClass: 'dot-needs-you' },
  { key: 'shipped', label: 'Shipped', dotClass: 'dot-shipped' },
];

export function DeliveryBoard({
  cards,
  messages,
  ownerHandle,
  availableHandles,
  onCreateCard,
  onPostMessage,
  streamStatus,
  runs = [],
  onDispatchCard,
  onStopRun,
}: DeliveryBoardProps) {
  const [selectedCardId, setSelectedCardId] = useState<string>(cards[0]?.id ?? '');
  const [composerText, setComposerText] = useState('');
  const [cursorPos, setCursorPos] = useState(0);
  const [showNewCard, setShowNewCard] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [newSummary, setNewSummary] = useState('');
  const [newStatus, setNewStatus] = useState<EdgeCardStatus>('ready');
  const [newAssignee, setNewAssignee] = useState('@builder-1');
  const [submitting, setSubmitting] = useState(false);

  const suggestions = getComposerSuggestions(composerText, cursorPos, availableHandles);
  const activeCard = cards.find((c) => c.id === selectedCardId) ?? cards[0];
  const threadMessages = activeCard
    ? messages.filter((m) => !m.card_id || m.card_id === activeCard.id)
    : messages;

  const insertSuggestion = (item: string) => {
    const before = composerText.slice(0, suggestions.replaceStart);
    const after = composerText.slice(cursorPos);
    const next = `${before}${item} ${after}`;
    setComposerText(next);
    setCursorPos(before.length + item.length + 1);
  };

  const handleSendMessage = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = composerText.trim();
    if (!trimmed) return;

    const parsed = parseQuickCapture(trimmed, activeCard?.assignee_handle ?? '@builder-1');
    setSubmitting(true);
    try {
      await onPostMessage({
        card_id: activeCard?.id,
        from_handle: ownerHandle,
        to_handle: parsed.toHandle,
        command: parsed.command,
        body: parsed.body,
      });
      setComposerText('');
      setCursorPos(0);
    } finally {
      setSubmitting(false);
    }
  };

  const handleCreateCard = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newTitle.trim()) return;
    setSubmitting(true);
    try {
      await onCreateCard({
        title: newTitle.trim(),
        summary: newSummary.trim() || undefined,
        assignee_handle: newAssignee,
        status: newStatus,
      });
      setNewTitle('');
      setNewSummary('');
      setShowNewCard(false);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section aria-label="Delivery Board" className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-ink text-lg font-semibold tracking-tight">Delivery Board</h1>
          <p className="text-ink-muted text-xs">
            Five-column delivery flow paired with a unified human and agent thread composer.
          </p>
        </div>
        <button
          type="button"
          onClick={() => setShowNewCard((prev) => !prev)}
          className="btn-secondary inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-semibold transition hover:opacity-90"
        >
          <Plus className="h-3.5 w-3.5" />
          New Card
        </button>
      </div>

      {showNewCard && (
        <form
          onSubmit={(e) => void handleCreateCard(e)}
          className="surface-panel grid gap-3 rounded-2xl border p-4 sm:grid-cols-2 lg:grid-cols-5"
        >
          <input
            type="text"
            required
            value={newTitle}
            onChange={(e) => setNewTitle(e.target.value)}
            placeholder="Card title"
            className="field-input rounded-lg border px-3 py-2 text-xs sm:col-span-2"
          />
          <input
            type="text"
            value={newSummary}
            onChange={(e) => setNewSummary(e.target.value)}
            placeholder="Description (optional)"
            className="field-input rounded-lg border px-3 py-2 text-xs"
          />
          <select
            aria-label="Initial status"
            value={newStatus}
            onChange={(e) => setNewStatus(e.target.value as EdgeCardStatus)}
            className="field-input rounded-lg border px-2.5 py-2 font-mono text-xs"
          >
            <option value="ready">ready</option>
            <option value="triage">triage</option>
            <option value="todo">todo</option>
            <option value="review">review (needs you)</option>
          </select>
          <div className="flex gap-2">
            <select
              aria-label="Assignee handle"
              value={newAssignee}
              onChange={(e) => setNewAssignee(e.target.value)}
              className="field-input flex-1 rounded-lg border px-2 py-2 font-mono text-xs"
            >
              {Array.from(new Set([...KNOWN_HANDLES, ...availableHandles])).map((h) => (
                <option key={h} value={h}>
                  {h}
                </option>
              ))}
            </select>
            <button
              type="submit"
              disabled={submitting}
              className="btn-cruising rounded-lg px-3.5 py-2 text-xs font-semibold disabled:opacity-50"
            >
              Add
            </button>
          </div>
        </form>
      )}

      {cards.length === 0 && isStreamDisconnected(streamStatus) ? (
        <div className="surface-panel rounded-2xl border border-dashed p-8 text-center">
          <p className="text-ink text-sm font-semibold">Connect to your board</p>
          <p className="text-ink-muted mt-1 text-xs">
            {streamStatus === 'auth_error'
              ? 'Your token was rejected. Update your credentials in Settings to load live cards.'
              : 'Sign in from Settings to load live cards. Sample data is only shown in Demo Mode.'}
          </p>
        </div>
      ) : null}

      <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-5">
        {COLUMNS.map((col) => {
          const colCards = cards.filter((c) => c.status === col.key);
          return (
            <div
              key={col.key}
              className="surface-muted flex flex-col rounded-2xl border p-3.5"
            >
              <div className="mb-3 flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <span className={`h-2 w-2 rounded-full ${col.dotClass}`} />
                  <h2 className="text-ink-secondary text-xs font-semibold uppercase tracking-wider">
                    {col.label}
                  </h2>
                </div>
                <span className="surface-panel text-ink-muted rounded border px-1.5 py-0.5 font-mono text-[11px]">
                  {colCards.length}
                </span>
              </div>

              <div className="space-y-2.5">
                {colCards.map((card) => {
                  const active = activeCard?.id === card.id;
                  return (
                    <button
                      key={card.id}
                      type="button"
                      onClick={() => setSelectedCardId(card.id)}
                      className={`surface-panel w-full rounded-xl border p-3 text-left transition ${
                        active ? 'ring-2 ring-[#3A86EB]/55' : 'hover:opacity-95'
                      }`}
                    >
                      <p className="text-ink line-clamp-2 text-xs font-medium leading-snug">
                        {card.title}
                      </p>
                      {card.blocked_by.length > 0 && (
                        <div className="mt-1.5">
                          <span className="signal-failed inline-flex items-center gap-1 rounded border px-1.5 py-0.5 font-mono text-[10px]">
                            <Link2 className="h-2.5 w-2.5" />
                            Blocked by {card.blocked_by.length}
                          </span>
                        </div>
                      )}
                      <div className="text-ink-muted mt-2 flex items-center justify-between gap-1 font-mono text-[11px]">
                        <span className="inline-flex min-w-0 items-center gap-1 truncate">
                          {card.branch ? (
                            <>
                              <GitBranch className="h-3 w-3 shrink-0" />
                              <span className="truncate">{card.branch}</span>
                            </>
                          ) : (
                            <span className="truncate">{card.edge_status}</span>
                          )}
                        </span>
                        <span className="text-ink-secondary shrink-0">{card.assignee_handle}</span>
                      </div>
                    </button>
                  );
                })}
                {colCards.length === 0 && (
                  <p className="text-ink-muted py-5 text-center text-[11px]">Empty</p>
                )}
              </div>
            </div>
          );
        })}
      </div>

      <div className="surface-panel rounded-2xl border">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-5 py-3.5">
          <div className="flex items-center gap-2">
            <MessageSquare className="text-ink-muted h-4 w-4" />
            <h3 className="text-ink text-sm font-semibold">
              {activeCard ? `Thread: ${activeCard.title}` : 'Unified Agent Thread'}
            </h3>
          </div>
          {activeCard && (
            <span className="text-ink-muted font-mono text-xs">
              {activeCard.id}
              {activeCard.branch ? ` · ${activeCard.branch}` : ''}
            </span>
          )}
        </div>

        {activeCard && (
          <SandboxPanel
            key={activeCard.id}
            card={activeCard}
            runs={runs}
            onDispatchCard={onDispatchCard}
            onStopRun={onStopRun}
          />
        )}

        <div className="max-h-72 space-y-3 overflow-y-auto p-5">
          {threadMessages.length === 0 ? (
            <p className="text-ink-muted text-xs">
              No messages in this thread yet. Mention an agent like{' '}
              <code className="font-mono">@builder-1 /review</code> below.
            </p>
          ) : (
            threadMessages.map((msg) => (
              <div key={msg.id} className="surface-muted rounded-xl border p-3.5">
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <span className="text-ink font-mono font-semibold">{msg.from_handle}</span>
                  <span className="text-ink-muted">-&gt;</span>
                  <span className="signal-running rounded border px-1.5 py-0.5 font-mono text-[11px] font-medium">
                    {msg.to_handle}
                  </span>
                  {msg.command && (
                    <span className="surface-panel text-ink-secondary rounded border px-1.5 py-0.5 font-mono text-[11px] font-semibold">
                      {msg.command}
                    </span>
                  )}
                  <span className="text-ink-muted ml-auto font-mono text-[11px]">
                    {new Date(msg.created_at).toLocaleTimeString([], {
                      hour: '2-digit',
                      minute: '2-digit',
                    })}
                  </span>
                </div>
                <p className="text-ink-secondary mt-2 text-sm leading-relaxed">
                  <SafeText text={msg.body} />
                </p>
              </div>
            ))
          )}
        </div>

        <form
          onSubmit={(e) => void handleSendMessage(e)}
          className="relative border-t border-[var(--border-subtle)] p-4"
        >
          {suggestions.items.length > 0 && (
            <div className="mb-2.5 flex flex-wrap gap-1.5">
              {suggestions.items.map((item) => (
                <button
                  key={item}
                  type="button"
                  onClick={() => insertSuggestion(item)}
                  className="signal-running rounded-md border px-2 py-1 font-mono text-xs font-medium transition hover:opacity-90"
                >
                  {item}
                </button>
              ))}
            </div>
          )}

          <div className="flex gap-2">
            <input
              type="text"
              value={composerText}
              onChange={(e) => {
                setComposerText(e.target.value);
                setCursorPos(e.target.selectionStart ?? e.target.value.length);
              }}
              onKeyUp={(e) => {
                const target = e.currentTarget;
                setCursorPos(target.selectionStart ?? target.value.length);
              }}
              placeholder="Type @builder-1 /review or @codex /test to dispatch..."
              className="field-input flex-1 rounded-xl border px-3.5 py-2.5 text-sm"
            />
            <button
              type="submit"
              disabled={submitting || !composerText.trim()}
              className="btn-cruising inline-flex items-center gap-1.5 rounded-xl px-4 py-2.5 text-xs font-semibold transition disabled:opacity-50"
            >
              <Send className="h-3.5 w-3.5" />
              Send
            </button>
          </div>
        </form>
      </div>
    </section>
  );
}
