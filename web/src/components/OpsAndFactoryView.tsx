import { useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  Factory,
  Filter,
  GitMerge,
  Newspaper,
  RefreshCw,
  Search,
} from 'lucide-react';
import { isStreamDisconnected } from '../lib/api';
import { SAFE_LINK_REL, sanitizeExternalUrl } from '../lib/security';
import { SafeText } from './SafeText';
import type {
  AppStreamStatus,
  FactorySummary,
  OpsDigest,
  OpsEvent,
} from '../lib/types';

export interface OpsAndFactoryViewProps {
  mode: 'ops' | 'factory';
  events: OpsEvent[];
  digests: OpsDigest[];
  summary: FactorySummary | null;
  streamStatus?: AppStreamStatus;
  onRefresh?: (windowHours?: number) => Promise<void>;
}

const SEVERITY_PILL: Record<string, string> = {
  ok: 'signal-shipped',
  bad: 'signal-failed',
  you: 'signal-needs-you',
  info: 'signal-running',
};

function formatRelativeTime(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  const diffMin = Math.round((Date.now() - ts) / 60_000);
  if (diffMin < 1) return 'just now';
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHours = Math.round(diffMin / 60);
  if (diffHours < 48) return `${diffHours}h ago`;
  return iso.slice(0, 10);
}

export function OpsAndFactoryView({
  mode,
  events,
  digests,
  summary,
  streamStatus,
  onRefresh,
}: OpsAndFactoryViewProps) {
  const [search, setSearch] = useState('');
  const [kindFilter, setKindFilter] = useState('all');
  const [unresolvedOnly, setUnresolvedOnly] = useState(false);
  const [windowHours, setWindowHours] = useState(summary?.window_hours ?? 24);
  const [refreshing, setRefreshing] = useState(false);

  const distinctKinds = useMemo(
    () => Array.from(new Set(events.map((e) => e.kind))).sort(),
    [events],
  );

  const filteredEvents = useMemo(() => {
    const q = search.trim().toLowerCase();
    return events.filter((e) => {
      if (kindFilter !== 'all' && e.kind !== kindFilter) return false;
      if (
        unresolvedOnly &&
        (e.resolved ||
          !(
            e.kind === 'broken' ||
            e.kind === 'blocked' ||
            e.kind === 'needs_you' ||
            e.severity === 'bad' ||
            e.severity === 'you'
          ))
      ) {
        return false;
      }
      if (!q) return true;
      return (
        e.title.toLowerCase().includes(q) ||
        (e.repo?.toLowerCase().includes(q) ?? false) ||
        (e.detail?.toLowerCase().includes(q) ?? false) ||
        e.kind.toLowerCase().includes(q)
      );
    });
  }, [events, kindFilter, search, unresolvedOnly]);

  const maxRepoCount = useMemo(
    () => Math.max(1, ...(summary?.repos.map((r) => r.count) ?? [1])),
    [summary],
  );

  const triggerRefresh = async (nextWindow?: number) => {
    if (!onRefresh || refreshing) return;
    setRefreshing(true);
    try {
      await onRefresh(nextWindow ?? windowHours);
    } finally {
      setRefreshing(false);
    }
  };

  if (mode === 'factory') {
    return (
      <section aria-label="Delivery Factory Pipeline" className="space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-ink flex items-center gap-2 text-lg font-semibold tracking-tight">
              <Factory className="h-5 w-5" />
              Delivery Factory
            </h1>
            <p className="text-ink-muted text-xs">
              Six-stage delivery telemetry across agent work, pull requests, gates, merges, CI, and
              verdicts.
            </p>
          </div>
          <div className="flex items-center gap-2">
            {[24, 72, 168].map((hours) => (
              <button
                key={hours}
                type="button"
                onClick={() => {
                  setWindowHours(hours);
                  void triggerRefresh(hours);
                }}
                className={`rounded-xl border px-3 py-1.5 font-mono text-xs font-medium transition ${
                  windowHours === hours
                    ? 'btn-secondary'
                    : 'surface-muted text-ink-secondary hover:opacity-90'
                }`}
              >
                {hours}h
              </button>
            ))}
            {onRefresh && (
              <button
                type="button"
                onClick={() => void triggerRefresh()}
                disabled={refreshing}
                aria-label="Refresh factory metrics"
                className="surface-muted text-ink-secondary inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-medium transition hover:opacity-90 disabled:opacity-50"
              >
                <RefreshCw
                  className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin motion-reduce:animate-none' : ''}`}
                />
                Refresh
              </button>
            )}
          </div>
        </div>

        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <div className="surface-panel rounded-2xl border p-4">
            <p className="text-ink-muted text-[11px] font-medium">Merges / hour</p>
            <p className="text-ink mt-1 font-mono text-2xl font-semibold tabular-nums">
              {summary ? summary.merges_per_hour.toFixed(2) : '0.00'}
            </p>
          </div>
          <div className="surface-panel rounded-2xl border p-4">
            <p className="text-ink-muted text-[11px] font-medium">Needs you queue</p>
            <p className="text-ink mt-1 font-mono text-2xl font-semibold tabular-nums">
              {summary?.queue.needs_you ?? 0}
            </p>
          </div>
          <div className="surface-panel rounded-2xl border p-4">
            <p className="text-ink-muted text-[11px] font-medium">Blocked</p>
            <p className="text-ink mt-1 font-mono text-2xl font-semibold tabular-nums">
              {summary?.queue.blocked ?? 0}
            </p>
          </div>
          <div className="surface-panel rounded-2xl border p-4">
            <p className="text-ink-muted text-[11px] font-medium">Break / fix ratio</p>
            <p className="text-ink mt-1 font-mono text-2xl font-semibold tabular-nums">
              {summary?.break_fix_ratio !== null && summary?.break_fix_ratio !== undefined
                ? `${Math.round(summary.break_fix_ratio * 100)}%`
                : '—'}
            </p>
          </div>
        </div>

        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {(summary?.stages ?? []).map((stage, idx) => (
            <div key={stage.id} className="surface-panel flex flex-col justify-between rounded-2xl border p-4">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <p className="text-ink-muted font-mono text-[10px] uppercase tracking-wider">
                    Stage {idx + 1}
                  </p>
                  <h2 className="text-ink mt-0.5 text-sm font-semibold">{stage.label}</h2>
                  <p className="text-ink-muted text-xs">{stage.hint}</p>
                </div>
                <span className="surface-muted text-ink rounded-full border px-2.5 py-1 font-mono text-sm font-semibold tabular-nums">
                  {stage.count}
                </span>
              </div>
              <div className="mt-4 border-t border-[var(--border-subtle)] pt-3 text-xs">
                {stage.last ? (
                  <div className="space-y-0.5">
                    <p className="text-ink line-clamp-1 font-medium">
                      <SafeText text={stage.last.title} />
                    </p>
                    <p className="text-ink-muted flex items-center justify-between gap-2 font-mono text-[11px]">
                      <span className="truncate">{stage.last.repo ?? 'global'}</span>
                      <span className="shrink-0">{formatRelativeTime(stage.last.received_at)}</span>
                    </p>
                  </div>
                ) : (
                  <p className="text-ink-muted italic">No events in window.</p>
                )}
              </div>
            </div>
          ))}
        </div>

        <div className="surface-panel rounded-2xl border p-5">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-ink flex items-center gap-2 text-sm font-semibold">
              <GitMerge className="h-4 w-4" />
              Throughput by repository
            </h2>
            <span className="text-ink-muted font-mono text-[11px] tabular-nums">
              {summary?.considered ?? 0} events considered
            </span>
          </div>
          {!summary || summary.repos.length === 0 ? (
            <p className="text-ink-muted py-6 text-center text-xs">
              {isStreamDisconnected(streamStatus)
                ? 'Connect to an edge API to inspect live delivery metrics.'
                : 'No repository activity recorded in this window.'}
            </p>
          ) : (
            <div className="space-y-3">
              {summary.repos.map((row) => {
                const widthPct = Math.max(4, Math.round((row.count / maxRepoCount) * 100));
                return (
                  <div key={row.repo} className="space-y-1">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <span className="text-ink font-mono font-medium">{row.repo}</span>
                      <span className="text-ink-muted flex items-center gap-2 font-mono text-[11px] tabular-nums">
                        <span>{row.last_kind}</span>
                        <span>·</span>
                        <span>{row.count} events</span>
                      </span>
                    </div>
                    <div className="surface-muted h-2 w-full overflow-hidden rounded-full">
                      <div
                        className="h-full rounded-full bg-[#3D6BFF] transition-all dark:bg-[#85D0FF]"
                        style={{ width: `${widthPct}%` }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </section>
    );
  }

  return (
    <section aria-label="Operations Feed" className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-ink flex items-center gap-2 text-lg font-semibold tracking-tight">
            <Activity className="h-5 w-5" />
            Ops Feed
          </h1>
          <p className="text-ink-muted text-xs">
            Signed agent telemetry, GitHub webhook transitions, unresolved incidents, and daily
            digests.
          </p>
        </div>
        {onRefresh && (
          <button
            type="button"
            onClick={() => void triggerRefresh()}
            disabled={refreshing}
            className="surface-muted text-ink-secondary inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-medium transition hover:opacity-90 disabled:opacity-50"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin motion-reduce:animate-none' : ''}`}
            />
            Refresh
          </button>
        )}
      </div>

      <div className="surface-panel flex flex-wrap items-center gap-2.5 rounded-2xl border p-3">
        <label className="surface-muted flex min-w-[200px] flex-1 items-center gap-2 rounded-xl border px-3 py-1.5">
          <Search className="text-ink-muted h-3.5 w-3.5" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Filter by repo, title, or detail..."
            className="text-ink w-full bg-transparent text-xs placeholder:text-[var(--text-muted)] focus:outline-none"
          />
        </label>
        <label className="flex items-center gap-1.5 text-xs">
          <Filter className="text-ink-muted h-3.5 w-3.5" />
          <select
            aria-label="Filter by event kind"
            value={kindFilter}
            onChange={(e) => setKindFilter(e.target.value)}
            className="surface-muted text-ink rounded-xl border px-2.5 py-1.5 text-xs focus:outline-none"
          >
            <option value="all">All kinds</option>
            {distinctKinds.map((kind) => (
              <option key={kind} value={kind}>
                {kind}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          onClick={() => setUnresolvedOnly((prev) => !prev)}
          aria-pressed={unresolvedOnly}
          className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-medium transition ${
            unresolvedOnly
              ? 'signal-needs-you'
              : 'surface-muted text-ink-secondary hover:opacity-90'
          }`}
        >
          <AlertTriangle className="h-3.5 w-3.5" />
          Unresolved only
        </button>
      </div>

      <div className="grid gap-6 lg:grid-cols-3">
        <div className="space-y-3 lg:col-span-2">
          {filteredEvents.length === 0 ? (
            <div className="surface-panel rounded-2xl border p-8 text-center text-xs text-ink-muted">
              No ops events match the current filters.
            </div>
          ) : (
            filteredEvents.map((evt) => {
              const pillClass = SEVERITY_PILL[evt.severity] ?? SEVERITY_PILL.info;
              const safeHref = evt.link ? sanitizeExternalUrl(evt.link) : null;
              return (
                <article key={evt.id} className="surface-panel rounded-2xl border p-4">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          className={`inline-flex items-center rounded-full border px-2 py-0.5 font-mono text-[10px] font-semibold ${pillClass}`}
                        >
                          {evt.kind}
                        </span>
                        {evt.repo && (
                          <span className="surface-muted text-ink-secondary rounded-full border px-2 py-0.5 font-mono text-[10px]">
                            {evt.repo}
                          </span>
                        )}
                        {evt.resolved && (
                          <span className="signal-shipped inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium">
                            <CheckCircle2 className="h-3 w-3" />
                            Resolved
                          </span>
                        )}
                      </div>
                      <h2 className="text-ink text-sm font-semibold">
                        <SafeText text={evt.title} />
                      </h2>
                      {evt.detail && (
                        <p className="text-ink-secondary text-xs">
                          <SafeText text={evt.detail} />
                        </p>
                      )}
                    </div>
                    <div className="flex shrink-0 flex-col items-end gap-1.5">
                      <span className="text-ink-muted font-mono text-[11px] tabular-nums">
                        {formatRelativeTime(evt.received_at)}
                      </span>
                      {safeHref && (
                        <a
                          href={safeHref}
                          target="_blank"
                          rel={SAFE_LINK_REL}
                          className="surface-muted text-ink-secondary inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] font-medium transition hover:opacity-90"
                        >
                          Open
                          <ExternalLink className="h-3 w-3" />
                        </a>
                      )}
                    </div>
                  </div>
                  {evt.source && (
                    <p className="text-ink-muted mt-2 font-mono text-[10px]">
                      source: {evt.source} · #{evt.seq}
                    </p>
                  )}
                </article>
              );
            })
          )}
        </div>

        <aside className="space-y-3">
          <h2 className="text-ink flex items-center gap-1.5 text-sm font-semibold">
            <Newspaper className="h-4 w-4" />
            Daily Digests
          </h2>
          {digests.length === 0 ? (
            <div className="surface-panel rounded-2xl border p-5 text-xs text-ink-muted">
              No digests posted yet. Post to <code className="font-mono">/v1/ops/digests</code>.
            </div>
          ) : (
            digests.map((digest) => (
              <article key={digest.id} className="surface-panel rounded-2xl border p-4">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-ink-muted font-mono text-[11px] tabular-nums">
                    {digest.date}
                  </span>
                  {digest.source && (
                    <span className="surface-muted text-ink-muted rounded-full border px-2 py-0.5 font-mono text-[10px]">
                      {digest.source}
                    </span>
                  )}
                </div>
                <h3 className="text-ink mt-1 text-sm font-semibold">
                  <SafeText text={digest.title} />
                </h3>
                <p className="text-ink-secondary mt-1 text-xs">
                  <SafeText text={digest.summary} />
                </p>
              </article>
            ))
          )}
        </aside>
      </div>
    </section>
  );
}
