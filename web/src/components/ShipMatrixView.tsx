import { useMemo, useState } from 'react';
import { GitBranch, Plus, Search, Ship, Trash2 } from 'lucide-react';
import { SafeText } from './SafeText';
import type {
  ShipRepoState,
  ShipStatusResponse,
  UpsertShipRepoPayload,
} from '../lib/types';

export interface ShipMatrixViewProps {
  shipStatus: ShipStatusResponse;
  onUpsertRepo: (payload: UpsertShipRepoPayload) => Promise<void>;
  onDeleteRepo: (repo: string) => Promise<void>;
}

const STATE_BADGE: Record<ShipRepoState, { label: string; badge: string; dot: string }> = {
  ok: { label: 'Healthy', badge: 'signal-shipped', dot: 'dot-shipped' },
  stale: { label: 'Stale', badge: 'signal-needs-you', dot: 'dot-needs-you' },
  'never-synced': { label: 'Never synced', badge: 'surface-muted text-ink-secondary', dot: 'bg-current/50' },
  error: { label: 'Error', badge: 'signal-failed', dot: 'dot-failed' },
};

function formatAge(minutes: number | null): string {
  if (minutes === null) return '—';
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 2880) return `${Math.round(minutes / 60)}h`;
  return `${Math.round(minutes / 1440)}d`;
}

export function ShipMatrixView({
  shipStatus,
  onUpsertRepo,
  onDeleteRepo,
}: ShipMatrixViewProps) {
  const [search, setSearch] = useState('');
  const [stateFilter, setStateFilter] = useState<ShipRepoState | 'all'>('all');
  const [formOpen, setFormOpen] = useState(false);
  const [repo, setRepo] = useState('');
  const [product, setProduct] = useState('');
  const [deployTarget, setDeployTarget] = useState('');
  const [defaultBranch, setDefaultBranch] = useState('main');
  const [saving, setSaving] = useState(false);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return shipStatus.repos.filter((row) => {
      if (stateFilter !== 'all' && row.state !== stateFilter) return false;
      if (!q) return true;
      return (
        row.repo.toLowerCase().includes(q) ||
        (row.product?.toLowerCase().includes(q) ?? false) ||
        (row.deploy_target?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [search, shipStatus.repos, stateFilter]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!repo.trim() || !repo.includes('/')) return;
    setSaving(true);
    try {
      await onUpsertRepo({
        repo: repo.trim(),
        product: product.trim() || undefined,
        deploy_target: deployTarget.trim() || undefined,
        default_branch: defaultBranch.trim() || 'main',
      });
      setRepo('');
      setProduct('');
      setDeployTarget('');
      setDefaultBranch('main');
      setFormOpen(false);
    } finally {
      setSaving(false);
    }
  };

  const statTiles: Array<{ id: ShipRepoState | 'all'; label: string; count: number }> = [
    { id: 'all', label: 'Tracked', count: shipStatus.counts.total },
    { id: 'ok', label: 'Healthy', count: shipStatus.counts.ok },
    { id: 'stale', label: 'Stale', count: shipStatus.counts.stale },
    { id: 'never-synced', label: 'Never synced', count: shipStatus.counts.never_synced },
    { id: 'error', label: 'Errors', count: shipStatus.counts.error },
  ];

  return (
    <section aria-label="Ship Matrix" className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-ink flex items-center gap-2 text-lg font-semibold tracking-tight">
            <Ship className="h-5 w-5" />
            Ship Matrix
          </h1>
          <p className="text-ink-muted text-xs">
            Live webhook health, deploy state, open PRs, and failing checks across tracked
            repositories.
          </p>
        </div>
        <button
          type="button"
          onClick={() => setFormOpen((prev) => !prev)}
          className="btn-cruising inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-semibold transition"
        >
          <Plus className="h-3.5 w-3.5" />
          Track repo
        </button>
      </div>

      {formOpen && (
        <form
          onSubmit={(e) => void handleSubmit(e)}
          className="surface-panel grid gap-3 rounded-2xl border p-4 sm:grid-cols-2 lg:grid-cols-5"
        >
          <input
            type="text"
            required
            value={repo}
            onChange={(e) => setRepo(e.target.value)}
            placeholder="owner/repo"
            aria-label="Repository slug"
            className="surface-muted text-ink rounded-xl border px-3 py-2 font-mono text-xs focus:outline-none"
          />
          <input
            type="text"
            value={product}
            onChange={(e) => setProduct(e.target.value)}
            placeholder="Product name"
            aria-label="Product name"
            className="surface-muted text-ink rounded-xl border px-3 py-2 text-xs focus:outline-none"
          />
          <input
            type="text"
            value={deployTarget}
            onChange={(e) => setDeployTarget(e.target.value)}
            placeholder="Deploy target"
            aria-label="Deploy target"
            className="surface-muted text-ink rounded-xl border px-3 py-2 text-xs focus:outline-none"
          />
          <input
            type="text"
            value={defaultBranch}
            onChange={(e) => setDefaultBranch(e.target.value)}
            placeholder="main"
            aria-label="Default branch"
            className="surface-muted text-ink rounded-xl border px-3 py-2 font-mono text-xs focus:outline-none"
          />
          <button
            type="submit"
            disabled={saving}
            className="btn-secondary rounded-xl px-4 py-2 text-xs font-semibold transition disabled:opacity-50"
          >
            {saving ? 'Saving…' : 'Save repo'}
          </button>
        </form>
      )}

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
        {statTiles.map((tile) => (
          <button
            key={tile.id}
            type="button"
            onClick={() => setStateFilter(tile.id)}
            className={`rounded-2xl border p-3.5 text-left transition ${
              stateFilter === tile.id ? 'btn-secondary' : 'surface-panel hover:opacity-90'
            }`}
          >
            <p className="text-[11px] font-medium opacity-80">{tile.label}</p>
            <p className="mt-1 font-mono text-xl font-semibold tabular-nums">{tile.count}</p>
          </button>
        ))}
      </div>

      <div className="surface-panel flex flex-wrap items-center gap-2.5 rounded-2xl border p-3">
        <label className="surface-muted flex min-w-[220px] flex-1 items-center gap-2 rounded-xl border px-3 py-1.5">
          <Search className="text-ink-muted h-3.5 w-3.5" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search repo, product, or target..."
            className="text-ink w-full bg-transparent text-xs placeholder:text-[var(--text-muted)] focus:outline-none"
          />
        </label>
      </div>

      <div className="surface-panel overflow-x-auto rounded-2xl border">
        <table className="w-full min-w-[760px] text-left text-xs">
          <thead>
            <tr className="text-ink-muted border-b border-[var(--border-subtle)] text-[11px]">
              <th className="px-4 py-3 font-medium">Repository</th>
              <th className="px-3 py-3 font-medium">State</th>
              <th className="px-3 py-3 font-medium">Target / Branch</th>
              <th className="px-3 py-3 font-medium">Last Activity</th>
              <th className="px-3 py-3 font-medium text-right">PRs</th>
              <th className="px-3 py-3 font-medium text-right">Failing</th>
              <th className="px-3 py-3 font-medium text-right">Age</th>
              <th className="px-3 py-3 font-medium text-right">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--border-subtle)]">
            {filtered.length === 0 ? (
              <tr>
                <td colSpan={8} className="text-ink-muted px-4 py-8 text-center">
                  No tracked repositories match this filter.
                </td>
              </tr>
            ) : (
              filtered.map((row) => {
                const badge = STATE_BADGE[row.state];
                return (
                  <tr key={row.repo} className="align-top">
                    <td className="px-4 py-3">
                      <p className="text-ink font-mono font-semibold">{row.repo}</p>
                      {row.product && <p className="text-ink-muted mt-0.5">{row.product}</p>}
                      {row.last_error && (
                        <p className="mt-1 text-[11px] text-[#B91C1C] dark:text-[#FCA5A5]">
                          <SafeText text={row.last_error} />
                        </p>
                      )}
                    </td>
                    <td className="px-3 py-3">
                      <span
                        className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[10px] font-semibold ${badge.badge}`}
                      >
                        <span className={`h-1.5 w-1.5 rounded-full ${badge.dot}`} />
                        {badge.label}
                      </span>
                    </td>
                    <td className="px-3 py-3">
                      <p className="text-ink-secondary">{row.deploy_target ?? '—'}</p>
                      <p className="text-ink-muted mt-0.5 inline-flex items-center gap-1 font-mono text-[10px]">
                        <GitBranch className="h-3 w-3" />
                        {row.default_branch}
                      </p>
                    </td>
                    <td className="max-w-[240px] px-3 py-3">
                      {row.last_commit_sha ? (
                        <div>
                          <span className="text-ink font-mono text-[11px]">
                            {row.last_commit_sha.slice(0, 7)}
                          </span>
                          {row.last_commit_msg && (
                            <p className="text-ink-secondary mt-0.5 line-clamp-1">
                              <SafeText text={row.last_commit_msg} />
                            </p>
                          )}
                        </div>
                      ) : row.last_event_type ? (
                        <span className="text-ink-secondary font-mono text-[11px]">
                          {row.last_event_type}
                        </span>
                      ) : (
                        <span className="text-ink-muted">—</span>
                      )}
                    </td>
                    <td className="text-ink px-3 py-3 text-right font-mono tabular-nums">
                      {row.open_prs}
                    </td>
                    <td
                      className={`px-3 py-3 text-right font-mono tabular-nums ${
                        row.failing_checks > 0
                          ? 'font-semibold text-[#B91C1C] dark:text-[#FCA5A5]'
                          : 'text-ink-muted'
                      }`}
                    >
                      {row.failing_checks}
                    </td>
                    <td className="text-ink-muted px-3 py-3 text-right font-mono tabular-nums">
                      {formatAge(row.age_minutes)}
                    </td>
                    <td className="px-3 py-3 text-right">
                      <button
                        type="button"
                        onClick={() => void onDeleteRepo(row.repo)}
                        aria-label={`Remove ${row.repo}`}
                        className="text-ink-muted inline-flex rounded-lg p-1.5 transition hover:bg-[var(--bg-surface-muted)] hover:text-[#B91C1C] dark:hover:text-[#FCA5A5]"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}
