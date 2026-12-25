import { useEffect, useMemo, useState } from 'react';
import { getApiErrorMessage, type SnxwBoardClient } from '../lib/api';
import { buildDemoEnterpriseStore } from '../lib/demoEnterprise';
import { sanitizeExternalUrl } from '../lib/security';
import {
  Activity,
  AlertTriangle,
  ArrowUpDown,
  Briefcase,
  CheckCircle2,
  Download,
  ExternalLink,
  FileCheck2,
  Plus,
  RefreshCw,
  Search,
  Table2,
  TrendingUp,
} from 'lucide-react';
import { SafeText } from './SafeText';
import type {
  EnterpriseCiStatus,
  EnterpriseCompanyDetail,
  EnterpriseE2eStatus,
  EnterpriseFactKind,
  EnterpriseFactStatus,
  EnterpriseMasterRow,
  EnterpriseOverviewResponse,
  EnterpriseUptimeStatus,
  EnterpriseWorkPriority,
  EnterpriseWorkStatus,
  RecordEnterpriseHealthPayload,
  UpsertEnterpriseFactPayload,
  UpsertEnterpriseKpiPayload,
  UpsertEnterpriseWorkPayload,
} from '../lib/types';

export interface EnterpriseSheetViewProps {
  demo?: boolean;
  readOnly?: boolean;
  owner?: boolean;
  overview: EnterpriseOverviewResponse;
  companyDetails: Record<string, EnterpriseCompanyDetail>;
  loadingCompanySlug: string | null;
  onRefreshOverview: () => Promise<void>;
  onSelectCompany: (slug: string) => Promise<void>;
  onRecordHealth: (slug: string, payload: RecordEnterpriseHealthPayload) => Promise<void>;
  onUpsertWork: (slug: string, payload: UpsertEnterpriseWorkPayload) => Promise<void>;
  onUpsertFact: (slug: string, payload: UpsertEnterpriseFactPayload) => Promise<void>;
  onUpsertKpi: (slug: string, payload: UpsertEnterpriseKpiPayload) => Promise<void>;
}

type SortKey = 'order' | 'name' | 'latency' | 'neon' | 'blockers' | 'mrr' | 'tenants';

const UPTIME_STYLE: Record<EnterpriseUptimeStatus, { label: string; cls: string; dot: string }> = {
  up: { label: 'UP', cls: 'signal-shipped', dot: 'dot-shipped' },
  degraded: { label: 'DEGRADED', cls: 'signal-needs-you', dot: 'dot-needs-you' },
  down: { label: 'DOWN', cls: 'signal-failed', dot: 'dot-failed' },
  unknown: { label: 'UNKNOWN', cls: 'surface-muted text-ink-muted', dot: 'bg-current/40' },
};

const CI_STYLE: Record<EnterpriseCiStatus, { label: string; cls: string }> = {
  passing: { label: 'Passing', cls: 'signal-shipped' },
  failing: { label: 'Failing', cls: 'signal-failed' },
  running: { label: 'Running', cls: 'signal-running' },
  unknown: { label: '—', cls: 'surface-muted text-ink-muted' },
};

const WORK_STATUS_STYLE: Record<EnterpriseWorkStatus, string> = {
  todo: 'surface-muted text-ink-secondary',
  in_progress: 'signal-running',
  blocked: 'signal-failed',
  review: 'signal-needs-you',
  done: 'signal-shipped',
  cancelled: 'surface-muted text-ink-muted',
};

const E2E_STYLE: Record<EnterpriseE2eStatus, string> = {
  pass: 'signal-shipped',
  fail: 'signal-failed',
  running: 'signal-running',
  skipped: 'surface-muted text-ink-muted',
  not_run: 'surface-muted text-ink-muted',
};

const FACT_KIND_LABEL: Record<EnterpriseFactKind, { label: string; cls: string }> = {
  fact: { label: 'Fact', cls: 'signal-running' },
  owner_approval: { label: 'Owner Approval', cls: 'signal-shipped' },
  arch_rule: { label: 'Arch Rule', cls: 'surface-muted text-ink' },
  open_question: { label: 'Open Question', cls: 'signal-needs-you' },
};

function formatInr(amount: number): string {
  if (!Number.isFinite(amount) || amount === 0) return '₹0';
  return `₹${amount.toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;
}

function formatShortTime(iso: string | null): string {
  if (!iso) return '—';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  return new Date(ts).toLocaleString('en-IN', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function escapeCsvCell(value: string | number | null | undefined): string {
  const str = value === null || value === undefined ? '' : String(value);
  const safe = /^[=+\-@]/.test(str) ? `'${str}` : str;
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

function downloadMasterCsv(rows: EnterpriseMasterRow[]): void {
  const headers = [
    'Slug',
    'Company',
    'Entity Group',
    'Category',
    'Uptime',
    'HTTP',
    'Latency ms',
    'Neon DB MB',
    'CI',
    'Open PRs',
    'Alerts',
    'Open Work',
    'Blocked Work',
    'E2E Failing',
    'Open Decisions',
    'Active Tenants',
    'Active Users',
    'MRR INR',
    'DB Savings INR',
    'Repo',
  ];
  const lines = [
    headers.map(escapeCsvCell).join(','),
    ...rows.map((r) =>
      [
        r.slug,
        r.name,
        r.entity_group,
        r.category,
        r.uptime_status,
        r.http_status ?? '',
        r.latency_ms ?? '',
        r.neon_db_size_mb ?? '',
        r.ci_status,
        r.open_prs,
        r.active_alerts,
        r.open_work_items,
        r.blocked_work_items,
        r.e2e_failing_items,
        r.open_questions_count,
        r.active_tenants,
        r.active_users,
        r.mrr_inr,
        r.db_cost_savings_inr,
        r.repo ?? '',
      ]
        .map(escapeCsvCell)
        .join(','),
    ),
  ];
  const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `snxwfairies-enterprise-sot-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

export function EnterpriseSheetView({
  demo, readOnly, owner,
  overview,
  companyDetails,
  loadingCompanySlug,
  onRefreshOverview,
  onSelectCompany,
  onRecordHealth,
  onUpsertWork,
  onUpsertFact,
  onUpsertKpi,
}: EnterpriseSheetViewProps) {
  const [activeSheet, setActiveSheet] = useState('master');
  const [search, setSearch] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('all');
  const [uptimeFilter, setUptimeFilter] = useState<'all' | EnterpriseUptimeStatus>('all');
  const [attentionOnly, setAttentionOnly] = useState(false);
  const [sortBy, setSortBy] = useState<SortKey>('order');
  const [refreshing, setRefreshing] = useState(false);
  const [factKindFilter, setFactKindFilter] = useState<'all' | EnterpriseFactKind>('all');

  const [openForm, setOpenForm] = useState<'health' | 'work' | 'fact' | 'kpi' | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const [hUptime, setHUptime] = useState<EnterpriseUptimeStatus>('up');
  const [hHttp, setHHttp] = useState('200');
  const [hLatency, setHLatency] = useState('');
  const [hNeonMb, setHNeonMb] = useState('');
  const [hCi, setHCi] = useState<EnterpriseCiStatus>('passing');
  const [hOpenPrs, setHOpenPrs] = useState('0');
  const [hAlerts, setHAlerts] = useState('0');
  const [hAlertSummary, setHAlertSummary] = useState('');

  const [wKey, setWKey] = useState('');
  const [wTitle, setWTitle] = useState('');
  const [wOwner, setWOwner] = useState('');
  const [wStatus, setWStatus] = useState<EnterpriseWorkStatus>('in_progress');
  const [wPriority, setWPriority] = useState<EnterpriseWorkPriority>('normal');
  const [wPrUrl, setWPrUrl] = useState('');
  const [wE2e, setWE2e] = useState<EnterpriseE2eStatus>('not_run');
  const [wBlockers, setWBlockers] = useState('');
  const [wResult, setWResult] = useState('');

  const [fKey, setFKey] = useState('');
  const [fKind, setFKind] = useState<EnterpriseFactKind>('fact');
  const [fTitle, setFTitle] = useState('');
  const [fStatus, setFStatus] = useState<EnterpriseFactStatus>('active');
  const [fDetail, setFDetail] = useState('');
  const [fSourceUrl, setFSourceUrl] = useState('');

  const [kPeriod, setKPeriod] = useState(() => new Date().toISOString().slice(0, 7));
  const [kTenants, setKTenants] = useState('0');
  const [kUsers, setKUsers] = useState('0');
  const [kMrr, setKMrr] = useState('0');
  const [kRevenue, setKRevenue] = useState('0');
  const [kSavings, setKSavings] = useState('0');
  const [kInfra, setKInfra] = useState('0');
  const [kNotes, setKNotes] = useState('');

  const categories = useMemo(() => {
    const set = new Set<string>();
    for (const c of overview.companies) set.add(c.category);
    return ['all', ...Array.from(set).sort()];
  }, [overview.companies]);

  const filteredMaster = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = overview.companies.filter((row) => {
      if (categoryFilter !== 'all' && row.category !== categoryFilter) return false;
      if (uptimeFilter !== 'all' && row.uptime_status !== uptimeFilter) return false;
      if (attentionOnly) {
        const needsAttention =
          row.uptime_status === 'down' ||
          row.uptime_status === 'degraded' ||
          row.ci_status === 'failing' ||
          row.active_alerts > 0 ||
          row.blocked_work_items > 0 ||
          row.e2e_failing_items > 0 ||
          row.open_questions_count > 0;
        if (!needsAttention) return false;
      }
      if (!q) return true;
      return (
        row.slug.toLowerCase().includes(q) ||
        row.name.toLowerCase().includes(q) ||
        row.entity_group.toLowerCase().includes(q) ||
        row.category.toLowerCase().includes(q) ||
        (row.repo?.toLowerCase().includes(q) ?? false)
      );
    });

    const sorted = [...list];
    sorted.sort((a, b) => {
      if (sortBy === 'name') return a.name.localeCompare(b.name);
      if (sortBy === 'latency') return (b.latency_ms ?? -1) - (a.latency_ms ?? -1);
      if (sortBy === 'neon') return (b.neon_db_size_mb ?? -1) - (a.neon_db_size_mb ?? -1);
      if (sortBy === 'blockers') {
        return (
          b.blocked_work_items +
          b.open_questions_count +
          b.active_alerts -
          (a.blocked_work_items + a.open_questions_count + a.active_alerts)
        );
      }
      if (sortBy === 'mrr') return b.mrr_inr - a.mrr_inr;
      if (sortBy === 'tenants') return b.active_tenants - a.active_tenants;
      return a.display_order - b.display_order || a.slug.localeCompare(b.slug);
    });
    return sorted;
  }, [overview.companies, search, categoryFilter, uptimeFilter, attentionOnly, sortBy]);

  const activeCompanyDetail = activeSheet === 'master' ? null : companyDetails[activeSheet] ?? null;

  const openCompanySheet = (slug: string) => {
    if (saving) return;
    setSaveError(null);
    setHUptime('unknown'); setHHttp(''); setHLatency(''); setHNeonMb('');
    setHCi('unknown'); setHOpenPrs('0'); setHAlerts('0'); setHAlertSummary('');
    setWTitle(''); setWKey(''); setWOwner(''); setWStatus('in_progress');
    setWPriority('normal'); setWPrUrl(''); setWE2e('not_run'); setWBlockers(''); setWResult('');
    setFKey(''); setFTitle(''); setFDetail(''); setFSourceUrl(''); setFKind('fact'); setFStatus('active');
    setKPeriod(new Date().toISOString().slice(0, 7)); setKNotes('');
    setKTenants(''); setKUsers(''); setKMrr(''); setKRevenue(''); setKSavings(''); setKInfra('');
    setActiveSheet(slug);
    setOpenForm(null);
    setFactKindFilter('all');
    void onSelectCompany(slug);
  };

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await onRefreshOverview();
      if (activeSheet !== 'master') {
        await onSelectCompany(activeSheet);
      }
    } finally {
      setRefreshing(false);
    }
  };

  const submitHealth = async (e: React.FormEvent) => {
    e.preventDefault();
    if (activeSheet === 'master') return;
    setSaveError(null);
    setSaving(true);
    try {
      await onRecordHealth(activeSheet, {
        uptime_status: hUptime,
        http_status: hHttp.trim() ? Number(hHttp) : null,
        latency_ms: hLatency.trim() ? Number(hLatency) : null,
        neon_db_size_mb: hNeonMb.trim() ? Number(hNeonMb) : null,
        ci_status: hCi,
        open_prs: Number(hOpenPrs) || 0,
        active_alerts: Number(hAlerts) || 0,
        alert_summary: hAlertSummary.trim(),
        source: 'web-ui',
      });
      setHAlertSummary('');
      setOpenForm(null);
    } catch (err) {
      setSaveError(getApiErrorMessage(err) ?? "Could not save changes. Please retry.");
    } finally {
      setSaving(false);
    }
  };

  const submitWork = async (e: React.FormEvent) => {
    e.preventDefault();
    if (activeSheet === 'master' || !wTitle.trim()) return;
    setSaveError(null);
    setSaving(true);
    try {
      await onUpsertWork(activeSheet, {
        external_key: wKey.trim() || undefined,
        title: wTitle.trim(),
        agent_or_owner: wOwner.trim() || null,
        status: wStatus,
        priority: wPriority,
        pr_url: wPrUrl.trim(),
        e2e_status: wE2e,
        blockers: wBlockers.trim(),
        result_summary: wResult.trim(),
      });
      setWKey('');
      setWTitle('');
      setWPrUrl('');
      setWBlockers('');
      setWResult('');
      setOpenForm(null);
    } catch (err) {
      setSaveError(getApiErrorMessage(err) ?? "Could not save changes. Please retry.");
    } finally {
      setSaving(false);
    }
  };

  const submitFact = async (e: React.FormEvent) => {
    e.preventDefault();
    if (activeSheet === 'master' || !fTitle.trim()) return;
    setSaveError(null);
    setSaving(true);
    try {
      await onUpsertFact(activeSheet, {
        external_key: fKey.trim() || undefined,
        kind: fKind,
        title: fTitle.trim(),
        status: fStatus,
        detail: fDetail.trim(),
        source_url: fSourceUrl.trim(),
      });
      setFKey('');
      setFTitle('');
      setFDetail('');
      setFSourceUrl('');
      setOpenForm(null);
    } catch (err) {
      setSaveError(getApiErrorMessage(err) ?? "Could not save changes. Please retry.");
    } finally {
      setSaving(false);
    }
  };

  const submitKpi = async (e: React.FormEvent) => {
    e.preventDefault();
    if (activeSheet === 'master') return;
    setSaveError(null);
    setSaving(true);
    try {
      await onUpsertKpi(activeSheet, {
        period: kPeriod.trim() || 'current',
        active_tenants: kTenants.trim() ? Number(kTenants) : undefined,
        active_users: kUsers.trim() ? Number(kUsers) : undefined,
        mrr_inr: kMrr.trim() ? Number(kMrr) : undefined,
        revenue_inr: kRevenue.trim() ? Number(kRevenue) : undefined,
        db_cost_savings_inr: kSavings.trim() ? Number(kSavings) : undefined,
        infra_cost_inr: kInfra.trim() ? Number(kInfra) : undefined,
        notes: kNotes.trim() || undefined,
      });
      setKNotes('');
      setOpenForm(null);
    } catch (err) {
      setSaveError(getApiErrorMessage(err) ?? "Could not save changes. Please retry.");
    } finally {
      setSaving(false);
    }
  };

  const { totals } = overview;

  return (
    <section aria-label="Enterprise Single Source of Truth" className="space-y-5">

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-ink flex items-center gap-2 text-lg font-semibold tracking-tight">
            <Table2 className="h-5 w-5" />
            Enterprise workbook
          </h1>
          <p className="text-ink-muted text-xs">
            {demo ? 'Read-only demo · All figures are illustrative' : `Updated ${formatShortTime(overview.generated_at)}`}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => downloadMasterCsv(filteredMaster)}
            className="surface-muted text-ink-secondary inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-medium transition hover:opacity-90"
          >
            <Download className="h-3.5 w-3.5" />
            CSV Export
          </button>
          <button
            type="button"
            onClick={() => void handleRefresh()}
            disabled={refreshing}
            className="btn-cruising inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-semibold transition disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            {refreshing ? 'Syncing…' : 'Refresh'}
          </button>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        <div className="surface-panel rounded-2xl border p-3">
          <p className="text-ink-muted text-[11px] font-medium">Companies</p>
          <p className="text-ink mt-1 font-mono text-xl font-semibold tabular-nums">
            {totals.total_companies}
          </p>
          <p className="text-ink-muted mt-0.5 text-[11px] tabular-nums">
            {totals.healthy_count} up · {totals.degraded_count} deg · {totals.down_count} down
          </p>
        </div>

        <div className="surface-panel rounded-2xl border p-3">
          <p className="text-ink-muted text-[11px] font-medium">CI &amp; Open PRs</p>
          <p className="text-ink mt-1 font-mono text-xl font-semibold tabular-nums">
            {totals.total_open_prs}
            <span className="text-ink-muted ml-1 text-xs font-normal">PRs</span>
          </p>
          <p className="text-ink-muted mt-0.5 text-[11px] tabular-nums">
            {totals.ci_passing_count} pass · {totals.ci_failing_count} fail
          </p>
        </div>

        <div className="surface-panel rounded-2xl border p-3">
          <p className="text-ink-muted text-[11px] font-medium">Open Work / Blockers</p>
          <p className="text-ink mt-1 font-mono text-xl font-semibold tabular-nums">
            {totals.total_open_work}
            {totals.total_blocked_work > 0 && (
              <span className="signal-failed ml-1.5 rounded-md border px-1.5 py-0.5 text-[10px]">
                {totals.total_blocked_work} blk
              </span>
            )}
          </p>
          <p className="text-ink-muted mt-0.5 text-[11px] tabular-nums">
            {totals.total_e2e_failing} E2E failing
          </p>
        </div>

        <div className="surface-panel rounded-2xl border p-3">
          <p className="text-ink-muted text-[11px] font-medium">Open Decisions</p>
          <p className="text-ink mt-1 font-mono text-xl font-semibold tabular-nums">
            {totals.total_open_questions}
          </p>
          <p className="text-ink-muted mt-0.5 text-[11px] tabular-nums">
            {totals.total_active_alerts} active alerts
          </p>
        </div>

        <div className="surface-panel rounded-2xl border p-3">
          <p className="text-ink-muted text-[11px] font-medium">Tenants / Users</p>
          <p className="text-ink mt-1 font-mono text-xl font-semibold tabular-nums">
            {totals.total_active_tenants.toLocaleString('en-IN')}
          </p>
          <p className="text-ink-muted mt-0.5 text-[11px] tabular-nums">
            {totals.total_active_users.toLocaleString('en-IN')} active users
          </p>
        </div>

        <div className="surface-panel rounded-2xl border p-3">
          <p className="text-ink-muted text-[11px] font-medium">Total MRR / Savings</p>
          <p className="text-ink mt-1 font-mono text-lg font-semibold tabular-nums">
            {formatInr(totals.total_mrr_inr)}
          </p>
          <p className="text-ink-muted mt-0.5 text-[11px] tabular-nums">
            DB saved {formatInr(totals.total_db_cost_savings_inr)} · {totals.total_neon_db_size_mb} MB
          </p>
        </div>
      </div>

      <div
        role="tablist"
        aria-label="Enterprise Workbook Tabs"
        className="surface-panel flex items-center gap-1 overflow-x-auto rounded-2xl border p-1.5"
      >
        <button
          type="button"
          role="tab"
          aria-selected={activeSheet === 'master'}
          onClick={() => {
            setActiveSheet('master');
            setOpenForm(null);
          }}
          className={`inline-flex shrink-0 items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-semibold whitespace-nowrap transition ${
            activeSheet === 'master'
              ? 'btn-secondary'
              : 'text-ink-secondary hover:bg-[var(--bg-surface-muted)]'
          }`}
        >
          <Table2 className="h-3.5 w-3.5" />
          Master Overview ({overview.companies.length})
        </button>

        <span className="mx-1 h-4 w-px shrink-0 bg-[var(--border-subtle)]" aria-hidden="true" />

        {overview.companies.map((c) => {
          const isSelected = activeSheet === c.slug;
          const dotCls = UPTIME_STYLE[c.uptime_status].dot;
          const badgeCount = c.blocked_work_items + c.open_questions_count + c.active_alerts;
          return (
            <button
              key={c.slug}
              type="button"
              role="tab"
              aria-selected={isSelected}
              onClick={() => openCompanySheet(c.slug)}
              className={`inline-flex shrink-0 items-center gap-1.5 rounded-xl px-2.5 py-1.5 font-mono text-[11px] whitespace-nowrap transition ${
                isSelected
                  ? 'btn-secondary font-semibold'
                  : 'text-ink-secondary hover:bg-[var(--bg-surface-muted)]'
              }`}
            >
              <span className={`h-1.5 w-1.5 rounded-full ${dotCls}`} />
              <span>{c.slug}</span>
              {badgeCount > 0 && (
                <span className="signal-needs-you rounded-full border px-1 font-mono text-[9px] font-bold">
                  {badgeCount}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {activeSheet === 'master' && (
        <div className="space-y-3">

          <div className="surface-panel flex flex-wrap items-center gap-2 rounded-2xl border p-3">
            <div className="relative min-w-[200px] flex-1">
              <Search className="text-ink-muted pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Filter by company, slug, group, or repo…"
                aria-label="Filter companies"
                className="field-input w-full rounded-xl border py-1.5 pr-3 pl-8 text-xs"
              />
            </div>

            <select
              value={categoryFilter}
              onChange={(e) => setCategoryFilter(e.target.value)}
              aria-label="Category filter"
              className="field-input rounded-xl border px-2.5 py-1.5 text-xs"
            >
              {categories.map((cat) => (
                <option key={cat} value={cat}>
                  {cat === 'all' ? 'All categories' : cat}
                </option>
              ))}
            </select>

            <select
              value={uptimeFilter}
              onChange={(e) => setUptimeFilter(e.target.value as 'all' | EnterpriseUptimeStatus)}
              aria-label="Health filter"
              className="field-input rounded-xl border px-2.5 py-1.5 text-xs"
            >
              <option value="all">All health</option>
              <option value="up">Up</option>
              <option value="degraded">Degraded</option>
              <option value="down">Down</option>
              <option value="unknown">Unknown</option>
            </select>

            <button
              type="button"
              onClick={() => setAttentionOnly((prev) => !prev)}
              className={`inline-flex items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-xs font-medium transition ${
                attentionOnly
                  ? 'signal-needs-you font-semibold'
                  : 'surface-muted text-ink-secondary'
              }`}
            >
              <AlertTriangle className="h-3.5 w-3.5" />
              Needs attention
            </button>

            <div className="inline-flex items-center gap-1">
              <ArrowUpDown className="text-ink-muted h-3.5 w-3.5" />
              <select
                value={sortBy}
                onChange={(e) => setSortBy(e.target.value as SortKey)}
                aria-label="Sort companies"
                className="field-input rounded-xl border px-2.5 py-1.5 text-xs"
              >
                <option value="order">Default order</option>
                <option value="name">Name (A–Z)</option>
                <option value="blockers">Alerts &amp; Blockers</option>
                <option value="latency">Latency (ms)</option>
                <option value="neon">Neon DB (MB)</option>
                <option value="mrr">MRR (₹)</option>
                <option value="tenants">Active Tenants</option>
              </select>
            </div>
          </div>

          <div className="surface-panel overflow-hidden rounded-2xl border">
            <div className="max-h-[65vh] overflow-auto">
              <table className="w-full min-w-[1160px] border-collapse text-left text-xs tabular-nums">
                <thead className="sticky top-0 z-20">
                  <tr className="surface-muted text-ink-secondary border-b text-[11px] font-semibold uppercase tracking-wide">
                    <th className="sticky left-0 z-10 border-r border-[var(--border-subtle)] bg-[var(--bg-surface-muted)] px-3 py-2.5">
                      Company
                    </th>
                    <th className="px-2.5 py-2.5">Health / HTTP</th>
                    <th className="px-2.5 py-2.5 text-right">Latency</th>
                    <th className="px-2.5 py-2.5 text-right">Neon DB</th>
                    <th className="px-2.5 py-2.5">CI / PRs</th>
                    <th className="px-2.5 py-2.5 text-center">Alerts</th>
                    <th className="px-2.5 py-2.5 text-center">Open / Blocked / E2E failures</th>
                    <th className="px-2.5 py-2.5 text-center">Decisions</th>
                    <th className="px-2.5 py-2.5 text-right">Tenants / Users</th>
                    <th className="px-2.5 py-2.5 text-right">MRR (₹)</th>
                    <th className="px-2.5 py-2.5 text-right">DB Saved</th>
                    <th className="px-2.5 py-2.5">Checked</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {filteredMaster.length === 0 ? (
                    <tr>
                      <td colSpan={12} className="text-ink-muted px-4 py-8 text-center">
                        No companies match the active filters.
                      </td>
                    </tr>
                  ) : (
                    filteredMaster.map((row) => {
                      const uptime = UPTIME_STYLE[row.uptime_status];
                      const ci = CI_STYLE[row.ci_status];
                      return (
                        <tr
                          key={row.slug}
                          onClick={() => openCompanySheet(row.slug)}
                          className="cursor-pointer transition hover:bg-[var(--bg-surface-muted)]/70"
                        >
                          <td className="sticky left-0 z-10 border-r border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
                            <div className="flex flex-col">
                              <span className="text-ink font-semibold">
                                <SafeText text={row.name} />
                              </span>
                              <span className="text-ink-muted font-mono text-[10px]">
                                <SafeText text={row.slug} /> · {row.category}
                              </span>
                            </div>
                          </td>

                          <td className="px-2.5 py-2 whitespace-nowrap">
                            <span
                              className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-mono text-[10px] font-semibold ${uptime.cls}`}
                            >
                              <span className={`h-1.5 w-1.5 rounded-full ${uptime.dot}`} />
                              {uptime.label}
                              {row.http_status ? ` ${row.http_status}` : ''}
                            </span>
                          </td>

                          <td className="text-ink-secondary px-2.5 py-2 text-right font-mono tabular-nums">
                            {row.latency_ms !== null ? `${row.latency_ms} ms` : '—'}
                          </td>

                          <td className="text-ink-secondary px-2.5 py-2 text-right font-mono tabular-nums">
                            {row.neon_db_size_mb !== null ? `${row.neon_db_size_mb} MB` : '—'}
                          </td>

                          <td className="px-2.5 py-2 whitespace-nowrap">
                            <div className="flex items-center gap-1.5">
                              <span
                                className={`rounded-md border px-1.5 py-0.5 font-mono text-[10px] font-medium ${ci.cls}`}
                              >
                                {ci.label}
                              </span>
                              {row.open_prs > 0 && (
                                <span className="text-ink-muted font-mono text-[10px] tabular-nums">
                                  {row.open_prs} PR
                                </span>
                              )}
                            </div>
                          </td>

                          <td className="px-2.5 py-2 text-center font-mono tabular-nums">
                            {row.active_alerts > 0 ? (
                              <span className="signal-failed rounded-full border px-1.5 py-0.5 text-[10px] font-semibold">
                                {row.active_alerts}
                              </span>
                            ) : (
                              <span className="text-ink-muted">0</span>
                            )}
                          </td>

                          <td className="px-2.5 py-2 text-center font-mono tabular-nums whitespace-nowrap">
                            <span className="text-ink">{row.open_work_items}</span>
                            <span className="text-ink-muted"> / </span>
                            <span
                              className={
                                row.blocked_work_items > 0
                                  ? 'text-[var(--sig-failed-fg)] font-semibold'
                                  : 'text-ink-muted'
                              }
                            >
                              {row.blocked_work_items}
                            </span>
                            <span className="text-ink-muted"> / </span>
                            <span
                              className={
                                row.e2e_failing_items > 0
                                  ? 'text-[var(--sig-failed-fg)] font-semibold'
                                  : 'text-ink-muted'
                              }
                            >
                              {row.e2e_failing_items}
                            </span>
                          </td>

                          <td className="px-2.5 py-2 text-center font-mono tabular-nums">
                            {row.open_questions_count > 0 ? (
                              <span className="signal-needs-you rounded-full border px-2 py-0.5 text-[10px] font-semibold">
                                {row.open_questions_count} open
                              </span>
                            ) : (
                              <span className="text-ink-muted">{row.owner_approvals_count} ok</span>
                            )}
                          </td>

                          <td className="text-ink-secondary px-2.5 py-2 text-right font-mono tabular-nums whitespace-nowrap">
                            {row.kpi_period ? `${row.active_tenants} / ${row.active_users}` : '—'}
                          </td>

                          <td className="text-ink px-2.5 py-2 text-right font-mono font-medium tabular-nums whitespace-nowrap">
                            {row.kpi_period ? formatInr(row.mrr_inr) : '—'}
                          </td>

                          <td className="text-ink-secondary px-2.5 py-2 text-right font-mono tabular-nums whitespace-nowrap">
                            {row.kpi_period ? formatInr(row.db_cost_savings_inr) : '—'}
                          </td>

                          <td className="text-ink-muted px-2.5 py-2 font-mono text-[10px] whitespace-nowrap">
                            {formatShortTime(row.health_checked_at)}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {activeSheet !== 'master' && (
        <div className="space-y-5">
          {loadingCompanySlug === activeSheet && !activeCompanyDetail ? (
            <div className="surface-panel rounded-2xl border p-8 text-center text-xs text-ink-muted">
              Loading {activeSheet}…
            </div>
          ) : !activeCompanyDetail ? (
            <div className="surface-panel rounded-2xl border p-8 text-center text-xs text-ink-muted">
              Company data unavailable. Refresh to try again.
            </div>
          ) : (
            <>

              <div className="surface-panel flex flex-wrap items-center justify-between gap-3 rounded-2xl border p-4">
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="text-ink text-base font-semibold">
                      <SafeText text={activeCompanyDetail.company.name} />
                    </h2>
                    <span className="surface-muted text-ink-secondary rounded-md border px-2 py-0.5 font-mono text-[11px]">
                      <SafeText text={activeCompanyDetail.company.slug} />
                    </span>
                    <span className="signal-running rounded-md border px-2 py-0.5 text-[11px] font-medium">
                      <SafeText text={activeCompanyDetail.company.entity_group} />
                    </span>
                  </div>
                  <div className="text-ink-muted mt-1 flex flex-wrap items-center gap-3 text-xs">
                    {activeCompanyDetail.company.domain && (
                      <span>
                        Domain: <code className="text-ink-secondary">{activeCompanyDetail.company.domain}</code>
                      </span>
                    )}
                    {activeCompanyDetail.company.repo && (
                      <a
                        href={'https://github.com/' + activeCompanyDetail.company.repo}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="safe-link inline-flex items-center gap-1"
                      >
                        <SafeText text={activeCompanyDetail.company.repo} />
                        <ExternalLink className="h-3 w-3" />
                      </a>
                    )}
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => setActiveSheet('master')}
                  className="surface-muted text-ink-secondary rounded-xl border px-3 py-1.5 text-xs font-medium hover:opacity-90"
                >
                  ← Back to Master
                </button>
              </div>

              <div className="surface-panel rounded-2xl border p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-ink flex items-center gap-2 text-sm font-semibold">
                    <Activity className="h-4 w-4" />
                    1. Live Health &amp; Infra
                  </h3>
                  <button
                    type="button"
                    hidden={readOnly}
                    disabled={readOnly}
                    onClick={() => setOpenForm(openForm === 'health' ? null : 'health')}
                    className="surface-muted text-ink-secondary inline-flex items-center gap-1 rounded-xl border px-2.5 py-1 text-xs font-medium"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    Record snapshot
                  </button>
                </div>

                {!readOnly && openForm === 'health' && (
                  <form
                    onSubmit={(e) => void submitHealth(e)}
                    className="surface-muted grid gap-2 rounded-xl border p-3 sm:grid-cols-4"
                  >
                    <select
                      value={hUptime}
                      onChange={(e) => setHUptime(e.target.value as EnterpriseUptimeStatus)}
                      aria-label="Uptime status"
                      className="field-input rounded-lg border px-2.5 py-1.5 text-xs"
                    >
                      <option value="up">up</option>
                      <option value="degraded">degraded</option>
                      <option value="down">down</option>
                      <option value="unknown">unknown</option>
                    </select>
                    <input
                      type="number"
                      value={hHttp}
                      onChange={(e) => setHHttp(e.target.value)}
                      aria-label="HTTP status (200)"
                      placeholder="HTTP status (200)"
                      className="field-input rounded-lg border px-2.5 py-1.5 font-mono text-xs"
                    />
                    <input
                      type="number"
                      value={hLatency}
                      onChange={(e) => setHLatency(e.target.value)}
                      aria-label="Latency ms"
                      placeholder="Latency ms"
                      className="field-input rounded-lg border px-2.5 py-1.5 font-mono text-xs"
                    />
                    <input
                      type="number"
                      step="0.1"
                      value={hNeonMb}
                      onChange={(e) => setHNeonMb(e.target.value)}
                      aria-label="Neon DB MB"
                      placeholder="Neon DB MB"
                      className="field-input rounded-lg border px-2.5 py-1.5 font-mono text-xs"
                    />
                    <select
                      value={hCi}
                      onChange={(e) => setHCi(e.target.value as EnterpriseCiStatus)}
                      aria-label="CI status"
                      className="field-input rounded-lg border px-2.5 py-1.5 text-xs"
                    >
                      <option value="passing">CI passing</option>
                      <option value="failing">CI failing</option>
                      <option value="running">CI running</option>
                      <option value="unknown">CI unknown</option>
                    </select>
                    <input
                      type="number"
                      value={hOpenPrs}
                      onChange={(e) => setHOpenPrs(e.target.value)}
                      aria-label="Open PRs"
                      placeholder="Open PRs"
                      className="field-input rounded-lg border px-2.5 py-1.5 font-mono text-xs"
                    />
                    <input
                      type="number"
                      value={hAlerts}
                      onChange={(e) => setHAlerts(e.target.value)}
                      aria-label="Active alerts"
                      placeholder="Active alerts"
                      className="field-input rounded-lg border px-2.5 py-1.5 font-mono text-xs"
                    />
                    <input
                      type="text"
                      value={hAlertSummary}
                      onChange={(e) => setHAlertSummary(e.target.value)}
                      aria-label="Alert summary"
                      placeholder="Alert summary"
                      className="field-input rounded-lg border px-2.5 py-1.5 text-xs"
                    />
                    <div className="sm:col-span-4 flex justify-end">
                      <button
                        type="submit"
                        disabled={saving}
                        className="btn-secondary rounded-lg px-3 py-1.5 text-xs font-semibold disabled:opacity-50"
                      >
                        {saving ? 'Saving…' : 'Save snapshot'}
                      </button>
                    </div>
                    {saveError && <p role="alert" className="signal-failed col-span-full p-2">{saveError}</p>}
                  </form>
                )}

                <div className="overflow-x-auto">
                  <table className="w-full border-collapse text-left text-xs">
                    <thead>
                      <tr className="surface-muted text-ink-secondary border-b text-[11px] font-semibold">
                        <th className="px-2.5 py-2">Checked</th>
                        <th className="px-2.5 py-2">Uptime</th>
                        <th className="px-2.5 py-2">HTTP</th>
                        <th className="px-2.5 py-2">Latency</th>
                        <th className="px-2.5 py-2">Neon DB</th>
                        <th className="px-2.5 py-2">CI</th>
                        <th className="px-2.5 py-2">PRs</th>
                        <th className="px-2.5 py-2">Last deploy</th>
                        <th className="px-2.5 py-2">Alerts</th>
                        <th className="px-2.5 py-2">Summary</th>
                        <th className="px-2.5 py-2">Source</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--border-subtle)]">
                      {activeCompanyDetail.health_history.length === 0 ? (
                        <tr>
                          <td colSpan={11} className="text-ink-muted px-3 py-4 text-center">
                            No health snapshots recorded yet.
                          </td>
                        </tr>
                      ) : (
                        activeCompanyDetail.health_history.map((h) => (
                          <tr key={h.id}>
                            <td className="px-2.5 py-2 font-mono text-[11px] whitespace-nowrap">
                              {formatShortTime(h.checked_at)}
                            </td>
                            <td className="px-2.5 py-2">
                              <span
                                className={`rounded-full border px-2 py-0.5 font-mono text-[10px] font-semibold ${UPTIME_STYLE[h.uptime_status].cls}`}
                              >
                                {UPTIME_STYLE[h.uptime_status].label}
                              </span>
                            </td>
                            <td className="px-2.5 py-2 font-mono tabular-nums">{h.http_status ?? '—'}</td>
                            <td className="px-2.5 py-2 font-mono tabular-nums">
                              {h.latency_ms !== null ? `${h.latency_ms} ms` : '—'}
                            </td>
                            <td className="px-2.5 py-2 font-mono tabular-nums">
                              {h.neon_db_size_mb !== null ? `${h.neon_db_size_mb} MB` : '—'}
                            </td>
                            <td className="px-2.5 py-2">
                              <span className={`rounded border px-1.5 py-0.5 font-mono text-[10px] ${CI_STYLE[h.ci_status].cls}`}>
                                {CI_STYLE[h.ci_status].label}
                              </span>
                            </td>
                            <td className="px-2.5 py-2 font-mono tabular-nums">{h.open_prs}</td>
                            <td className="px-2.5 py-2 font-mono whitespace-nowrap">
                              {formatShortTime(h.last_deploy_at)} {h.last_deploy_sha}
                            </td>
                            <td className="px-2.5 py-2 font-mono tabular-nums">{h.active_alerts}</td>
                            <td className="px-2.5 py-2">
                              <SafeText text={h.alert_summary || '—'} />
                            </td>
                            <td className="text-ink-muted px-2.5 py-2 font-mono text-[10px]">
                              <SafeText text={h.source} />
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </div>

              <div className="surface-panel rounded-2xl border p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-ink flex items-center gap-2 text-sm font-semibold">
                    <Briefcase className="h-4 w-4" />
                    2. Work &amp; Progress ({activeCompanyDetail.work_items.length})
                  </h3>
                  <button
                    type="button"
                    hidden={readOnly}
                    disabled={readOnly}
                    onClick={() => setOpenForm(openForm === 'work' ? null : 'work')}
                    className="surface-muted text-ink-secondary inline-flex items-center gap-1 rounded-xl border px-2.5 py-1 text-xs font-medium"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    Upsert work item
                  </button>
                </div>

                {!readOnly && openForm === 'work' && (
                  <form
                    onSubmit={(e) => void submitWork(e)}
                    className="surface-muted grid gap-2 rounded-xl border p-3 sm:grid-cols-3"
                  >
                    <input
                      type="text"
                      required
                      value={wTitle}
                      onChange={(e) => setWTitle(e.target.value)}
                      aria-label="Task / feature title *"
                      placeholder="Task / feature title *"
                      className="field-input rounded-lg border px-2.5 py-1.5 text-xs sm:col-span-2"
                    />
                    <input
                      type="text"
                      value={wKey}
                      onChange={(e) => setWKey(e.target.value)}
                      aria-label="External key (optional upsert key)"
                      placeholder="External key (optional upsert key)"
                      className="field-input rounded-lg border px-2.5 py-1.5 font-mono text-xs"
                    />
                    <input
                      type="text"
                      value={wOwner}
                      onChange={(e) => setWOwner(e.target.value)}
                      aria-label="Agent or owner (@builder)"
                      placeholder="Agent or owner (@builder)"
                      className="field-input rounded-lg border px-2.5 py-1.5 text-xs"
                    />
                    <select
                      value={wStatus}
                      onChange={(e) => setWStatus(e.target.value as EnterpriseWorkStatus)}
                      aria-label="Work status"
                      className="field-input rounded-lg border px-2.5 py-1.5 text-xs"
                    >
                      <option value="todo">todo</option>
                      <option value="in_progress">in_progress</option>
                      <option value="blocked">blocked</option>
                      <option value="review">review</option>
                      <option value="done">done</option>
                      <option value="cancelled">cancelled</option>
                    </select>
                    <select
                      value={wE2e}
                      onChange={(e) => setWE2e(e.target.value as EnterpriseE2eStatus)}
                      aria-label="E2E status"
                      className="field-input rounded-lg border px-2.5 py-1.5 text-xs"
                    >
                      <option value="not_run">E2E: not_run</option>
                      <option value="pass">E2E: pass</option>
                      <option value="fail">E2E: fail</option>
                      <option value="running">E2E: running</option>
                      <option value="skipped">E2E: skipped</option>
                    </select>
                    <input
                      type="url"
                      value={wPrUrl}
                      onChange={(e) => setWPrUrl(e.target.value)}
                      aria-label="PR URL (https://github.com/...)"
                      placeholder="PR URL (https://github.com/...)"
                      className="field-input rounded-lg border px-2.5 py-1.5 text-xs"
                    />
                    <select
                      value={wPriority}
                      onChange={(e) => setWPriority(e.target.value as EnterpriseWorkPriority)}
                      aria-label="Work priority"
                      className="field-input rounded-lg border px-2.5 py-1.5 text-xs"
                    >
                      <option value="urgent">urgent</option>
                      <option value="high">high</option>
                      <option value="normal">normal</option>
                      <option value="low">low</option>
                    </select>
                    <input
                      type="text"
                      value={wBlockers}
                      onChange={(e) => setWBlockers(e.target.value)}
                      aria-label="Blockers"
                      placeholder="Blockers"
                      className="field-input rounded-lg border px-2.5 py-1.5 text-xs"
                    />
                    <input
                      type="text"
                      value={wResult}
                      onChange={(e) => setWResult(e.target.value)}
                      aria-label="Concise result summary"
                      placeholder="Concise result summary"
                      className="field-input rounded-lg border px-2.5 py-1.5 text-xs sm:col-span-2"
                    />
                    <div className="flex justify-end">
                      <button
                        type="submit"
                        disabled={saving}
                        className="btn-secondary rounded-lg px-3 py-1.5 text-xs font-semibold disabled:opacity-50"
                      >
                        {saving ? 'Saving…' : 'Save work item'}
                      </button>
                    </div>
                    {saveError && <p role="alert" className="signal-failed col-span-full p-2">{saveError}</p>}
                  </form>
                )}

                <div className="overflow-x-auto">
                  <table className="w-full border-collapse text-left text-xs">
                    <thead>
                      <tr className="surface-muted text-ink-secondary border-b text-[11px] font-semibold">
                        <th className="px-2.5 py-2">Task / Feature</th>
                        <th className="px-2.5 py-2">Agent / Owner</th>
                        <th className="px-2.5 py-2">Status</th>
                        <th className="px-2.5 py-2">PR</th>
                        <th className="px-2.5 py-2">E2E</th>
                        <th className="px-2.5 py-2">Blockers</th>
                        <th className="px-2.5 py-2">Result</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--border-subtle)]">
                      {activeCompanyDetail.work_items.length === 0 ? (
                        <tr>
                          <td colSpan={7} className="text-ink-muted px-3 py-4 text-center">
                            No work items recorded yet. Agents write here via <code>snxw_upsert_work_item</code>.
                          </td>
                        </tr>
                      ) : (
                        activeCompanyDetail.work_items.map((item) => {
                          const prHref = sanitizeExternalUrl(item.pr_url);
                          return (
                            <tr key={item.id}>
                              <td className="px-2.5 py-2">
                                <div className="text-ink font-medium">
                                  <SafeText text={item.title} />
                                </div>
                                {item.external_key && (
                                  <span className="text-ink-muted font-mono text-[10px]">
                                    <SafeText text={item.external_key} />
                                  </span>
                                )}
                              </td>
                              <td className="px-2.5 py-2 font-mono text-[11px]">
                                <SafeText text={item.agent_or_owner ?? '—'} />
                              </td>
                              <td className="px-2.5 py-2">
                                <span
                                  className={`rounded-md border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${WORK_STATUS_STYLE[item.status]}`}
                                >
                                  {item.status}
                                </span>
                              </td>
                              <td className="px-2.5 py-2">
                                {prHref ? (
                                  <a
                                    href={prHref}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="safe-link inline-flex items-center gap-1 text-[11px]"
                                  >
                                    PR <ExternalLink className="h-3 w-3" />
                                  </a>
                                ) : (
                                  <span className="text-ink-muted">—</span>
                                )}
                              </td>
                              <td className="px-2.5 py-2">
                                <span
                                  className={`rounded-md border px-1.5 py-0.5 font-mono text-[10px] ${E2E_STYLE[item.e2e_status]}`}
                                >
                                  {item.e2e_status}
                                </span>
                              </td>
                              <td className="px-2.5 py-2 text-[var(--sig-failed-fg)]">
                                <SafeText text={item.blockers || '—'} />
                              </td>
                              <td className="text-ink-secondary px-2.5 py-2">
                                <SafeText text={item.result_summary || '—'} />
                              </td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>
              </div>

              <div className="surface-panel rounded-2xl border p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="text-ink flex items-center gap-2 text-sm font-semibold">
                      <FileCheck2 className="h-4 w-4" />
                      3. Ultimate Facts &amp; Decisions ({activeCompanyDetail.facts_decisions.length})
                    </h3>
                    <div className="flex flex-wrap gap-1">
                      {(['all', 'open_question', 'owner_approval', 'arch_rule', 'fact'] as const).map((k) => (
                        <button
                          key={k}
                          type="button"
                          onClick={() => setFactKindFilter(k)}
                          className={`rounded-lg border px-2 py-0.5 text-[10px] font-medium ${
                            factKindFilter === k ? 'btn-secondary' : 'surface-muted text-ink-secondary'
                          }`}
                        >
                          {k === 'all' ? 'All' : FACT_KIND_LABEL[k].label}
                        </button>
                      ))}
                    </div>
                  </div>
                  <button
                    type="button"
                    hidden={readOnly}
                    disabled={readOnly}
                    onClick={() => setOpenForm(openForm === 'fact' ? null : 'fact')}
                    className="surface-muted text-ink-secondary inline-flex items-center gap-1 rounded-xl border px-2.5 py-1 text-xs font-medium"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    Record fact / decision
                  </button>
                </div>

                {!readOnly && openForm === 'fact' && (
                  <form
                    onSubmit={(e) => void submitFact(e)}
                    className="surface-muted grid gap-2 rounded-xl border p-3 sm:grid-cols-3"
                  >
                    <select
                      value={fKind}
                      onChange={(e) => {
                        const kind = e.target.value as EnterpriseFactKind;
                        setFKind(kind);
                        setFStatus(kind === 'owner_approval' ? 'approved' : kind === 'open_question' ? 'pending_owner' : 'active');
                      }}
                      aria-label="Fact kind"
                      className="field-input rounded-lg border px-2.5 py-1.5 text-xs"
                    >
                      <option value="fact">Fact</option>
                      {owner && <option value="owner_approval">Owner Approval</option>}
                      <option value="arch_rule">Architectural Rule</option>
                      <option value="open_question">Open Question (Needs Owner)</option>
                    </select>
                    <select
                      value={fStatus}
                      onChange={(e) => setFStatus(e.target.value as EnterpriseFactStatus)}
                      aria-label="Fact status"
                      className="field-input rounded-lg border px-2.5 py-1.5 text-xs"
                    >
                      <option value="active">active</option>
                      {owner && <option value="approved">approved</option>}
                      <option value="pending_owner">pending_owner</option>
                      <option value="resolved">resolved</option>
                      <option value="superseded">superseded</option>
                    </select>
                    <input
                      type="text"
                      value={fKey}
                      onChange={(e) => setFKey(e.target.value)}
                      aria-label="External key (optional)"
                      placeholder="External key (optional)"
                      className="field-input rounded-lg border px-2.5 py-1.5 font-mono text-xs"
                    />
                    <input
                      type="text"
                      required
                      value={fTitle}
                      onChange={(e) => setFTitle(e.target.value)}
                      aria-label="Fact, decision, or question title *"
                      placeholder="Fact, decision, or question title *"
                      className="field-input rounded-lg border px-2.5 py-1.5 text-xs sm:col-span-3"
                    />
                    <input
                      type="text"
                      value={fDetail}
                      onChange={(e) => setFDetail(e.target.value)}
                      aria-label="Detail / rationale"
                      placeholder="Detail / rationale"
                      className="field-input rounded-lg border px-2.5 py-1.5 text-xs sm:col-span-2"
                    />
                    <input
                      type="url"
                      value={fSourceUrl}
                      onChange={(e) => setFSourceUrl(e.target.value)}
                      aria-label="Source URL (optional)"
                      placeholder="Source URL (optional)"
                      className="field-input rounded-lg border px-2.5 py-1.5 text-xs"
                    />
                    <div className="sm:col-span-3 flex justify-end">
                      <button
                        type="submit"
                        disabled={saving}
                        className="btn-secondary rounded-lg px-3 py-1.5 text-xs font-semibold disabled:opacity-50"
                      >
                        {saving ? 'Saving…' : 'Save entry'}
                      </button>
                    </div>
                    {saveError && <p role="alert" className="signal-failed col-span-full p-2">{saveError}</p>}
                  </form>
                )}

                <div className="overflow-x-auto">
                  <table className="w-full border-collapse text-left text-xs">
                    <thead>
                      <tr className="surface-muted text-ink-secondary border-b text-[11px] font-semibold">
                        <th className="px-2.5 py-2">Kind</th>
                        <th className="px-2.5 py-2">Title</th>
                        <th className="px-2.5 py-2">Status</th>
                        <th className="px-2.5 py-2">Decided By</th>
                        <th className="px-2.5 py-2">Detail</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--border-subtle)]">
                      {activeCompanyDetail.facts_decisions
                        .filter((f) => factKindFilter === 'all' || f.kind === factKindFilter)
                        .map((fact) => {
                          const kindMeta = FACT_KIND_LABEL[fact.kind];
                          const srcHref = sanitizeExternalUrl(fact.source_url);
                          return (
                            <tr key={fact.id}>
                              <td className="px-2.5 py-2 whitespace-nowrap">
                                <span className={`rounded-md border px-1.5 py-0.5 text-[10px] font-semibold ${kindMeta.cls}`}>
                                  {kindMeta.label}
                                </span>
                              </td>
                              <td className="text-ink px-2.5 py-2 font-medium">
                                <SafeText text={fact.title} />
                                {srcHref && (
                                  <a
                                    href={srcHref}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="safe-link ml-1.5 inline-flex items-center gap-0.5 text-[10px]"
                                  >
                                    ref <ExternalLink className="h-2.5 w-2.5" />
                                  </a>
                                )}
                              </td>
                              <td className="px-2.5 py-2 font-mono text-[10px]">
                                <span className="inline-flex items-center gap-1">
                                  {fact.status === 'approved' && <CheckCircle2 className="h-3 w-3 text-[var(--sig-shipped-dot)]" />}
                                  {fact.status}
                                </span>
                              </td>
                              <td className="px-2.5 py-2 font-mono text-[11px]">
                                <SafeText text={fact.decided_by ?? '—'} />
                              </td>
                              <td className="text-ink-secondary px-2.5 py-2">
                                <SafeText text={fact.detail || '—'} />
                              </td>
                            </tr>
                          );
                        })}
                      {activeCompanyDetail.facts_decisions.filter(
                        (f) => factKindFilter === 'all' || f.kind === factKindFilter,
                      ).length === 0 && (
                        <tr>
                          <td colSpan={5} className="text-ink-muted px-3 py-4 text-center">
                            No facts or decisions recorded for this filter.
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </div>

              <div className="surface-panel rounded-2xl border p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-ink flex items-center gap-2 text-sm font-semibold">
                    <TrendingUp className="h-4 w-4" />
                    4. Investor &amp; Business KPIs ({activeCompanyDetail.kpis.length})
                  </h3>
                  <button
                    type="button"
                    hidden={readOnly}
                    disabled={readOnly}
                    onClick={() => setOpenForm(openForm === 'kpi' ? null : 'kpi')}
                    className="surface-muted text-ink-secondary inline-flex items-center gap-1 rounded-xl border px-2.5 py-1 text-xs font-medium"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    Record KPIs
                  </button>
                </div>

                {!readOnly && openForm === 'kpi' && (
                  <form
                    onSubmit={(e) => void submitKpi(e)}
                    className="surface-muted grid gap-2 rounded-xl border p-3 sm:grid-cols-4"
                  >
                    <input
                      type="text"
                      value={kPeriod}
                      onChange={(e) => setKPeriod(e.target.value)}
                      aria-label="Period (e.g. 2026-12)"
                      placeholder="Period (e.g. 2026-12)"
                      className="field-input rounded-lg border px-2.5 py-1.5 font-mono text-xs"
                    />
                    <input
                      type="number"
                      value={kTenants}
                      onChange={(e) => setKTenants(e.target.value)}
                      aria-label="Active tenants"
                      placeholder="Active tenants"
                      className="field-input rounded-lg border px-2.5 py-1.5 font-mono text-xs"
                    />
                    <input
                      type="number"
                      value={kUsers}
                      onChange={(e) => setKUsers(e.target.value)}
                      aria-label="Active users"
                      placeholder="Active users"
                      className="field-input rounded-lg border px-2.5 py-1.5 font-mono text-xs"
                    />
                    <input
                      type="number"
                      step="0.01"
                      value={kMrr}
                      onChange={(e) => setKMrr(e.target.value)}
                      aria-label="MRR (INR)"
                      placeholder="MRR (INR)"
                      className="field-input rounded-lg border px-2.5 py-1.5 font-mono text-xs"
                    />
                    <input
                      type="number"
                      step="0.01"
                      value={kRevenue}
                      onChange={(e) => setKRevenue(e.target.value)}
                      aria-label="Revenue (INR)"
                      placeholder="Revenue (INR)"
                      className="field-input rounded-lg border px-2.5 py-1.5 font-mono text-xs"
                    />
                    <input
                      type="number"
                      step="0.01"
                      value={kSavings}
                      onChange={(e) => setKSavings(e.target.value)}
                      aria-label="DB/Cost savings (INR)"
                      placeholder="DB/Cost savings (INR)"
                      className="field-input rounded-lg border px-2.5 py-1.5 font-mono text-xs"
                    />
                    <input
                      type="number"
                      step="0.01"
                      value={kInfra}
                      onChange={(e) => setKInfra(e.target.value)}
                      aria-label="Infra cost (INR)"
                      placeholder="Infra cost (INR)"
                      className="field-input rounded-lg border px-2.5 py-1.5 font-mono text-xs"
                    />
                    <input
                      type="text"
                      value={kNotes}
                      onChange={(e) => setKNotes(e.target.value)}
                      aria-label="Notes"
                      placeholder="Notes"
                      className="field-input rounded-lg border px-2.5 py-1.5 text-xs"
                    />
                    <div className="sm:col-span-4 flex justify-end">
                      <button
                        type="submit"
                        disabled={saving}
                        className="btn-secondary rounded-lg px-3 py-1.5 text-xs font-semibold disabled:opacity-50"
                      >
                        {saving ? 'Saving…' : 'Save KPI'}
                      </button>
                    </div>
                    {saveError && <p role="alert" className="signal-failed col-span-full p-2">{saveError}</p>}
                  </form>
                )}

                <div className="overflow-x-auto">
                  <table className="w-full border-collapse text-left text-xs">
                    <thead>
                      <tr className="surface-muted text-ink-secondary border-b text-[11px] font-semibold">
                        <th className="px-2.5 py-2">Period</th>
                        <th className="px-2.5 py-2 text-right">Active Tenants</th>
                        <th className="px-2.5 py-2 text-right">Active Users</th>
                        <th className="px-2.5 py-2 text-right">MRR (₹)</th>
                        <th className="px-2.5 py-2 text-right">Revenue (₹)</th>
                        <th className="px-2.5 py-2 text-right">DB Savings (₹)</th>
                        <th className="px-2.5 py-2 text-right">Infra Cost (₹)</th>
                        <th className="px-2.5 py-2">Notes</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--border-subtle)]">
                      {activeCompanyDetail.kpis.length === 0 ? (
                        <tr>
                          <td colSpan={8} className="text-ink-muted px-3 py-4 text-center">
                            No KPI periods recorded yet.
                          </td>
                        </tr>
                      ) : (
                        activeCompanyDetail.kpis.map((kpi) => (
                          <tr key={kpi.id}>
                            <td className="px-2.5 py-2 font-mono font-semibold">{kpi.period}</td>
                            <td className="px-2.5 py-2 text-right font-mono tabular-nums">
                              {kpi.active_tenants.toLocaleString('en-IN')}
                            </td>
                            <td className="px-2.5 py-2 text-right font-mono tabular-nums">
                              {kpi.active_users.toLocaleString('en-IN')}
                            </td>
                            <td className="text-ink px-2.5 py-2 text-right font-mono font-medium tabular-nums">
                              {formatInr(kpi.mrr_inr)}
                            </td>
                            <td className="px-2.5 py-2 text-right font-mono tabular-nums">
                              {formatInr(kpi.revenue_inr)}
                            </td>
                            <td className="px-2.5 py-2 text-right font-mono tabular-nums">
                              {formatInr(kpi.db_cost_savings_inr)}
                            </td>
                            <td className="px-2.5 py-2 text-right font-mono tabular-nums">
                              {formatInr(kpi.infra_cost_inr)}
                            </td>
                            <td className="text-ink-secondary px-2.5 py-2">
                              <SafeText text={kpi.notes || '—'} />
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </>
          )}
        </div>
      )}
    </section>
  );
}

interface WorkbookProps {
  client: SnxwBoardClient | null;
  demo: boolean;
  revision: number;
  connected: boolean;
  showToast: (message: string) => void;
}

export function EnterpriseWorkbook({ client, demo, revision, connected, showToast }: WorkbookProps) {
  const sample = useMemo(() => demo ? buildDemoEnterpriseStore() : null, [demo]);
  const [selected, setSelected] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<{
    client: SnxwBoardClient;
    role: string;
    overview: EnterpriseOverviewResponse;
    details: Record<string, EnterpriseCompanyDetail>;
  } | null>(null);
  const current = sample ?? (data?.client === client ? data : null);
  const retry = () => setRefresh((n) => n + 1);

  useEffect(() => {
    if (!client || demo) return;
    let cancelled = false;
    setBusy(true);
    void Promise.all([
      client.getMe(),
      client.getEnterpriseOverview(),
      selected ? client.getEnterpriseCompany(selected) : null,
    ]).then(([me, overview, detail]) => {
      if (cancelled) return;
      setData({ client, role: me.role, overview, details: detail ? { [selected]: detail } : {} });
      setError(null);
    }).catch((err) => {
      if (cancelled) return;
      setError(getApiErrorMessage(err) ?? 'Could not refresh the workbook.');
      setData(null);
    }).finally(() => {
      if (!cancelled) setBusy(false);
    });
    return () => { cancelled = true; };
  }, [client, demo, revision, refresh, selected, connected]);

  if (!current) {
    if (busy || (client && !error)) return <p role="status">Loading workbook…</p>;
    return <div role="alert">{error ?? 'Connect to SnxwBoard to view the workbook.'}
      <button className="btn-secondary ml-3 rounded-lg px-4 py-2" onClick={retry}>Retry</button>
    </div>;
  }

  async function save(write: Promise<unknown>) {
    await write;
    showToast('Saved to SnxwBoard.');
    retry();
  }

  return <EnterpriseSheetView
    demo={demo}
    readOnly={!client || data?.role === 'observer'}
    owner={data?.role === 'owner'}
    overview={current.overview}
    companyDetails={current.details}
    loadingCompanySlug={busy ? selected : null}
    onRefreshOverview={async () => retry()}
    onSelectCompany={async (slug) => setSelected(slug)}
    onRecordHealth={(slug, payload) => save(client!.recordEnterpriseHealth(slug, payload))}
    onUpsertWork={(slug, payload) => save(client!.upsertEnterpriseWork(slug, payload))}
    onUpsertFact={(slug, payload) => save(client!.upsertEnterpriseFact(slug, payload))}
    onUpsertKpi={(slug, payload) => save(client!.upsertEnterpriseKpi(slug, payload))}
  />;
}
