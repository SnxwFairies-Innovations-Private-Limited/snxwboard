import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  GitBranch,
  Link2,
  MessageSquareWarning,
  PauseCircle,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  Terminal,
  XCircle,
} from 'lucide-react';
import { SafeText } from './SafeText';
import type {
  AppStreamStatus,
  Card,
  DecisionAction,
  DecisionPayload,
  ReviewerVerdict,
  WipCapState,
} from '../lib/types';

export interface ReviewInboxProps {
  cards: Card[];
  selectedCardId: string | null;
  onSelectCard: (cardId: string) => void;
  showOtherStatuses: boolean;
  onToggleShowOtherStatuses: () => void;
  reviseCardId: string | null;
  onOpenRevise: (cardId: string | null) => void;
  onDecision: (cardId: string, payload: DecisionPayload) => Promise<void>;
  onSnooze?: (cardId: string, durationMinutes: number | null) => Promise<void>;
  busyCardId: string | null;
  streamStatus?: AppStreamStatus;
  wipCap?: WipCapState;
}

export function isCardSnoozed(card: Card, nowMs = Date.now()): boolean {
  if (!card.snoozed_until) return false;
  const parsed = Date.parse(card.snoozed_until);
  return Number.isFinite(parsed) && parsed > nowMs;
}

export function isCardAwaitingDecision(card: Card): boolean {
  return card.status === 'needs_you' && !isCardSnoozed(card);
}

export function getVisibleInboxCards(cards: Card[], showOtherStatuses: boolean): Card[] {
  const needsYou = cards.filter(isCardAwaitingDecision);
  if (!showOtherStatuses) return needsYou;
  const other = cards.filter((c) => !isCardAwaitingDecision(c));
  return [...needsYou, ...other];
}

export function buildDecisionPayload(
  action: DecisionAction,
  feedback?: string,
  promoteToStandard?: boolean,
  standardTitle?: string,
): DecisionPayload {
  const payload: DecisionPayload = { action };
  const trimmedFeedback = feedback?.trim();
  if (trimmedFeedback) {
    payload.feedback = trimmedFeedback;
  }
  if (promoteToStandard) {
    const trimmedTitle = standardTitle?.trim() || trimmedFeedback?.slice(0, 80) || '';
    if (trimmedTitle) {
      payload.promote_to_standard = true;
      payload.standard_title = trimmedTitle;
    }
  }
  return payload;
}

function VerdictBadge({ verdict, reviewer }: { verdict: ReviewerVerdict; reviewer?: string }) {
  const label = reviewer ? reviewer : 'Reviewer';

  switch (verdict) {
    case 'approved':
      return (
        <span className="signal-shipped inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium">
          <ShieldCheck className="h-3.5 w-3.5" />
          {label}: Approved
        </span>
      );
    case 'warning':
      return (
        <span className="signal-needs-you inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium">
          <AlertTriangle className="h-3.5 w-3.5" />
          {label}: Warning
        </span>
      );
    case 'changes_requested':
      return (
        <span className="signal-failed inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium">
          <XCircle className="h-3.5 w-3.5" />
          {label}: Changes Requested
        </span>
      );
    default:
      return (
        <span className="surface-muted text-ink-secondary inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium">
          <Clock className="h-3.5 w-3.5" />
          {label}: Pending
        </span>
      );
  }
}

function DiffBlock({ diff }: { diff: string }) {
  const lines = diff.split('\n');
  return (
    <pre className="surface-muted overflow-x-auto rounded-xl border p-3 font-mono text-xs leading-relaxed">
      {lines.map((line, i) => {
        const cls = line.startsWith('@@')
          ? 'diff-hunk'
          : line.startsWith('+')
            ? 'diff-add'
            : line.startsWith('-')
              ? 'diff-del'
              : 'text-ink-secondary';
        return (
          <div key={i} className={`px-2 py-0.5 ${cls}`}>
            {line || ' '}
          </div>
        );
      })}
    </pre>
  );
}

export function ReviewInbox({
  cards,
  selectedCardId,
  onSelectCard,
  showOtherStatuses,
  onToggleShowOtherStatuses,
  reviseCardId,
  onOpenRevise,
  onDecision,
  onSnooze,
  busyCardId,
  streamStatus,
  wipCap,
}: ReviewInboxProps) {
  const [expandedDiffs, setExpandedDiffs] = useState<Record<string, boolean>>({});
  const [feedbackDrafts, setFeedbackDrafts] = useState<Record<string, string>>({});
  const [promoteFlags, setPromoteFlags] = useState<Record<string, boolean>>({});
  const [standardTitles, setStandardTitles] = useState<Record<string, string>>({});
  const feedbackRef = useRef<HTMLTextAreaElement | null>(null);

  const needsYouCards = cards.filter(isCardAwaitingDecision);
  const otherCards = cards.filter((c) => !isCardAwaitingDecision(c));
  const snoozedCount = cards.filter((c) => c.status === 'needs_you' && isCardSnoozed(c)).length;
  const maxWip = wipCap?.max_needs_you ?? 5;
  const activeWip = wipCap?.active_needs_you ?? needsYouCards.length;
  const wipPaused = wipCap ? wipCap.paused : maxWip > 0 && needsYouCards.length >= maxWip;
  const visibleCards = getVisibleInboxCards(cards, showOtherStatuses);
  const effectiveSelectedCardId =
    selectedCardId && visibleCards.some((c) => c.id === selectedCardId)
      ? selectedCardId
      : (visibleCards[0]?.id ?? null);

  useEffect(() => {
    if (reviseCardId && feedbackRef.current) {
      feedbackRef.current.focus();
    }
  }, [reviseCardId]);

  const toggleDiff = (cardId: string) => {
    setExpandedDiffs((prev) => ({ ...prev, [cardId]: !prev[cardId] }));
  };

  const handleSubmitRevision = async (card: Card) => {
    const feedback = (feedbackDrafts[card.id] ?? '').trim();
    if (!feedback) return;
    const promote = Boolean(promoteFlags[card.id]);
    const standardTitle = (standardTitles[card.id] ?? '').trim() || (promote ? feedback.slice(0, 80) : '');
    const payload = buildDecisionPayload('revise', feedback, promote, standardTitle);
    await onDecision(card.id, payload);
    setFeedbackDrafts((prev) => ({ ...prev, [card.id]: '' }));
    setPromoteFlags((prev) => ({ ...prev, [card.id]: false }));
    setStandardTitles((prev) => ({ ...prev, [card.id]: '' }));
    onOpenRevise(null);
  };

  return (
    <section aria-label="Review Inbox" className="mx-auto max-w-4xl space-y-6">
      <div className="surface-sunrise-wash flex flex-wrap items-center justify-between gap-4 rounded-2xl border px-5 py-4">
        <div>
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="text-ink text-lg font-semibold tracking-tight">Review Inbox</h1>
            <span className="signal-needs-you inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-semibold">
              <span className="dot-needs-you h-1.5 w-1.5 rounded-full" />
              {needsYouCards.length} Needs You
            </span>
            {maxWip > 0 && (
              <span
                className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium ${
                  wipPaused ? 'signal-needs-you font-semibold' : 'surface-panel text-ink-secondary'
                }`}
              >
                <PauseCircle className="h-3.5 w-3.5" />
                {wipPaused
                  ? `WIP cap reached (${activeWip}/${maxWip}) · new claims paused`
                  : `${activeWip} / ${maxWip} WIP cap`}
              </span>
            )}
            {snoozedCount > 0 && (
              <span className="surface-panel text-ink-muted inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs">
                <Clock className="h-3 w-3" />
                {snoozedCount} snoozed
              </span>
            )}
          </div>
          <p className="text-ink-muted mt-1 text-xs">
            One-tap mobile decisions or desktop shortcuts:{' '}
            <kbd className="surface-panel text-ink rounded border px-1 py-0.5 text-[11px]">j</kbd>/
            <kbd className="surface-panel text-ink rounded border px-1 py-0.5 text-[11px]">k</kbd>{' '}
            navigate,{' '}
            <kbd className="surface-panel text-ink rounded border px-1 py-0.5 text-[11px]">a</kbd>{' '}
            approve,{' '}
            <kbd className="surface-panel text-ink rounded border px-1 py-0.5 text-[11px]">f</kbd>{' '}
            revise,{' '}
            <kbd className="surface-panel text-ink rounded border px-1 py-0.5 text-[11px]">z</kbd>{' '}
            snooze 2h,{' '}
            <kbd className="surface-panel text-ink rounded border px-1 py-0.5 text-[11px]">u</kbd>{' '}
            revert.
          </p>
        </div>

        <button
          type="button"
          onClick={onToggleShowOtherStatuses}
          className="surface-panel text-ink rounded-lg border px-3 py-1.5 text-xs font-medium transition hover:opacity-90"
        >
          {showOtherStatuses
            ? 'Show Needs You only'
            : `Include other cards (${otherCards.length})`}
        </button>
      </div>

      {visibleCards.length === 0 ? (
        <div className="surface-panel rounded-2xl border border-dashed p-12 text-center">
          {streamStatus === 'auth_required' || streamStatus === 'auth_error' || streamStatus === 'closed' ? (
            <>
              <p className="text-ink text-sm font-semibold">
                {streamStatus === 'auth_error' ? 'Token rejected' : 'Connect to your board'}
              </p>
              <p className="text-ink-muted mt-1 text-xs">
                {streamStatus === 'auth_error'
                  ? 'Your token was rejected. Update your credentials in Settings to load live cards.'
                  : 'Sign in from Settings to load live cards. Sample data is only shown in Demo Mode.'}
              </p>
            </>
          ) : streamStatus === 'connecting' || streamStatus === 'reconnecting' ? (
            <>
              <p className="text-ink text-sm font-semibold">Connecting to your board…</p>
              <p className="text-ink-muted mt-1 text-xs">Live cards will appear here once connected.</p>
            </>
          ) : (
            <>
              <CheckCircle2 className="signal-shipped mx-auto h-9 w-9 rounded-full border p-1.5" />
              <p className="text-ink mt-3 text-sm font-semibold">
                Inbox clear — no cards waiting on your decision.
              </p>
              <p className="text-ink-muted mt-1 text-xs">
                Press{' '}
                <kbd className="surface-muted text-ink rounded border px-1.5 py-0.5 text-[11px]">
                  Q
                </kbd>{' '}
                to capture a task or switch to the Delivery Board.
              </p>
            </>
          )}
        </div>
      ) : (
        <div className="space-y-4">
          {visibleCards.map((card) => {
            const isSelected = card.id === effectiveSelectedCardId;
            const snoozed = card.status === 'needs_you' && isCardSnoozed(card);
            const awaitingDecision = isCardAwaitingDecision(card);
            const isExpanded = Boolean(expandedDiffs[card.id]);
            const isRevising = awaitingDecision && reviseCardId === card.id;
            const isBusy = busyCardId === card.id;
            const promoteChecked = Boolean(promoteFlags[card.id]);
            const canRevise = Boolean(card.lease_agent);

            return (
              <article
                key={card.id}
                data-card-id={card.id}
                data-selected={isSelected ? 'true' : 'false'}
                onClick={() => onSelectCard(card.id)}
                className={`surface-panel overflow-hidden rounded-2xl border transition ${
                  isSelected ? 'ring-2 ring-[#3A86EB]/55' : ''
                }`}
              >
                <div className="p-5 sm:p-6">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 flex-1 space-y-2">
                      <div className="text-ink-muted flex flex-wrap items-center gap-2 text-xs">
                        {card.repo && (
                          <span className="text-ink-secondary font-mono font-medium">
                            {card.repo}
                          </span>
                        )}
                        {card.branch && (
                          <span className="surface-muted text-ink-secondary inline-flex items-center gap-1 rounded border px-1.5 py-0.5 font-mono text-[11px]">
                            <GitBranch className="h-3 w-3" />
                            {card.branch}
                          </span>
                        )}
                        <span className="font-mono text-[11px]">{card.assignee_handle}</span>
                        {card.lease_agent && (
                          <span className="signal-running rounded border px-1.5 py-0.5 font-mono text-[11px]">
                            lease: {card.lease_agent}
                          </span>
                        )}
                        <span className="surface-muted text-ink-muted rounded border px-1.5 py-0.5 font-mono text-[11px]">
                          {card.edge_status} · v{card.version}
                        </span>
                        {card.blocked_by.length > 0 && (
                          <span className="signal-failed inline-flex items-center gap-1 rounded border px-1.5 py-0.5 font-mono text-[11px]">
                            <Link2 className="h-3 w-3" />
                            Blocked by {card.blocked_by.length}
                          </span>
                        )}
                        {card.files_changed !== undefined && (
                          <span className="font-mono text-[11px]">
                            {card.files_changed}f +{card.additions ?? 0} -{card.deletions ?? 0}
                          </span>
                        )}
                      </div>
                      <h2 className="text-ink text-base font-semibold leading-snug">
                        {card.title}
                      </h2>
                    </div>

                    <VerdictBadge
                      verdict={card.reviewer_verdict}
                      reviewer={card.reviewer_handle}
                    />
                  </div>

                  {card.summary && (
                    <p className="text-ink-secondary mt-3 text-sm leading-relaxed">
                      <SafeText text={card.summary} />
                    </p>
                  )}

                  {card.reviewer_notes && (
                    <div className="surface-muted text-ink-secondary mt-3 rounded-xl border px-3.5 py-2.5 text-xs leading-relaxed">
                      <span className="text-ink font-semibold">
                        Independent review ({card.reviewer_handle ?? 'reviewer'}):
                      </span>{' '}
                      <SafeText text={card.reviewer_notes} />
                    </div>
                  )}

                  {card.agent_runs.length > 0 && (
                    <div className="mt-3.5 flex flex-wrap gap-2">
                      {card.agent_runs.map((run) => (
                        <div
                          key={run.id}
                          className="surface-muted inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs"
                        >
                          <Terminal className="text-ink-muted h-3 w-3" />
                          <span className="text-ink font-mono font-medium">{run.handle}</span>
                          <span
                            className={`h-1.5 w-1.5 rounded-full ${
                              run.status === 'completed'
                                ? 'dot-shipped'
                                : run.status === 'running'
                                  ? 'dot-running'
                                  : run.status === 'failed'
                                    ? 'dot-failed'
                                    : 'dot-needs-you'
                            }`}
                          />
                          {run.duration_sec !== undefined && (
                            <span className="text-ink-muted font-mono text-[11px]">
                              {run.duration_sec}s
                            </span>
                          )}
                        </div>
                      ))}
                    </div>
                  )}

                  {card.diff && (
                    <div className="mt-4">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          toggleDiff(card.id);
                        }}
                        className="text-ink-secondary inline-flex items-center gap-1.5 text-xs font-medium transition hover:opacity-80"
                      >
                        {isExpanded ? (
                          <ChevronUp className="h-3.5 w-3.5" />
                        ) : (
                          <ChevronDown className="h-3.5 w-3.5" />
                        )}
                        {isExpanded ? 'Hide diff preview' : 'Inspect diff preview'}
                      </button>
                      {isExpanded && (
                        <div className="mt-2">
                          <DiffBlock diff={card.diff} />
                        </div>
                      )}
                    </div>
                  )}

                  {isRevising && (
                    <div
                      className="surface-sunrise-wash mt-4 space-y-3 rounded-xl border p-4"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <label className="text-ink block text-xs font-semibold">
                        Revision feedback for {card.lease_agent ?? card.assignee_handle}
                      </label>
                      {!canRevise && (
                        <p className="signal-failed rounded-lg border px-3 py-2 text-xs">
                          This card has no active lease agent. Edge revision requires a leased agent
                          to receive feedback.
                        </p>
                      )}
                      <textarea
                        ref={feedbackRef}
                        rows={3}
                        value={feedbackDrafts[card.id] ?? ''}
                        onChange={(e) =>
                          setFeedbackDrafts((prev) => ({ ...prev, [card.id]: e.target.value }))
                        }
                        placeholder="Describe exact changes required before shipping..."
                        className="field-input w-full rounded-lg border px-3 py-2 text-sm"
                      />
                      <label className="text-ink-secondary flex cursor-pointer items-center gap-2 text-xs">
                        <input
                          type="checkbox"
                          checked={promoteChecked}
                          onChange={(e) =>
                            setPromoteFlags((prev) => ({
                              ...prev,
                              [card.id]: e.target.checked,
                            }))
                          }
                          className="h-4 w-4 rounded"
                        />
                        <Sparkles className="h-3.5 w-3.5" />
                        <span>Promote feedback to Standard (snxw://standards)</span>
                      </label>
                      {promoteChecked && (
                        <input
                          type="text"
                          required
                          value={standardTitles[card.id] ?? ''}
                          onChange={(e) =>
                            setStandardTitles((prev) => ({
                              ...prev,
                              [card.id]: e.target.value,
                            }))
                          }
                          placeholder="Standard title (required when promoting, e.g. Checkpoint WAL before backups)"
                          className="field-input w-full rounded-lg border px-3 py-1.5 text-xs"
                        />
                      )}
                      <div className="flex flex-wrap items-center justify-end gap-2">
                        <button
                          type="button"
                          onClick={() => onOpenRevise(null)}
                          className="surface-panel text-ink-secondary rounded-lg border px-3 py-2 text-xs font-medium"
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          disabled={
                            isBusy ||
                            !canRevise ||
                            !(feedbackDrafts[card.id] ?? '').trim()
                          }
                          onClick={() => void handleSubmitRevision(card)}
                          className="btn-revise-solid inline-flex min-h-[40px] items-center gap-1.5 rounded-lg px-4 py-2 text-xs font-semibold transition disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          <MessageSquareWarning className="h-3.5 w-3.5" />
                          Send Revision
                        </button>
                      </div>
                    </div>
                  )}
                </div>

                {awaitingDecision ? (
                  <div
                    className="surface-muted grid grid-cols-2 gap-2.5 border-t p-3 sm:flex sm:items-center sm:justify-end sm:px-6"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void onDecision(card.id, buildDecisionPayload('revert'))}
                      className="signal-failed inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-semibold transition hover:opacity-90 disabled:opacity-50 sm:min-h-[38px]"
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                      <span>Revert</span>
                      <kbd className="hidden rounded border border-current/25 px-1 text-[10px] sm:inline">
                        u
                      </kbd>
                    </button>

                    {onSnooze && (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void onSnooze(card.id, 120)}
                        className="surface-panel text-ink-secondary inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-semibold transition hover:opacity-90 disabled:opacity-50 sm:min-h-[38px]"
                      >
                        <Clock className="h-3.5 w-3.5" />
                        <span>Snooze 2h</span>
                        <kbd className="hidden rounded border border-current/25 px-1 text-[10px] sm:inline">
                          z
                        </kbd>
                      </button>
                    )}

                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => onOpenRevise(isRevising ? null : card.id)}
                      className="signal-needs-you inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-semibold transition hover:opacity-90 disabled:opacity-50 sm:min-h-[38px]"
                    >
                      <MessageSquareWarning className="h-3.5 w-3.5" />
                      <span>Revise</span>
                      <kbd className="hidden rounded border border-current/25 px-1 text-[10px] sm:inline">
                        f
                      </kbd>
                    </button>

                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void onDecision(card.id, buildDecisionPayload('approve'))}
                      className="btn-approve inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl px-4 py-2 text-xs font-semibold transition hover:opacity-95 disabled:opacity-50 sm:min-h-[38px]"
                    >
                      <Check className="h-4 w-4" />
                      <span>Approve</span>
                      <kbd className="hidden rounded border border-current/25 px-1 text-[10px] sm:inline">
                        a
                      </kbd>
                    </button>
                  </div>
                ) : snoozed ? (
                  <div
                    className="surface-muted text-ink-muted flex flex-wrap items-center justify-between gap-2 border-t px-5 py-2.5 text-xs sm:px-6"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <span className="inline-flex items-center gap-1.5">
                      <Clock className="h-3.5 w-3.5" />
                      Snoozed until{' '}
                      {new Date(card.snoozed_until!).toLocaleTimeString([], {
                        hour: '2-digit',
                        minute: '2-digit',
                      })}
                    </span>
                    {onSnooze && (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void onSnooze(card.id, null)}
                        className="surface-panel text-ink rounded-lg border px-2.5 py-1 text-xs font-medium transition hover:opacity-90 disabled:opacity-50"
                      >
                        Unsnooze
                      </button>
                    )}
                  </div>
                ) : (
                  <div
                    className="surface-muted text-ink-muted flex items-center justify-between border-t px-5 py-2.5 text-xs sm:px-6"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <span>Not awaiting a decision ({card.edge_status})</span>
                    <span className="font-mono text-[11px]">Shortcuts disabled</span>
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
