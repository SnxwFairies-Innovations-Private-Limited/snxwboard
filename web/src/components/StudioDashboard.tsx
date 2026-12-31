import { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronsLeft,
  ChevronsRight,
  CircleHelp,
  Cloud,
  Command,
  FileText,
  GitBranch,
  KeyRound,
  LayoutDashboard,
  Menu,
  Play,
  Radio,
  Search,
  Settings2,
  ShieldCheck,
  Sparkles,
  Users,
  X,
  Zap,
} from 'lucide-react';
import type { AppStreamStatus, AuthMode, Card, PresenceNode, SandboxRun } from '../lib/types';

type Destination = 'overview' | 'inbox' | 'board' | 'fleet' | 'documents' | 'standards' | 'ship';
type Filter = 'all' | 'needs-you' | 'running' | 'completed';
interface ActivityRow {
  id: string;
  title: string;
  source: string;
  timestamp: string;
  state: Filter;
  card: Card | null;
  run: SandboxRun | null;
}

export interface StudioDashboardProps {
  cards: Card[];
  runs: SandboxRun[];
  presence: PresenceNode[];
  streamStatus: AppStreamStatus;
  identity: { handle: string } | null;
  apiUrl: string;
  authMode: AuthMode;
  busyCardId: string | null;
  onNavigate: (destination: Destination) => void;
  onNewRun: () => void;
  onApprove: (card: Card) => void;
  onInspect: (cardId: string) => void;
  onSignOut: () => void;
  onSaveApiUrl: (apiUrl: string) => void;
}

const NAV_ITEMS = [
  { id: 'overview', label: 'Overview', icon: LayoutDashboard },
  { id: 'board', label: 'Active Runs', icon: Play },
  { id: 'inbox', label: 'Approval Queue', icon: ShieldCheck },
  { id: 'fleet', label: 'Connected Agents', icon: Users },
  { id: 'documents', label: 'Shared Brain', icon: Sparkles },
  { id: 'standards', label: 'MCP & API Keys', icon: KeyRound },
  { id: 'ship', label: 'Deploy to Cloudflare', icon: Cloud },
] as const;

const SYSTEMS = [
  { label: 'T3 Code', key: 't3', glyph: 'T3' },
  { label: 'Gemini Developer Mode', key: 'gemini', glyph: 'G' },
  { label: 'Claude Code', key: 'claude', glyph: 'C' },
  { label: 'GitHub', key: 'github', glyph: 'GH' },
  { label: 'Cloudflare Workers', key: 'cloudflare', glyph: 'CF' },
] as const;

function relativeTime(value: string): string {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return 'recent';
  const seconds = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

function isCompleted(card: Card): boolean {
  return card.edge_status === 'done';
}

function statusLabel(card: Card): Filter {
  if (card.status === 'needs_you') return 'needs-you';
  if (card.status === 'running') return 'running';
  if (isCompleted(card)) return 'completed';
  return 'all';
}

export function StudioDashboard({
  cards,
  runs,
  presence,
  streamStatus,
  identity,
  apiUrl,
  authMode,
  busyCardId,
  onNavigate,
  onNewRun,
  onApprove,
  onInspect,
  onSignOut,
  onSaveApiUrl,
}: StudioDashboardProps) {
  const [filter, setFilter] = useState<Filter>('all');
  const [search, setSearch] = useState('');
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [showWorkspaceMenu, setShowWorkspaceMenu] = useState(false);
  const [endpoint, setEndpoint] = useState(apiUrl);
  const [copied, setCopied] = useState(false);
  const [latency, setLatency] = useState<number | null>(null);

  useEffect(() => {
    setEndpoint(apiUrl);
  }, [apiUrl]);

  useEffect(() => {
    const runHealthCheck = async () => {
      const base = apiUrl.replace(/\/+$/, '').replace(/\/v1$/, '');
      const startedAt = performance.now();
      try {
        const response = await fetch(`${base}/health`, {
          credentials: authMode === 'cloudflare_access' ? 'include' : 'omit',
          cache: 'no-store',
        });
        if (!response.ok) throw new Error('health check failed');
        setLatency(Math.max(1, Math.round(performance.now() - startedAt)));
      } catch {
        setLatency(null);
      }
    };
    void runHealthCheck();
    const timer = window.setInterval(() => void runHealthCheck(), 30_000);
    return () => window.clearInterval(timer);
  }, [apiUrl, authMode]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        event.stopPropagation();
        document.getElementById('studio-search')?.focus();
      }
      if (event.key === 'Escape') setMobileOpen(false);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, []);

  const pending = useMemo(() => cards.filter((card) => card.status === 'needs_you'), [cards]);
  const activeAgents = presence.filter((agent) => agent.status !== 'offline' && !agent.stale);
  const connectedTools = 22;
  const systemStatus = (key: string): string => {
    if (key === 'cloudflare') return streamStatus === 'connected' ? 'Live edge' : 'Edge unavailable';
    if (key === 'github') return cards.some((card) => Boolean(card.repo)) ? 'Source activity' : 'No activity';
    const terms = key === 't3' ? ['t3', 'codex'] : [key];
    const found = activeAgents.some((agent) => terms.some((term) => `${agent.handle} ${agent.machine_name}`.toLowerCase().includes(term)));
    return found ? 'Active session' : 'No active session';
  };

  const activity = useMemo(() => {
    const cardRows: ActivityRow[] = cards.map((card) => ({
      id: card.id,
      title: card.title,
      source: card.assignee_handle || 'SnxwBoard',
      timestamp: card.updated_at,
      state: statusLabel(card),
      card,
      run: null,
    }));
    const runRows: ActivityRow[] = runs.map((run) => ({
      id: run.id,
      title: run.summary || run.prompt || `Run ${run.id}`,
      source: run.agent,
      timestamp: run.updated_at,
      state: run.status === 'completed' ? 'completed' : run.status === 'running' || run.status === 'queued' ? 'running' : 'all',
      card: cards.find((card) => card.id === run.card_id) ?? null,
      run,
    }));
    const byId = new Map<string, ActivityRow>();
    for (const row of [...cardRows, ...runRows]) byId.set(row.id, row);
    const query = search.trim().toLowerCase();
    return [...byId.values()]
      .filter((row) => filter === 'all' || row.state === filter)
      .filter((row) => !query || `${row.id} ${row.title} ${row.source}`.toLowerCase().includes(query))
      .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))
      .slice(0, 8);
  }, [cards, filter, runs, search]);

  const edgeOnline = streamStatus === 'connected';
  const repositoryUrl = 'https://github.com/Snxwfairies-Innovations-Private-Limited/snxwboard';
  const deployUrl = `https://deploy.workers.cloudflare.com/?url=${encodeURIComponent(repositoryUrl)}`;
  const copyEndpoint = async () => {
    try {
      await navigator.clipboard.writeText(endpoint);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
    }
  };

  const nav = (
    <>
      <div className="studio-brand-row">
        <a className="studio-brand" href="#overview" onClick={(event) => { event.preventDefault(); onNavigate('overview'); setMobileOpen(false); }} aria-label="SnxwBoard overview">
          <span className="studio-brand-mark">S</span>
          {!sidebarCollapsed && <span><strong>SnxwBoard</strong><small>snxwboard.app</small></span>}
        </a>
        <button className="studio-icon-button studio-collapse" type="button" onClick={() => setSidebarCollapsed((value) => !value)} aria-label={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}>
          {sidebarCollapsed ? <ChevronsRight size={17} /> : <ChevronsLeft size={17} />}
        </button>
      </div>
      {!sidebarCollapsed && (
        <div className="studio-workspace-wrap">
          <button className="studio-workspace" type="button" aria-expanded={showWorkspaceMenu} onClick={() => setShowWorkspaceMenu((value) => !value)}>
            <span><small>Workspace</small><strong>Self-hosted</strong></span><ChevronDown size={15} />
          </button>
          {showWorkspaceMenu && <div className="studio-workspace-menu"><strong>Self-Host / Connect Your Cloudflare</strong><small>Connect this dashboard to your own edge API below.</small><button type="button" onClick={() => { onNavigate('standards'); setShowWorkspaceMenu(false); }}>Connection settings <ArrowUpRight size={14} /></button></div>}
        </div>
      )}
      <nav className="studio-nav" aria-label="Main navigation">
        {NAV_ITEMS.map(({ id, label, icon: Icon }) => (
          <button className={`studio-nav-item ${id === 'overview' ? 'is-active' : ''}`} type="button" key={id} title={sidebarCollapsed ? label : undefined} onClick={() => { onNavigate(id); setMobileOpen(false); }}>
            <Icon size={18} strokeWidth={1.75} />
            {!sidebarCollapsed && <span>{label}</span>}
            {id === 'inbox' && pending.length > 0 && <b className="studio-nav-count">{pending.length}</b>}
          </button>
        ))}
      </nav>
      <div className="studio-sidebar-spacer" />
      <div className="studio-profile">
        <div className="studio-avatar">{(identity?.handle || 'U').replace('@', '').slice(0, 1).toUpperCase()}</div>
        {!sidebarCollapsed && <div className="studio-profile-copy"><strong>{identity?.handle || 'Signed in'}</strong><small>Workspace owner</small></div>}
        {!sidebarCollapsed && <button className="studio-icon-button" type="button" aria-label="Sign out" title="Sign out" onClick={onSignOut}><X size={16} /></button>}
      </div>
      {sidebarCollapsed && <button className="studio-nav-item studio-collapsed-signout" type="button" title="Sign out" onClick={onSignOut}><X size={18} /></button>}
    </>
  );

  return (
    <div className={`studio-shell ${sidebarCollapsed ? 'sidebar-collapsed' : ''}`}>
      <aside className="studio-sidebar">{nav}</aside>
      {mobileOpen && <button className="studio-mobile-scrim" aria-label="Close navigation" type="button" onClick={() => setMobileOpen(false)} />}
      <aside className={`studio-mobile-drawer ${mobileOpen ? 'is-open' : ''}`}>{nav}</aside>
      <div className="studio-main-column">
        <header className="studio-topbar">
          <button className="studio-icon-button studio-mobile-menu" type="button" aria-label="Open navigation" onClick={() => setMobileOpen(true)}><Menu size={19} /></button>
          <label className="studio-search-wrap" htmlFor="studio-search"><Search size={16} /><input id="studio-search" value={search} onChange={(event) => setSearch(event.target.value)} type="search" placeholder="Search runs, agents, or tools..." /><kbd><Command size={11} />K</kbd></label>
          <div className={`studio-edge-badge ${edgeOnline ? 'is-live' : 'is-down'}`}><i />Cloudflare Edge <span>{latency === null ? 'latency unavailable' : `${latency} ms`}</span></div>
          <button className="studio-button studio-button-secondary studio-new-run" type="button" onClick={onNewRun}><Zap size={15} />New Run</button>
          <button className="studio-button studio-button-primary studio-deploy-top" type="button" onClick={() => onNavigate('ship')}><Cloud size={15} />Deploy to Cloudflare</button>
        </header>
        <main className="studio-content">
          <section className="studio-page-heading">
            <div><div className="studio-eyebrow"><span className="studio-live-pulse" />CONTROL PLANE</div><h1>Overview</h1><p>Monitor agent work, approvals, and your edge workspace.</p></div>
            <button className="studio-help-button" type="button" onClick={() => onNavigate('standards')}><CircleHelp size={16} />Workspace settings</button>
          </section>
          <section className="studio-metrics" aria-label="Workspace metrics">
            <article className="studio-metric"><div><span>Active agents</span><Users size={16} /></div><strong>{activeAgents.length}</strong><small>{activeAgents.length === 1 ? '1 agent connected' : `${activeAgents.length} agents connected`}</small></article>
            <article className="studio-metric"><div><span>Pending approvals</span><ShieldCheck size={16} /></div><strong>{pending.length}</strong><small>{pending.length ? 'Waiting for your review' : 'Queue is clear'}</small></article>
            <article className="studio-metric"><div><span>Connected tools</span><Settings2 size={16} /></div><strong>{connectedTools}<em>MCP tools</em></strong><small>Available through SnxwBoard MCP</small></article>
            <article className="studio-metric"><div><span>Edge status</span><Radio size={16} /></div><strong className="studio-edge-value"><i className={edgeOnline ? 'is-live' : 'is-down'} />{edgeOnline ? 'Online' : 'Unavailable'}</strong><small>{latency === null ? 'Latency unavailable' : `${latency} ms round trip`}</small></article>
          </section>
          <section className="studio-workbench">
            <article className="studio-panel studio-activity-panel">
              <div className="studio-panel-heading"><div><h2>Live Activity &amp; Runs</h2><span className={`studio-live-tag ${edgeOnline ? 'is-live' : ''}`}><i />{edgeOnline ? 'Live' : 'Reconnecting'}</span></div><button className="studio-quiet-button" type="button" onClick={() => onNavigate('board')}>View runs <ArrowUpRight size={14} /></button></div>
              <div className="studio-filters" role="group" aria-label="Filter activity">
                {([['all', 'All'], ['needs-you', 'Needs Approval'], ['running', 'Running'], ['completed', 'Completed']] as const).map(([value, label]) => <button type="button" key={value} className={filter === value ? 'is-selected' : ''} aria-pressed={filter === value} onClick={() => setFilter(value)}>{label}{value === 'needs-you' && pending.length > 0 && <span>{pending.length}</span>}</button>)}
              </div>
              <div className="studio-activity-list">
                {activity.map((row) => {
                  const state = row.state === 'needs-you' ? 'needs-approval' : row.state;
                  const label = state === 'needs-approval' ? 'Needs approval' : state === 'running' ? 'Running' : state === 'completed' ? 'Completed' : 'Activity';
                  return <div className="studio-activity-row" key={row.id}>
                    <div className={`studio-state-dot ${state}`} />
                    <div className="studio-activity-copy"><div className="studio-activity-meta"><code>{row.id.slice(0, 15)}</code><span className="studio-source-tag">{row.source}</span><time>{relativeTime(row.timestamp)}</time></div><p>{row.title}</p></div>
                    <span className={`studio-state-label ${state}`}>{label}</span>
                    <div className="studio-row-actions">{row.card && row.card.status === 'needs_you' && <button type="button" className="studio-button studio-button-primary studio-action-button" disabled={busyCardId === row.card.id} onClick={() => onApprove(row.card!)}>{busyCardId === row.card.id ? 'Saving…' : 'Approve'}</button>}<button type="button" className="studio-button studio-button-secondary studio-action-button" onClick={() => row.card ? onInspect(row.card.id) : onNavigate('board')}>Inspect</button></div>
                  </div>;
                })}
                {activity.length === 0 && <div className="studio-empty-state"><Activity size={20} /><strong>{search ? 'No matching activity' : 'No activity yet'}</strong><span>{search ? 'Try another run, agent, or tool.' : 'Start a run to see live work here.'}</span>{!search && <button className="studio-button studio-button-secondary" type="button" onClick={onNewRun}>Create a run</button>}</div>}
              </div>
            </article>
            <div className="studio-side-panels">
              <article className="studio-panel studio-systems-panel"><div className="studio-panel-heading"><h2>Connected Systems</h2><span className="studio-system-summary">{activeAgents.length} active agents</span></div><div className="studio-system-list">
                {SYSTEMS.map((system) => { const status = systemStatus(system.key); const live = status === 'Live edge' || status === 'Active session' || status === 'Source activity'; return <div className="studio-system-row" key={system.key}><span className="studio-system-glyph">{system.glyph}</span><strong>{system.label}</strong><span className={`studio-system-state ${live ? 'is-live' : ''}`}><i />{status}</span></div>; })}
              </div></article>
              <article className="studio-panel studio-self-host"><div className="studio-self-host-heading"><span className="studio-cloud-mark"><Cloud size={17} /></span><div><h2>Self-host on your Cloudflare account</h2><p>Run SnxwBoard on your own Workers account. Your data stays in your workspace.</p></div></div><ol className="studio-steps"><li><b>1</b><span>Deploy the edge Worker and web app from the open-source repository.</span></li><li><b>2</b><span>Set your Worker API endpoint below to connect this dashboard.</span></li></ol><a className="studio-button studio-button-primary studio-repo-link" href={deployUrl} target="_blank" rel="noreferrer">Deploy on Cloudflare <ArrowUpRight size={14} /></a><div className="studio-endpoint-label"><label htmlFor="studio-endpoint">Your edge API endpoint</label><span>BYO Worker</span></div><div className="studio-endpoint-row"><input id="studio-endpoint" value={endpoint} onChange={(event) => setEndpoint(event.target.value)} inputMode="url" spellCheck={false} /><button className="studio-copy-button" type="button" aria-label="Copy endpoint" onClick={() => void copyEndpoint()}>{copied ? <Check size={15} /> : <FileText size={15} />}</button></div><button className="studio-button studio-button-secondary studio-connect-button" type="button" onClick={() => onSaveApiUrl(endpoint)}>Connect endpoint <ArrowUpRight size={14} /></button></article>
            </div>
          </section>
          <footer className="studio-footer"><span><GitBranch size={13} />SnxwBoard · Open-source agent workspace</span><a href={repositoryUrl} target="_blank" rel="noreferrer">Source code <ArrowUpRight size={13} /></a></footer>
        </main>
      </div>
    </div>
  );
}
