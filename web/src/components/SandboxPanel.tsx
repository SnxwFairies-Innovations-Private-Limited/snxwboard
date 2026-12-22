import { useState } from 'react';
import { Cloud, Square } from 'lucide-react';
import { SafeText } from './SafeText';
import type {
  Card,
  DispatchSandboxPayload,
  SandboxAgent,
  SandboxRun,
  SandboxRunStatus,
  SandboxTier,
} from '../lib/types';

export interface SandboxPanelProps {
  card: Card;
  runs: SandboxRun[];
  onDispatchCard?: (cardId: string, payload: DispatchSandboxPayload) => Promise<void>;
  onStopRun?: (runId: string) => Promise<void>;
}

const TIERS: { value: SandboxTier; label: string }[] = [
  { value: 'lite', label: 'Lite · 1 vCPU / 2 GiB' },
  { value: 'standard', label: 'Standard · 4 vCPU / 8 GiB' },
  { value: 'heavy', label: 'Heavy · 8 vCPU / 24 GiB' },
];

const AGENTS: SandboxAgent[] = ['opencode', 'claude', 'codex'];

const STATUS_BADGES: Record<SandboxRunStatus, { className: string; label: string }> = {
  queued: { className: 'signal-needs-you', label: 'Queued' },
  running: { className: 'signal-running', label: 'Running' },
  completed: { className: 'signal-shipped', label: 'Completed' },
  failed: { className: 'signal-failed', label: 'Failed' },
  timed_out: { className: 'signal-failed', label: 'Timed out' },
  stopped: { className: 'surface-muted text-ink-secondary', label: 'Stopped' },
};

function formatResources(run: SandboxRun): string {
  return `${run.vcpu} vCPU / ${Math.round(run.memory_mib / 1024)} GiB`;
}

export function SandboxPanel({ card, runs, onDispatchCard, onStopRun }: SandboxPanelProps) {
  const [tier, setTier] = useState<SandboxTier>('standard');
  const [agent, setAgent] = useState<SandboxAgent>('opencode');
  const [repo, setRepo] = useState('');
  const [prompt, setPrompt] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [stoppingId, setStoppingId] = useState<string | null>(null);

  const cardRuns = runs.filter((run) => run.card_id === card.id).slice(0, 5);
  const isBlocked = card.blocked_by.length > 0;
  const canDispatch = Boolean(onDispatchCard) && card.status === 'ready';
  if (!canDispatch && cardRuns.length === 0) return null;

  const handleDispatch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!onDispatchCard || submitting) return;
    setSubmitting(true);
    try {
      await onDispatchCard(card.id, {
        tier,
        agent,
        repo: repo.trim() || card.repo || undefined,
        prompt: prompt.trim() || undefined,
      });
    } finally {
      setSubmitting(false);
    }
  };

  const handleStop = async (runId: string) => {
    if (!onStopRun || stoppingId) return;
    setStoppingId(runId);
    try {
      await onStopRun(runId);
    } finally {
      setStoppingId(null);
    }
  };

  return (
    <section
      aria-label="Cloud Sandbox"
      className="space-y-3 border-b border-[var(--border-subtle)] px-5 py-3.5"
    >
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <h4 className="text-ink inline-flex items-center gap-1.5 text-xs font-semibold">
          <Cloud className="h-3.5 w-3.5" />
          Cloud Sandbox
        </h4>
        <p className="text-ink-muted text-[11px]">
          Clones the repository in an isolated container and reports back for review. The v0.1
          runner does not start the agent yet.
        </p>
      </div>

      {canDispatch && (
        <form
          onSubmit={(e) => void handleDispatch(e)}
          className="grid gap-2 sm:grid-cols-2 lg:grid-cols-[auto_auto_1fr_1fr_auto]"
        >
          <select
            aria-label="Sandbox size"
            value={tier}
            onChange={(e) => setTier(e.target.value as SandboxTier)}
            className="field-input rounded-lg border px-2.5 py-2 text-xs"
          >
            {TIERS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
          <select
            aria-label="Sandbox agent"
            value={agent}
            onChange={(e) => setAgent(e.target.value as SandboxAgent)}
            className="field-input rounded-lg border px-2.5 py-2 font-mono text-xs"
          >
            {AGENTS.map((option) => (
              <option key={option} value={option}>
                {option}
              </option>
            ))}
          </select>
          <input
            type="text"
            aria-label="Sandbox repository"
            value={repo}
            onChange={(e) => setRepo(e.target.value)}
            placeholder={card.repo || 'owner/repo (optional)'}
            className="field-input min-w-0 rounded-lg border px-3 py-2 text-xs"
          />
          <input
            type="text"
            aria-label="Sandbox prompt"
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder="Prompt (defaults to the card)"
            className="field-input min-w-0 rounded-lg border px-3 py-2 text-xs"
          />
          <button
            type="submit"
            disabled={submitting || isBlocked}
            className="btn-cruising rounded-lg px-3.5 py-2 text-xs font-semibold disabled:opacity-50"
          >
            {submitting ? 'Dispatching…' : 'Dispatch Sandbox'}
          </button>
          {isBlocked && (
            <p className="text-ink-muted text-[11px] sm:col-span-full">
              Finish the {card.blocked_by.length === 1 ? 'card' : 'cards'} blocking this one before
              starting a sandbox.
            </p>
          )}
        </form>
      )}

      {cardRuns.length > 0 && (
        <ul className="space-y-2">
          {cardRuns.map((run) => {
            const badge = STATUS_BADGES[run.status];
            const detail = run.summary ?? run.error;
            return (
              <li key={run.id} className="surface-muted rounded-xl border p-3 text-xs">
                <div className="flex flex-wrap items-center gap-2">
                  <span className={`rounded border px-1.5 py-0.5 text-[11px] font-medium ${badge.className}`}>
                    {badge.label}
                  </span>
                  <span className="surface-panel text-ink-secondary rounded border px-1.5 py-0.5 font-mono text-[11px]">
                    {formatResources(run)}
                  </span>
                  <span className="text-ink-secondary font-mono text-[11px]">{run.agent}</span>
                  <span className="text-ink-muted ml-auto font-mono text-[11px]">
                    {new Date(run.started_at).toLocaleTimeString([], {
                      hour: '2-digit',
                      minute: '2-digit',
                    })}
                  </span>
                  {run.status === 'running' && onStopRun && (
                    <button
                      type="button"
                      onClick={() => void handleStop(run.id)}
                      disabled={stoppingId === run.id}
                      className="btn-secondary inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-semibold disabled:opacity-50"
                    >
                      <Square className="h-3 w-3" />
                      Stop
                    </button>
                  )}
                </div>
                {detail && (
                  <p className="text-ink-secondary mt-2 whitespace-pre-wrap break-words">
                    <SafeText text={detail} />
                  </p>
                )}
                {run.diff_excerpt && (
                  <pre className="surface-panel text-ink-secondary mt-2 max-h-40 overflow-auto rounded-lg border p-2 font-mono text-[11px]">
                    <SafeText text={run.diff_excerpt} />
                  </pre>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
